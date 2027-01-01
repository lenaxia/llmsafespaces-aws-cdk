import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';

import { GD_ALERTS_TEST_SOURCE, GD_CONFIG_EVENT_NAMES, GuardDutyAlertsStack } from '../lib/guardduty-alerts-stack';

// Pins the properties docs/guardduty/PRE-CHANGE-RISK-CHECKLIST.md §5 relies on.

function synth(queryLogVpcId?: string) {
  const app = new cdk.App();
  const stack = new GuardDutyAlertsStack(app, 'GdAlerts', {
    env: { account: '111111111111', region: 'us-west-2' },
    alertEmail: 'alerts@example.invalid',
    detectorId: '0123456789abcdef0123456789abcdef',
    queryLogVpcId,
  });
  return Template.fromStack(stack);
}

const t = synth('vpc-0123456789abcdef0');

test('never creates or changes anything GuardDuty-side', () => {
  const types = Object.values(t.toJSON().Resources as Record<string, { Type: string }>).map(r => r.Type);
  expect(types.filter(x => x.startsWith('AWS::GuardDuty::'))).toEqual([]);
});

test('digest Lambda can only read GuardDuty', () => {
  const policies = t.findResources('AWS::IAM::Policy');
  const gdActions = Object.values(policies).flatMap((p: any) =>
    p.Properties.PolicyDocument.Statement.flatMap((s: any) => [].concat(s.Action)))
    .filter((a: string) => a.startsWith('guardduty:'));
  expect(new Set(gdActions)).toEqual(new Set(['guardduty:ListFindings', 'guardduty:GetFindings', 'guardduty:ListFilters', 'guardduty:GetFilter']));
});

test('topic is KMS-encrypted with a rotating CMK and emails the owner', () => {
  t.hasResourceProperties('AWS::SNS::Topic', { TopicName: 'llmsafespaces-guardduty-alerts', KmsMasterKeyId: Match.anyValue() });
  t.hasResourceProperties('AWS::KMS::Key', { EnableKeyRotation: true });
  t.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'alerts@example.invalid' });
});

test('topic policy: TLS only, and Publish denied to every principal but our publishers', () => {
  const doc = JSON.stringify(t.findResources('AWS::SNS::TopicPolicy'));
  expect(doc).toContain('aws:SecureTransport');
  t.hasResourceProperties('AWS::SNS::TopicPolicy', {
    PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({
      Sid: 'DenyPublishExceptOurPublishers', Effect: 'Deny', Action: 'sns:Publish',
      Condition: { StringNotEquals: { 'aws:PrincipalArn': Match.anyValue() }, Null: { 'aws:PrincipalServiceName': 'true' } },
    })]) },
  });
  // events.amazonaws.com is not a publisher: EventBridge goes through the state machine.
  expect(doc).not.toContain('events.amazonaws.com'); // (the KMS key lets EventBridge write the DLQ; the topic does not)
});

test('formatter is an Express state machine targeted by R1-R4 and R6 with a DLQ', () => {
  t.hasResourceProperties('AWS::StepFunctions::StateMachine', { StateMachineType: 'EXPRESS' });
  const rules = t.findResources('AWS::Events::Rule');
  const withSfn = Object.values(rules).filter((r: any) => (r.Properties.Targets ?? [])
    .some((x: any) => JSON.stringify(x.Arn).includes('Formatter') && x.DeadLetterConfig));
  expect(withSfn).toHaveLength(5);
});

test('rule patterns: all findings, attack sequences, malware, canary, config changes', () => {
  t.hasResourceProperties('AWS::Events::Rule', { Name: 'llmsafespaces-gd-r1-findings', EventPattern: {
    source: ['aws.guardduty'], 'detail-type': ['GuardDuty Finding'],
    detail: { type: [{ 'anything-but': { prefix: 'AttackSequence:' } }] } } });
  t.hasResourceProperties('AWS::Events::Rule', { Name: 'llmsafespaces-gd-r2-attack-sequence', EventPattern: {
    source: ['aws.guardduty'], 'detail-type': ['GuardDuty Finding'], detail: { type: [{ prefix: 'AttackSequence:' }] } } });
  t.hasResourceProperties('AWS::Events::Rule', { Name: 'llmsafespaces-gd-r3-malware-protection', EventPattern: {
    source: ['aws.guardduty'], 'detail-type': [{ prefix: 'GuardDuty Malware Protection' }] } });
  t.hasResourceProperties('AWS::Events::Rule', { Name: 'llmsafespaces-gd-r4-canary', EventPattern: { source: [GD_ALERTS_TEST_SOURCE] } });
  t.hasResourceProperties('AWS::Events::Rule', { Name: 'llmsafespaces-gd-r6-config-change', EventPattern: {
    source: ['aws.guardduty'], 'detail-type': ['AWS API Call via CloudTrail'],
    detail: { eventSource: ['guardduty.amazonaws.com'], eventName: [...GD_CONFIG_EVENT_NAMES] } } });
  t.hasResourceProperties('AWS::Events::Rule', { Name: 'llmsafespaces-gd-r5-archived-digest', ScheduleExpression: 'rate(1 hour)' });
  expect(GD_ALERTS_TEST_SOURCE.startsWith('aws.')).toBe(false);
});

test('log groups are KMS-encrypted with 30-day retention', () => {
  const lgs = Object.values(t.findResources('AWS::Logs::LogGroup')) as any[];
  expect(lgs.length).toBe(3);
  for (const lg of lgs) {
    expect(lg.Properties.RetentionInDays).toBe(30);
    expect(lg.Properties.KmsKeyId).toBeDefined();
  }
});

test('Resolver query logging on the given VPC only, with a log-group-scoped delivery policy', () => {
  t.resourceCountIs('AWS::Route53Resolver::ResolverQueryLoggingConfig', 1);
  t.hasResourceProperties('AWS::Route53Resolver::ResolverQueryLoggingConfigAssociation', { ResourceId: 'vpc-0123456789abcdef0' });
  t.resourceCountIs('AWS::Logs::ResourcePolicy', 1);
  const none = synth();
  none.resourceCountIs('AWS::Route53Resolver::ResolverQueryLoggingConfig', 0);
  none.resourceCountIs('AWS::Logs::ResourcePolicy', 0);
});
