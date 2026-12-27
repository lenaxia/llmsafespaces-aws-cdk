import * as cdk from 'aws-cdk-lib';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Template, Match } from 'aws-cdk-lib/assertions';

// Captured at module load, before any test in this file runs (Jest loads the
// whole file, including this top-level statement, before executing any
// test() body) -- the "before" side of the hygiene regression test at the
// bottom of this file. See that test for why.
const TMPDIR_ENTRIES_BEFORE_SUITE = fs.readdirSync(os.tmpdir());

import { NetworkStack } from '../lib/network-stack';
import { ClusterStack } from '../lib/cluster-stack';
import { DataStack } from '../lib/data-stack';
import { PlatformStack } from '../lib/platform-stack';
import { MonitoringStack } from '../lib/monitoring-stack';
import { haPostureFor } from '../lib/config';

// Tests synth real CloudFormation templates, which CDK writes to a cdk.out
// directory. Left at its default, cdk.App() allocates a fresh directory
// under the OS tmp dir (/tmp/cdk.outXXXXXX, ~60MB each) per call and never
// removes it -- hundreds of Jest-driven synths accumulate gigabytes on a
// shared host. Point every test App at one repo-local directory (already
// gitignored, see .gitignore) and remove it once after the whole suite.
const TEST_OUTDIR = path.join(__dirname, '..', 'cdk.out.test');

// The exact BEDROCK_INVOKE_MODEL_IDS ConfigMap value (comma-separated):
// every us.* profile, then every global.* profile.
const EXPECTED_BEDROCK_INVOKE_MODEL_IDS = [
  'us.anthropic.claude-sonnet-5-5',
  'us.anthropic.claude-sonnet-5-6',
  'us.anthropic.claude-opus-5-5',
  'us.anthropic.claude-haiku-5-5',
  'us.openai.gpt-6.2-sol',
  'us.openai.gpt-6.3-astra',
  'global.anthropic.claude-sonnet-5-5',
  'global.anthropic.claude-sonnet-5-6',
  'global.anthropic.claude-opus-5-5',
  'global.anthropic.claude-haiku-5-5',
  'global.anthropic.claude-fable-5-2',
  'global.openai.gpt-6.2-sol',
  'global.openai.gpt-6.3-astra',
].join(',');

function makeApp(tier: 'mvp' | 'prod') {
  const app = new cdk.App({ outdir: TEST_OUTDIR });
  const env = { account: '123456789012', region: 'us-west-2' };
  const ha = haPostureFor(tier);
  const tags = { project: 'llmsafespaces', tier };

  const network = new NetworkStack(app, `${tier}-Network`, { env, tags, ha });
  const cluster = new ClusterStack(app, `${tier}-Cluster`, {
    env, tags, vpc: network.vpc, ha,
    adminRoleArn: 'arn:aws:iam::123456789012:role/Admin',
    nodeInstanceTypes: ['m6a.large', 't3a.large'],
    nodeSpot: tier === 'mvp',
    x86NodeEnabled: true,
    armNodeEnabled: false,
    armNodeInstanceTypes: ['r7g.large'],
    displayRegion: 'us-west-2',
    awsProfile: 'test',
    opsRepoUrl: 'https://github.com/example/ops.git',
    opsRepoBranch: 'main',
  });
  const data = new DataStack(app, `${tier}-Data`, {
    env, tags, vpc: network.vpc,
    clusterSecurityGroup: cluster.clusterSecurityGroup,
    ha, valkeyTls: false,
  });
  const platform = new PlatformStack(app, `${tier}-Platform`, {
    env, tags,
    cluster: cluster.cluster,
    postgresSecret: data.postgresSecret,
    valkeyAuthSecret: data.valkeyAuthSecret,
    postgresEndpoint: data.postgres.dbInstanceEndpointAddress,
    valkeyEndpoint: data.valkey.attrPrimaryEndPointAddress,
    hostname: 'safespaces.example.com',
    externalSecretsRoleArn: cluster.externalSecretsRole.roleArn,
    bedrockInvokeRoleArn: cluster.bedrockInvokeRole.roleArn,
    bedrockInvokeModelIds: cluster.bedrockInvokeModelIds,
    kubernetesApiHost: 'ABC123.gr7.us-west-2.eks.amazonaws.com',
  });

  const monitoring = new MonitoringStack(app, `${tier}-Monitoring`, {
    env, tags,
    postgres: data.postgres,
    valkey: data.valkey,
    clusterName: 'test',
    monthlyBudgetUsd: 300,
    budgetEmail: 'test@example.com',
  });

  return { network, cluster, data, platform, monitoring };
}

