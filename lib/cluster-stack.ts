import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as eks from 'aws-cdk-lib/aws-eks';
import * as iam from 'aws-cdk-lib/aws-iam';
// EKS version + kubectl layer. Per docs/runbooks/eks-1.35-flux-upgrade.md
// Phase 3, EKS upgrades are sequential one-minor-version-per-deploy hops:
// 1.32 -> 1.33 -> 1.34 -> 1.35. Swap BOTH the import below and the
// `version`/`kubectlLayer` values in buildCluster() together, one hop at
// a time, deploying and verifying cluster health between each swap.
// Hops 1 (1.32->1.33, + Flux 2.19.0) and 2 (1.33->1.34) both completed
// successfully 2026-12-19 (UPDATE_COMPLETE; verified live each time).
// Current target: V1_35 (hop 3 of 3, final hop).
import { KubectlV35Layer } from '@aws-cdk/lambda-layer-kubectl-v35';
import { Construct } from 'constructs';

import { HaPosture } from './config';
import { buildGvisorInstaller } from './gvisor-installer';

export interface ClusterStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  readonly ha: HaPosture;
  /** IAM role ARN granted cluster-admin via access entry. */
  readonly adminRoleArn: string;
  /** Instance types for the spot/on-demand node group. */
  readonly nodeInstanceTypes: readonly string[];
  /** Whether to use spot capacity for the node group. */
  readonly nodeSpot: boolean;
  /** Region for output messages. */
  readonly displayRegion: string;
  /** AWS CLI profile name (cosmetic, for the KubectlCmd output). */
  readonly awsProfile: string;
  /** Git URL of the ops-prod repo (Flux GitRepository source). */
  readonly opsRepoUrl: string;
  /** Branch / ref of the ops-prod repo. */
  readonly opsRepoBranch: string;
}

/**
 * EKS 1.35 cluster + add-ons. (Migrating 1.32 -> 1.35; see
 * docs/runbooks/eks-1.35-flux-upgrade.md in llmsafespaces-ops-prod for the
 * full sequential hop plan. This file reflects hop 3 of 3, the final hop:
 * 1.34 -> 1.35 — the version the LLMSafeSpaces chart requires via
 * kubeVersion: ">=1.35.0-0".)
 *
 * Pulls in:
 *   - Managed node group (AL2023, AMD64) with tier-driven sizing
 *   - EBS CSI driver addon (workspace PVCs) + gp3 default StorageClass
 *   - AWS Load Balancer Controller (ALB ingress)
 *   - cert-manager (chart's validating webhooks need it)
 *   - external-secrets-operator (materializes K8s Secrets from
 *     Secrets Manager — see lib/platform-stack.ts)
 *   - gVisor installer DaemonSet + RuntimeClass `gvisor`
 *
 * Why AL2023 and not Bottlerocket: gVisor install requires writes to
 * /etc/containerd/config.toml. Bottlerocket's containerd config is
 * partially immutable; AL2023's is editable. Both have cgroup v2.
 *
 * Why AMD64 and not Graviton: lenaxia/LLMSafeSpaces#462 — the chart's
 * arm64 image manifests contain x86-64 binaries. Pods on Graviton
 * CrashLoopBackOff with `exec format error`. Switch back when fixed.
 */
export class ClusterStack extends cdk.Stack {
  public readonly cluster: eks.Cluster;
  public readonly clusterSecurityGroup: ec2.ISecurityGroup;
  /** IAM role with permission to read Secrets Manager via IRSA. */
  public readonly externalSecretsRole: iam.Role;
  /** IAM role for the Tunnels (tunnels.lab.aws.dev) AWS-mode sidecar on the frontend Pod. */
  public readonly tunnelsSidecarRole: iam.Role;

