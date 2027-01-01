#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';

import { resolveCiConfig } from '../lib/ci/config';
import { LlmSafeSpacesCiStage } from '../lib/ci/stage';

// CI-only runner cluster (docs/ci-runners/DESIGN.md). A separate CDK app
// from bin/app.ts so the prod stacks and this cluster can never be
// deployed by the same command:
//
//   npx cdk --app 'npx ts-node --prefer-ts-exts bin/ci.ts' synth \
//     -c llmsafespaces-ci:account=<id> -c llmsafespaces-ci:adminRoleArn=<arn> \
//     -c llmsafespaces-ci:apiAllowedCidrs=<cidr>[,<cidr>] -c llmsafespaces-ci:alertEmail=<email>
//
// DEPLOY IS GATED on owner approval of the cost estimate (DESIGN §5).
const app = new cdk.App();
new LlmSafeSpacesCiStage(app, 'LlmSafeSpacesCi', resolveCiConfig(app));
app.synth();
