import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as fs from 'fs';
import * as path from 'path';

import { resolveConfig } from '../lib/config';
import {
  CONTRACT_ENV_NAMES,
  EXPORTED_DIGEST_VAR,
  PLATFORMS,
  STAGING_TAG_PREFIX,
  imageFactoryBuildSpec,
} from '../lib/image-factory-buildspec';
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

  // false (cdk.context.json) and 'false' (`cdk deploy -c ...=false`) must
  // both produce exactly the flag-absent (snapshotted) synth.
  test.each([false, 'false'])('flag=%p equals the flag-absent synth', (flag) => {
    const absent = synthStageTemplates({ 'llmsafespaces:tier': 'mvp' });
    const off = synthStageTemplates({ 'llmsafespaces:tier': 'mvp', 'llmsafespaces:imageFactoryEnabled': flag });
    expect(off).toEqual(absent);
    expect(Object.keys(off).some((f) => f.includes('ImageFactory'))).toBe(false);
  });
});

describe('config validation', () => {
  const app = (ctx: Record<string, unknown>) => new cdk.App({ outdir: TEST_OUTDIR, context: { ...BASE_CONTEXT, ...ctx } });

  test('imageFactoryEnabled defaults to false and parses the string forms', () => {
    expect(resolveConfig(app({})).imageFactoryEnabled).toBe(false);
    expect(resolveConfig(app({ 'llmsafespaces:imageFactoryEnabled': 'true' })).imageFactoryEnabled).toBe(true);
    expect(resolveConfig(app({ 'llmsafespaces:imageFactoryEnabled': true })).imageFactoryEnabled).toBe(true);
    expect(() => resolveConfig(app({ 'llmsafespaces:imageFactoryEnabled': 'yes' }))).toThrow(/true or false/);
  });

  test('compute-type pins outside the batch restriction (SMALL/MEDIUM) are rejected', () => {
    expect(() => resolveConfig(app({ 'llmsafespaces:imageFactoryBuildComputeType': 'BUILD_GENERAL1_LARGE' })))
      .toThrow(/imageFactoryBuildComputeType/);
    expect(() => resolveConfig(app({ 'llmsafespaces:imageFactoryMergeComputeType': 'BUILD_GENERAL1_2XLARGE' })))
      .toThrow(/imageFactoryMergeComputeType/);
    const c = resolveConfig(app({ 'llmsafespaces:imageFactoryBuildComputeType': 'BUILD_GENERAL1_SMALL' }));
    expect(c.imageFactoryBuildComputeType).toBe('BUILD_GENERAL1_SMALL');
    expect(c.imageFactoryMergeComputeType).toBe('BUILD_GENERAL1_SMALL');
  });
});

// ---------------------------------------------------------------------------
// The buildspec contract. THIS LITERAL LIST is mirrored by the platform
// repo's codebuild-ecr provider unit test (design 01 §5.4, story S4): change
// both together or neither.
// ---------------------------------------------------------------------------
const CONTRACT = {
  envNames: ['BUILD_ID', 'IMAGE_REPO', 'IMAGE_TAG'],
  exportedDigestVar: 'IMAGE_DIGEST',
  stagingTagPrefix: 'staging-',
  platforms: ['linux/amd64', 'linux/arm64'],
};

type Statement = {
  Sid?: string;
  Effect: 'Allow' | 'Deny';
  Action: string | string[];
  Resource: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};
const actionsOf = (s: Statement): string[] => (Array.isArray(s.Action) ? s.Action : [s.Action]);