describe('NetworkStack', () => {
  test('MVP tier has 1 NAT gateway', () => {
    const { network } = makeApp('mvp');
    const t = Template.fromStack(network);
    t.resourceCountIs('AWS::EC2::NatGateway', 1);
  });

  test('Prod tier has 2 NAT gateways', () => {
    const { network } = makeApp('prod');
    const t = Template.fromStack(network);
    t.resourceCountIs('AWS::EC2::NatGateway', 2);
  });

  test('Subnets are tagged for ALB discovery', () => {
    const { network } = makeApp('mvp');
    const t = Template.fromStack(network);
    t.hasResourceProperties('AWS::EC2::Subnet', {
      Tags: Match.arrayWith([
        { Key: 'kubernetes.io/role/elb', Value: '1' },
      ]),
    } as object);
  });
});

describe('DataStack', () => {
  // 2026-12-19: Postgres is imported by reference
  // (`fromDatabaseInstanceAttributes`), not CDK-managed -- see
  // lib/data-stack.ts for why. These tests now assert the inverse of what
  // they used to: CDK must NEVER synthesize an AWS::RDS::DBInstance for
  // this stack, because that would mean a future `cdk deploy` could
  // attempt to create, modify, or (worse) replace/delete the live,
  // manually-created `llmsafespaces-data-postgres-manual` instance.
  test('does not manage any RDS DB instance (Postgres is imported, not CDK-owned)', () => {
    const { data } = makeApp('mvp');
    const t = Template.fromStack(data);
    t.resourceCountIs('AWS::RDS::DBInstance', 0);
  });

  test('Postgres attributes point at the live manual instance', () => {
    const { data } = makeApp('mvp');
    expect(data.postgres.instanceIdentifier).toBe('llmsafespaces-data-postgres-manual');
    expect(data.postgres.dbInstanceEndpointAddress).toBe(
      'llmsafespaces-data-postgres-manual.cpeq4aegqba3.us-west-2.rds.amazonaws.com',
    );
    expect(data.postgres.dbInstanceEndpointPort).toBe('5432');
  });

  test('MVP tier: Valkey single node, no failover', () => {
    const { data } = makeApp('mvp');
    const t = Template.fromStack(data);
    t.hasResourceProperties('AWS::ElastiCache::ReplicationGroup', {
      NumCacheClusters: 1,
      AutomaticFailoverEnabled: false,
    } as object);
  });

  test('Prod tier: Valkey 2 nodes with auto-failover', () => {
    const { data } = makeApp('prod');
    const t = Template.fromStack(data);
    t.hasResourceProperties('AWS::ElastiCache::ReplicationGroup', {
      NumCacheClusters: 2,
      AutomaticFailoverEnabled: true,
    } as object);
  });

  test('Valkey TLS off: no AUTH token Secret created, and no Secret of any kind (Postgres secret is imported by ARN)', () => {
    const { data } = makeApp('mvp');
    const t = Template.fromStack(data);
    t.resourceCountIs('AWS::SecretsManager::Secret', 0);
  });

  test('Postgres secret ARN resolves to the live RDS-managed secret', () => {
    const { data } = makeApp('mvp');
    expect(data.postgresSecret.secretArn).toBe(
      'arn:aws:secretsmanager:us-west-2:572169125554:secret:rds!db-7203cbea-d47e-4dd4-bde1-a5dad938555e-LNdeYB',
    );
  });

  // Regression: rds.DatabaseInstance.secret returns the
  // SecretTargetAttachment, NOT the underlying SM Secret. The actual
  // CfnSecret lives at <db>/Secret/Resource. Tagging via the L2
  // ISecret ref's defaultChild gets the attachment, not the secret;
  // tagAppSecret() walks up via .node.scope to find the real Secret.
  // Without this, external-secrets-operator's IRSA policy denies
  // GetSecretValue on the RDS Secret because the tag condition
  // (llmsafespaces:role=app-secret) never matches. Exercised here via
  // the Valkey AUTH token Secret (a plain secretsmanager.Secret, whose
  // defaultChild already is the CfnSecret -- the simpler branch of
  // tagAppSecret) since Postgres's secret is RDS-native and imported by
  // ARN, so CDK never creates or tags it.
  test('Valkey AUTH token Secret is tagged for IRSA access when TLS is on', () => {
    const app = new cdk.App({ outdir: TEST_OUTDIR });
    const env = { account: '123456789012', region: 'us-west-2' };
    const ha = haPostureFor('mvp');
    const network = new NetworkStack(app, 'tls-Network', { env, tags: {}, ha });
    const cluster = new ClusterStack(app, 'tls-Cluster', {
      env, tags: {}, vpc: network.vpc, ha,
      adminRoleArn: 'arn:aws:iam::123456789012:role/Admin',
      nodeInstanceTypes: ['m6a.large'],
      nodeSpot: true,
      x86NodeEnabled: true,
      armNodeEnabled: false,
      armNodeInstanceTypes: ['r7g.large'],
      displayRegion: 'us-west-2',
      awsProfile: 'test',
      opsRepoUrl: 'https://github.com/example/ops.git',
      opsRepoBranch: 'main',
    });
    const data = new DataStack(app, 'tls-Data', {
      env, tags: {}, vpc: network.vpc,
      clusterSecurityGroup: cluster.clusterSecurityGroup,
      ha, valkeyTls: true,
    });
    const t = Template.fromStack(data);
    t.hasResourceProperties('AWS::SecretsManager::Secret', {
      Tags: Match.arrayWith([
        { Key: 'llmsafespaces:role', Value: 'app-secret' },
      ]),
    } as object);
  });
});

