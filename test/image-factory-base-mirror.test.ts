import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { execFileSync, spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { resolveConfig } from '../lib/config';
import {
  BASE_CONTEXT_ENV,
  BASE_MIRROR_DEFAULT_TAG_PATTERN,
  BASE_MIRROR_DEFAULT_UPSTREAM,
  BASE_MIRROR_REPOSITORY_NAME,
  BASE_MIRROR_TEST_DENY_HOSTS,
  OPTIONAL_CONTRACT_ENV_NAMES,
  baseMirrorBuildSpec,
  imageFactoryBuildSpec,
} from '../lib/image-factory-buildspec';
import {
  BASE_MIRROR_CLUSTER_CONFIG_KEY,
  BASE_MIRROR_PROJECT_NAME,
  IMAGE_FACTORY_MIRROR_TEST_PROJECT_NAME,
  IMAGE_FACTORY_PROJECT_NAME,
} from '../lib/image-factory-stack';
import { LlmSafeSpacesStage } from '../lib/stage';

// Story S7 (design 01 §5.8, §8): the optional ECR base mirror.

const TEST_OUTDIR = path.join(__dirname, '..', 'cdk.out.image-factory-mirror-test');
afterAll(() => fs.rmSync(TEST_OUTDIR, { recursive: true, force: true }));

const BASE_CONTEXT: Record<string, unknown> = {
  'llmsafespaces:account': '123456789012',
  'llmsafespaces:hostname': 'test.example.com',
  'llmsafespaces:adminRoleArn': 'arn:aws:iam::123456789012:role/Admin',
  'llmsafespaces:alertEmail': 'ci@example.com',
  'llmsafespaces:tier': 'mvp',
  'llmsafespaces:imageFactoryEnabled': true,
};

const SPEC_OPTS = {
  x86Image: 'aws/codebuild/amazonlinux-x86_64-standard:6.0',
  armImage: 'aws/codebuild/amazonlinux-aarch64-standard:4.0',
  buildComputeType: 'BUILD_GENERAL1_MEDIUM' as const,
  mergeComputeType: 'BUILD_GENERAL1_SMALL' as const,
};

// sha256 of JSON.stringify(imageFactoryBuildSpec(SPEC_OPTS)) for the S6
// buildspec as fixed by aws-cdk#33 (numeric `version: 0.2`): S7 must not
// change the factory spec. The previous pin
// d8c7e897b51ac964adda2b9b5d0f1e482c40246d4eba59ecb8df3cf275112d4c was the
// aws-cdk#30 spec (ef4a6b4) with the STRING version '0.2', which CodeBuild's
// batch parser rejects (YAML_FILE_ERROR, every batch CLIENT_ERROR in
// DOWNLOAD_BATCHSPEC; operator acceptance Phase 1, 2026-12-27). Setting
// version back to '0.2' on today's spec reproduces exactly the old hash, so
// the version type is the only change.
const PRE_S7_BUILDSPEC_SHA256 = '958f969d7a2180bb65b9b5d3ef8c1023edff396806be5556b5ec408dc5e3743d';

let dirSeq = 0;
function synth(ctx: Record<string, unknown>): Record<string, any> {
  const app = new cdk.App({ outdir: path.join(TEST_OUTDIR, String(dirSeq++)), context: { ...BASE_CONTEXT, ...ctx } });
  const stage = new LlmSafeSpacesStage(app, 'LlmSafeSpaces', resolveConfig(app));
  const asm = app.synth().getNestedAssembly(stage.artifactId);
  const out: Record<string, any> = {};
  for (const f of fs.readdirSync(asm.directory).filter((n) => n.endsWith('.template.json'))) {
    out[f] = JSON.parse(fs.readFileSync(path.join(asm.directory, f), 'utf8'));
  }
  return out;
}
const pick = (all: Record<string, any>, prefix: string) => {
  const k = Object.keys(all).find((f) => f.startsWith(prefix));
  if (!k) throw new Error(`no ${prefix} template`);
  return all[k];
};
const ofType = (tpl: any, type: string): Array<[string, any]> =>
  Object.entries(tpl.Resources as Record<string, any>).filter(([, r]) => r.Type === type);
const projectNamed = (tpl: any, name: string) => {
  const hit = ofType(tpl, 'AWS::CodeBuild::Project').find(([, r]) => r.Properties.Name === name);
  if (!hit) throw new Error(`no project ${name}`);
  return hit[1];
};
const statementsOf = (tpl: any, rolePrefix: string): any[] => {
  const [id] = ofType(tpl, 'AWS::IAM::Role').find(([i]) => i.startsWith(rolePrefix)) ?? [];
  if (!id) throw new Error(`no role ${rolePrefix}`);
  return ofType(tpl, 'AWS::IAM::Policy')
    .filter(([, p]) => (p.Properties.Roles as any[]).some((r) => r.Ref === id))
    .flatMap(([, p]) => p.Properties.PolicyDocument.Statement);
};
const actions = (s: any): string[] => (Array.isArray(s.Action) ? s.Action : [s.Action]);
const envNamesAllowed = (tpl: any): string[] =>
  statementsOf(tpl, 'ImageFactoryApiRole').find((s) => s.Sid === 'OnlyContractEnvNames')
    .Condition['ForAnyValue:StringNotEquals']['codebuild:environment.environmentVariables.name'];

describe('base mirror off (the default)', () => {
  let tpl: any;
  beforeAll(() => { tpl = pick(synth({}), 'LlmSafeSpacesImageFactory'); });

  test('the factory buildspec is byte-identical to the pre-S7 one', () => {
    const spec = imageFactoryBuildSpec(SPEC_OPTS);
    expect(crypto.createHash('sha256').update(JSON.stringify(spec)).digest('hex')).toBe(PRE_S7_BUILDSPEC_SHA256);
    expect(JSON.parse(projectNamed(tpl, IMAGE_FACTORY_PROJECT_NAME).Properties.Source.BuildSpec)).toEqual(spec);
  });

  test('no mirror resources, and IAM still denies BASE_CONTEXT', () => {
    expect(ofType(tpl, 'AWS::ECR::Repository')).toHaveLength(1);
    expect(ofType(tpl, 'AWS::CodeBuild::Project')).toHaveLength(1);
    expect(ofType(tpl, 'AWS::Events::Rule')).toHaveLength(0);
    expect(envNamesAllowed(tpl)).toEqual(['BUILD_ID', 'IMAGE_REPO', 'IMAGE_TAG']);
    expect(JSON.stringify(tpl)).not.toContain(BASE_MIRROR_REPOSITORY_NAME);
  });

  test('config: the mirror flags default off and require their parents', () => {
    const app = (ctx: Record<string, unknown>) => new cdk.App({ outdir: TEST_OUTDIR, context: { ...BASE_CONTEXT, ...ctx } });
    const c = resolveConfig(app({}));
    expect([c.imageFactoryBaseMirrorEnabled, c.imageFactoryBaseMirrorTestProject]).toEqual([false, false]);
    expect(c.imageFactoryBaseMirrorUpstream).toBe('ghcr.io/lenaxia/llmsafespaces/base');
    expect(c.imageFactoryBaseMirrorTagPattern).toBe(BASE_MIRROR_DEFAULT_TAG_PATTERN);
    expect(() => resolveConfig(app({ 'llmsafespaces:imageFactoryEnabled': false, 'llmsafespaces:imageFactoryBaseMirrorEnabled': true })))
      .toThrow(/requires 'llmsafespaces:imageFactoryEnabled'/);
    expect(() => resolveConfig(app({ 'llmsafespaces:imageFactoryBaseMirrorTestProject': true })))
      .toThrow(/requires 'llmsafespaces:imageFactoryBaseMirrorEnabled'/);
    for (const up of ['ghcr.io/lenaxia/llmsafespaces/base:2026.09.0', 'https://ghcr.io/x', 'library/debian', 'GHCR.io/x']) {
      expect(() => resolveConfig(app({ 'llmsafespaces:imageFactoryBaseMirrorUpstream': up }))).toThrow(/imageFactoryBaseMirrorUpstream/);
    }
    expect(() => resolveConfig(app({ 'llmsafespaces:imageFactoryBaseMirrorTagPattern': '[0-9]+' }))).toThrow(/anchored/);
  });
});

describe('base mirror on', () => {
  let all: Record<string, any>;
  let tpl: any;
  beforeAll(() => {
    all = synth({ 'llmsafespaces:imageFactoryBaseMirrorEnabled': 'true' });
    tpl = pick(all, 'LlmSafeSpacesImageFactory');
  });

  test('ECR llmsafespaces/base: immutable, scan-on-push, AES256, retained, only untagged expire', () => {
    const t = Template.fromJSON(tpl);
    t.resourceCountIs('AWS::ECR::Repository', 2);
    const [[, repo]] = ofType(tpl, 'AWS::ECR::Repository').filter(([, r]) => r.Properties.RepositoryName === BASE_MIRROR_REPOSITORY_NAME);
    expect(repo.Properties).toMatchObject({
      ImageTagMutability: 'IMMUTABLE',
      ImageScanningConfiguration: { ScanOnPush: true },
    });
    // AES_256 is ECR's default, so CDK omits the block (same as llmsafespaces/ws).
    expect(repo.Properties.EncryptionConfiguration?.EncryptionType ?? 'AES256').toBe('AES256');
    expect(repo.DeletionPolicy).toBe('Retain');
    const rules = JSON.parse(repo.Properties.LifecyclePolicy.LifecyclePolicyText).rules;
    expect(rules).toHaveLength(1);
    expect(rules[0].selection).toMatchObject({ tagStatus: 'untagged', countNumber: 7 });
  });

  test('the factory buildspec honours BASE_CONTEXT, confined to llmsafespaces/base, with an upstream fallback', () => {
    const spec = JSON.parse(projectNamed(tpl, IMAGE_FACTORY_PROJECT_NAME).Properties.Source.BuildSpec);
    expect(spec).toEqual(imageFactoryBuildSpec({ ...SPEC_OPTS, baseMirrorRepositoryName: BASE_MIRROR_REPOSITORY_NAME }));
    const script: string = spec.phases.build.commands[0];
    expect(script).toContain('MIRROR_REPO="${IMAGE_REPO%%/*}/llmsafespaces/base"');
    expect(script).toContain('--build-context "$BASE_CONTEXT"');
    expect(script).toContain('building from the upstream base');
    // The production project never DNS-denies anything.
    expect(script).not.toContain('/etc/hosts');
    expect(script).not.toContain('network=host');
  });

  test('build role: pull-only on the mirror; the API may send BASE_CONTEXT', () => {
    const st = statementsOf(tpl, 'ImageFactoryBuildRole');
    const pull = st.find((s) => s.Sid === 'PullBaseMirror');
    expect(actions(pull).sort()).toEqual(['ecr:BatchCheckLayerAvailability', 'ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer']);
    expect(JSON.stringify(pull.Resource)).toContain('BaseMirrorRepository');
    expect(envNamesAllowed(tpl)).toEqual(['BUILD_ID', 'IMAGE_REPO', 'IMAGE_TAG', ...OPTIONAL_CONTRACT_ENV_NAMES]);
    expect(OPTIONAL_CONTRACT_ENV_NAMES).toEqual([BASE_CONTEXT_ENV]);
    expect(BASE_CONTEXT_ENV).toBe('BASE_CONTEXT'); // mirrored by codebuildecr.EnvBaseContext
  });

  test('copy project: scheduled every 6h, own role pushing only to the mirror, no credentials', () => {
    const p = projectNamed(tpl, BASE_MIRROR_PROJECT_NAME);
    expect(JSON.parse(p.Properties.Source.BuildSpec)).toEqual(baseMirrorBuildSpec({
      upstream: BASE_MIRROR_DEFAULT_UPSTREAM, tagPattern: BASE_MIRROR_DEFAULT_TAG_PATTERN,
    }));
    expect(p.Properties.Source.Type).toBe('NO_SOURCE');
    expect(p.Properties.Environment.ComputeType).toBe('BUILD_GENERAL1_SMALL');
    const env = p.Properties.Environment.EnvironmentVariables;
    expect(env.map((e: any) => [e.Name, e.Type])).toEqual([['MIRROR_REPO', 'PLAINTEXT']]);
    const [[, rule]] = ofType(tpl, 'AWS::Events::Rule');
    expect(rule.Properties.ScheduleExpression).toBe('rate(6 hours)');
    expect(JSON.stringify(rule.Properties.Targets)).toContain('BaseMirrorProject');
    const st = statementsOf(tpl, 'BaseMirrorRole');
    expect(st.map((s) => s.Sid).sort()).toEqual(['EcrLogin', 'PushBaseMirror', 'WriteBuildLogs']);
    expect(JSON.stringify(st.find((s) => s.Sid === 'PushBaseMirror').Resource)).toContain('BaseMirrorRepository');
    expect(JSON.stringify(st.find((s) => s.Sid === 'PushBaseMirror').Resource)).not.toMatch(/"Repository[0-9A-F]/);
    expect(st.flatMap(actions).filter((a) => a.includes('*'))).toEqual([]);
  });

  test('cluster-config gains IMAGE_FACTORY_BASE_MIRROR_REPO_URI; still no GitHub principal anywhere', () => {
    const platform = JSON.stringify(pick(all, 'LlmSafeSpacesPlatform'));
    expect(platform).toContain(BASE_MIRROR_CLUSTER_CONFIG_KEY);
    expect(JSON.stringify(all)).not.toContain('token.actions.githubusercontent.com');
    expect(ofType(tpl, 'Custom::AWSCDKOpenIdConnectProvider')).toHaveLength(0);
    expect(ofType(tpl, 'AWS::CodeBuild::Project').map(([, r]) => r.Properties.Name).sort())
      .toEqual([IMAGE_FACTORY_PROJECT_NAME, BASE_MIRROR_PROJECT_NAME].sort());
  });
});

describe('base mirror test project (S7 acceptance)', () => {
  let tpl: any;
  beforeAll(() => {
    tpl = pick(synth({
      'llmsafespaces:imageFactoryBaseMirrorEnabled': true,
      'llmsafespaces:imageFactoryBaseMirrorTestProject': true,
    }), 'LlmSafeSpacesImageFactory');
  });

  test('the factory project with ghcr.io DNS-denied, same role and batch restrictions', () => {
    const prod = projectNamed(tpl, IMAGE_FACTORY_PROJECT_NAME);
    const test = projectNamed(tpl, IMAGE_FACTORY_MIRROR_TEST_PROJECT_NAME);
    expect(JSON.parse(test.Properties.Source.BuildSpec)).toEqual(imageFactoryBuildSpec({
      ...SPEC_OPTS, baseMirrorRepositoryName: BASE_MIRROR_REPOSITORY_NAME, denyUpstreamHosts: BASE_MIRROR_TEST_DENY_HOSTS,
    }));
    expect(test.Properties.ServiceRole).toEqual(prod.Properties.ServiceRole);
    expect(test.Properties.BuildBatchConfig.Restrictions).toEqual(prod.Properties.BuildBatchConfig.Restrictions);
    expect(test.Properties.BuildBatchConfig.TimeoutInMins).toBe(120);
    // The production buildspec is unaffected by the test project.
    expect(JSON.parse(prod.Properties.Source.BuildSpec).phases.build.commands[0]).not.toContain('/etc/hosts');
  });

  test('the API role may start and stop both projects, under the same Denies', () => {
    const st = statementsOf(tpl, 'ImageFactoryApiRole');
    const allow = st.find((s) => s.Sid === 'StartStopReadFactoryProject');
    expect(allow.Resource).toHaveLength(2);
    expect(JSON.stringify(allow.Resource)).toContain('MirrorTestProject');
    for (const s of st.filter((x) => x.Effect === 'Deny')) expect(s.Resource).toBe('*');
  });
});

// ── The scripts themselves, run under bash with stubbed tools ───────────
// docker/aws/curl/uname are stubs on PATH that log their argv; jq is real.

const haveJq = spawnSync('jq', ['--version']).status === 0;
const itJq = haveJq ? test : test.skip;

const INDEX = (platforms: string[]) => JSON.stringify({
  mediaType: 'application/vnd.oci.image.index.v1+json',
  manifests: platforms.map((p) => ({ platform: { os: 'linux', architecture: p } })),
});

interface Run { status: number; out: string; log: string[]; hosts: string }

function runScript(script: string, env: Record<string, string>): Run {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's7-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'log');
  const hosts = path.join(dir, 'hosts');
  fs.writeFileSync(hosts, '127.0.0.1 localhost\n');
  const stub = (name: string, body: string) =>
    fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\necho "${name} $*" >> "$STUB_LOG"\n${body}\n`, { mode: 0o755 });
  stub('uname', 'echo "${STUB_UNAME:-x86_64}"');
  stub('aws', `case "$*" in
  *get-login-password*) echo pw ;;
  *list-images*) printf '%s' "\${STUB_HAVE:-}" ;;
esac`);
  stub('curl', `case "$*" in
  */token*) echo '{"token":"anon"}' ;;
  */tags/list*) echo "\${STUB_TAGS:-{\\"tags\\":[]\\}}" ;;
  */v2/*) [ -n "\${STUB_REACHABLE:-}" ] && exit 0; exit 6 ;;
esac`);
  // docker: imagetools inspect answers from STUB_INDEX_<sanitized ref> / STUB_DIGEST_<ref>.
  stub('docker', `cat >/dev/null <&0 2>/dev/null || true
key() { echo "$1" | tr -c 'A-Za-z0-9\\n' '_'; }
if [ "$1 $2 $3" = "buildx imagetools inspect" ]; then
  if [ "$4" = --raw ]; then v="STUB_INDEX_$(key "$5")"; [ -n "\${!v:-}" ] || exit 1; echo "\${!v}"; exit 0; fi
  v="STUB_DIGEST_$(key "$4")"; echo "\\"\${!v:-sha256:none}\\""; exit 0
fi
exit 0`);
  const res = spawnSync('bash', ['-c', script.replace(/\/etc\/hosts/g, hosts)], {
    env: { PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log, HOME: dir, AWS_REGION: 'us-west-2', ...env },
    encoding: 'utf8',
  });
  const out = { status: res.status ?? -1, out: res.stdout + res.stderr, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [], hosts: fs.readFileSync(hosts, 'utf8') };
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

const REPO = '123456789012.dkr.ecr.us-west-2.amazonaws.com';
const UP = 'ghcr.io/lenaxia/llmsafespaces/base:2026.09.0';
const MIRROR = `${REPO}/llmsafespaces/base:2026.09.0`;
const key = (ref: string) => ref.replace(/[^A-Za-z0-9]/g, '_');
const buildEnv = (extra: Record<string, string> = {}) => ({
  TASK: 'build', PLATFORM: 'linux/amd64', BUILD_ID: 'b1', IMAGE_REPO: `${REPO}/llmsafespaces/ws`, IMAGE_TAG: 's-1-2026.09.0', ...extra,
});
const buildCall = (r: Run) => r.log.find((l) => l.startsWith('docker buildx build')) ?? '';
const factoryScript = (o: Partial<Parameters<typeof imageFactoryBuildSpec>[0]>) =>
  (imageFactoryBuildSpec({ ...SPEC_OPTS, ...o }) as any).phases.build.commands[0] as string;

describe('factory build task (bash, stubbed docker)', () => {
  const mirrored = factoryScript({ baseMirrorRepositoryName: BASE_MIRROR_REPOSITORY_NAME });

  itJq('mirror hit: builds with --build-context <FROM ref>=docker-image://<mirror ref>', () => {
    const r = runScript(mirrored, buildEnv({
      BASE_CONTEXT: `${UP}=docker-image://${MIRROR}`,
      [`STUB_INDEX_${key(MIRROR)}`]: INDEX(['amd64', 'arm64']),
    }));
    expect(r.status).toBe(0);
    expect(r.out).toContain(`base mirror: hit ${MIRROR}`);
    expect(buildCall(r)).toContain(`--build-context ${UP}=docker-image://${MIRROR} --tag`);
  });

  itJq('mirror miss (tag not mirrored yet, or lacks this arch): falls back to upstream, no override', () => {
    for (const idx of [undefined, INDEX(['arm64'])]) {
      const r = runScript(mirrored, buildEnv({
        PLATFORM: 'linux/amd64', BASE_CONTEXT: `${UP}=docker-image://${MIRROR}`,
        ...(idx ? { [`STUB_INDEX_${key(MIRROR)}`]: idx } : {}),
      }));
      expect(r.status).toBe(0);
      expect(r.out).toContain('building from the upstream base');
      expect(buildCall(r)).not.toContain('--build-context');
    }
  });

  itJq('no BASE_CONTEXT: exactly the pre-S7 build command', () => {
    const plain = runScript(factoryScript({}), buildEnv());
    const r = runScript(mirrored, buildEnv());
    expect(r.status).toBe(0);
    expect(buildCall(r)).toBe(buildCall(plain));
    expect(buildCall(r)).not.toContain('--build-context');
  });

  itJq('a BASE_CONTEXT outside the mirror repository fails the task', () => {
    for (const bad of [
      `${UP}=docker-image://docker.io/evil/base:1`,
      `${UP}=docker-image://${REPO}/llmsafespaces/ws:x`,
      `${UP}=docker-image://${REPO}/llmsafespaces/base-other:1`,
    ]) {
      const r = runScript(mirrored, buildEnv({ BASE_CONTEXT: bad }));
      expect({ bad, status: r.status }).toEqual({ bad, status: 1 });
      expect(r.out).toContain('outside the base mirror');
      expect(buildCall(r)).toBe('');
    }
  });

  itJq('test project: ghcr.io is DNS-denied for buildkitd, the mirror is required', () => {
    const script = factoryScript({ baseMirrorRepositoryName: BASE_MIRROR_REPOSITORY_NAME, denyUpstreamHosts: BASE_MIRROR_TEST_DENY_HOSTS });
    const hit = runScript(script, buildEnv({ BASE_CONTEXT: `${UP}=docker-image://${MIRROR}`, [`STUB_INDEX_${key(MIRROR)}`]: INDEX(['amd64', 'arm64']) }));
    expect(hit.status).toBe(0);
    expect(hit.hosts).toContain('0.0.0.0 ghcr.io\n');
    expect(hit.hosts).toContain('0.0.0.0 pkg-containers.githubusercontent.com\n');
    expect(hit.out).toContain('S7 upstream deny: ghcr.io pkg-containers.githubusercontent.com unreachable');
    expect(hit.log).toContain('docker buildx create --use --driver-opt network=host');
    expect(buildCall(hit)).toContain('--build-context');
    const miss = runScript(script, buildEnv({ BASE_CONTEXT: `${UP}=docker-image://${MIRROR}` }));
    expect(miss.status).toBe(1);
    expect(miss.out).toContain('required in the test project');
    const leaky = runScript(script, buildEnv({ STUB_REACHABLE: '1' }));
    expect(leaky.status).toBe(1);
    expect(leaky.out).toContain('upstream deny ineffective');
  });

  test('every generated script is valid bash', () => {
    for (const s of [factoryScript({}), mirrored,
      factoryScript({ baseMirrorRepositoryName: BASE_MIRROR_REPOSITORY_NAME, denyUpstreamHosts: BASE_MIRROR_TEST_DENY_HOSTS }),
      (baseMirrorBuildSpec({ upstream: BASE_MIRROR_DEFAULT_UPSTREAM, tagPattern: BASE_MIRROR_DEFAULT_TAG_PATTERN }) as any).phases.build.commands[0]]) {
      execFileSync('bash', ['-n', '-c', s]);
    }
  });
});

describe('base mirror copy job (bash, stubbed docker)', () => {
  const spec = baseMirrorBuildSpec({ upstream: BASE_MIRROR_DEFAULT_UPSTREAM, tagPattern: BASE_MIRROR_DEFAULT_TAG_PATTERN }) as any;
  const script: string = spec.phases.build.commands[0];
  const mirrorRepo = `${REPO}/llmsafespaces/base`;
  const env = (extra: Record<string, string>) => ({ ...spec.env.variables, MIRROR_REPO: mirrorRepo, ...extra });

  itJq('copies only the missing CalVer tags, digest-preserving, with both platforms checked', () => {
    const d = 'sha256:' + 'a'.repeat(64);
    const r = runScript(script, env({
      STUB_TAGS: JSON.stringify({ tags: ['2026.08.0', '2026.09.0', '0.14.6', 'sha-0affcce', 'ts-1786509598', '2026.09.0.sig'] }),
      STUB_HAVE: '2026.08.0',
      [`STUB_DIGEST_${key(UP)}`]: d,
      [`STUB_DIGEST_${key(`${mirrorRepo}:2026.09.0`)}`]: d,
      [`STUB_INDEX_${key(`${mirrorRepo}:2026.09.0`)}`]: INDEX(['amd64', 'unknown', 'arm64']),
    }));
    expect(r.status).toBe(0);
    const creates = r.log.filter((l) => l.startsWith('docker buildx imagetools create'));
    expect(creates).toEqual([`docker buildx imagetools create --tag ${mirrorRepo}:2026.09.0 ${UP}`]);
    expect(r.out).toContain('base mirror: 1 new tag(s); 2 tag(s) match');
    // Anonymous upstream read: no credential is ever sent to ghcr.
    expect(r.log.filter((l) => l.startsWith('curl') && l.includes('/token')).join()).not.toMatch(/-u |Basic/);
  });

  itJq('a digest mismatch or a missing platform fails the job', () => {
    const base = {
      STUB_TAGS: JSON.stringify({ tags: ['2026.09.0'] }),
      [`STUB_DIGEST_${key(UP)}`]: 'sha256:' + 'a'.repeat(64),
    };
    const mismatch = runScript(script, env({ ...base, [`STUB_DIGEST_${key(`${mirrorRepo}:2026.09.0`)}`]: 'sha256:' + 'b'.repeat(64) }));
    expect(mismatch.status).toBe(1);
    expect(mismatch.out).toContain('mirror digest mismatch');
    const oneArch = runScript(script, env({
      ...base,
      [`STUB_DIGEST_${key(`${mirrorRepo}:2026.09.0`)}`]: 'sha256:' + 'a'.repeat(64),
      [`STUB_INDEX_${key(`${mirrorRepo}:2026.09.0`)}`]: INDEX(['amd64']),
    }));
    expect(oneArch.status).toBe(1);
    expect(oneArch.out).toContain('lacks linux/arm64');
  });

  itJq('nothing new upstream: no copy, success', () => {
    const r = runScript(script, env({ STUB_TAGS: JSON.stringify({ tags: ['2026.09.0'] }), STUB_HAVE: '2026.09.0' }));
    expect(r.status).toBe(0);
    expect(r.log.some((l) => l.startsWith('docker buildx imagetools create'))).toBe(false);
  });
});
