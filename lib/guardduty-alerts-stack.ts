import * as cdk from 'aws-cdk-lib';
import * as cw from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53resolver from 'aws-cdk-lib/aws-route53resolver';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

/** Source used by the canary rule. `aws.*` sources are reserved for AWS, so
 * a test event with this source can never look like a real GuardDuty event. */
export const GD_ALERTS_TEST_SOURCE = 'llmsafespaces.gd-alerts-test';

/** GuardDuty control-plane calls that can hide or change findings (R6). */
export const GD_CONFIG_EVENT_NAMES = [
  'CreateFilter', 'UpdateFilter', 'DeleteFilter',
  'ArchiveFindings', 'UnarchiveFindings',
  'UpdateDetector', 'UpdateMalwareScanSettings', 'DeleteDetector',
  'CreateSampleFindings', 'UpdateOrganizationConfiguration',
] as const;

export interface GuardDutyAlertsStackProps extends cdk.StackProps {
  /** Email that receives every alert. */
  readonly alertEmail: string;
  /** The account's existing GuardDuty detector (read only; never modified). */
  readonly detectorId: string;
  /**
   * VPC to attach Route 53 Resolver query logging to (the prod VPC). Passed
   * as a plain ID on purpose: referencing the Network stack's VPC would add
   * an export to that stack, and this stack must not change any other stack.
   * Omit to skip query logging.
   */
  readonly queryLogVpcId?: string;
  /** Retention for every log group here. Default 30 days. */
  readonly logRetention?: logs.RetentionDays;
}

/**
 * Durable GuardDuty alerting (docs/guardduty/PRE-CHANGE-RISK-CHECKLIST.md §5).
 * Purely additive and read-only toward GuardDuty: no detector, filter,
 * feature or finding is created or changed here.
 *
 *   R1 every GuardDuty finding (except attack sequences)   ┐
 *   R2 AttackSequence:* findings                           │ EventBridge →
 *   R3 GuardDuty Malware Protection events                 ├ Step Functions Express
 *   R4 canary (custom test source only)                    │ (formats subject) →
 *   R6 GuardDuty config-change API calls (CloudTrail)      ┘ SNS (KMS) → email
 *   R5 hourly Lambda: findings archived in the last hour (suppressed findings
 *      never reach EventBridge) + the current filter list → SNS
 *   Alarms on the alert path itself (failed rule invocations, failed
 *      executions, Lambda errors, DLQ depth) → SNS
 *   Route 53 Resolver query logging for the prod VPC → CloudWatch Logs (KMS),
 *      so a DNS finding on a CoreDNS node can be traced to the asking pod IP.
 */
export class GuardDutyAlertsStack extends cdk.Stack {
  public readonly topic: sns.Topic;
  public readonly stateMachine: sfn.StateMachine;