describe('ClusterStack', () => {
  test('Node group uses spot capacity at mvp tier', () => {
    const { cluster } = makeApp('mvp');
    const t = Template.fromStack(cluster);
    t.hasResourceProperties('AWS::EKS::Nodegroup', {
      CapacityType: 'SPOT',
    } as object);
  });

  test('Node group uses on-demand at prod tier', () => {
    const { cluster } = makeApp('prod');
    const t = Template.fromStack(cluster);
    t.hasResourceProperties('AWS::EKS::Nodegroup', {
      CapacityType: 'ON_DEMAND',
    } as object);
  });

  test('Node group uses AL2023 AMD64', () => {
    const { cluster } = makeApp('mvp');
    const t = Template.fromStack(cluster);
    t.hasResourceProperties('AWS::EKS::Nodegroup', {
      AmiType: 'AL2023_x86_64_STANDARD',
    } as object);
  });

  test('Admin access entry uses the configured role ARN', () => {
    const { cluster } = makeApp('mvp');
    const t = Template.fromStack(cluster);
    t.hasResourceProperties('AWS::EKS::AccessEntry', {
      PrincipalArn: 'arn:aws:iam::123456789012:role/Admin',
    } as object);
  });

  test('ExternalSecrets IRSA role has the right SA trust', () => {
    const { cluster } = makeApp('mvp');
    const t = Template.fromStack(cluster);
    t.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'sts:AssumeRoleWithWebIdentity',
            Condition: Match.anyValue(),
          }),
        ]),
      },
    } as object);
  });

  test('BedrockInvokeRole trust policy uses StringLike + StringEquals siblings (wildcard workspace SA scope)', () => {
    const { cluster } = makeApp('mvp');
    const t = Template.fromStack(cluster);
    t.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'sts:AssumeRoleWithWebIdentity',
            Condition: Match.objectLike({
              StringLike: Match.anyValue(),
              StringEquals: Match.anyValue(),
            }),
          }),
        ]),
      },
    } as object);
    // The CfnJson custom resources resolving the :sub/:aud conditions
    // exist (their Fn::Join-token Value can't be pattern-matched as a
    // plain JSON string by assertions, so presence + a count is the
    // practical check here; the exact resolved value is confirmed by
    // the `cdk synth` template inspection below instead). 5 pre-existing
    // (incl. externalSecretsRole + BedrockInvokeRole's 2) + 1 for
    // TunnelsSidecarRole's single StringEquals condition (no separate
    // :aud CfnJson -- its trust combines :sub/:aud into one condition).
    t.resourceCountIs('Custom::AWSCDKCfnJson', 6);
  });

  test('BedrockInvokeRole trust condition literally synthesizes to the wildcard workspace-SA sub claim', () => {
    // Belt-and-suspenders on the above: read the real synthesized
    // template's CfnJson resources directly and decode the Fn::Join
    // token to the literal strings that go into the CFN parts list,
    // the same technique the design doc's §7.1 synth verification used.
    const { cluster } = makeApp('mvp');
    const t = Template.fromStack(cluster);
    const template = t.toJSON();
    const resources = template.Resources as Record<string, { Type: string; Properties?: { Value?: { 'Fn::Join'?: [string, unknown[]] } } }>;
    const cfnJsonValues = Object.values(resources)
      .filter((r) => r.Type === 'Custom::AWSCDKCfnJson')
      .map((r) => r.Properties?.Value?.['Fn::Join']?.[1] ?? [])
      .map((parts) => (parts as unknown[]).filter((p) => typeof p === 'string').join(''));
    const subClaimJson = cfnJsonValues.find((v) => v.includes('workspace-*'));
    expect(subClaimJson).toBeDefined();
    expect(subClaimJson).toContain('system:serviceaccount:llmsafespaces:workspace-*');
    // Exercise cluster so it isn't flagged unused if the role-count
    // assertion above is ever trimmed.
    expect(cluster.bedrockInvokeRole.roleArn).toBeDefined();
  });

  test('BedrockInvokeRole policy scopes to InvokeModel/InvokeModelWithResponseStream on inference-profile ARNs only', () => {
    const { cluster } = makeApp('mvp');
    const t = Template.fromStack(cluster);
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'InvokeAllowlistedModelsViaInferenceProfile',
            Effect: 'Allow',
            Action: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
            Resource: Match.arrayWith([
              Match.stringLikeRegexp('inference-profile/us\\.anthropic\\.'),
            ]),
          }),
        ]),
      },
    } as object);
  });

  // Per explicit user instruction 2026-12-23: enable the "global."
  // cross-region inference profiles too, not just "us.". Real-queried
  // destination shape (see BEDROCK_INVOKE_GLOBAL_FOUNDATION_MODEL_ARNS's
  // comment in lib/cluster-stack.ts): each global.* profile fans out
  // to exactly a region-less foundation-model ARN and the local
  // us-west-2 one -- genuinely different from the "us." profile's
  // 3-enumerated-region fan-out, so this is its own assertion, not a
  // copy of the test above with "global" substituted for "us".
  test('BedrockInvokeRole policy also grants InvokeModel on global.* inference-profile ARNs and their real foundation-model fan-out', () => {
    const { cluster } = makeApp('mvp');
    const t = Template.fromStack(cluster);
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'InvokeAllowlistedModelsViaInferenceProfile',
            Effect: 'Allow',
            Resource: Match.arrayWith([
              Match.stringLikeRegexp('inference-profile/global\\.anthropic\\.claude-opus-5-5$'),
            ]),
          }),
        ]),
      },
    } as object);
    // Checked as two independent single-element arrayWith assertions
    // rather than one two-element arrayWith: Match.arrayWith consumes
    // its patterns against the array in order, and the region-less
    // "::" ARN and the "us-west-2::" ARN do not appear adjacent (the
    // latter already exists from the "us." profile's own 3-region
    // grant; the "global." fan-out only adds the region-less form
    // here), so a single two-pattern arrayWith can fail on ordering
    // alone even when both strings are genuinely present.
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'InvokeAllowlistedModelsViaUnderlyingFoundationModel',
            Effect: 'Allow',
            Resource: Match.arrayWith(['arn:aws:bedrock:::foundation-model/anthropic.claude-opus-5-5']),
          }),
        ]),
      },
    } as object);
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'InvokeAllowlistedModelsViaUnderlyingFoundationModel',
            Effect: 'Allow',
            Resource: Match.arrayWith(['arn:aws:bedrock:us-west-2::foundation-model/anthropic.claude-opus-5-5']),
          }),
        ]),
      },
    } as object);
    expect(cluster.bedrockInvokeModelIds).toEqual(
      expect.arrayContaining(['global.anthropic.claude-opus-5-5', 'us.anthropic.claude-opus-5-5']),
    );
  });

  // 2026-12-27 additions: Claude Fable 5.2 (global only, per owner
  // request), OpenAI GPT-6.2 Sol and GPT-6.3 Astra (us. + global.; their
  // model cards say in-Region invocation is NOT supported on
  // bedrock-runtime). Pinned exactly, read straight from the synthesized
  // policy rather than via Match.arrayWith (order-insensitive and exact).
  function bedrockStatementResources(sid: string): string[] {
    const { cluster } = makeApp('mvp');
    const resources = Template.fromStack(cluster).toJSON().Resources as Record<string, {
      Type: string; Properties?: { PolicyDocument?: { Statement?: { Sid?: string; Action?: unknown; Resource?: string | string[] }[] } };
    }>;
    const stmts = Object.values(resources)
      .filter((r) => r.Type === 'AWS::IAM::Policy')
      .flatMap((r) => r.Properties?.PolicyDocument?.Statement ?? [])
      .filter((st) => st.Sid === sid);
    expect(stmts).toHaveLength(1);
    expect(stmts[0].Action).toEqual(['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream']);
    const r = stmts[0].Resource;
    return Array.isArray(r) ? r : [r as string];
  }

  test('BedrockInvokeRole grants exactly the expected inference-profile ARNs (incl. Fable 5.2, GPT-6.2 Sol, GPT-6.3 Astra)', () => {
    const p = (id: string) => `arn:aws:bedrock:us-west-2:123456789012:inference-profile/${id}`;
    const got = bedrockStatementResources('InvokeAllowlistedModelsViaInferenceProfile');
    expect([...got].sort()).toEqual([
      'us.anthropic.claude-sonnet-5-5',
      'us.anthropic.claude-sonnet-5-6',
      'us.anthropic.claude-opus-5-5',
      'us.anthropic.claude-haiku-5-5',
      'us.openai.gpt-6.2-sol',
      'us.openai.gpt-6.3-astra',
      'global.anthropic.claude-sonnet-5-5',
      'global.anthropic.claude-sonnet-5-6',
      'global.anthropic.claude-opus-5-5',
      'global.anthropic.claude-haiku-5-5',
      'global.anthropic.claude-fable-5-2',
      'global.openai.gpt-6.2-sol',
      'global.openai.gpt-6.3-astra',
    ].map(p).sort());
    // Fable is global-only: no us.* profile was requested.
    expect(got).not.toContain(p('us.anthropic.claude-fable-5-2'));
  });

  test('BedrockInvokeRole grants the new models\' fan-out foundation-model ARNs, and only those', () => {
    const got = bedrockStatementResources('InvokeAllowlistedModelsViaUnderlyingFoundationModel');
    const fm = (region: string, id: string) => `arn:aws:bedrock:${region}::foundation-model/${id}`;
    const forModel = (id: string) => got.filter((a) => a.endsWith(`::foundation-model/${id}`)).sort();
    // global.* only: region-less + us-west-2 (the global.* fan-out shape).
    expect(forModel('anthropic.claude-fable-5-2')).toEqual([
      fm('', 'anthropic.claude-fable-5-2'),
      fm('us-west-2', 'anthropic.claude-fable-5-2'),
    ].sort());
    // us.* (us-east-1/us-east-2/us-west-2) + global.* (region-less + us-west-2), deduped.
    for (const id of ['openai.gpt-6.2-sol', 'openai.gpt-6.3-astra']) {
      expect(forModel(id)).toEqual([
        fm('', id), fm('us-east-1', id), fm('us-east-2', id), fm('us-west-2', id),
      ].sort());
    }
    // 7 models: 6 with us.+global. (4 ARNs each) + Fable global-only (2).
    expect(got).toHaveLength(6 * 4 + 2);
    expect(new Set(got).size).toBe(got.length);
  });

  test('bedrockInvokeModelIds is exactly the per-model profile IDs, never a bare/in-Region foundation ID', () => {
    const { cluster } = makeApp('mvp');
    expect(cluster.bedrockInvokeModelIds.join(',')).toBe(EXPECTED_BEDROCK_INVOKE_MODEL_IDS);
    for (const id of cluster.bedrockInvokeModelIds) {
      expect(id).toMatch(/^(us|global)\./);
    }
    expect(cluster.bedrockInvokeModelIds).not.toContain('openai.gpt-6.2-sol');
    expect(cluster.bedrockInvokeModelIds).not.toContain('openai.gpt-6.3-astra');
    expect(cluster.bedrockInvokeModelIds).not.toContain('us.anthropic.claude-fable-5-2');
  });

  test('BedrockInvokeRole is exposed and emits a CfnOutput for its ARN', () => {
    const { cluster } = makeApp('mvp');
    expect(cluster.bedrockInvokeRole.roleArn).toBeDefined();
    const t = Template.fromStack(cluster);
    t.hasOutput('BedrockInvokeRoleArn', {});
  });
});

