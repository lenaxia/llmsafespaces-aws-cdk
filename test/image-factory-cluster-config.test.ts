import * as cdk from 'aws-cdk-lib';
import * as fs from 'fs';
import * as path from 'path';

import { resolveConfig } from '../lib/config';
import {
  IMAGE_FACTORY_CLUSTER_CONFIG_KEYS,
  ImageFactoryHandoff,
  clusterConfigKeyToOutputId,
  imageFactoryClusterConfigData,
} from '../lib/image-factory-stack';
import { LlmSafeSpacesStage } from '../lib/stage';

// Story S8 (design 01 §5.10 "Hand-off to Flux"): the five IMAGE_FACTORY_*
// cluster-config keys, the matching CfnOutputs, and the expected `cdk diff`
// of turning imageFactoryEnabled on.

const TEST_OUTDIR = path.join(__dirname, '..', 'cdk.out.image-factory-cluster-config-test');
afterAll(() => {
  fs.rmSync(TEST_OUTDIR, { recursive: true, force: true });
});

const BASE_CONTEXT: Record<string, unknown> = {
  'llmsafespaces:account': '123456789012',
  'llmsafespaces:hostname': 'test.example.com',
  'llmsafespaces:adminRoleArn': 'arn:aws:iam::123456789012:role/Admin',
  'llmsafespaces:alertEmail': 'ci@example.com',
  'llmsafespaces:tier': 'mvp',
};

/** The design's literal key list (§5.10). Ops-prod (S9) consumes exactly these. */
const EXPECTED_KEYS = [
  'IMAGE_FACTORY_API_ROLE_ARN',
  'IMAGE_FACTORY_PROJECT_NAME',
  'IMAGE_FACTORY_ECR_REPO_URI',
  'IMAGE_FACTORY_CONTEXT_BUCKET',
  'IMAGE_FACTORY_LOG_GROUP',
];

type Tpl = { Resources: Record<string, any>; Outputs?: Record<string, any>; [k: string]: unknown };

function synth(enabled: boolean, dir: string): Record<string, Tpl> {
  const app = new cdk.App({
    outdir: path.join(TEST_OUTDIR, dir),
    context: { ...BASE_CONTEXT, 'llmsafespaces:imageFactoryEnabled': enabled },
  });
  const stage = new LlmSafeSpacesStage(app, 'LlmSafeSpaces', resolveConfig(app));
  const asm = app.synth().getNestedAssembly(stage.artifactId);
  const out: Record<string, Tpl> = {};
  for (const f of fs.readdirSync(asm.directory).filter((n) => n.endsWith('.template.json')).sort()) {
    out[f] = JSON.parse(fs.readFileSync(path.join(asm.directory, f), 'utf8'));
  }
  return out;
}

const pick = (all: Record<string, Tpl>, prefix: string): Tpl => {
  const name = Object.keys(all).find((f) => f.startsWith(prefix) && !f.includes('nested'));
  if (!name) throw new Error(`no ${prefix} template in ${Object.keys(all).join(', ')}`);
  return all[name];
};

/**
 * Decode the cluster-config ConfigMap from its synthesized Manifest
 * (`Fn::Join` of JSON text and CFN intrinsics). Each intrinsic is replaced by
 * a placeholder so the manifest parses as JSON; `tokens` maps the
 * placeholders back to the intrinsics. A value that parses as a JSON string
 * here is a scalar string in the deployed ConfigMap.
 */
function decodeClusterConfig(platform: Tpl): { data: Record<string, unknown>; tokens: Map<string, unknown> } {
  const res = Object.entries(platform.Resources).filter(([id]) => id.startsWith('ClusterConfig'));
  expect(res).toHaveLength(1);
  const parts = res[0][1].Properties.Manifest['Fn::Join'][1] as unknown[];
  const tokens = new Map<string, unknown>();
  const text = parts.map((p, i) => {
    if (typeof p === 'string') return p;
    const ph = `@@TOKEN${i}@@`;
    tokens.set(ph, p);
    return ph;
  }).join('');
  const manifest = JSON.parse(text);
  expect(manifest).toHaveLength(1);
  expect(manifest[0].metadata).toEqual({ name: 'cluster-config', namespace: 'flux-system' });
  return { data: manifest[0].data, tokens };
}

