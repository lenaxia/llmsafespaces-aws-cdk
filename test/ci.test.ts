import * as cdk from 'aws-cdk-lib';
import * as fs from 'fs';
import * as path from 'path';
import { Match, Template } from 'aws-cdk-lib/assertions';

import { resolveCiConfig } from '../lib/ci/config';
import { CI_NEVER_SUPPRESS, CI_SUPPRESSED_FINDING_TYPES } from '../lib/ci/security-stack';
import { LlmSafeSpacesCiStage } from '../lib/ci/stage';

// Security properties of the CI runner cluster (docs/ci-runners/DESIGN.md §4).
// Each test names the requirement it pins.

const TEST_OUTDIR = path.join(__dirname, '..', 'cdk.out.test-ci');
afterAll(() => fs.rmSync(TEST_OUTDIR, { recursive: true, force: true }));

const BASE = {
  'llmsafespaces-ci:account': '111111111111',
  'llmsafespaces-ci:adminRoleArn': 'arn:aws:iam::111111111111:role/Admin',
  'llmsafespaces-ci:apiAllowedCidrs': '203.0.113.7/32',
  'llmsafespaces-ci:alertEmail': 'alerts@example.invalid',
};

const SHARED = {
  'llmsafespaces-ci:sharedAccount': 'true',
  'llmsafespaces-ci:guardDutyDetectorId': '0123456789abcdef0123456789abcdef',
};

function synth(extra: Record<string, string> = {}) {
  const app = new cdk.App({ outdir: TEST_OUTDIR, context: { ...BASE, ...extra } });
  const stage = new LlmSafeSpacesCiStage(app, 'LlmSafeSpacesCi', resolveCiConfig(app));
  return {
    network: Template.fromStack(stage.network),
    cluster: Template.fromStack(stage.cluster),
    security: Template.fromStack(stage.security),
  };
}

const t = synth();

describe('req 1: isolation', () => {
  test('no peering, TGW or VPN resources', () => {
    for (const type of ['AWS::EC2::VPCPeeringConnection', 'AWS::EC2::TransitGatewayAttachment', 'AWS::EC2::VPNConnection']) {
      t.network.resourceCountIs(type, 0);
      t.cluster.resourceCountIs(type, 0);
    }
  });
  test('own VPC CIDR, distinct from prod 10.42.0.0/16', () => {
    t.network.hasResourceProperties('AWS::EC2::VPC', { CidrBlock: '10.60.0.0/16' });
  });
  test('NAT instances, not NAT gateways', () => {
    t.network.resourceCountIs('AWS::EC2::NatGateway', 0);
    t.network.resourceCountIs('AWS::EC2::Instance', 2);
  });
});