describe('PlatformStack', () => {
  test('Generates 4 app-level secrets in Secrets Manager', () => {
    const { platform } = makeApp('mvp');
    const t = Template.fromStack(platform);
    t.resourceCountIs('AWS::SecretsManager::Secret', 4);
  });

  test('cluster-config ConfigMap carries BEDROCK_INVOKE_ROLE_ARN alongside EXTERNAL_SECRETS_ROLE_ARN', () => {
    const { platform, cluster } = makeApp('mvp');
    const t = Template.fromStack(platform);
    const template = t.toJSON();
    const resources = template.Resources as Record<string, { Type: string; Properties?: { Manifest?: { 'Fn::Join'?: [string, unknown[]] } } }>;
    const manifestJoins = Object.values(resources)
      .filter((r) => r.Type === 'Custom::AWSCDK-EKS-KubernetesResource')
      .map((r) => r.Properties?.Manifest?.['Fn::Join']?.[1] ?? [])
      .map((parts) => (parts as unknown[]).filter((p) => typeof p === 'string').join(''));
    const clusterConfigManifest = manifestJoins.find((m) => m.includes('"name":"cluster-config"'));
    expect(clusterConfigManifest).toBeDefined();
    expect(clusterConfigManifest).toContain('EXTERNAL_SECRETS_ROLE_ARN');
    expect(clusterConfigManifest).toContain('BEDROCK_INVOKE_ROLE_ARN');
    expect(cluster.bedrockInvokeRole.roleArn).toBeDefined();
  });

  // Regression test for the real 2026-12-23 live incident: a
  // JSON.stringify'd array value substituted via Flux's postBuild
  // substituteFrom into the HelmRelease's quoted
  // `invokeModelIds: "${BEDROCK_INVOKE_MODEL_IDS}"` scalar got
  // re-parsed by YAML as a flow sequence instead of a string, and
  // Helm's `| quote` template function rendered that sequence with
  // Go's default %v formatting -- a string resolveBedrockInvokeModelIDs
  // (api/internal/app/secrets_adapters.go, the LLMSafeSpaces repo)
  // correctly rejected and fell back from. Comma-separated has no
  // YAML-significant characters ("[", "]", '"') for the substitution
  // to reinterpret.
  test('cluster-config ConfigMap carries BEDROCK_INVOKE_MODEL_IDS as a comma-separated string, not a JSON array', () => {
    const { platform, cluster } = makeApp('mvp');
    const t = Template.fromStack(platform);
    const template = t.toJSON();
    const resources = template.Resources as Record<string, { Type: string; Properties?: { Manifest?: { 'Fn::Join'?: [string, unknown[]] } } }>;
    const manifestJoins = Object.values(resources)
      .filter((r) => r.Type === 'Custom::AWSCDK-EKS-KubernetesResource')
      .map((r) => r.Properties?.Manifest?.['Fn::Join']?.[1] ?? [])
      .map((parts) => (parts as unknown[]).filter((p) => typeof p === 'string').join(''));
    const clusterConfigManifest = manifestJoins.find((m) => m.includes('"name":"cluster-config"'));
    expect(clusterConfigManifest).toBeDefined();
    expect(cluster.bedrockInvokeModelIds.length).toBeGreaterThan(0);
    const expectedCommaJoined = cluster.bedrockInvokeModelIds.join(',');
    // The ConfigMap manifest is itself JSON (CDK's own Kubernetes
    // resource serialization), so the VALUE must appear as a plain
    // comma-joined string with no embedded quote or bracket
    // characters -- never as a JSON-encoded array value like
    // '["us.anthropic...","..."]'.
    expect(clusterConfigManifest).toContain(`"BEDROCK_INVOKE_MODEL_IDS":"${expectedCommaJoined}"`);
    expect(clusterConfigManifest).not.toContain('BEDROCK_INVOKE_MODEL_IDS\\":\\"[');
    // Pinned literally, not just derived from cluster.bedrockInvokeModelIds.
    expect(clusterConfigManifest).toContain(`"BEDROCK_INVOKE_MODEL_IDS":"${EXPECTED_BEDROCK_INVOKE_MODEL_IDS}"`);
  });

  test('ACM cert configured for the hostname', () => {
    const { platform } = makeApp('mvp');
    const t = Template.fromStack(platform);
    t.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: 'safespaces.example.com',
      ValidationMethod: 'DNS',
    } as object);
  });

  test('App secrets tagged for IRSA access', () => {
    const { platform } = makeApp('mvp');
    const t = Template.fromStack(platform);
    t.hasResourceProperties('AWS::SecretsManager::Secret', {
      Tags: Match.arrayWith([
        { Key: 'llmsafespaces:role', Value: 'app-secret' },
      ]),
    } as object);
  });

  test('Imports ACM cert instead of creating one when certificateArn is provided', () => {
    // Build a fresh app with certificateArn context set. We use the raw
    // constructor rather than makeApp() so we can inject the extra prop.
    const app = new cdk.App({ outdir: TEST_OUTDIR });
    const env = { account: '111111111111', region: 'us-west-2' };
    const ha = haPostureFor('mvp');
    const tags = { project: 'llmsafespaces', tier: 'mvp' as const };
    const network = new NetworkStack(app, 'ImportCert-Network', { env, tags, ha });
    const cluster = new ClusterStack(app, 'ImportCert-Cluster', {
      env, tags, vpc: network.vpc, ha,
      adminRoleArn: 'arn:aws:iam::111111111111:role/Admin',
      nodeInstanceTypes: ['t3a.large'],
      nodeSpot: true, displayRegion: 'us-west-2', awsProfile: 'default',
      x86NodeEnabled: true,
      armNodeEnabled: false,
      armNodeInstanceTypes: ['r7g.large'],
      opsRepoUrl: 'https://github.com/example/ops.git', opsRepoBranch: 'main',
    });
    const data = new DataStack(app, 'ImportCert-Data', {
      env, tags, vpc: network.vpc,
      clusterSecurityGroup: cluster.clusterSecurityGroup,
      ha, valkeyTls: false,
    });
    const platform = new PlatformStack(app, 'ImportCert-Platform', {
      env, tags,
      cluster: cluster.cluster,
      postgresSecret: data.postgresSecret,
      valkeyAuthSecret: data.valkeyAuthSecret,
      postgresEndpoint: data.postgres.dbInstanceEndpointAddress,
      valkeyEndpoint: data.valkey.attrPrimaryEndPointAddress,
      hostname: 'safespaces.example.com',
      externalSecretsRoleArn: cluster.externalSecretsRole.roleArn,
      bedrockInvokeRoleArn: cluster.bedrockInvokeRole.roleArn,
      bedrockInvokeModelIds: cluster.bedrockInvokeModelIds,
      kubernetesApiHost: 'ABC123.gr7.us-west-2.eks.amazonaws.com',
      certificateArn: 'arn:aws:acm:us-west-2:111111111111:certificate/deadbeef',
    });
    const t = Template.fromStack(platform);
    // No AWS::CertificateManager::Certificate resource — the cert is
    // imported, not managed.
    t.resourceCountIs('AWS::CertificateManager::Certificate', 0);
    // And CertArn output points at the provided ARN.
    t.hasOutput('CertArn', {
      Value: 'arn:aws:acm:us-west-2:111111111111:certificate/deadbeef',
    });
  });
});

