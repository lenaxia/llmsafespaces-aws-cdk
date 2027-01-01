#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';

import { GuardDutyAlertsStack } from '../lib/guardduty-alerts-stack';

// Standalone GuardDuty alerting (docs/guardduty/PRE-CHANGE-RISK-CHECKLIST.md).
// A separate CDK app from bin/app.ts (prod) and bin/ci.ts (CI) so deploying
// it can never change those stacks:
//
//   npx cdk --app 'npx ts-node --prefer-ts-exts bin/guardduty-alerts.ts' diff \
//     -c gd-alerts:account=<id> -c gd-alerts:alertEmail=<email> \
//     -c gd-alerts:detectorId=<detector> [-c gd-alerts:queryLogVpcId=<vpc-id>]
const app = new cdk.App();
const ctx = (k: string): string | undefined => app.node.tryGetContext(`gd-alerts:${k}`);
const need = (k: string): string => {
  const v = ctx(k);
  if (!v) throw new Error(`gd-alerts:${k} is required (-c gd-alerts:${k}=...)`);
  return v;
};
new GuardDutyAlertsStack(app, 'LlmSafeSpaces-GuardDutyAlerts', {
  env: { account: need('account'), region: ctx('region') ?? 'us-west-2' },
  alertEmail: need('alertEmail'),
  detectorId: need('detectorId'),
  queryLogVpcId: ctx('queryLogVpcId'),
  tags: { project: 'llmsafespaces', 'managed-by': 'cdk', purpose: 'guardduty-alerting' },
});
app.synth();
