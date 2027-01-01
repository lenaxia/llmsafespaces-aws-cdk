import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as eks from 'aws-cdk-lib/aws-eks';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { KubectlV35Layer } from '@aws-cdk/lambda-layer-kubectl-v35';
import { Construct } from 'constructs';

import { CI_CLUSTER_NAME, CI_KARPENTER_NODE_ROLE_NAME, CiConfig } from './config';

export interface CiClusterStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  readonly config: CiConfig;
}

/** Node-role managed policies. Nothing else may be attached (requirement 5). */
export const CI_NODE_MANAGED_POLICIES = [
  'AmazonEKSWorkerNodeMinimalPolicy',
  'AmazonEC2ContainerRegistryPullOnly',
];

/**
 * Explicit deny on every node role: no pulls from THIS account's ECR repos
 * except the pull-through prefix (delta item 1: prod's llmsafespaces/*
 * images live in the same account in fallback mode). Cross-account pulls
 * (EKS add-on and GuardDuty agent registries) are unaffected.
 */
/**
 * AL2023 nodeadm waits on ec2:DescribeInstances during bootstrap;
 * AmazonEKSWorkerNodeMinimalPolicy omits it, so nodes never join without
 * it (seen on first deploy 2027-01-01). Read-only.
 */
export function nodeadmDescribe(): iam.PolicyStatement {
  return new iam.PolicyStatement({ sid: 'NodeadmDescribeInstances', actions: ['ec2:DescribeInstances'], resources: ['*'] });
}

export function ownAccountEcrDeny(stack: cdk.Stack, ptcPrefix: string): iam.PolicyStatement {
  return new iam.PolicyStatement({
    sid: 'DenyOwnAccountEcrExceptPullThrough',
    effect: iam.Effect.DENY,
    actions: ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchCheckLayerAvailability', 'ecr:BatchImportUpstreamImage', 'ecr:CreateRepository'],
    notResources: [`arn:${stack.partition}:ecr:${stack.region}:${stack.account}:repository/${ptcPrefix}/*`],
    conditions: { StringEquals: { 'aws:ResourceAccount': stack.account } },
  });
}

/** ECR pull-through cache prefix for ECR Public (no upstream credentials). */
export const ECR_PUBLIC_PTC_PREFIX = 'ecr-public';

/**
 * CI-only EKS cluster for ephemeral ARC runners. See
 * docs/ci-runners/DESIGN.md §3-4.
 *
 * CDK owns: cluster, system node group, VPC CNI (network policy on, IRSA),
 * Karpenter (IRSA, interruption queue, Helm chart), the CI node role and
 * security group, the ECR pull-through rule, and Flux bootstrapped at
 * `ci-cluster/flux` in the ops repo. Flux owns: NodePool/EC2NodeClass,
 * ARC, NetworkPolicies, caches.
 *
 * Nothing in this stack creates a credential that runner pods can reach:
 * every IRSA role is bound to one system ServiceAccount, the Pod Identity
 * agent is not installed, and the CI node role is pull-only.
 */