describe('MonitoringStack', () => {
  test('Creates the alerts SNS topic', () => {
    const { monitoring } = makeApp('mvp');
    const t = Template.fromStack(monitoring);
    t.resourceCountIs('AWS::SNS::Topic', 1);
  });

  test('Emits RDS + Valkey alarms', () => {
    const { monitoring } = makeApp('mvp');
    const t = Template.fromStack(monitoring);
    // 4 RDS alarms + 3 Valkey alarms + 1 EKS alarm = 8
    t.resourceCountIs('AWS::CloudWatch::Alarm', 8);
  });

  test('Creates a monthly budget', () => {
    const { monitoring } = makeApp('mvp');
    const t = Template.fromStack(monitoring);
    t.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: {
        BudgetName: 'llmsafespaces-monthly',
        BudgetType: 'COST',
        TimeUnit: 'MONTHLY',
      },
    } as object);
  });

  test('Creates alert-router Lambda', () => {
    const { monitoring } = makeApp('mvp');
    const t = Template.fromStack(monitoring);
    // The alert router + the CDK-injected LogRetention helper = 2.
    t.resourceCountIs('AWS::Lambda::Function', 2);
    t.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'python3.12',
      Handler: 'index.handler',
    } as object);
  });
});

describe('Config validation', () => {
  // Quick smoke tests on resolveConfig — caught a class of bugs where
  // bad context produced no error until cdk deploy time.
  const { resolveConfig } = require('../lib/config');

  test('Rejects non-12-digit account', () => {
    const app = new cdk.App({
      outdir: TEST_OUTDIR,
      context: {
        'llmsafespaces:account': '123',
        'llmsafespaces:hostname': 'x.com',
        'llmsafespaces:adminRoleArn': 'arn:aws:iam::123456789012:role/Admin',
      },
    });
    expect(() => resolveConfig(app)).toThrow(/12 digits/);
  });

  test('Rejects bad role ARN', () => {
    const app = new cdk.App({
      outdir: TEST_OUTDIR,
      context: {
        'llmsafespaces:account': '123456789012',
        'llmsafespaces:hostname': 'x.com',
        'llmsafespaces:adminRoleArn': 'not-an-arn',
      },
    });
    expect(() => resolveConfig(app)).toThrow(/IAM role ARN/);
  });

  test('Rejects bad tier', () => {
    const app = new cdk.App({
      outdir: TEST_OUTDIR,
      context: {
        'llmsafespaces:account': '123456789012',
        'llmsafespaces:hostname': 'x.com',
        'llmsafespaces:adminRoleArn': 'arn:aws:iam::123456789012:role/Admin',
        'llmsafespaces:tier': 'huge',
      },
    });
    expect(() => resolveConfig(app)).toThrow(/'mvp' or 'prod'/);
  });

  test('Requires hostname', () => {
    const app = new cdk.App({
      outdir: TEST_OUTDIR,
      context: {
        'llmsafespaces:account': '123456789012',
        'llmsafespaces:adminRoleArn': 'arn:aws:iam::123456789012:role/Admin',
      },
    });
    expect(() => resolveConfig(app)).toThrow(/hostname/);
  });

  test('Defaults: region, profile, tier, etc.', () => {
    const app = new cdk.App({
      outdir: TEST_OUTDIR,
      context: {
        'llmsafespaces:account': '123456789012',
        'llmsafespaces:hostname': 'x.com',
        'llmsafespaces:adminRoleArn': 'arn:aws:iam::123456789012:role/Admin',
        'llmsafespaces:alertEmail': 'test@example.com',
      },
    });
    const c = resolveConfig(app);
    expect(c.region).toBe('us-west-2');
    expect(c.awsProfile).toBe('default');
    expect(c.tier).toBe('mvp');
    expect(c.nodeSpot).toBe(true);
    expect(c.valkeyTls).toBe(false);
    expect(c.monthlyBudgetUsd).toBe(300);
  });
});