describe('ImageFactoryStack (imageFactoryEnabled=true)', () => {
  let all: Record<string, unknown>;
  let factoryJson: Record<string, any>;
  let t: Template;

  beforeAll(() => {
    all = synthStageTemplates({ 'llmsafespaces:tier': 'mvp', 'llmsafespaces:imageFactoryEnabled': true });
    const name = Object.keys(all).find((f) => f.startsWith('LlmSafeSpacesImageFactory'));
    if (!name) throw new Error(`no ImageFactory template in ${Object.keys(all).join(', ')}`);
    factoryJson = all[name] as Record<string, any>;
    t = Template.fromJSON(factoryJson);
  });

  const resourcesOfType = (type: string): Array<[string, any]> =>
    Object.entries(factoryJson.Resources as Record<string, any>).filter(([, r]) => r.Type === type);

  const roleIdByPrefix = (prefix: string): string => {
    const hit = resourcesOfType('AWS::IAM::Role').find(([id]) => id.startsWith(prefix));
    if (!hit) throw new Error(`no role ${prefix}`);
    return hit[0];
  };

  const statementsOfRole = (prefix: string): Statement[] => {
    const id = roleIdByPrefix(prefix);
    return resourcesOfType('AWS::IAM::Policy')
      .filter(([, p]) => (p.Properties.Roles as unknown[]).some((r: any) => r.Ref === id))
      .flatMap(([, p]) => p.Properties.PolicyDocument.Statement as Statement[]);
  };

  // -- ECR --------------------------------------------------------------
  test('ECR repo: llmsafespaces/ws, IMMUTABLE_WITH_EXCLUSION on staging-*, scan-on-push, AES256, retained', () => {
    t.resourceCountIs('AWS::ECR::Repository', 1);
    t.hasResource('AWS::ECR::Repository', {
      Properties: {
        RepositoryName: 'llmsafespaces/ws',
        ImageTagMutability: 'IMMUTABLE_WITH_EXCLUSION',
        ImageTagMutabilityExclusionFilters: [
          { ImageTagMutabilityExclusionFilterType: 'WILDCARD', ImageTagMutabilityExclusionFilterValue: 'staging-*' },
        ],
        ImageScanningConfiguration: { ScanOnPush: true },
        EncryptionConfiguration: Match.absent(), // absent == ECR default AES256
        EmptyOnDelete: false,
      },
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    });
  });

  test('ECR lifecycle: staging- expires after 3 days, untagged after 7, final tags never', () => {
    const [[, repo]] = resourcesOfType('AWS::ECR::Repository');
    const rules = JSON.parse(repo.Properties.LifecyclePolicy.LifecyclePolicyText).rules;
    expect(rules).toEqual([
      expect.objectContaining({
        rulePriority: 1,
        selection: { tagStatus: 'tagged', tagPrefixList: ['staging-'], countType: 'sinceImagePushed', countNumber: 3, countUnit: 'days' },
        action: { type: 'expire' },
      }),
      expect.objectContaining({
        rulePriority: 2,
        selection: { tagStatus: 'untagged', countType: 'sinceImagePushed', countNumber: 7, countUnit: 'days' },
        action: { type: 'expire' },
      }),
    ]);
  });

  // -- S3 + logs ----------------------------------------------------------
  test('context bucket: BPA, SSE-S3, TLS-only, unversioned, contexts/ expire 14d, retained', () => {
    t.resourceCountIs('AWS::S3::Bucket', 1);
    t.hasResource('AWS::S3::Bucket', {
      Properties: {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
        },
        VersioningConfiguration: Match.absent(),
        LifecycleConfiguration: {
          Rules: [{ Id: 'ExpireContexts', Prefix: 'contexts/', ExpirationInDays: 14, Status: 'Enabled' }],
        },
      },
      DeletionPolicy: 'Retain',
    });
    t.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
        ]),
      },
    });
    // autoDeleteObjects: false => no auto-delete custom resource.
    expect(resourcesOfType('Custom::S3AutoDeleteObjects')).toHaveLength(0);
  });

  test('log group /llmsafespaces/imagefactory with 30-day retention', () => {
    t.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/llmsafespaces/imagefactory',
      RetentionInDays: 30,
    });
  });

  // -- CodeBuild ----------------------------------------------------------
  test('project: batch restrictions (3 builds, SMALL/MEDIUM only) and timeouts 30/60/120', () => {
    t.resourceCountIs('AWS::CodeBuild::Project', 1);
    t.hasResourceProperties('AWS::CodeBuild::Project', {
      Name: 'llmsafespaces-imagefactory',
      TimeoutInMinutes: 30,
      QueuedTimeoutInMinutes: 60,
      BuildBatchConfig: {
        Restrictions: {
          MaximumBuildsAllowed: 3,
          ComputeTypesAllowed: ['BUILD_GENERAL1_SMALL', 'BUILD_GENERAL1_MEDIUM'],
        },
        TimeoutInMins: 120,
        ServiceRole: Match.anyValue(),
      },
      Environment: Match.objectLike({ PrivilegedMode: true, Type: 'LINUX_CONTAINER' }),
      Source: Match.objectLike({ Type: 'S3' }),
      ServiceRole: { 'Fn::GetAtt': [roleIdByPrefix('ImageFactoryBuildRole'), 'Arn'] },
      LogsConfig: { CloudWatchLogs: { GroupName: Match.anyValue(), Status: 'ENABLED' } },
      VpcConfig: Match.absent(), // no VPC in v1 (§5.8)
    });
  });

  test('build role: exact push/read/log grants, ecr:GetAuthorizationToken the only "*" resource', () => {
    const st = statementsOfRole('ImageFactoryBuildRole');
    const bySid = Object.fromEntries(st.map((s) => [s.Sid, s]));
    expect(Object.keys(bySid).sort()).toEqual(
      ['ContextBucketMetadata', 'EcrLogin', 'PushFactoryRepo', 'ReadContexts', 'WriteBuildLogs'],
    );
    expect(st.every((s) => s.Effect === 'Allow')).toBe(true);
    expect(st.filter((s) => s.Resource === '*').map((s) => actionsOf(s))).toEqual([['ecr:GetAuthorizationToken']]);
    expect(actionsOf(bySid.PushFactoryRepo).sort()).toEqual([
      'ecr:BatchCheckLayerAvailability', 'ecr:BatchGetImage', 'ecr:CompleteLayerUpload', 'ecr:DescribeImages',
      'ecr:GetDownloadUrlForLayer', 'ecr:InitiateLayerUpload', 'ecr:PutImage', 'ecr:UploadLayerPart',
    ]);
    expect(st.flatMap(actionsOf).filter((a) => a.includes('*'))).toEqual([]);
  });

  // -- Buildspec + build graph -------------------------------------------
  test('the buildspec contract constants equal the mirrored test list', () => {
    expect([...CONTRACT_ENV_NAMES]).toEqual(CONTRACT.envNames);
    expect(EXPORTED_DIGEST_VAR).toBe(CONTRACT.exportedDigestVar);
    expect(STAGING_TAG_PREFIX).toBe(CONTRACT.stagingTagPrefix);
    expect([...PLATFORMS]).toEqual(CONTRACT.platforms);
  });

  test('the project runs the CDK-owned buildspec; graph = amd64 ∥ arm64 → merge, fast-fail', () => {
    const [[, project]] = resourcesOfType('AWS::CodeBuild::Project');
    const spec = JSON.parse(project.Properties.Source.BuildSpec);
    expect(spec).toEqual(imageFactoryBuildSpec({
      x86Image: 'aws/codebuild/amazonlinux-x86_64-standard:6.0',
      armImage: 'aws/codebuild/amazonlinux-aarch64-standard:4.0',
      buildComputeType: 'BUILD_GENERAL1_MEDIUM',
      mergeComputeType: 'BUILD_GENERAL1_SMALL',
    }));

    expect(spec.batch['fast-fail']).toBe(true);
    const graph = spec.batch['build-graph'] as Array<Record<string, any>>;
    expect(graph.map((g) => g.identifier)).toEqual(['amd64', 'arm64', 'merge']);
    const [amd64, arm64, merge] = graph;
    expect(amd64.env).toMatchObject({ type: 'LINUX_CONTAINER', variables: { TASK: 'build', PLATFORM: 'linux/amd64' } });
    expect(arm64.env).toMatchObject({ type: 'ARM_CONTAINER', variables: { TASK: 'build', PLATFORM: 'linux/arm64' } });
    expect(amd64['depend-on']).toBeUndefined();
    expect(arm64['depend-on']).toBeUndefined();
    expect([...merge['depend-on']].sort()).toEqual(['amd64', 'arm64']);
    expect(merge.env).toMatchObject({ type: 'LINUX_CONTAINER', variables: { TASK: 'merge' } });
    // The per-arch PLATFORM values are exactly the contract pair.
    expect([amd64.env.variables.PLATFORM, arm64.env.variables.PLATFORM]).toEqual(CONTRACT.platforms);
    // Every task stays inside the batch's computeTypesAllowed restriction.
    for (const g of graph) expect(['BUILD_GENERAL1_SMALL', 'BUILD_GENERAL1_MEDIUM']).toContain(g.env['compute-type']);

    expect(spec.env).toEqual({ shell: 'bash', 'exported-variables': [CONTRACT.exportedDigestVar] });
    const script = JSON.stringify(spec.phases);
    for (const name of CONTRACT.envNames) expect(script).toContain(`$${name}`);
    expect(script).toContain(`${CONTRACT.exportedDigestVar}=`);
    expect(script).toContain(`:${CONTRACT.stagingTagPrefix}$BUILD_ID-$ARCH`);
    expect(script).toContain('--provenance=false');
    // No ARCHS knob: both platforms always build.
    expect(JSON.stringify(spec)).not.toContain('ARCHS');
  });

  test('the rendered buildspec version is the NUMBER 0.2, not the string "0.2"', () => {
    // CodeBuild's batch parser rejects a string version (YAML_FILE_ERROR:
    // cannot unmarshal !!str `0.2` into float64) -> every batch fails in
    // DOWNLOAD_BATCHSPEC. Assert on the template text, not the TS object.
    const [[, project]] = resourcesOfType('AWS::CodeBuild::Project');
    const raw = project.Properties.Source.BuildSpec as string;
    expect(typeof raw).toBe('string');
    const spec = JSON.parse(raw);
    expect(typeof spec.version).toBe('number');
    expect(spec.version).toBe(0.2);
    expect(raw).toMatch(/"version":\s*0\.2\s*[,}]/);
    expect(raw).not.toMatch(/"version":\s*"/);
  });

  // -- API IRSA role -------------------------------------------------------
  test('API role trust: cluster OIDC provider, sub = llmsafespaces-api SA, aud = sts', () => {
    const role = factoryJson.Resources[roleIdByPrefix('ImageFactoryApiRole')];
    const [stmt] = role.Properties.AssumeRolePolicyDocument.Statement;
    expect(role.Properties.AssumeRolePolicyDocument.Statement).toHaveLength(1);
    expect(stmt.Action).toBe('sts:AssumeRoleWithWebIdentity');
    // The EKS cluster's own OIDC provider, imported from the Cluster stack.
    expect(JSON.stringify(stmt.Principal.Federated)).toMatch(/LlmSafeSpaces-Cluster:.*ClusterOpenIdConnectProvider/);
    const cfnJsonId = stmt.Condition.StringEquals['Fn::GetAtt'][0];
    const parts = factoryJson.Resources[cfnJsonId].Properties.Value['Fn::Join'][1] as unknown[];
    const literal = parts.map((p) => (typeof p === 'string' ? p : '<ISSUER>')).join('');
    expect(JSON.parse(literal)).toEqual({
      '<ISSUER>:sub': 'system:serviceaccount:llmsafespaces:llmsafespaces-api',
      '<ISSUER>:aud': 'sts.amazonaws.com',
    });
  });

  test('API role policy: §5.10 Allows on exact resources, the Deny statements, no "*" actions', () => {
    const st = statementsOfRole('ImageFactoryApiRole');
    const bySid = Object.fromEntries(st.map((s) => [s.Sid, s]));

    // No wildcard actions anywhere (no ecr:*, codebuild:*, *).
    expect(st.flatMap(actionsOf).filter((a) => a.includes('*'))).toEqual([]);

    const allows = st.filter((s) => s.Effect === 'Allow').flatMap(actionsOf).sort();
    expect(allows).toEqual([
      'codebuild:BatchGetBuildBatches', 'codebuild:BatchGetBuilds', 'codebuild:BatchGetProjects',
      'codebuild:StartBuildBatch', 'codebuild:StopBuildBatch',
      'ecr:BatchGetImage', 'ecr:DescribeImages',
      'logs:GetLogEvents',
      's3:PutObject',
      'sts:GetCallerIdentity',
    ]);
    // Only the harmless identity probe is an Allow on '*'.
    expect(st.filter((s) => s.Effect === 'Allow' && s.Resource === '*').map((s) => s.Sid)).toEqual(['ProbeIdentity']);
    // No push, no repo creation, no PassRole, no plain StartBuild allow.
    for (const forbidden of ['ecr:PutImage', 'ecr:CreateRepository', 'ecr:InitiateLayerUpload', 'iam:PassRole', 'codebuild:StartBuild']) {
      expect(allows).not.toContain(forbidden);
    }
    expect(bySid.StartStopReadFactoryProject.Resource).toEqual({ 'Fn::GetAtt': [expect.stringMatching(/^Project/), 'Arn'] });

    // One Null:false Deny per override key, on StartBuild + StartBuildBatch.
    const nullDenies = st.filter((s) => s.Effect === 'Deny' && s.Condition?.Null);
    const nullKeys = nullDenies.flatMap((s) => Object.keys(s.Condition!.Null));
    expect(nullKeys.sort()).toEqual([
      'codebuild:buildBatchConfig',
      'codebuild:environment.computeType',
      'codebuild:environment.image',
      'codebuild:environment.privilegedMode',
      'codebuild:environment.type',
      'codebuild:serviceRole',
      'codebuild:source.buildspec',
    ]);
    for (const s of nullDenies) {
      expect(Object.values(s.Condition!.Null)).toEqual(['false']);
      expect(actionsOf(s).sort()).toEqual(['codebuild:StartBuild', 'codebuild:StartBuildBatch']);
      expect(s.Resource).toBe('*');
    }

    // Source confined to <bucket>/contexts/* (bucket/key and ARN spellings).
    expect(bySid.OnlyFactoryContexts).toMatchObject({ Effect: 'Deny', Action: 'codebuild:StartBuildBatch', Resource: '*' });
    const locs = bySid.OnlyFactoryContexts.Condition!.StringNotLike['codebuild:source.location'] as unknown[];
    expect(locs).toHaveLength(2);
    for (const l of locs) expect(JSON.stringify(l)).toMatch(/ContextBucket.*\/contexts\/\*/);

    // Env names confined to the contract list.
    expect(bySid.OnlyContractEnvNames).toMatchObject({
      Effect: 'Deny',
      Action: 'codebuild:StartBuildBatch',
      Resource: '*',
      Condition: { 'ForAnyValue:StringNotEquals': { 'codebuild:environment.environmentVariables.name': CONTRACT.envNames } },
    });

    expect(JSON.stringify(bySid.WriteContexts.Resource)).toMatch(/ContextBucket.*\/contexts\/\*/);
    expect(bySid.ReadFactoryRepo.Resource).toEqual({ 'Fn::GetAtt': [expect.stringMatching(/^Repository/), 'Arn'] });
    expect(JSON.stringify(bySid.ReadFailureLogs.Resource)).toContain(':log-group:/llmsafespaces/imagefactory:log-stream:*');
  });

  // -- Zero GitHub dependency ------------------------------------------------
  test('no GitHub OIDC provider and no token.actions.githubusercontent.com anywhere in the synth', () => {
    for (const [file, tpl] of Object.entries(all)) {
      const text = JSON.stringify(tpl);
      expect({ file, hit: text.includes('token.actions.githubusercontent.com') }).toEqual({ file, hit: false });
    }
    // The factory stack defines no OIDC provider of any kind (it trusts the
    // EKS cluster's existing one by import) and mentions GitHub nowhere.
    for (const type of ['AWS::IAM::OIDCProvider', 'Custom::AWSCDKOpenIdConnectProvider']) {
      expect(resourcesOfType(type)).toHaveLength(0);
    }
    expect(JSON.stringify(factoryJson)).not.toMatch(/github/i);
    // Every OIDC provider in the whole stage is the EKS cluster's.
    for (const tpl of Object.values(all) as Array<Record<string, any>>) {
      for (const r of Object.values((tpl.Resources ?? {}) as Record<string, any>)) {
        if (r.Type === 'AWS::IAM::OIDCProvider' || r.Type === 'Custom::AWSCDKOpenIdConnectProvider') {
          expect(JSON.stringify(r.Properties)).not.toMatch(/github/i);
        }
      }
    }
  });
});