describe('req 5: no credentials reachable from runners', () => {
  test('node roles carry only EKS-minimal + ECR pull-only', () => {
    const roles = t.cluster.findResources('AWS::IAM::Role', {
      Properties: { AssumeRolePolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Principal: { Service: 'ec2.amazonaws.com' } })]) } },
    });
    expect(Object.keys(roles).length).toBe(2);
    for (const r of Object.values(roles)) {
      const arns = JSON.stringify(r.Properties.ManagedPolicyArns);
      expect(arns).toContain('AmazonEKSWorkerNodeMinimalPolicy');
      expect(arns).toContain('AmazonEC2ContainerRegistryPullOnly');
      expect(arns).not.toMatch(/CNI|S3|SecretsManager|KMS|SSM|Admin/);
      expect(r.Properties.ManagedPolicyArns.length).toBe(2);
    }
  });
  test('every node role denies own-account ECR pulls outside the pull-through prefix', () => {
    const pols = t.cluster.findResources('AWS::IAM::Policy');
    for (const prefix of ['CiNodeRole', 'SystemNodeRole']) {
      const pol = Object.entries(pols).find(([k]) => k.startsWith(prefix));
      expect(pol).toBeDefined();
      const deny = pol![1].Properties.PolicyDocument.Statement.find((x: any) => x.Effect === 'Deny');
      expect(deny.Action).toContain('ecr:BatchGetImage');
      expect(JSON.stringify(deny.NotResource)).toContain('repository/ecr-public/*');
      expect(deny.Condition.StringEquals['aws:ResourceAccount']).toBeDefined();
    }
  });
  test('VPC CNI policy is scoped to the CI VPC (no AmazonEKS_CNI_Policy)', () => {
    expect(JSON.stringify(t.cluster.toJSON())).not.toContain('AmazonEKS_CNI_Policy');
    const pol = Object.entries(t.cluster.findResources('AWS::IAM::Policy')).find(([k]) => k.startsWith('VpcCniPolicy'));
    const st = pol![1].Properties.PolicyDocument.Statement;
    const mut = st.find((x: any) => x.Sid === 'EniInCiVpc');
    expect(mut.Condition.ArnEquals['ec2:Vpc']).toBeDefined();
    for (const x of st) {
      if (x.Sid === 'Describe') continue;
      expect(x.Condition).toBeDefined();
    }
  });
  test('Karpenter instance-profile mutations are tag-scoped to this cluster', () => {
    const pol = Object.entries(t.cluster.findResources('AWS::IAM::Policy')).find(([k]) => k.startsWith('KarpenterControllerRole'));
    const st = pol![1].Properties.PolicyDocument.Statement;
    const mut = st.filter((x: any) => JSON.stringify(x.Action).match(/RemoveRoleFromInstanceProfile|DeleteInstanceProfile|AddRoleToInstanceProfile|CreateInstanceProfile/));
    expect(mut.length).toBeGreaterThan(0);
    for (const x of mut) expect(JSON.stringify(x.Condition)).toContain('kubernetes.io/cluster/llmsafespaces-ci');
  });
  test('CI node inline policy is limited to ECR pull-through import', () => {
    const pols = t.cluster.findResources('AWS::IAM::Policy');
    const nodePol = Object.entries(pols).find(([k]) => k.startsWith('CiNodeRole'));
    expect(nodePol).toBeDefined();
    const allow = nodePol![1].Properties.PolicyDocument.Statement.filter((s: any) => s.Effect === 'Allow').map((s: any) => s.Action);
    expect(JSON.stringify(allow)).toBe(JSON.stringify([['ecr:BatchImportUpstreamImage', 'ecr:CreateRepository'], 'ec2:DescribeInstances']));
  });
  test('system nodes: IMDSv2 required, hop limit 1', () => {
    t.cluster.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: { MetadataOptions: { HttpTokens: 'required', HttpPutResponseHopLimit: 1 } },
    });
  });
  test('VPC CNI uses IRSA and enforces NetworkPolicy', () => {
    t.cluster.hasResourceProperties('AWS::EKS::Addon', {
      AddonName: 'vpc-cni',
      ServiceAccountRoleArn: Match.anyValue(),
      ConfigurationValues: Match.stringLikeRegexp('"enableNetworkPolicy":"true"'),
    });
  });
  test('public API endpoint restricted to operator CIDRs', () => {
    const json = JSON.stringify(t.cluster.toJSON());
    expect(json).toContain('203.0.113.7/32');
    expect(json).not.toContain('0.0.0.0/0"]');
  });
  test('Flux vars pin kube-dns and cache ClusterIPs for NetworkPolicies', () => {
    const json = JSON.stringify(t.cluster.toJSON());
    expect(json).toContain('\\"KUBE_DNS_IP\\":\\"172.20.0.10\\"');
    expect(json).toContain('\\"ZOT_SVC_IP\\":\\"172.20.200.10\\"');
    expect(json).toContain('\\"ATHENS_SVC_IP\\":\\"172.20.200.11\\"');
    expect(json).toContain('./ci-cluster/flux');
  });
  test('no Pod Identity agent add-on', () => {
    const addons = t.cluster.findResources('AWS::EKS::Addon');
    expect(JSON.stringify(addons)).not.toContain('eks-pod-identity-agent');
  });
});

