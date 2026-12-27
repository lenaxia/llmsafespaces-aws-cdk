import * as cdk from 'aws-cdk-lib';
import * as path from 'path';
import { Template, Match } from 'aws-cdk-lib/assertions';

import { NetworkStack } from '../lib/network-stack';
import { ClusterStack } from '../lib/cluster-stack';
import { haPostureFor } from '../lib/config';

// Repo-local outdir (already gitignored), same convention as
// test/stacks.test.ts: a plain `new cdk.App()` leaves a fresh
// /tmp/cdk.outXXXXXX behind on every call and never cleans it up, and
// even a FIXED name under os.tmpdir() trips stacks.test.ts's own
// hygiene check (it scans os.tmpdir() for any new cdk.out* entry) when
// both files run in the same Jest pass. A repo-local dir avoids both.
const TEST_OUTDIR = path.join(__dirname, '..', 'cdk.out.arm-node-group-test');

function makeClusterTemplate(armNodeEnabled: boolean) {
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
    x86NodeEnabled: true,
    armNodeEnabled,
    armNodeInstanceTypes: ['r7g.2xlarge', 'r6g.2xlarge', 'r8g.2xlarge'],
    displayRegion: 'us-west-2',
    awsProfile: 'test',
    opsRepoUrl: 'https://github.com/example/ops.git',
    opsRepoBranch: 'main',
  });
  return Template.fromStack(cluster);
}

describe('Graviton arm64 node group (Phase 3)', () => {
  test('armNodeEnabled=false: no arm64 node group, existing x86 group unaffected', () => {
    const template = makeClusterTemplate(false);
    const nodegroups = template.findResources('AWS::EKS::Nodegroup');
    expect(Object.keys(nodegroups)).toHaveLength(1);
    const [ngProps] = Object.values(nodegroups).map((r: any) => r.Properties);
    expect(ngProps.AmiType).toBe('AL2023_x86_64_STANDARD');
  });

  test('armNodeEnabled=true: adds a SECOND node group, does not modify the existing one', () => {
    const template = makeClusterTemplate(true);
    const nodegroups = template.findResources('AWS::EKS::Nodegroup');
    expect(Object.keys(nodegroups)).toHaveLength(2);

    const propsList = Object.values(nodegroups).map((r: any) => r.Properties);
    const x86 = propsList.find((p: any) => p.AmiType === 'AL2023_x86_64_STANDARD');
    const arm = propsList.find((p: any) => p.AmiType === 'AL2023_ARM_64_STANDARD');
    expect(x86).toBeDefined();
    expect(arm).toBeDefined();

    // The x86 group is byte-for-byte the same shape as the disabled case
    // (same instance types, same AMI, same capacity type) -- adding the
    // arm group must not perturb it.
    expect(x86.InstanceTypes).toEqual(['m6a.xlarge', 'm5a.xlarge', 't3a.xlarge']);
    expect(x86.CapacityType).toBe('SPOT');

    expect(arm.InstanceTypes).toEqual(['r7g.2xlarge', 'r6g.2xlarge', 'r8g.2xlarge']);
    expect(arm.CapacityType).toBe('SPOT');
    expect(arm.ScalingConfig).toEqual({ MinSize: 2, MaxSize: 4, DesiredSize: 2 });
  });

  test('arm node group has its own IAM role, distinct from the x86 node role', () => {
    const template = makeClusterTemplate(true);
    const nodegroups = template.findResources('AWS::EKS::Nodegroup');
    const propsList = Object.values(nodegroups).map((r: any) => r.Properties);
    const x86 = propsList.find((p: any) => p.AmiType === 'AL2023_x86_64_STANDARD');
    const arm = propsList.find((p: any) => p.AmiType === 'AL2023_ARM_64_STANDARD');
    // Both reference a role ARN via Fn::GetAtt, but not the SAME logical id.
    const x86RoleRef = JSON.stringify(x86.NodeRole);
    const armRoleRef = JSON.stringify(arm.NodeRole);
    expect(x86RoleRef).not.toEqual(armRoleRef);
  });

  test('instance types are driven by config, not a second hard-coded literal in cluster-stack.ts', () => {
    const app = new cdk.App({ outdir: TEST_OUTDIR });
    const env = { account: '123456789012', region: 'us-west-2' };
    const ha = haPostureFor('mvp');
    const tags = { project: 'llmsafespaces', tier: 'mvp' };
    const network = new NetworkStack(app, 'mvp2-Network', { env, tags, ha });
    const cluster = new ClusterStack(app, 'mvp2-Cluster', {
      env, tags, vpc: network.vpc, ha,
      adminRoleArn: 'arn:aws:iam::123456789012:role/Admin',
      nodeInstanceTypes: ['m6a.xlarge'],
      nodeSpot: true,
      x86NodeEnabled: true,
      armNodeEnabled: true,
      armNodeInstanceTypes: ['r8g.4xlarge'], // deliberately different from the default
      displayRegion: 'us-west-2',
      awsProfile: 'test',
      opsRepoUrl: 'https://github.com/example/ops.git',
      opsRepoBranch: 'main',
    });
    const template = Template.fromStack(cluster);
    template.hasResourceProperties('AWS::EKS::Nodegroup', {
      AmiType: 'AL2023_ARM_64_STANDARD',
      InstanceTypes: ['r8g.4xlarge'],
    });
  });
});
