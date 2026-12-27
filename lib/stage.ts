import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';

import { haPostureFor, ResolvedConfig } from './config';
import { NetworkStack } from './network-stack';
import { ClusterStack } from './cluster-stack';
import { DataStack } from './data-stack';
import { PlatformStack } from './platform-stack';
import { MonitoringStack } from './monitoring-stack';

/**
 * Stage containing one full deployment (Network + Cluster + Data + Platform).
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