/** The intrinsics a decoded value is built from, in order. */
const tokensIn = (value: string, tokens: Map<string, unknown>): unknown[] =>
  (value.match(/@@TOKEN\d+@@/g) ?? []).map((ph) => tokens.get(ph));

const importOf = (t: unknown): string => {
  const name = (t as any)?.['Fn::ImportValue'];
  if (typeof name !== 'string') throw new Error(`not an ImportValue: ${JSON.stringify(t)}`);
  return name;
};

describe('imageFactoryClusterConfigData (unit)', () => {
  const handoff: ImageFactoryHandoff = {
    apiRoleArn: 'arn:aws:iam::123456789012:role/x',
    projectName: 'llmsafespaces-imagefactory',
    ecrRepoUri: '123456789012.dkr.ecr.us-west-2.amazonaws.com/llmsafespaces/ws',
    contextBucket: 'bucket-name',
    logGroup: '/llmsafespaces/imagefactory',
  };

  test('maps the hand-off to exactly the five design keys, values untouched', () => {
    expect(Object.values(IMAGE_FACTORY_CLUSTER_CONFIG_KEYS).sort()).toEqual([...EXPECTED_KEYS].sort());
    expect(imageFactoryClusterConfigData(handoff)).toEqual({
      IMAGE_FACTORY_API_ROLE_ARN: handoff.apiRoleArn,
      IMAGE_FACTORY_PROJECT_NAME: handoff.projectName,
      IMAGE_FACTORY_ECR_REPO_URI: handoff.ecrRepoUri,
      IMAGE_FACTORY_CONTEXT_BUCKET: handoff.contextBucket,
      IMAGE_FACTORY_LOG_GROUP: handoff.logGroup,
    });
  });

  test('rejects an empty or non-string value (never emits a non-scalar)', () => {
    expect(() => imageFactoryClusterConfigData({ ...handoff, logGroup: '' })).toThrow(/logGroup/);
    expect(() => imageFactoryClusterConfigData({ ...handoff, contextBucket: ['a'] as unknown as string }))
      .toThrow(/contextBucket/);
  });

  test('output ids are the PascalCase form of the key', () => {
    expect(clusterConfigKeyToOutputId('IMAGE_FACTORY_API_ROLE_ARN')).toBe('ImageFactoryApiRoleArn');
    expect(clusterConfigKeyToOutputId('IMAGE_FACTORY_ECR_REPO_URI')).toBe('ImageFactoryEcrRepoUri');
  });
});