  constructor(scope: Construct, id: string, props: GuardDutyAlertsStackProps) {
    super(scope, id, props);
    const retention = props.logRetention ?? logs.RetentionDays.ONE_MONTH;
    const logGroupPrefix = '/llmsafespaces/gd-alerts';

    // ---- Encryption ------------------------------------------------------
    // A customer-managed key: the AWS-managed aws/sns key can't be granted to
    // service principals (CloudWatch alarms) or used with a key policy we
    // control.
    const key = new kms.Key(this, 'AlertsKey', {
      alias: 'alias/llmsafespaces-guardduty-alerts',
      description: 'Encrypts the GuardDuty alerts topic, DLQ and log groups',
      enableKeyRotation: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    // CloudWatch Logs encrypts our log groups with this key; scoped to our
    // log groups (names under /llmsafespaces/ or /aws/vendedlogs/llmsafespaces-).
    key.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'CloudWatchLogsForOurLogGroups',
      principals: [new iam.ServicePrincipal(`logs.${this.region}.amazonaws.com`)],
      actions: ['kms:Encrypt*', 'kms:Decrypt*', 'kms:ReEncrypt*', 'kms:GenerateDataKey*', 'kms:Describe*'],
      resources: ['*'],
      conditions: {
        ArnLike: {
          'kms:EncryptionContext:aws:logs:arn': [
            `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:/llmsafespaces/*`,
            `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:/aws/vendedlogs/llmsafespaces-*`,
          ],
        },
      },
    }));
    // EventBridge writes undeliverable events to the KMS-encrypted DLQ.
    key.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'EventBridgeDlq',
      principals: [new iam.ServicePrincipal('events.amazonaws.com')],
      actions: ['kms:GenerateDataKey*', 'kms:Decrypt'],
      resources: ['*'],
      conditions: {
        StringEquals: { 'aws:SourceAccount': this.account },
        ArnLike: { 'aws:SourceArn': `arn:${this.partition}:events:${this.region}:${this.account}:rule/llmsafespaces-gd-*` },
      },
    }));
    // CloudWatch alarms publish to the encrypted topic (alerts on the alert
    // path itself). Scoped to this account's alarms with our name prefix.
    key.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'CloudWatchAlarmsPublish',
      principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
      actions: ['kms:GenerateDataKey*', 'kms:Decrypt'],
      resources: ['*'],
      conditions: {
        StringEquals: { 'aws:SourceAccount': this.account },
        ArnLike: { 'aws:SourceArn': `arn:${this.partition}:cloudwatch:${this.region}:${this.account}:alarm:llmsafespaces-gd-alerts-*` },
      },
    }));

    // ---- Topic -----------------------------------------------------------
    this.topic = new sns.Topic(this, 'AlertsTopic', {
      topicName: 'llmsafespaces-guardduty-alerts',
      displayName: 'LLMSafeSpaces GuardDuty',
      masterKey: key,
      enforceSSL: true,
    });
    this.topic.addSubscription(new snsSubs.EmailSubscription(props.alertEmail));

    // ---- R5 digest Lambda (archived findings in the last hour) ------------
    const digestLogs = new logs.LogGroup(this, 'DigestLogs', {
      logGroupName: `${logGroupPrefix}/archived-digest`,
      retention,
      encryptionKey: key,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const digestFn = new lambda.Function(this, 'ArchivedDigest', {
      description: 'Hourly: emails GuardDuty findings archived in the last hour (suppressed findings never reach EventBridge)',
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      timeout: cdk.Duration.minutes(2),
      memorySize: 256,
      logGroup: digestLogs,
      environment: {
        DETECTOR_ID: props.detectorId,
        TOPIC_ARN: this.topic.topicArn,
        WINDOW_MINUTES: '65', // 5 min overlap so a late update is never missed
      },
      code: lambda.Code.fromInline(DIGEST_CODE),
    });
    const detectorArn = `arn:${this.partition}:guardduty:${this.region}:${this.account}:detector/${props.detectorId}`;
    digestFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ReadGuardDutyOnly',
      actions: ['guardduty:ListFindings', 'guardduty:GetFindings', 'guardduty:ListFilters', 'guardduty:GetFilter'],
      // ListFindings/GetFindings authorize on detector/<id>/findings, filters on
      // detector/<id>/filter/<name>: scope to this one detector's sub-resources.
      resources: [detectorArn, `${detectorArn}/*`],
    }));
    this.topic.grantPublish(digestFn);
    new events.Rule(this, 'R5ArchivedDigestSchedule', {
      ruleName: 'llmsafespaces-gd-r5-archived-digest',
      description: 'Hourly archived-findings digest',
      schedule: events.Schedule.rate(cdk.Duration.hours(1)),
      targets: [new targets.LambdaFunction(digestFn, { retryAttempts: 2 })],
    });

    // ---- Formatter state machine (R1-R4, R6) -----------------------------
    const sfnLogs = new logs.LogGroup(this, 'FormatterLogs', {
      // /aws/vendedlogs/ prefix: Step Functions log delivery then needs no
      // account-wide CloudWatch Logs resource policy.
      logGroupName: '/aws/vendedlogs/llmsafespaces-gd-alert-formatter',
      retention,
      encryptionKey: key,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.stateMachine = new sfn.StateMachine(this, 'Formatter', {
      stateMachineName: 'llmsafespaces-gd-alert-formatter',
      stateMachineType: sfn.StateMachineType.EXPRESS,
      definitionBody: sfn.DefinitionBody.fromString(JSON.stringify(formatterDefinition(this.topic.topicArn, this.region))),
      logs: { destination: sfnLogs, level: sfn.LogLevel.ERROR, includeExecutionData: false },
      tracingEnabled: false,
    });
    this.topic.grantPublish(this.stateMachine);

    // ---- Topic policy: only our two publishers and our alarms -------------
    const publisherArns = [digestFn.role!.roleArn, this.stateMachine.role.roleArn];
    this.topic.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'AllowOurAlarms',
      principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
      actions: ['sns:Publish'],
      resources: [this.topic.topicArn],
      conditions: {
        StringEquals: { 'aws:SourceAccount': this.account },
        ArnLike: { 'aws:SourceArn': `arn:${this.partition}:cloudwatch:${this.region}:${this.account}:alarm:llmsafespaces-gd-alerts-*` },
      },
    }));
    // Nobody else in the account (Admin included) may inject messages. Service
    // principals carry aws:PrincipalServiceName and are governed by the Allow
    // above, so the Null condition leaves them out of this Deny.
    this.topic.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'DenyPublishExceptOurPublishers',
      effect: iam.Effect.DENY,
      principals: [new iam.AnyPrincipal()],
      actions: ['sns:Publish'],
      resources: [this.topic.topicArn],
      conditions: {
        StringNotEquals: { 'aws:PrincipalArn': publisherArns },
        Null: { 'aws:PrincipalServiceName': 'true' },
      },
    }));

    // ---- Rules → state machine -------------------------------------------
    const dlq = new sqs.Queue(this, 'RulesDlq', {
      queueName: 'llmsafespaces-gd-alerts-dlq',
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: key,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(14),
    });
    const sfnTarget = () => new targets.SfnStateMachine(this.stateMachine, {
      deadLetterQueue: dlq,
      retryAttempts: 185,
      maxEventAge: cdk.Duration.hours(24),
    });

    const rules: events.Rule[] = [];
    rules.push(new events.Rule(this, 'R1Findings', {
      ruleName: 'llmsafespaces-gd-r1-findings',
      description: 'Every GuardDuty finding except attack sequences, all severities',
      eventPattern: {
        source: ['aws.guardduty'],
        detailType: ['GuardDuty Finding'],
        detail: { type: [{ 'anything-but': { prefix: 'AttackSequence:' } }] },
      },
      targets: [sfnTarget()],
    }));
    rules.push(new events.Rule(this, 'R2AttackSequence', {
      ruleName: 'llmsafespaces-gd-r2-attack-sequence',
      description: 'GuardDuty AttackSequence:* findings',
      eventPattern: {
        source: ['aws.guardduty'],
        detailType: ['GuardDuty Finding'],
        detail: { type: [{ prefix: 'AttackSequence:' }] },
      },
      targets: [sfnTarget()],
    }));
    rules.push(new events.Rule(this, 'R3MalwareProtection', {
      ruleName: 'llmsafespaces-gd-r3-malware-protection',
      description: 'GuardDuty Malware Protection scan results and status events',
      eventPattern: {
        source: ['aws.guardduty'],
        detailType: [{ prefix: 'GuardDuty Malware Protection' }] as unknown as string[],
      },
      targets: [sfnTarget()],
    }));
    rules.push(new events.Rule(this, 'R4Canary', {
      ruleName: 'llmsafespaces-gd-r4-canary',
      description: `Test path: only events with source ${GD_ALERTS_TEST_SOURCE}`,
      eventPattern: { source: [GD_ALERTS_TEST_SOURCE] },
      targets: [sfnTarget()],
    }));
    rules.push(new events.Rule(this, 'R6ConfigChange', {
      ruleName: 'llmsafespaces-gd-r6-config-change',
      description: 'GuardDuty filter, archive, detector and sample-finding API calls (CloudTrail)',
      eventPattern: {
        source: ['aws.guardduty'],
        detailType: ['AWS API Call via CloudTrail'],
        detail: { eventSource: ['guardduty.amazonaws.com'], eventName: [...GD_CONFIG_EVENT_NAMES] },
      },
      targets: [sfnTarget()],
    }));

    // ---- Alarms on the alert path ----------------------------------------
    const alarmAction = new cwActions.SnsAction(this.topic);
    const alarm = (idSuffix: string, metric: cw.IMetric, desc: string) => {
      const a = new cw.Alarm(this, `Alarm${idSuffix}`, {
        alarmName: `llmsafespaces-gd-alerts-${idSuffix.toLowerCase()}`,
        alarmDescription: desc,
        metric,
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cw.TreatMissingData.NOT_BREACHING,
      });
      a.addAlarmAction(alarmAction);
    };
    rules.forEach(r => alarm(`${r.node.id}Failed`, new cw.Metric({
      namespace: 'AWS/Events', metricName: 'FailedInvocations',
      dimensionsMap: { RuleName: r.ruleName }, statistic: 'Sum', period: cdk.Duration.minutes(5),
    }), `EventBridge rule ${r.ruleName} failed to invoke the formatter`));
    alarm('FormatterFailed', this.stateMachine.metricFailed({ period: cdk.Duration.minutes(5), statistic: 'Sum' }),
      'GuardDuty alert formatter execution failed: an alert may not have been emailed');
    alarm('DigestErrors', digestFn.metricErrors({ period: cdk.Duration.hours(1), statistic: 'Sum' }),
      'Archived-findings digest Lambda errored');
    alarm('DlqNotEmpty', dlq.metricApproximateNumberOfMessagesVisible({ period: cdk.Duration.minutes(5), statistic: 'Maximum' }),
      'GuardDuty alert events landed in the DLQ');

    // ---- Route 53 Resolver query logging (prod VPC) ----------------------
    if (props.queryLogVpcId) {
      const qlGroup = new logs.LogGroup(this, 'ResolverQueryLogs', {
        logGroupName: '/aws/vendedlogs/llmsafespaces-route53-resolver-prod-vpc',
        retention,
        encryptionKey: key,
        removalPolicy: cdk.RemovalPolicy.RETAIN,
      });
      // Explicit, narrow delivery policy for this one log group, so Resolver
      // doesn't need to create the broad account-wide AWSLogDeliveryWrite one.
      const delivery = new logs.ResourcePolicy(this, 'ResolverQueryLogsDelivery', {
        resourcePolicyName: 'llmsafespaces-route53-resolver-query-logs',
        policyStatements: [new iam.PolicyStatement({
          principals: [new iam.ServicePrincipal('delivery.logs.amazonaws.com')],
          actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
          resources: [`${qlGroup.logGroupArn}:log-stream:*`],
          conditions: {
            StringEquals: { 'aws:SourceAccount': this.account },
            ArnLike: { 'aws:SourceArn': `arn:${this.partition}:logs:${this.region}:${this.account}:*` },
          },
        })],
      });
      const qlConfig = new route53resolver.CfnResolverQueryLoggingConfig(this, 'ResolverQueryLogConfig', {
        name: 'llmsafespaces-prod-vpc-queries',
        destinationArn: qlGroup.logGroupArn,
      });
      qlConfig.node.addDependency(delivery);
      new route53resolver.CfnResolverQueryLoggingConfigAssociation(this, 'ResolverQueryLogAssociation', {
        resolverQueryLogConfigId: qlConfig.attrId,
        resourceId: props.queryLogVpcId,
      });
    }

    new cdk.CfnOutput(this, 'TopicArn', { value: this.topic.topicArn });
    new cdk.CfnOutput(this, 'StateMachineArn', { value: this.stateMachine.stateMachineArn });
    new cdk.CfnOutput(this, 'TestEventSource', { value: GD_ALERTS_TEST_SOURCE });
  }
}