describe('Hygiene: no stray synth output left in the OS tmp dir', () => {
  // Regression test for the /tmp leak this suite caused before TEST_OUTDIR was
  // introduced (reported by the mainline sheriff, thread 80/28): every
  // cdk.App() in this file must synth into TEST_OUTDIR, never into a bare
  // os.tmpdir()/cdk.outXXXXXX. Jest runs tests within one file in
  // declaration order by default, and this is the last test declared, so by
  // the time it runs every other test in this file has already executed --
  // this only catches a REGRESSION in this file (a future test call omitting
  // `outdir`), not what other processes do to os.tmpdir() concurrently, so
  // it tolerates pre-existing entries and only fails on growth.
  test('os.tmpdir() has no new cdk.out* entries after this suite ran', () => {
    const tmpEntriesAfter = fs.readdirSync(os.tmpdir());
    const newCdkOutDirs = tmpEntriesAfter.filter(
      (name) => name.startsWith('cdk.out') && !TMPDIR_ENTRIES_BEFORE_SUITE.includes(name),
    );
    expect(newCdkOutDirs).toEqual([]);
  });
});

afterAll(() => {
  // Remove the shared synth output directory once the whole suite has run,
  // rather than per-test, since several tests in this file synth multiple
  // apps against the same TEST_OUTDIR.
  fs.rmSync(TEST_OUTDIR, { recursive: true, force: true });
});