// Guard: EVERY CodeBuild project any stack synthesizes (all tiers, every
// optional feature on) must carry a numeric buildspec `version`. A string
// '0.2' passes single builds but fails every StartBuildBatch in
// DOWNLOAD_BATCHSPEC (operator acceptance Phase 1, 2026-12-27).
describe('every synthesized CodeBuild buildspec has a numeric version', () => {
  const FEATURE_CONTEXT: Record<string, unknown> = {
    'llmsafespaces:imageFactoryEnabled': true,
    'llmsafespaces:imageFactoryBaseMirrorEnabled': true,
    'llmsafespaces:imageFactoryBaseMirrorTestProject': true,
  };

  /** Inline buildspecs of every AWS::CodeBuild::Project, keyed `<template>/<logicalId>`. */
  function buildSpecsOf(all: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [file, tpl] of Object.entries(all)) {
      const res = ((tpl as any).Resources ?? {}) as Record<string, any>;
      for (const [id, r] of Object.entries(res)) {
        if (r.Type === 'AWS::CodeBuild::Project') out[`${file}/${id}`] = r.Properties?.Source?.BuildSpec;
      }
    }
    return out;
  }

  test.each(['mvp', 'prod'])('%s tier, all features on', (tier) => {
    const specs = buildSpecsOf(synthStageTemplates({ 'llmsafespaces:tier': tier, ...FEATURE_CONTEXT }));
    // factory + base mirror + mirror-test projects
    expect(Object.keys(specs).length).toBeGreaterThanOrEqual(3);
    for (const [where, raw] of Object.entries(specs)) {
      // Inline JSON (BuildSpec.fromObject). A token-joined or YAML spec
      // would land here as a non-string / unparsable value: fail loudly so
      // the guard is extended rather than silently skipped.
      if (typeof raw !== 'string') throw new Error(`${where}: buildspec is not an inline string; extend this guard`);
      let spec: any;
      try { spec = JSON.parse(raw); } catch { throw new Error(`${where}: buildspec is not JSON; extend this guard`); }
      expect({ where, type: typeof spec.version, version: spec.version })
        .toEqual({ where, type: 'number', version: 0.2 });
    }
  });

});