export class CiClusterStack extends cdk.Stack {
  public readonly cluster: eks.Cluster;
  public readonly ciNodeRole: iam.Role;
  public readonly ciNodeSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: CiClusterStackProps) {
    super(scope, id, props);
    const cfg = props.config;

    // Control-plane log group created first so it gets a retention policy
    // (EKS otherwise creates it with "never expire").
    const cpLogs = new logs.LogGroup(this, 'ControlPlaneLogs', {
      logGroupName: `/aws/eks/${CI_CLUSTER_NAME}/cluster`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const mastersRole = new iam.Role(this, 'MastersRole', {
      assumedBy: new iam.AccountRootPrincipal(),
      description: 'Cluster-admin role for the CI cluster (EKS API auth mode)',
    });

    this.cluster = new eks.Cluster(this, 'Cluster', {
      clusterName: CI_CLUSTER_NAME,
      version: eks.KubernetesVersion.V1_35,
      kubectlLayer: new KubectlV35Layer(this, 'KubectlLayer'),
      vpc: props.vpc,
      vpcSubnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
      endpointAccess: eks.EndpointAccess.PUBLIC_AND_PRIVATE.onlyFrom(...cfg.apiAllowedCidrs),
      serviceIpv4Cidr: cfg.serviceCidr,
      defaultCapacity: 0,
      authenticationMode: eks.AuthenticationMode.API,
      mastersRole,
      clusterLogging: [
        eks.ClusterLoggingTypes.API,
        eks.ClusterLoggingTypes.AUDIT,
        eks.ClusterLoggingTypes.AUTHENTICATOR,
      ],
    });
    this.cluster.node.addDependency(cpLogs);

    new eks.AccessEntry(this, 'AdminAccess', {
      cluster: this.cluster,
      principal: cfg.adminRoleArn,
      accessPolicies: [
        eks.AccessPolicy.fromAccessPolicyName('AmazonEKSClusterAdminPolicy', {
          accessScopeType: eks.AccessScopeType.CLUSTER,
        }),
      ],
    });

    const cni = this.installVpcCni(props.vpc);
    const systemNodes = this.addSystemNodes(cfg);
    systemNodes.node.addDependency(cni);

    const { role, sg } = this.addCiNodeIdentity(props.vpc);
    this.ciNodeRole = role;
    this.ciNodeSecurityGroup = sg;

    new ecr.CfnPullThroughCacheRule(this, 'EcrPublicPullThrough', {
      ecrRepositoryPrefix: ECR_PUBLIC_PTC_PREFIX,
      upstreamRegistryUrl: 'public.ecr.aws',
    });

    if (cfg.sharedAccount) this.installGuardDutyAgent(props.vpc, systemNodes);

    const karpenter = this.installKarpenter(cfg, systemNodes);
    this.installFlux(cfg, systemNodes, karpenter);

    new cdk.CfnOutput(this, 'ClusterName', { value: this.cluster.clusterName });
    new cdk.CfnOutput(this, 'UpdateKubeconfig', {
      value: `aws eks update-kubeconfig --region ${this.region} --name ${CI_CLUSTER_NAME} --role-arn ${cfg.adminRoleArn}`,
    });
  }

  private irsaRole(id: string, namespace: string, sa: string, description: string): iam.Role {
    const issuer = this.cluster.clusterOpenIdConnectIssuer;
    return new iam.Role(this, id, {
      assumedBy: new iam.FederatedPrincipal(
        this.cluster.openIdConnectProvider.openIdConnectProviderArn,
        {
          StringEquals: new cdk.CfnJson(this, `${id}Cond`, {
            value: {
              [`${issuer}:sub`]: `system:serviceaccount:${namespace}:${sa}`,
              [`${issuer}:aud`]: 'sts.amazonaws.com',
            },
          }),
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
      description,
    });
  }

  /**
   * VPC CNI as a managed add-on with network policy enforcement on and its
   * ENI permissions via IRSA, so the node role doesn't carry
   * AmazonEKS_CNI_Policy.
   */
  private installVpcCni(vpc: ec2.IVpc): eks.CfnAddon {
    const role = this.irsaRole('VpcCniRole', 'kube-system', 'aws-node', 'IRSA role for the VPC CNI (aws-node), scoped to the CI VPC');
    // Same actions as AmazonEKS_CNI_Policy, but every mutating action is
    // limited to the CI VPC (shared-account fallback, delta item 4): a
    // stolen aws-node token cannot touch prod ENIs or attach a CI ENI to
    // a prod instance.
    const vpcArn = `arn:${this.partition}:ec2:${this.region}:${this.account}:vpc/${vpc.vpcId}`;
    const inCiVpc = { ArnEquals: { 'ec2:Vpc': vpcArn } };
    const eni = `arn:${this.partition}:ec2:${this.region}:${this.account}:network-interface/*`;
    const pol = new iam.Policy(this, 'VpcCniPolicy', {
      roles: [role],
      statements: [
        new iam.PolicyStatement({
          sid: 'Describe',
          actions: ['ec2:DescribeInstances', 'ec2:DescribeTags', 'ec2:DescribeNetworkInterfaces', 'ec2:DescribeInstanceTypes', 'ec2:DescribeSubnets'],
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          sid: 'EniInCiVpc',
          actions: [
            'ec2:CreateNetworkInterface', 'ec2:DeleteNetworkInterface', 'ec2:AttachNetworkInterface', 'ec2:DetachNetworkInterface',
            'ec2:ModifyNetworkInterfaceAttribute', 'ec2:AssignPrivateIpAddresses', 'ec2:UnassignPrivateIpAddresses',
          ],
          resources: [
            eni,
            `arn:${this.partition}:ec2:${this.region}:${this.account}:subnet/*`,
            `arn:${this.partition}:ec2:${this.region}:${this.account}:security-group/*`,
          ],
          conditions: inCiVpc,
        }),
        new iam.PolicyStatement({
          sid: 'AttachOnlyToCiInstances',
          actions: ['ec2:AttachNetworkInterface', 'ec2:DetachNetworkInterface'],
          resources: [`arn:${this.partition}:ec2:${this.region}:${this.account}:instance/*`],
          conditions: { StringEquals: { 'aws:ResourceTag/eks:cluster-name': CI_CLUSTER_NAME } },
        }),
        new iam.PolicyStatement({
          sid: 'AttachOnlyToCiKarpenterInstances',
          actions: ['ec2:AttachNetworkInterface', 'ec2:DetachNetworkInterface'],
          resources: [`arn:${this.partition}:ec2:${this.region}:${this.account}:instance/*`],
          conditions: { StringEquals: { [`aws:ResourceTag/kubernetes.io/cluster/${CI_CLUSTER_NAME}`]: 'owned' } },
        }),
        new iam.PolicyStatement({
          sid: 'TagCiEnis',
          actions: ['ec2:CreateTags'],
          resources: [eni],
          conditions: inCiVpc,
        }),
      ],
    });
    const addon = new eks.CfnAddon(this, 'VpcCniAddon', {
      addonName: 'vpc-cni',
      clusterName: this.cluster.clusterName,
      serviceAccountRoleArn: role.roleArn,
      resolveConflicts: 'OVERWRITE',
      // (policy attached before the add-on starts)
      configurationValues: JSON.stringify({
        enableNetworkPolicy: 'true',
        nodeAgent: { enablePolicyEventLogs: 'true' },
      }),
    });
    addon.node.addDependency(pol);
    return addon;
  }

  /** Two On-Demand arm64 nodes for controllers, Flux, CoreDNS and caches. No runners. */
  private addSystemNodes(cfg: CiConfig): eks.Nodegroup {
    const role = new iam.Role(this, 'SystemNodeRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: CI_NODE_MANAGED_POLICIES.map((p) => iam.ManagedPolicy.fromAwsManagedPolicyName(p)),
    });
    role.addToPolicy(ownAccountEcrDeny(this, ECR_PUBLIC_PTC_PREFIX));
    role.addToPolicy(nodeadmDescribe());
    const lt = new ec2.LaunchTemplate(this, 'SystemNodeLt', {
      requireImdsv2: true,
      httpPutResponseHopLimit: 1,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(100, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true }) }],
    });
    return this.cluster.addNodegroupCapacity('SystemNodes', {
      instanceTypes: [new ec2.InstanceType(cfg.systemInstanceType)],
      amiType: eks.NodegroupAmiType.AL2023_ARM_64_STANDARD,
      capacityType: eks.CapacityType.ON_DEMAND,
      nodeRole: role,
      launchTemplateSpec: { id: lt.launchTemplateId!, version: lt.latestVersionNumber },
      minSize: 2,
      maxSize: 3,
      desiredSize: 2,
      labels: { role: 'system' },
    });
  }

  /** Role + SG the Karpenter EC2NodeClass (Flux) uses for CI runner nodes. */
  private addCiNodeIdentity(vpc: ec2.IVpc): { role: iam.Role; sg: ec2.SecurityGroup } {
    const role = new iam.Role(this, 'CiNodeRole', {
      roleName: CI_KARPENTER_NODE_ROLE_NAME,
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: CI_NODE_MANAGED_POLICIES.map((p) => iam.ManagedPolicy.fromAwsManagedPolicyName(p)),
      description: 'CI runner nodes: EKS join + ECR pull only. No S3, Secrets Manager, KMS or CNI.',
    });
    // Pull-through cache first pull imports the upstream image; scoped to
    // the ECR Public prefix only.
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['ecr:BatchImportUpstreamImage', 'ecr:CreateRepository'],
      resources: [`arn:${this.partition}:ecr:${this.region}:${this.account}:repository/${ECR_PUBLIC_PTC_PREFIX}/*`],
    }));
    role.addToPolicy(ownAccountEcrDeny(this, ECR_PUBLIC_PTC_PREFIX));
    role.addToPolicy(nodeadmDescribe());

    new eks.AccessEntry(this, 'CiNodeAccess', {
      cluster: this.cluster,
      principal: role.roleArn,
      accessEntryType: eks.AccessEntryType.EC2_LINUX,
      accessPolicies: [],
    });

    const sg = new ec2.SecurityGroup(this, 'CiNodeSg', {
      vpc,
      description: 'CI runner nodes: no ingress except from the cluster and each other',
      allowAllOutbound: true,
    });
    sg.addIngressRule(sg, ec2.Port.allTraffic(), 'node to node (pod networking)');
    sg.connections.allowFrom(this.cluster.clusterSecurityGroup, ec2.Port.allTraffic(), 'control plane and system nodes');
    this.cluster.clusterSecurityGroup.connections.allowFrom(sg, ec2.Port.allTraffic(), 'CI nodes to control plane / system nodes');
    cdk.Tags.of(sg).add('karpenter.sh/discovery', CI_CLUSTER_NAME);
    return { role, sg };
  }

  private installKarpenter(cfg: CiConfig, systemNodes: eks.Nodegroup): eks.HelmChart {
    const queue = new sqs.Queue(this, 'KarpenterInterruptionQueue', {
      retentionPeriod: cdk.Duration.minutes(5),
      enforceSSL: true,
    });
    const rules: Array<[string, events.EventPattern]> = [
      ['SpotInterruption', { source: ['aws.ec2'], detailType: ['EC2 Spot Instance Interruption Warning'] }],
      ['Rebalance', { source: ['aws.ec2'], detailType: ['EC2 Instance Rebalance Recommendation'] }],
      ['StateChange', { source: ['aws.ec2'], detailType: ['EC2 Instance State-change Notification'] }],
      ['ScheduledChange', { source: ['aws.health'], detailType: ['AWS Health Event'] }],
    ];
    for (const [name, pattern] of rules) {
      new events.Rule(this, `Karpenter${name}Rule`, { eventPattern: pattern, targets: [new targets.SqsQueue(queue)] });
    }

    const ns = 'karpenter';
    const role = this.irsaRole('KarpenterControllerRole', ns, 'karpenter', 'IRSA role for the Karpenter controller (system nodes only)');
    const clusterTag = `aws:RequestTag/kubernetes.io/cluster/${CI_CLUSTER_NAME}`;
    const clusterResTag = `aws:ResourceTag/kubernetes.io/cluster/${CI_CLUSTER_NAME}`;
    const arn = (svc: string, res: string, acct = this.account) => `arn:${this.partition}:${svc}:${this.region}:${acct}:${res}`;
    const created = ['fleet/*', 'instance/*', 'volume/*', 'network-interface/*', 'launch-template/*', 'spot-instances-request/*'].map((r) => arn('ec2', r));

    const statements = [
      new iam.PolicyStatement({
        sid: 'Read',
        actions: [
          'ec2:DescribeAvailabilityZones', 'ec2:DescribeImages', 'ec2:DescribeInstances',
          'ec2:DescribeInstanceTypeOfferings', 'ec2:DescribeInstanceTypes', 'ec2:DescribeLaunchTemplates',
          'ec2:DescribeSecurityGroups', 'ec2:DescribeSpotPriceHistory', 'ec2:DescribeSubnets',
          'ec2:DescribeCapacityReservations', 'ec2:DescribePlacementGroups',
          'pricing:GetProducts',
        ],
        resources: ['*'],
      }),
      new iam.PolicyStatement({
        sid: 'Ssm',
        actions: ['ssm:GetParameter'],
        resources: [`arn:${this.partition}:ssm:${this.region}::parameter/aws/service/*`],
      }),
      new iam.PolicyStatement({
        sid: 'Eks',
        actions: ['eks:DescribeCluster'],
        resources: [this.cluster.clusterArn],
      }),
      new iam.PolicyStatement({
        sid: 'LaunchShared',
        actions: ['ec2:RunInstances', 'ec2:CreateFleet'],
        resources: [
          `arn:${this.partition}:ec2:${this.region}::image/*`,
          `arn:${this.partition}:ec2:${this.region}::snapshot/*`,
          arn('ec2', 'security-group/*'),
          arn('ec2', 'subnet/*'),
          arn('ec2', 'capacity-reservation/*'),
        ],
      }),
      new iam.PolicyStatement({
        sid: 'LaunchOwned',
        actions: ['ec2:RunInstances', 'ec2:CreateFleet', 'ec2:CreateLaunchTemplate'],
        resources: created,
        conditions: {
          StringEquals: { [clusterTag]: 'owned' },
          StringLike: { 'aws:RequestTag/karpenter.sh/nodepool': '*' },
        },
      }),
      new iam.PolicyStatement({
        sid: 'TagOnCreate',
        actions: ['ec2:CreateTags'],
        resources: created,
        conditions: {
          StringEquals: { [clusterTag]: 'owned', 'ec2:CreateAction': ['RunInstances', 'CreateFleet', 'CreateLaunchTemplate'] },
          StringLike: { 'aws:RequestTag/karpenter.sh/nodepool': '*' },
        },
      }),
      new iam.PolicyStatement({
        sid: 'TagOwnedInstance',
        actions: ['ec2:CreateTags'],
        resources: [arn('ec2', 'instance/*')],
        conditions: {
          StringEquals: { [clusterResTag]: 'owned' },
          StringLike: { 'aws:ResourceTag/karpenter.sh/nodepool': '*' },
          'ForAllValues:StringEquals': { 'aws:TagKeys': ['eks:eks-cluster-name', 'karpenter.sh/nodeclaim', 'Name'] },
        },
      }),
      new iam.PolicyStatement({
        sid: 'DeleteOwned',
        actions: ['ec2:TerminateInstances', 'ec2:DeleteLaunchTemplate'],
        resources: [arn('ec2', 'instance/*'), arn('ec2', 'launch-template/*')],
        conditions: {
          StringEquals: { [clusterResTag]: 'owned' },
          StringLike: { 'aws:ResourceTag/karpenter.sh/nodepool': '*' },
        },
      }),
      new iam.PolicyStatement({
        sid: 'PassNodeRole',
        actions: ['iam:PassRole'],
        resources: [this.ciNodeRole.roleArn],
        conditions: { StringEquals: { 'iam:PassedToService': 'ec2.amazonaws.com' } },
      }),
      new iam.PolicyStatement({
        sid: 'InstanceProfileRead',
        actions: ['iam:GetInstanceProfile', 'iam:ListInstanceProfiles'],
        resources: ['*'],
      }),
      // Delta item 2: only profiles Karpenter itself created for this
      // cluster, never prod's node-group profile.
      new iam.PolicyStatement({
        sid: 'InstanceProfileCreate',
        actions: ['iam:CreateInstanceProfile', 'iam:TagInstanceProfile'],
        resources: [`arn:${this.partition}:iam::${this.account}:instance-profile/*`],
        conditions: {
          StringEquals: { [`aws:RequestTag/kubernetes.io/cluster/${CI_CLUSTER_NAME}`]: 'owned', 'aws:RequestTag/topology.kubernetes.io/region': this.region },
          StringLike: { 'aws:RequestTag/karpenter.k8s.aws/ec2nodeclass': '*' },
        },
      }),
      new iam.PolicyStatement({
        sid: 'InstanceProfileManageOwned',
        actions: ['iam:AddRoleToInstanceProfile', 'iam:RemoveRoleFromInstanceProfile', 'iam:DeleteInstanceProfile', 'iam:TagInstanceProfile'],
        resources: [`arn:${this.partition}:iam::${this.account}:instance-profile/*`],
        conditions: {
          StringEquals: { [`aws:ResourceTag/kubernetes.io/cluster/${CI_CLUSTER_NAME}`]: 'owned', 'aws:ResourceTag/topology.kubernetes.io/region': this.region },
          StringLike: { 'aws:ResourceTag/karpenter.k8s.aws/ec2nodeclass': '*' },
        },
      }),
      new iam.PolicyStatement({
        sid: 'Interruption',
        actions: ['sqs:DeleteMessage', 'sqs:GetQueueUrl', 'sqs:ReceiveMessage'],
        resources: [queue.queueArn],
      }),
    ];
    for (const s of statements) role.addToPolicy(s);

    const chart = this.cluster.addHelmChart('Karpenter', {
      chart: 'karpenter',
      release: 'karpenter',
      repository: 'oci://public.ecr.aws/karpenter/karpenter',
      version: cfg.karpenterVersion,
      namespace: ns,
      createNamespace: true,
      timeout: cdk.Duration.minutes(10),
      values: {
        settings: { clusterName: CI_CLUSTER_NAME, interruptionQueue: queue.queueName },
        serviceAccount: { name: 'karpenter', annotations: { 'eks.amazonaws.com/role-arn': role.roleArn } },
        replicas: 2,
        nodeSelector: { role: 'system' },
        controller: { resources: { requests: { cpu: '250m', memory: '512Mi' }, limits: { memory: '1Gi' } } },
      },
    });
    chart.node.addDependency(systemNodes);
    return chart;
  }

  /**
   * Flux reconciles ONLY `ci-cluster/flux` of the (public) ops repo. The
   * prod cluster's Flux reconciles `kubernetes/flux/config` and never
   * reads `ci-cluster/`. No Git credentials: the repo is public.
   */
  private installFlux(cfg: CiConfig, systemNodes: eks.Nodegroup, karpenter: eks.HelmChart): void {
    const flux = this.cluster.addHelmChart('Flux', {
      chart: 'flux2',
      release: 'flux2',
      repository: 'https://fluxcd-community.github.io/helm-charts',
      namespace: 'flux-system',
      version: '2.19.0',
      createNamespace: true,
      timeout: cdk.Duration.minutes(10),
      values: {
        imageAutomationController: { create: false },
        imageReflectorController: { create: false },
        helmController: { nodeSelector: { role: 'system' } },
        kustomizeController: { nodeSelector: { role: 'system' } },
        sourceController: { nodeSelector: { role: 'system' } },
        notificationController: { nodeSelector: { role: 'system' } },
      },
    });
    flux.node.addDependency(systemNodes);
    flux.node.addDependency(karpenter);

    // Values Flux substitutes into ci-cluster/ manifests (postBuild.substituteFrom).
    const vars = this.cluster.addManifest('CiClusterVars', {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: 'ci-cluster-vars', namespace: 'flux-system' },
      data: {
        CLUSTER_NAME: CI_CLUSTER_NAME,
        AWS_REGION: this.region,
        KARPENTER_NODE_ROLE: CI_KARPENTER_NODE_ROLE_NAME,
        ECR_PTC_REGISTRY: `${this.account}.dkr.ecr.${this.region}.amazonaws.com/${ECR_PUBLIC_PTC_PREFIX}`,
        VPC_CIDR: cfg.vpcCidr,
        SERVICE_CIDR: cfg.serviceCidr,
        KUBE_DNS_IP: this.serviceIp(cfg.serviceCidr, 0, 10),
        // Fixed ClusterIPs for the two cache Services, so runner
        // NetworkPolicies can allow exactly these /32s without opening
        // the Service CIDR (which contains the kube API ClusterIP).
        ZOT_SVC_IP: this.serviceIp(cfg.serviceCidr, 200, 10),
        ATHENS_SVC_IP: this.serviceIp(cfg.serviceCidr, 200, 11),
      },
    });
    vars.node.addDependency(flux);

    const sync = this.cluster.addManifest('FluxSync', {
      apiVersion: 'source.toolkit.fluxcd.io/v1',
      kind: 'GitRepository',
      metadata: { name: 'ci-ops', namespace: 'flux-system' },
      spec: { interval: '5m', url: cfg.opsRepoUrl, ref: { branch: cfg.opsRepoBranch } },
    }, {
      apiVersion: 'kustomize.toolkit.fluxcd.io/v1',
      kind: 'Kustomization',
      metadata: { name: 'ci-cluster', namespace: 'flux-system' },
      spec: {
        interval: '10m',
        path: './ci-cluster/flux',
        prune: true,
        sourceRef: { kind: 'GitRepository', name: 'ci-ops' },
        postBuild: { substituteFrom: [{ kind: 'ConfigMap', name: 'ci-cluster-vars' }] },
      },
    });
    sync.node.addDependency(vars);
  }

  /**
   * Shared-account fallback (delta item 5): the account's detector keeps
   * EKS_ADDON_MANAGEMENT disabled so the prod cluster gets no agent. The
   * CI cluster gets the agent add-on and the guardduty-data endpoint
   * explicitly here. Runner pods cannot reach the endpoint (their
   * NetworkPolicy blocks 10.0.0.0/8).
   */
  private installGuardDutyAgent(vpc: ec2.IVpc, systemNodes: eks.Nodegroup): void {
    const sg = new ec2.SecurityGroup(this, 'GuardDutyEndpointSg', {
      vpc,
      description: 'GuardDuty runtime agent endpoint: 443 from the CI VPC only',
      allowAllOutbound: false,
    });
    sg.addIngressRule(ec2.Peer.ipv4(vpc.vpcCidrBlock), ec2.Port.tcp(443), 'agent to guardduty-data');
    new ec2.InterfaceVpcEndpoint(this, 'GuardDutyDataEndpoint', {
      vpc,
      service: new ec2.InterfaceVpcEndpointService(`com.amazonaws.${this.region}.guardduty-data`, 443),
      privateDnsEnabled: true,
      securityGroups: [sg],
      subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      open: false,
    }).addToPolicy(new iam.PolicyStatement({
      actions: ['*'],
      principals: [new iam.AnyPrincipal()],
      resources: ['*'],
      conditions: { StringEquals: { 'aws:PrincipalAccount': this.account } },
    }));
    const addon = new eks.CfnAddon(this, 'GuardDutyAgentAddon', {
      addonName: 'aws-guardduty-agent',
      clusterName: this.cluster.clusterName,
      resolveConflicts: 'OVERWRITE',
    });
    addon.node.addDependency(systemNodes);
  }

  /**
   * An address in the Service CIDR: third octet offset + last octet
   * (kube-dns is always <net>.0.10). Requires a /16 Service CIDR.
   */
  private serviceIp(serviceCidr: string, thirdOctet: number, last: number): string {
    const [net, bits] = serviceCidr.split('/');
    if (bits !== '16') throw new Error('llmsafespaces-ci:serviceCidr must be a /16');
    const [a, b] = net.split('.');
    return `${a}.${b}.${thirdOctet}.${last}`;
  }
}