/**
 * Express state machine (JSONata) that turns an EventBridge event into a
 * readable SNS email. EventBridge → SNS can't set a subject; this can.
 * Subject: at most 100 printable ASCII characters (SNS limit).
 */
export function formatterDefinition(topicArn: string, region: string): Record<string, unknown> {
  const subject = [
    '(',
    '$e := $states.input;',
    '$d := $e.detail;',
    "$dt := $e.`detail-type`;",
    `$test := $e.source = '${GD_ALERTS_TEST_SOURCE}' ? '[TEST] ' : '';`,
    '$sev := $number($d.severity);',
    "$lbl := $sev >= 9 ? 'CRITICAL' : ($sev >= 7 ? 'HIGH' : ($sev >= 4 ? 'MEDIUM' : 'LOW'));",
    "$res := $join([$d.resource.eksClusterDetails.name, $d.resource.kubernetesDetails.kubernetesWorkloadDetails.name, $d.resource.instanceDetails.instanceId], '/');",
    "$res := $res = '' ? ($d.service.detection.sequence.resources[0].name ? $d.service.detection.sequence.resources[0].name : $string($d.resource.resourceType)) : $res;",
    // role/session is enough in a subject; the full ARN is in the body
    "$who := $d.userIdentity.arn ? $join($split($d.userIdentity.arn, '/')[[1,2]], '/') : $string($d.userIdentity.type);",
    "$arch := $d.service.archived = true ? ' ARCHIVED' : '';",
    "$isAS := $substring($string($d.type), 0, 15) = 'AttackSequence:';",
    "$s := $dt = 'AWS API Call via CloudTrail'",
    "  ? '[GD CONFIG CHANGE] ' & $d.eventName & ' by ' & $who",
    "  : ($contains($string($dt), 'Malware Protection')",
    "    ? '[GD MALWARE] ' & $dt & ($d.scanStatus ? ' ' & $d.scanStatus : '') & ($d.scanResultDetails.scanResultStatus ? ' ' & $d.scanResultDetails.scanResultStatus : '')",
    "    : '[GD ' & $lbl & ' ' & $string($sev) & $arch & '] ' & ($isAS ? 'CRITICAL ATTACK SEQUENCE ' : '') & $d.type & ' on ' & $res);",
    "$substring($replace($test & $s, /[^ -~]/, '?'), 0, 100)",
    ')',
  ].join('\n');

  // Runs in the Publish state, whose input is { subject, event }.
  const message = [
    '(',
    '$e := $states.input.event;',
    '$d := $e.detail;',
    "$link := ($d.id and $e.`detail-type` = 'GuardDuty Finding')",
    `  ? 'Console: https://${region}.console.aws.amazon.com/guardduty/home?region=${region}#/findings?macros=all&fId=' & $d.id & '\\n'`,
    "  : '';",
    "$states.input.subject & '\\n\\n' & $link & 'Account: ' & $e.account & '  Region: ' & $e.region & '  Time: ' & $e.time & '\\n\\n' & $string($e, true)",
    ')',
  ].join('\n');

  return {
    Comment: 'Format a GuardDuty-related EventBridge event and publish it to the alerts topic',
    QueryLanguage: 'JSONata',
    StartAt: 'Format',
    States: {
      Format: {
        Type: 'Pass',
        Output: { subject: `{% ${subject} %}`, event: '{% $states.input %}' },
        Next: 'Publish',
      },
      Publish: {
        Type: 'Task',
        Resource: 'arn:aws:states:::sns:publish',
        Arguments: {
          TopicArn: topicArn,
          Subject: '{% $states.input.subject %}',
          Message: `{% ${message} %}`,
        },
        Retry: [{ ErrorEquals: ['States.ALL'], IntervalSeconds: 2, MaxAttempts: 4, BackoffRate: 2 }],
        End: true,
      },
    },
  };
}