describe('cluster-config IMAGE_FACTORY_* keys (stage synth)', () => {
  let off: Record<string, Tpl>;
  let on: Record<string, Tpl>;
  let offData: Record<string, unknown>;
  let onData: Record<string, unknown>;
  let onTokens: Map<string, unknown>;
  let factory: Tpl;

  beforeAll(() => {
    off = synth(false, 'off');
    on = synth(true, 'on');
    offData = decodeClusterConfig(pick(off, 'LlmSafeSpacesPlatform')).data;
    const dec = decodeClusterConfig(pick(on, 'LlmSafeSpacesPlatform'));
    onData = dec.data;
    onTokens = dec.tokens;
    factory = pick(on, 'LlmSafeSpacesImageFactory');
  });

  test('disabled: no IMAGE_FACTORY_* key in cluster-config', () => {
    expect(Object.keys(offData).filter((k) => k.startsWith('IMAGE_FACTORY_'))).toEqual([]);
    // Sanity: the decoder sees the pre-existing keys.
    expect(offData).toHaveProperty('BEDROCK_INVOKE_ROLE_ARN');
  });

  test('enabled: exactly the five keys are added; every pre-existing key is unchanged', () => {
    const added = Object.keys(onData).filter((k) => !(k in offData)).sort();
    expect(added).toEqual([...EXPECTED_KEYS].sort());
    expect(Object.keys(offData).filter((k) => !(k in onData))).toEqual([]);
    const rest = Object.fromEntries(Object.entries(onData).filter(([k]) => !EXPECTED_KEYS.includes(k)));
    // Placeholders are positional, so compare with them re-resolved.
    const resolve = (v: unknown, tokens: Map<string, unknown>) =>
      JSON.stringify(String(v).split(/(@@TOKEN\d+@@)/).map((s) => tokens.get(s) ?? s));
    const offDec = decodeClusterConfig(pick(off, 'LlmSafeSpacesPlatform'));
    for (const [k, v] of Object.entries(rest)) {
      expect({ k, v: resolve(v, onTokens) }).toEqual({ k, v: resolve(offDec.data[k], offDec.tokens) });
    }
  });

  test('enabled: every IMAGE_FACTORY_* value is a non-empty scalar string with no YAML-significant characters', () => {
    for (const key of EXPECTED_KEYS) {
      const v = onData[key];
      expect({ key, type: typeof v }).toEqual({ key, type: 'string' });
      const s = v as string;
      expect(tokensIn(s, onTokens).length).toBeGreaterThan(0);
      // Literal fragments (outside the deploy-time tokens) are plain
      // ARN/URI/name characters: no quote, bracket, brace, comma, '#' or
      // whitespace that a quoted `"${KEY}"` HelmRelease scalar could be
      // re-parsed on (the BEDROCK_INVOKE_MODEL_IDS class).
      expect({ key, literal: s.replace(/@@TOKEN\d+@@/g, '') }).toEqual({
        key, literal: expect.stringMatching(/^[A-Za-z0-9./:-]*$/),
      });
    }
  });

  test('enabled: each key is wired to the right ImageFactoryStack resource', () => {
    const exportValue = (name: string): unknown => {
      const hit = Object.values(factory.Outputs ?? {}).find((o: any) => o.Export?.Name === name);
      if (!hit) throw new Error(`ImageFactory exports no ${name}`);
      return (hit as any).Value;
    };
    const resourceType = (logicalId: string): string => factory.Resources[logicalId]?.Type;
    const single = (key: string): unknown => {
      const ts = tokensIn(onData[key] as string, onTokens);
      expect({ key, n: ts.length, whole: onData[key] }).toEqual({ key, n: 1, whole: expect.stringMatching(/^@@TOKEN\d+@@$/) });
      return exportValue(importOf(ts[0]));
    };

    const role = single('IMAGE_FACTORY_API_ROLE_ARN') as any;
    expect(role['Fn::GetAtt'][1]).toBe('Arn');
    expect(role['Fn::GetAtt'][0]).toMatch(/^ImageFactoryApiRole/);
    expect(resourceType(role['Fn::GetAtt'][0])).toBe('AWS::IAM::Role');

    expect(resourceType((single('IMAGE_FACTORY_PROJECT_NAME') as any).Ref)).toBe('AWS::CodeBuild::Project');
    expect(resourceType((single('IMAGE_FACTORY_CONTEXT_BUCKET') as any).Ref)).toBe('AWS::S3::Bucket');
    expect(resourceType((single('IMAGE_FACTORY_LOG_GROUP') as any).Ref)).toBe('AWS::Logs::LogGroup');

    // <acct>.dkr.ecr.<region>.<urlSuffix>/<repositoryName>
    const uri = onData.IMAGE_FACTORY_ECR_REPO_URI as string;
    expect(uri).toMatch(/^@@TOKEN\d+@@\.dkr\.ecr\.@@TOKEN\d+@@\.@@TOKEN\d+@@\/@@TOKEN\d+@@$/);
    const repoRefs = tokensIn(uri, onTokens).flatMap((t) => {
      const s = JSON.stringify(t);
      return [...s.matchAll(/"Fn::ImportValue":"([^"]+)"/g)].map((m) => exportValue(m[1]));
    });
    for (const v of repoRefs) {
      const id = (v as any).Ref ?? (v as any)['Fn::GetAtt'][0];
      expect(resourceType(id)).toBe('AWS::ECR::Repository');
    }
  });

  test('enabled: ImageFactoryStack emits one CfnOutput per key, same value as the export', () => {
    const outputs = factory.Outputs ?? {};
    for (const key of EXPECTED_KEYS) {
      const id = clusterConfigKeyToOutputId(key);
      expect(outputs[id]).toBeDefined();
      expect(outputs[id].Description).toContain(key);
      expect(outputs[id].Export).toBeUndefined(); // plain output; the exports are CDK's own
    }
    const exported = Object.values(outputs).filter((o: any) => o.Export).map((o: any) => JSON.stringify(o.Value));
    for (const key of ['IMAGE_FACTORY_API_ROLE_ARN', 'IMAGE_FACTORY_PROJECT_NAME', 'IMAGE_FACTORY_CONTEXT_BUCKET', 'IMAGE_FACTORY_LOG_GROUP']) {
      expect(exported).toContain(JSON.stringify(outputs[clusterConfigKeyToOutputId(key)].Value));
    }
  });

  // The expected `cdk diff` for flipping the flag on (design §8 S8, owner
  // checklist step 4): additive resources plus the ConfigMap data change.
  test('expected cdk diff: new ImageFactory stack, Cluster gains exports only, Platform changes only cluster-config', () => {
    const offFiles = Object.keys(off);
    const onFiles = Object.keys(on);
    expect(offFiles.filter((f) => !onFiles.includes(f))).toEqual([]); // nothing removed
    expect(onFiles.filter((f) => !offFiles.includes(f))).toEqual([expect.stringMatching(/^LlmSafeSpacesImageFactory/)]);

    for (const f of offFiles) {
      const a = off[f];
      const b = on[f];
      const sections = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const sec of sections) {
        if (sec === 'Resources') continue;
        if (sec === 'Outputs') {
          // Only additions (cross-stack exports for the new stack).
          for (const [id, o] of Object.entries(a.Outputs ?? {})) {
            expect({ f, id, o: b.Outputs?.[id] }).toEqual({ f, id, o });
          }
          for (const id of Object.keys(b.Outputs ?? {}).filter((k) => !(k in (a.Outputs ?? {})))) {
            expect({ f, id, export: b.Outputs![id].Export !== undefined }).toEqual({ f, id, export: true });
          }
          continue;
        }
        expect({ f, sec, v: b[sec] }).toEqual({ f, sec, v: a[sec] });
      }
      expect({ f, added: Object.keys(b.Resources).filter((k) => !(k in a.Resources)) }).toEqual({ f, added: [] });
      expect({ f, removed: Object.keys(a.Resources).filter((k) => !(k in b.Resources)) }).toEqual({ f, removed: [] });
      const changed = Object.keys(a.Resources).filter((k) => JSON.stringify(a.Resources[k]) !== JSON.stringify(b.Resources[k]));
      if (f.startsWith('LlmSafeSpacesPlatform')) {
        expect(changed).toEqual([expect.stringMatching(/^ClusterConfig/)]);
        const [id] = changed;
        const { Manifest: _ma, ...restA } = a.Resources[id].Properties;
        const { Manifest: _mb, ...restB } = b.Resources[id].Properties;
        expect(restB).toEqual(restA); // only the Manifest (ConfigMap data) differs
        expect({ ...b.Resources[id], Properties: {} }).toEqual({ ...a.Resources[id], Properties: {} });
      } else {
        expect({ f, changed }).toEqual({ f, changed: [] });
      }
    }
  });
});
