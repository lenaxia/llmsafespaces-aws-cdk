import * as cdk from 'aws-cdk-lib';
import * as path from 'path';
import { Template } from 'aws-cdk-lib/assertions';

import { NetworkStack } from '../lib/network-stack';
import { ClusterStack } from '../lib/cluster-stack';
import { haPostureFor } from '../lib/config';

// Repo-local outdir -- same reasoning as test/arm-node-group.test.ts.
const TEST_OUTDIR = path.join(__dirname, '..', 'cdk.out.x86-removal-test');

function makeClusterTemplate(x86NodeEnabled: boolean, armNodeEnabled: boolean) {
  const app = new cdk.App({ outdir: TEST_OUTDIR });
  const env = { account: '123456789012', region: 'us-west-2' };
  const ha = haPostureFor('mvp');
  const tags = { project: 'llmsafespaces', tier: 'mvp' };

  const network = new NetworkStack(app, 'mvp-Network', { env, tags, ha });
  const cluster = new ClusterStack(app, 'mvp-Cluster', {
    env, tags, vpc: network.vpc, ha,
    adminRoleArn: 'arn:aws:iam::123456789012:role/Admin',
    nodeInstanceTypes: ['m6a.xlarge', 'm5a.xlarge', 't3a.xlarge'],
    nodeSpot: true,
    x86NodeEnabled,
    armNodeEnabled,
    armNodeInstanceTypes: ['r7g.2xlarge', 'r6g.2xlarge', 'r8g.2xlarge'],
    displayRegion: 'us-west-2',
    awsProfile: 'test',
    opsRepoUrl: 'https://github.com/example/ops.git',
    opsRepoBranch: 'main',
  });
  return Template.fromStack(cluster);
}

describe('x86 node group removal (Phase 5)', () => {
  test('x86NodeEnabled=false, armNodeEnabled=true: only the arm64 node group remains', () => {
    const template = makeClusterTemplate(false, true);
    const nodegroups = template.findResources('AWS::EKS::Nodegroup');
    expect(Object.keys(nodegroups)).toHaveLength(1);
    const [ngProps] = Object.values(nodegroups).map((r: any) => r.Properties);
    expect(ngProps.AmiType).toBe('AL2023_ARM_64_STANDARD');
  });

  test('removing the x86 group also removes its own IAM role (no orphaned role)', () => {
    const template = makeClusterTemplate(false, true);
    const roles = template.findResources('AWS::IAM::Role');
    const roleNames = Object.keys(roles);
    // NodeRole (the x86 group's role) must not exist; ArmNodeRole must.
    expect(roleNames.some((n) => n.startsWith('NodeRole'))).toBe(false);
    expect(roleNames.some((n) => n.startsWith('ArmNodeRole'))).toBe(true);
  });

  test('x86NodeEnabled=false, armNodeEnabled=false: throws rather than synthesizing a schedulable-nowhere cluster', () => {
    const app = new cdk.App({ outdir: TEST_OUTDIR });
    const env = { account: '123456789012', region: 'us-west-2' };
    const ha = haPostureFor('mvp');
    const tags = { project: 'llmsafespaces', tier: 'mvp' };
    const network = new NetworkStack(app, 'mvp2-Network', { env, tags, ha });
    expect(() => {
      new ClusterStack(app, 'mvp2-Cluster', {
        env, tags, vpc: network.vpc, ha,
        adminRoleArn: 'arn:aws:iam::123456789012:role/Admin',
        nodeInstanceTypes: ['m6a.xlarge'],
        nodeSpot: true,
        x86NodeEnabled: false,
        armNodeEnabled: false,
        armNodeInstanceTypes: ['r7g.2xlarge'],
        displayRegion: 'us-west-2',
        awsProfile: 'test',
        opsRepoUrl: 'https://github.com/example/ops.git',
        opsRepoBranch: 'main',
      });
    }).toThrow(/at least one of x86NodeEnabled or armNodeEnabled must be true/);
  });

  test('x86NodeEnabled=true (default), armNodeEnabled=false: unchanged from before this phase existed', () => {
    const template = makeClusterTemplate(true, false);
    const nodegroups = template.findResources('AWS::EKS::Nodegroup');
    expect(Object.keys(nodegroups)).toHaveLength(1);
    const [ngProps] = Object.values(nodegroups).map((r: any) => r.Properties);
    expect(ngProps.AmiType).toBe('AL2023_x86_64_STANDARD');
  });
});
