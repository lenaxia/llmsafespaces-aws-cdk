import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';

import { haPostureFor, ResolvedConfig } from './config';
import { NetworkStack } from './network-stack';
import { ClusterStack } from './cluster-stack';
import { DataStack } from './data-stack';
import { PlatformStack } from './platform-stack';
import { MonitoringStack } from './monitoring-stack';
import { ImageFactoryStack } from './image-factory-stack';

/**
 * Stage containing one full deployment (Network + Cluster + Data + Platform
 * + Monitoring, plus ImageFactory when `imageFactoryEnabled`).
 *
 * Using cdk.Stage so the same code can deploy multiple environments
 * (`Dev` and `Prod`, or `us-west-2` and `eu-west-1`) without duplicated
 * stack code. Stack logical IDs are namespaced by the Stage name.
 */
export class LlmSafeSpacesStage extends cdk.Stage {
  constructor(scope: Construct, id: string, config: ResolvedConfig) {
    super(scope, id, {
      env: { account: config.account, region: config.region },
    });

    const ha = haPostureFor(config.tier);
    const tags = {
      project: 'llmsafespaces',
      tier: config.tier,
      'managed-by': 'cdk',
    };

    const network = new NetworkStack(this, 'Network', { tags, ha });

    const cluster = new ClusterStack(this, 'Cluster', {
      tags,
      vpc: network.vpc,
      ha,
      adminRoleArn: config.adminRoleArn,
      nodeInstanceTypes: config.nodeInstanceTypes,
      nodeSpot: config.nodeSpot,
      x86NodeEnabled: config.x86NodeEnabled,
      armNodeEnabled: config.armNodeEnabled,
      armNodeInstanceTypes: config.armNodeInstanceTypes,
      armNodeCapacityType: config.armNodeCapacityType,
      armNodeOriginalGroupEnabled: config.armNodeOriginalGroupEnabled,
      armNodeMigrationCapacityType: config.armNodeMigrationCapacityType,
      armNodeMigrationInstanceTypes: config.armNodeMigrationInstanceTypes,
      displayRegion: config.region,
      awsProfile: config.awsProfile,
      opsRepoUrl: config.opsRepoUrl,
      opsRepoBranch: config.opsRepoBranch,
    });

    const data = new DataStack(this, 'Data', {
      tags,
      vpc: network.vpc,
      clusterSecurityGroup: cluster.clusterSecurityGroup,
      ha,
      valkeyTls: config.valkeyTls,
    });

    // Image factory backend for the codebuild-ecr provider (design 01 §5).
    // Off by default; when off, nothing here is constructed and the synth
    // is identical to the pre-factory stage (snapshot-tested).
    // Constructed before PlatformStack so its hand-off values (role ARN,
    // project, repo URI, bucket, log group) can be written into the
    // cluster-config ConfigMap; CDK turns them into cross-stack exports and
    // orders Platform after ImageFactory.
    const imageFactory = config.imageFactoryEnabled
      ? new ImageFactoryStack(this, 'ImageFactory', {
          tags,
          cluster: cluster.cluster,
          x86Image: config.imageFactoryX86Image,
          armImage: config.imageFactoryArmImage,
          buildComputeType: config.imageFactoryBuildComputeType,
          mergeComputeType: config.imageFactoryMergeComputeType,
          baseMirror: config.imageFactoryBaseMirrorEnabled
            ? {
                upstream: config.imageFactoryBaseMirrorUpstream,
                tagPattern: config.imageFactoryBaseMirrorTagPattern,
                testProject: config.imageFactoryBaseMirrorTestProject,
              }
            : undefined,
        })
      : undefined;

    new PlatformStack(this, 'Platform', {
      tags,
      cluster: cluster.cluster,
      postgresSecret: data.postgresSecret,
      valkeyAuthSecret: data.valkeyAuthSecret,
      postgresEndpoint: data.postgres.dbInstanceEndpointAddress,
      valkeyEndpoint: data.valkey.attrPrimaryEndPointAddress,
      hostname: config.hostname,
      externalSecretsRoleArn: cluster.externalSecretsRole.roleArn,
      bedrockInvokeRoleArn: cluster.bedrockInvokeRole.roleArn,
      bedrockInvokeModelIds: cluster.bedrockInvokeModelIds,
      // Strip scheme — Cilium's k8sServiceHost expects `host.eks…`, not `https://…`.
      // cluster.cluster.clusterEndpoint is `https://<host>` at synth-time.
      kubernetesApiHost: cdk.Fn.select(1, cdk.Fn.split('//', cluster.cluster.clusterEndpoint)),
      certificateArn: config.certificateArn,
      imageFactory: imageFactory?.handoff,
    });

    new MonitoringStack(this, 'Monitoring', {
      tags,
      postgres: data.postgres,
      valkey: data.valkey,
      clusterName: cluster.cluster.clusterName,
      monthlyBudgetUsd: config.monthlyBudgetUsd,
      budgetEmail: config.alertEmail,
    });
  }
}