  constructor(scope: Construct, id: string, props: ClusterStackProps) {
    super(scope, id, props);

    this.cluster = this.buildCluster(props);
    this.clusterSecurityGroup = this.cluster.clusterSecurityGroup;

    const nodeGroup = this.buildNodeGroup(props);
    this.grantClusterAdmin(props.adminRoleArn);
    this.installEbsCsiDriver();
    const albController = this.installAlbController(nodeGroup);
    this.externalSecretsRole = this.buildExternalSecretsRole();
    this.tunnelsSidecarRole = this.buildTunnelsSidecarRole();
    this.installFlux(nodeGroup, albController, props);

    const gvisorInstaller = buildGvisorInstaller(this.cluster);
    gvisorInstaller.node.addDependency(nodeGroup);

    this.emitOutputs(props);
  }

  private buildCluster(props: ClusterStackProps): eks.Cluster {
    const mastersRole = new iam.Role(this, 'MastersRole', {
      assumedBy: new iam.AccountRootPrincipal(),
      description: 'Cluster-admin role (paired with EKS API auth mode)',
    });

    return new eks.Cluster(this, 'Cluster', {
      clusterName: 'llmsafespaces',
      version: eks.KubernetesVersion.V1_35,
      kubectlLayer: new KubectlV35Layer(this, 'KubectlLayer'),
      vpc: props.vpc,
      vpcSubnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
      endpointAccess: eks.EndpointAccess.PUBLIC_AND_PRIVATE,
      defaultCapacity: 0,
      authenticationMode: eks.AuthenticationMode.API,
      mastersRole,
      clusterLogging: [
        eks.ClusterLoggingTypes.API,
        eks.ClusterLoggingTypes.AUDIT,
        eks.ClusterLoggingTypes.AUTHENTICATOR,
      ],
    });
  }

  private buildNodeGroup(props: ClusterStackProps): eks.Nodegroup {
    const nodeRole = new iam.Role(this, 'NodeRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEKSWorkerNodePolicy'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEKS_CNI_Policy'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEC2ContainerRegistryReadOnly'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });

    // Renamed from 'Nodes' to 'NodesRestored': the original nodegroup
    // (logical ID ClusterNodegroupNodes417D2EBB) was deleted on the EKS
    // side out-of-band sometime after 2026-07, but CloudFormation's
    // bookkeeping never found out -- it still shows CREATE_COMPLETE for
    // a nodegroup `describe-nodegroup` 404s on. `cdk diff` doesn't
    // surface this (it compares desired template vs. CFN's last-known
    // state, not a fresh EKS API call), so a plain redeploy would see
    // "no changes" and never attempt to recreate it. Renaming the
    // construct forces a fresh logical ID: CFN deletes the old (already-
    // gone) logical resource record as a no-op and creates a genuinely
    // new nodegroup. See docs/runbooks/eks-1.35-flux-upgrade.md Phase 5
    // and its Pre-flight findings section for the full split-brain
    // writeup.
    return this.cluster.addNodegroupCapacity('NodesRestored', {
      instanceTypes: props.nodeInstanceTypes.map((t) => new ec2.InstanceType(t)),
      amiType: eks.NodegroupAmiType.AL2023_X86_64_STANDARD,
      capacityType: props.nodeSpot ? eks.CapacityType.SPOT : eks.CapacityType.ON_DEMAND,
      nodeRole,
      minSize: props.ha.nodeMinSize,
      maxSize: props.ha.nodeMaxSize,
      desiredSize: props.ha.nodeDesiredSize,
      diskSize: 50,
      labels: { workload: 'platform' },
    });
  }

  private grantClusterAdmin(adminRoleArn: string): void {
    new eks.AccessEntry(this, 'AdminAccess', {
      cluster: this.cluster,
      principal: adminRoleArn,
      accessPolicies: [
        eks.AccessPolicy.fromAccessPolicyName('AmazonEKSClusterAdminPolicy', {
          accessScopeType: eks.AccessScopeType.CLUSTER,
        }),
      ],
    });
  }

  private installEbsCsiDriver(): void {
    // The EKS managed addon creates and annotates `ebs-csi-controller-sa`
    // itself, so we just create the IAM role and hand the ARN to the
    // addon. Using cluster.addServiceAccount() would race the addon.
    const role = new iam.Role(this, 'EbsCsiRole', {
      assumedBy: new iam.FederatedPrincipal(
        this.cluster.openIdConnectProvider.openIdConnectProviderArn,
        {
          StringEquals: new cdk.CfnJson(this, 'EbsCsiRoleTrustCondition', {
            value: {
              [`${this.cluster.clusterOpenIdConnectIssuer}:sub`]:
                'system:serviceaccount:kube-system:ebs-csi-controller-sa',
              [`${this.cluster.clusterOpenIdConnectIssuer}:aud`]: 'sts.amazonaws.com',
            },
          }),
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonEBSCSIDriverPolicy'),
      ],
    });

    new eks.CfnAddon(this, 'EbsCsiAddon', {
      addonName: 'aws-ebs-csi-driver',
      clusterName: this.cluster.clusterName,
      serviceAccountRoleArn: role.roleArn,
      resolveConflicts: 'OVERWRITE',
    });

    this.cluster.addManifest('Gp3StorageClass', {
      apiVersion: 'storage.k8s.io/v1',
      kind: 'StorageClass',
      metadata: {
        name: 'gp3',
        annotations: { 'storageclass.kubernetes.io/is-default-class': 'true' },
      },
      provisioner: 'ebs.csi.aws.com',
      volumeBindingMode: 'WaitForFirstConsumer',
      reclaimPolicy: 'Delete',
      parameters: { type: 'gp3', encrypted: 'true' },
    });
  }

  private installAlbController(nodeGroup: eks.Nodegroup): eks.AlbController {
    const controller = new eks.AlbController(this, 'AlbController', {
      cluster: this.cluster,
      version: eks.AlbControllerVersion.V2_8_2,
    });
    // The controller pods need somewhere to schedule before they can
    // accept the post-install webhook. Without this dep, CFN times out.
    controller.node.addDependency(nodeGroup);
    return controller;
  }

  /**
   * IRSA role for external-secrets-operator. The operator itself is
   * installed by Flux (lenaxia/llmsafespaces-ops-prod) — CDK only
   * creates the IAM role because IAM is a cloud-API resource.
   *
   * Read scope is constrained via ResourceTag: `llmsafespaces:role=app-secret`.
   * PlatformStack tags every SM secret it creates with that key/value,
   * so the operator can read them but not arbitrary other secrets in
   * the account.
   */
  private buildExternalSecretsRole(): iam.Role {
    const role = new iam.Role(this, 'ExternalSecretsRole', {
      assumedBy: new iam.FederatedPrincipal(
        this.cluster.openIdConnectProvider.openIdConnectProviderArn,
        {
          StringEquals: new cdk.CfnJson(this, 'ExternalSecretsRoleTrust', {
            value: {
              [`${this.cluster.clusterOpenIdConnectIssuer}:sub`]:
                'system:serviceaccount:external-secrets:external-secrets',
              [`${this.cluster.clusterOpenIdConnectIssuer}:aud`]: 'sts.amazonaws.com',
            },
          }),
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
      description: 'IRSA role for external-secrets-operator to read Secrets Manager',
    });

    role.addToPolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
      resources: ['*'],
      conditions: {
        StringEquals: {
          'aws:ResourceTag/llmsafespaces:role': 'app-secret',
        },
      },
    }));

    return role;
  }

  /**
   * IRSA role for the Tunnels (tunnels.lab.aws.dev) AWS-mode sidecar running
   * alongside the LLMSafeSpaces frontend Pod. Design:
   * tunnels-irsa-design-sketch.md.
   *
   * Grants exactly the permission Tunnels' own CLI says `--aws` mode needs
   * (`tunnel aws policy`, re-verified live 2026-12-22): execute-api:Invoke on
   * Tunnels' own API Gateway in its service account (447014802794), nothing
   * else. This role has no relationship to ExternalSecretsRole or any other
   * IRSA role in this stack — separate permissions, separate trust scope,
   * kept as a separate role for blast-radius isolation.
   *
   * Trust condition is scoped to a single, fixed ServiceAccount name
   * (`llmsafespaces-frontend`) via StringEquals, not a wildcard — the
   * frontend is a singleton Deployment, not a per-workspace sandbox, so
   * there is exactly one ServiceAccount that should ever assume this role.
   * This SA does not exist in the chart yet; it must be added alongside this
   * role (see design doc §3) before IRSA can actually take effect.
   *
   * NOT yet deployed. NOT yet wired to a real Helm change in this repo —
   * the frontend sidecar container, the new ServiceAccount, and the
   * values.yaml wiring belong in a separate LLMSafeSpaces PR, consuming
   * this role's output ARN (see emitOutputs below), the same cross-repo
   * hand-off pattern already used for ExternalSecretsRoleArn. That PR is
   * explicitly out of scope for this task (design + CDK diff/PR only, per
   * the orchestrator's correction received 2026-12-22 — no deploy, no
   * merge, no `tunnel aws onboard` attempt).
   */
  private buildTunnelsSidecarRole(): iam.Role {
    const role = new iam.Role(this, 'TunnelsSidecarRole', {
      assumedBy: new iam.FederatedPrincipal(
        this.cluster.openIdConnectProvider.openIdConnectProviderArn,
        {
          StringEquals: new cdk.CfnJson(this, 'TunnelsSidecarRoleTrust', {
            value: {
              [`${this.cluster.clusterOpenIdConnectIssuer}:sub`]:
                'system:serviceaccount:llmsafespaces:llmsafespaces-frontend',
              [`${this.cluster.clusterOpenIdConnectIssuer}:aud`]: 'sts.amazonaws.com',
            },
          }),
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
      description: 'IRSA role for the Tunnels AWS-mode sidecar on the LLMSafeSpaces frontend Pod',
    });

    role.addToPolicy(new iam.PolicyStatement({
      sid: 'TunnelsAwsApiInvoke',
      effect: iam.Effect.ALLOW,
      actions: ['execute-api:Invoke'],
      resources: ['arn:aws:execute-api:us-east-1:447014802794:*/prod/*/aws/*'],
    }));

    return role;
  }

  /**
   * Install FluxCD pointing at lenaxia/llmsafespaces-ops-prod.
   *
   * After this lands:
   *   1. Flux is running in flux-system namespace
   *   2. GitRepository `llmsafespaces-ops` is fetching the ops repo
   *   3. Top-level `cluster` Kustomization is applied
   *   4. Flux reconciles everything under kubernetes/ continuously
   *
   * Out-of-band manual step (one time): operator must create the
   * `sops-age` Secret in flux-system from the team's age private key.
   * Without it, encrypted secrets in the ops repo can't be decrypted
   * (Flux Kustomizations stuck waiting). Documented in README.
   */
  private installFlux(
    nodeGroup: eks.Nodegroup,
    albController: eks.AlbController,
    props: ClusterStackProps,
  ): void {
    // Install Flux from the published OCI manifests.
    const fluxInstall = this.cluster.addManifest('FluxNamespace', {
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: {
        name: 'flux-system',
        labels: {
          'pod-security.kubernetes.io/enforce': 'baseline',
          'app.kubernetes.io/instance': 'flux-system',
          'app.kubernetes.io/part-of': 'flux',
        },
      },
    });
    fluxInstall.node.addDependency(nodeGroup);

    // Flux's own install via Helm — `fluxcd-community/flux2` chart.
    // Pinned to 2.19.0 (a tagged release; verified via
    // github.com/fluxcd-community/helm-charts/releases and Chart.yaml on
    // that repo's main, which is at chart version 2.20.0 / Flux
    // appVersion 2.10.0 as of this migration -- i.e. well past the "Flux
    // 2.8+" floor this bump exists to satisfy). Rides along with the
    // final EKS hop (1.34 -> 1.35) per
    // docs/runbooks/eks-1.35-flux-upgrade.md Phase 4: Flux 2.8+ requires
    // K8s 1.33+, so do not deploy this chart bump before the cluster is
    // already at 1.33+. v2.17.2/Flux 2.7.5 was the floor for K8s 1.32.
    // Re-check the chart's current release at execution time (this
    // dependency moves independently of this repo) before deploying.
    const fluxChart = this.cluster.addHelmChart('Flux', {
      chart: 'flux2',
      release: 'flux2',
      repository: 'https://fluxcd-community.github.io/helm-charts',
      namespace: 'flux-system',
      version: '2.19.0',
      createNamespace: false,
      timeout: cdk.Duration.minutes(10),
      values: {
        // HA: 2 replicas per controller so a single node reclaim doesn't
        // stop reconciliation. Trade-off: helm-controller and
        // kustomize-controller use leader election, so effectively one
        // active + one standby; source-controller is read-only and
        // scales horizontally.
        helmController: {
          replicas: 2,
          extraArgs: ['--concurrent=8', '--kube-api-qps=500', '--kube-api-burst=1000'],
        },
        kustomizeController: {
          replicas: 2,
          extraArgs: ['--concurrent=8', '--kube-api-qps=500', '--kube-api-burst=1000'],
        },
        sourceController: {
          replicas: 2,
          extraArgs: ['--concurrent=8', '--kube-api-qps=500', '--kube-api-burst=1000'],
        },
        notificationController: {
          replicas: 2,
        },
        imageAutomationController: {
          replicas: 2,
        },
        imageReflectorController: {
          replicas: 2,
        },
      },
    });
    fluxChart.node.addDependency(fluxInstall);
    // The Flux chart creates Services that get mutated by the AWS LBC
    // webhook. If LBC isn't fully ready (webhook Service has endpoints),
    // Flux Service creation 503s and the chart install fails. Wait.
    fluxChart.node.addDependency(albController);

    // Bootstrap manifest: a GitRepository pointing at ops-prod and a
    // root Kustomization that points at kubernetes/flux/config.
    //
    // After Flux applies this, ops-prod's own kubernetes/flux/config/cluster.yaml
    // takes over as the source of truth (self-managing).
    const bootstrap = this.cluster.addManifest('FluxBootstrap',
      {
        apiVersion: 'source.toolkit.fluxcd.io/v1',
        kind: 'GitRepository',
        metadata: { name: 'llmsafespaces-ops', namespace: 'flux-system' },
        spec: {
          interval: '2m',
          url: props.opsRepoUrl,
          ref: { branch: props.opsRepoBranch },
          ignore: '/*\n!/kubernetes\n',
        },
      },
      {
        apiVersion: 'kustomize.toolkit.fluxcd.io/v1',
        kind: 'Kustomization',
        metadata: { name: 'flux-system', namespace: 'flux-system' },
        spec: {
          interval: '10m',
          path: './kubernetes/flux/config',
          prune: true,
          wait: true,
          sourceRef: { kind: 'GitRepository', name: 'llmsafespaces-ops' },
          decryption: {
            provider: 'sops',
            secretRef: { name: 'sops-age' },
          },
        },
      },
    );
    bootstrap.node.addDependency(fluxChart);
  }

  private emitOutputs(props: ClusterStackProps): void {
    new cdk.CfnOutput(this, 'ClusterName', { value: this.cluster.clusterName });
    new cdk.CfnOutput(this, 'KubectlCmd', {
      value: `aws eks update-kubeconfig --name ${this.cluster.clusterName} ` +
             `--region ${props.displayRegion} --profile ${props.awsProfile}`,
      description: 'Run this to point kubectl at the cluster',
    });
    new cdk.CfnOutput(this, 'ExternalSecretsRoleArn', {
      value: this.externalSecretsRole.roleArn,
    });
    new cdk.CfnOutput(this, 'TunnelsSidecarRoleArn', {
      value: this.tunnelsSidecarRole.roleArn,
    });
  }
}