describe('req 7: monitoring', () => {
  test('control-plane audit logs on, 30-day retention', () => {
    const json = JSON.stringify(t.cluster.toJSON());
    expect(json).toMatch(/"audit"/);
    t.cluster.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: '/aws/eks/llmsafespaces-ci/cluster', RetentionInDays: 30 });
  });
  test('GuardDuty EKS audit + runtime monitoring in the dedicated account', () => {
    t.security.hasResourceProperties('AWS::GuardDuty::Detector', {
      Features: Match.arrayWith([
        Match.objectLike({ Name: 'EKS_AUDIT_LOGS', Status: 'ENABLED' }),
        Match.objectLike({ Name: 'RUNTIME_MONITORING', Status: 'ENABLED' }),
      ]),
    });
  });
  test('no budget by default (owner decision 2027-01-01)', () => {
    t.security.resourceCountIs('AWS::Budgets::Budget', 0);
  });
  test('budget with actual + forecast alerts when opted in', () => {
    synth({ 'llmsafespaces-ci:budgetEnabled': 'true' }).security.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: { BudgetLimit: { Amount: 2000, Unit: 'USD' }, TimeUnit: 'MONTHLY' },
      NotificationsWithSubscribers: Match.arrayWith([
        Match.objectLike({ Notification: Match.objectLike({ NotificationType: 'FORECASTED' }) }),
      ]),
    });
  });
  test('shared-account fallback: no second detector, budget filtered by tag', () => {
    const s = synth({ ...SHARED, 'llmsafespaces-ci:budgetEnabled': 'true' });
    s.security.resourceCountIs('AWS::GuardDuty::Detector', 0);
    s.cluster.hasResourceProperties('AWS::EKS::Addon', { AddonName: 'aws-guardduty-agent' });
    s.cluster.hasResourceProperties('AWS::EC2::VPCEndpoint', { ServiceName: 'com.amazonaws.us-west-2.guardduty-data', PrivateDnsEnabled: true });
    t.cluster.resourceCountIs('AWS::EC2::VPCEndpoint', 0);
    s.security.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: { CostFilters: { TagKeyValue: ['user:project$llmsafespaces-ci'] } },
    });
  });
});

describe('req 7: GuardDuty suppression (owner-approved 2027-01-01)', () => {
  const CRITERION = {
    type: { Eq: ['PrivilegeEscalation:Runtime/ContainerMountsHostDirectory'] },
    'resource.eksClusterDetails.name': { Eq: ['llmsafespaces-ci'] },
    'resource.kubernetesDetails.kubernetesWorkloadDetails.namespace': { Eq: ['arc-runners'] },
  };
  const filters = (tpl: Template) => Object.values(tpl.findResources('AWS::GuardDuty::Filter'));
  test('exactly one filter: one finding type, one cluster, one namespace, archive', () => {
    for (const tpl of [t.security, synth(SHARED).security]) {
      const f = filters(tpl);
      expect(f).toHaveLength(1);
      expect(f[0].Properties.Action).toBe('ARCHIVE');
      // Exact match: no extra criterion, no second value in any Eq list.
      expect(f[0].Properties.FindingCriteria).toEqual({ Criterion: CRITERION });
      // GuardDuty's description character set (a '§' failed the first
      // deploy with "description is invalid").
      expect(f[0].Properties.Description).toMatch(/^[A-Za-z0-9\s\-.:_(){}[\]/]{1,512}$/);
    }
  });
  test('dedicated account: attached to the stack\'s own detector', () => {
    const f = filters(t.security)[0];
    expect(JSON.stringify(f.Properties.DetectorId)).toMatch(/Fn::GetAtt.*Detector.*Id/);
  });
  test('NewBinaryExecuted, DockerSocketAccessed and SuspiciousCommand are never suppressed (owner 2027-01-01 3:02 AM PT)', () => {
    for (const tpl of [t.security, synth(SHARED).security]) {
      const json = JSON.stringify(filters(tpl));
      for (const never of [
        'Execution:Runtime/NewBinaryExecuted',
        'PrivilegeEscalation:Runtime/DockerSocketAccessed',
        'Execution:Runtime/SuspiciousCommand',
      ]) {
        expect(json).not.toContain(never);
      }
    }
    expect(CI_SUPPRESSED_FINDING_TYPES).not.toContain('Execution:Runtime/NewBinaryExecuted');
    for (const never of CI_NEVER_SUPPRESS) expect(CI_SUPPRESSED_FINDING_TYPES).not.toContain(never);
  });
  test('shared account: attached to the existing detector from context', () => {
    expect(filters(synth(SHARED).security)[0].Properties.DetectorId).toBe(SHARED['llmsafespaces-ci:guardDutyDetectorId']);
  });
  test('shared account requires a valid detector id', () => {
    expect(() => synth({ 'llmsafespaces-ci:sharedAccount': 'true' })).toThrow(/guardDutyDetectorId/);
    expect(() => synth({ ...SHARED, 'llmsafespaces-ci:guardDutyDetectorId': 'nope' })).toThrow(/32-character/);
  });
});

describe('config validation', () => {
  test('rejects a wide public-endpoint CIDR', () => {
    expect(() => synth({ 'llmsafespaces-ci:apiAllowedCidrs': '0.0.0.0/0' })).toThrow(/wider than \/16/);
  });
  test('requires an account id', () => {
    expect(() => synth({ 'llmsafespaces-ci:account': 'nope' })).toThrow(/12-digit/);
  });
});
