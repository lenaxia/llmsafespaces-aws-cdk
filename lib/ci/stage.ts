import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';

import { CI_PROJECT_TAG, CiConfig } from './config';
import { CiNetworkStack } from './network-stack';
import { CiClusterStack } from './cluster-stack';
import { CiSecurityStack } from './security-stack';

/**
 * The CI-only runner cluster: CiNetwork + CiCluster + CiSecurity. Built by
 * bin/ci.ts only; bin/app.ts (the prod stage) never instantiates it.
 */
export class LlmSafeSpacesCiStage extends cdk.Stage {
  public readonly network: CiNetworkStack;
  public readonly cluster: CiClusterStack;
  public readonly security: CiSecurityStack;

  constructor(scope: Construct, id: string, config: CiConfig) {
    super(scope, id, { env: { account: config.account, region: config.region } });

    const tags = { project: CI_PROJECT_TAG, 'managed-by': 'cdk', purpose: 'github-actions-ci' };

    this.network = new CiNetworkStack(this, 'CiNetwork', {
      tags,
      vpcCidr: config.vpcCidr,
      natInstanceType: config.natInstanceType,
    });
    this.cluster = new CiClusterStack(this, 'CiCluster', { tags, vpc: this.network.vpc, config });
    this.security = new CiSecurityStack(this, 'CiSecurity', { tags, config });
  }
}
