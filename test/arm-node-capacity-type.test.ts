import * as cdk from 'aws-cdk-lib';
import * as path from 'path';
import { Template } from 'aws-cdk-lib/assertions';

import { NetworkStack } from '../lib/network-stack';
import { ClusterStack, ClusterStackProps } from '../lib/cluster-stack';
import { haPostureFor, resolveConfig } from '../lib/config';

// Repo-local outdir -- same reasoning as test/arm-node-group.test.ts.
const TEST_OUTDIR = path.join(__dirname, '..', 'cdk.out.arm-capacity-test');

type Extra = Partial<Pick<ClusterStackProps,
  'armNodeCapacityType' | 'armNodeOriginalGroupEnabled' |
  'armNodeMigrationCapacityType' | 'armNodeMigrationInstanceTypes'>>;

function makeCluster(extra: Extra, id = 'mvp') {
  const app = new cdk.App({ outdir: TEST_OUTDIR });
  const env = { account: '123456789012', region: 'us-west-2' };
  const ha = haPostureFor('mvp');
  const tags = { project: 'llmsafespaces', tier: 'mvp' };
  const network = new NetworkStack(app, `${id}-Network`, { env, tags, ha });
  return new ClusterStack(app, `${id}-Cluster`, {
    env, tags, vpc: network.vpc, ha,
    adminRoleArn: 'arn:aws:iam::123456789012:role/Admin',
    nodeInstanceTypes: ['m6a.xlarge', 'm5a.xlarge', 't3a.xlarge'],
    nodeSpot: true,
    x86NodeEnabled: false,
    armNodeEnabled: true,
    armNodeInstanceTypes: ['r7g.2xlarge', 'r6g.2xlarge', 'r8g.2xlarge'],
    displayRegion: 'us-west-2',
    awsProfile: 'test',
    opsRepoUrl: 'https://github.com/example/ops.git',
    opsRepoBranch: 'main',
    ...extra,
  });
}

const render = (extra: Extra) => Template.fromStack(makeCluster(extra)).toJSON();

function nodegroups(t: any): Record<string, any> {
  return Object.fromEntries(Object.entries(t.Resources)
    .filter(([, r]: any) => r.Type === 'AWS::EKS::Nodegroup')
    .map(([k, r]: any) => [k, r.Properties]));
}

describe('arm64 node group capacity type', () => {
  test('default render is byte-identical to an explicit SPOT render', () => {
    const def = JSON.stringify(render({}));
    expect(JSON.stringify(render({ armNodeCapacityType: 'SPOT' }))).toBe(def);
    expect(JSON.stringify(render({ armNodeOriginalGroupEnabled: true }))).toBe(def);
    const ngs = Object.values(nodegroups(render({})));
    expect(ngs).toHaveLength(1);
    expect(ngs[0].CapacityType).toBe('SPOT');
  });

  test('armNodeCapacityType=ON_DEMAND renders CapacityType ON_DEMAND on ArmNodes', () => {
    const ngs = nodegroups(render({ armNodeCapacityType: 'ON_DEMAND' }));
    const keys = Object.keys(ngs);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^ClusterNodegroupArmNodes[0-9A-F]{8}$/);
    expect(ngs[keys[0]].CapacityType).toBe('ON_DEMAND');
  });

  test('migration mode renders two groups: ArmNodes (unchanged) + ArmNodesOnDemand', () => {
    const before = render({});
    const after = render({
      armNodeMigrationCapacityType: 'ON_DEMAND',
      armNodeMigrationInstanceTypes: ['r7g.2xlarge'],
    });
    const ngs = nodegroups(after);
    expect(Object.keys(ngs)).toHaveLength(2);
    const spotKey = Object.keys(ngs).find((k) => /^ClusterNodegroupArmNodes[0-9A-F]{8}$/.test(k))!;
    const odKey = Object.keys(ngs).find((k) => k.startsWith('ClusterNodegroupArmNodesOnDemand'))!;
    expect(spotKey).toBeDefined();
    expect(odKey).toBeDefined();
    // The existing group is untouched (same logical ID, same properties).
    expect(ngs[spotKey]).toEqual(nodegroups(before)[spotKey]);
    expect(ngs[odKey]).toMatchObject({
      CapacityType: 'ON_DEMAND',
      InstanceTypes: ['r7g.2xlarge'],
      AmiType: 'AL2023_ARM_64_STANDARD',
      ScalingConfig: { MinSize: 2, MaxSize: 4, DesiredSize: 2 },
      Labels: { workload: 'platform' },
    });
    expect(JSON.stringify(ngs[odKey].NodeRole)).toContain('ArmNodeRoleOnDemand');
    // Only the new group and its role are added; nothing else changes.
    const added = Object.keys(after.Resources).filter((k) => !(k in before.Resources));
    expect(added).toHaveLength(2);
    expect(added.some((k) => k.startsWith('ArmNodeRoleOnDemand'))).toBe(true);
    for (const k of Object.keys(before.Resources)) {
      expect(after.Resources[k]).toEqual(before.Resources[k]);
    }
  });

  test('final state: original group off, only ArmNodesOnDemand and its role remain', () => {
    const t = render({ armNodeOriginalGroupEnabled: false, armNodeMigrationCapacityType: 'ON_DEMAND' });
    const keys = Object.keys(nodegroups(t));
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^ClusterNodegroupArmNodesOnDemand/);
    const roles = Object.keys(t.Resources).filter((k) => t.Resources[k].Type === 'AWS::IAM::Role');
    expect(roles.some((k) => /^ArmNodeRole[0-9A-F]{8}$/.test(k))).toBe(false);
    expect(roles.some((k) => k.startsWith('ArmNodeRoleOnDemand'))).toBe(true);
  });

  test('guard: disabling the original group without a migration group throws', () => {
    expect(() => makeCluster({ armNodeOriginalGroupEnabled: false }, 'guard'))
      .toThrow(/both arm64 node groups are disabled/);
  });

  test('config: rejects an unknown capacity type and the both-disabled combination', () => {
    const base = {
      'llmsafespaces:account': '123456789012',
      'llmsafespaces:adminRoleArn': 'arn:aws:iam::123456789012:role/Admin',
      'llmsafespaces:hostname': 'example.com',
      'llmsafespaces:alertEmail': 'a@example.com',
    };
    const cfg = (ctx: Record<string, unknown>) =>
      resolveConfig(new cdk.App({ outdir: TEST_OUTDIR, context: { ...base, ...ctx } }));
    expect(cfg({}).armNodeCapacityType).toBe('SPOT');
    expect(cfg({}).armNodeMigrationCapacityType).toBeUndefined();
    expect(cfg({}).armNodeMigrationInstanceTypes).toEqual(cfg({}).armNodeInstanceTypes);
    expect(() => cfg({ 'llmsafespaces:armNodeCapacityType': 'spot' })).toThrow(/'SPOT' or 'ON_DEMAND'/);
    expect(() => cfg({ 'llmsafespaces:armNodeOriginalGroupEnabled': false })).toThrow(/requires/);
    expect(cfg({
      'llmsafespaces:armNodeOriginalGroupEnabled': 'false',
      'llmsafespaces:armNodeMigrationCapacityType': 'ON_DEMAND',
    }).armNodeOriginalGroupEnabled).toBe(false);
  });
});