const DIGEST_CODE = `
import json, os, time
import boto3

gd = boto3.client('guardduty')
sns = boto3.client('sns')

def _label(s):
    return 'CRITICAL' if s >= 9 else 'HIGH' if s >= 7 else 'MEDIUM' if s >= 4 else 'LOW'

def _resource(f):
    r = f.get('Resource', {})
    parts = [r.get('EksClusterDetails', {}).get('Name'),
             r.get('KubernetesDetails', {}).get('KubernetesWorkloadDetails', {}).get('Name'),
             r.get('InstanceDetails', {}).get('InstanceId')]
    return '/'.join(p for p in parts if p) or r.get('ResourceType', '?')

def handler(event, context):
    det = os.environ['DETECTOR_ID']
    since = int((time.time() - int(os.environ['WINDOW_MINUTES']) * 60) * 1000)
    crit = {'Criterion': {'service.archived': {'Eq': ['true']}, 'updatedAt': {'Gte': since}}}
    ids = []
    for page in gd.get_paginator('list_findings').paginate(DetectorId=det, FindingCriteria=crit):
        ids += page['FindingIds']
    if not ids:
        return {'archived': 0}
    findings = []
    for i in range(0, len(ids), 50):
        findings += gd.get_findings(DetectorId=det, FindingIds=ids[i:i + 50])['Findings']
    findings.sort(key=lambda f: f.get('Severity', 0), reverse=True)
    lines = [f"{len(findings)} GuardDuty finding(s) archived (suppressed or manually archived) and updated in the last {os.environ['WINDOW_MINUTES']} min.",
             'Suppressed findings are NOT sent to EventBridge, do NOT trigger malware scans and are NOT used for attack sequences.', '']
    for f in findings:
        s = f.get('Severity', 0)
        svc = f.get('Service', {})
        lines.append(f"[{_label(s)} {s}] {f['Type']} on {_resource(f)} count={svc.get('Count')} first={svc.get('EventFirstSeen')} last={svc.get('EventLastSeen')} id={f['Id']}")
    lines += ['', 'Current GuardDuty filters (real-time changes alert separately as [GD CONFIG CHANGE]):']
    for page in gd.get_paginator('list_filters').paginate(DetectorId=det):
        for name in page['FilterNames']:
            flt = gd.get_filter(DetectorId=det, FilterName=name)
            lines.append(f"- {name} action={flt.get('Action')} rank={flt.get('Rank')} criteria={json.dumps(flt.get('FindingCriteria', {}), sort_keys=True)}")
    top = findings[0]
    subject = f"[GD ARCHIVED DIGEST] {len(findings)} archived; top {_label(top.get('Severity', 0))} {top['Type']}"
    subject = ''.join(c if 32 <= ord(c) < 127 else '?' for c in subject)[:100]
    sns.publish(TopicArn=os.environ['TOPIC_ARN'], Subject=subject, Message='\\n'.join(lines)[:250000])
    return {'archived': len(findings)}
`;
