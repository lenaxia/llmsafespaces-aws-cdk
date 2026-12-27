import * as cdk from 'aws-cdk-lib';
import * as fs from 'fs';
import * as path from 'path';

import { resolveConfig } from '../lib/config';
import { LlmSafeSpacesStage } from '../lib/stage';

// Repo-local outdir (gitignored via cdk.out*) -- same reasoning as
// test/stacks.test.ts: the default allocates a fresh ~60MB dir under the
// OS tmp dir per App and never removes it.
const TEST_OUTDIR = path.join(__dirname, '..', 'cdk.out.image-factory-test');

afterAll(() => {
  fs.rmSync(TEST_OUTDIR, { recursive: true, force: true });
});

// The same placeholder context CI's `cdk synth` step passes.
const BASE_CONTEXT: Record<string, string> = {
  'llmsafespaces:account': '123456789012',
  'llmsafespaces:hostname': 'test.example.com',
  'llmsafespaces:adminRoleArn': 'arn:aws:iam::123456789012:role/Admin',
  'llmsafespaces:alertEmail': 'ci@example.com',
};

/**
 * Synth the exact stage bin/app.ts deploys and return every CloudFormation
 * template it writes (top-level and nested stacks), keyed by file name.
 */
function synthStageTemplates(context: Record<string, unknown>): Record<string, unknown> {
  const app = new cdk.App({ outdir: TEST_OUTDIR, context: { ...BASE_CONTEXT, ...context } });
  const stage = new LlmSafeSpacesStage(app, 'LlmSafeSpaces', resolveConfig(app));
  const asm = app.synth().getNestedAssembly(stage.artifactId);
  const out: Record<string, unknown> = {};
  for (const f of fs.readdirSync(asm.directory).filter((n) => n.endsWith('.template.json')).sort()) {
    out[f] = JSON.parse(fs.readFileSync(path.join(asm.directory, f), 'utf8'));
  }
  return out;
}

describe('imageFactoryEnabled=false leaves the synth unchanged', () => {
  // The snapshot in __snapshots__/image-factory.test.ts.snap was recorded
  // from the stage BEFORE ImageFactoryStack existed (commit "test: snapshot
  // the stage synth"); it must still match with the flag off or absent.
  test.each(['mvp', 'prod'])('%s tier, flag absent', (tier) => {
    expect(synthStageTemplates({ 'llmsafespaces:tier': tier })).toMatchSnapshot();
  });
});
