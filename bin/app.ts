#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';

import { resolveConfig } from '../lib/config';
import { LlmSafeSpacesStage } from '../lib/stage';

// The stage (one full deployment: Network + Cluster + Data + Platform +
// Monitoring [+ ImageFactory]) lives in lib/stage.ts so tests can synth
// the exact construct tree this entrypoint deploys.

const app = new cdk.App();

// Resolve config from CDK context — single source of truth for all
// stack inputs. See lib/config.ts for the schema and cdk.context.example.json
// for the operator-facing config.
const config = resolveConfig(app);

// Stage name controls the logical-ID prefix in CFN. Default 'LlmSafeSpaces'
// preserves the existing stack names (`LlmSafeSpaces-Network`,
// `LlmSafeSpaces-Cluster`, ...) so an existing deploy can `cdk diff` cleanly.
// Override via -c stage=Dev for a second environment.
const stageName = app.node.tryGetContext('stage') ?? 'LlmSafeSpaces';
new LlmSafeSpacesStage(app, stageName, config);

app.synth();
