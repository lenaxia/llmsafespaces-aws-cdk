import * as cdk from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as guardduty from 'aws-cdk-lib/aws-guardduty';
import { Construct } from 'constructs';

import { CI_CLUSTER_NAME, CI_PROJECT_TAG, CiConfig } from './config';

export interface CiSecurityStackProps extends cdk.StackProps {
  readonly config: CiConfig;
}

/**
 * Account-level monitoring for the CI account: GuardDuty (EKS audit logs +
 * EKS runtime monitoring with the managed agent) and an AWS Budget.
 *
 * In shared-account fallback mode the detector is NOT created (prod's
 * detector already exists and there can be only one per account/region);
 * DESIGN §2 lists the manual step. The budget then filters on the
 * `project` cost allocation tag, which must be activated in Billing.
 *
 * One GuardDuty suppression filter (owner-approved 2027-01-01), limited to
 * the llmsafespaces-ci cluster's arc-runners namespace and to the four
 * runtime finding types that ordinary CI jobs raise there by design
 * (CI_SUPPRESSED_FINDING_TYPES). Every other finding type, namespace and
 * cluster still alerts. DESIGN §10 records the residual risk.
 */
/**
 * Runtime findings every CI job raises in arc-runners by design, each seen
 * on the first self-hosted runs (2026-12-31 / 2027-01-01):
 * - ContainerMountsHostDirectory: kind in the privileged DinD sidecar
 *   mounts host paths on every kind job.
 * - DockerSocketAccessed: the runner talks to its DinD sidecar's socket.
 * - SuspiciousCommand: `kubectl exec` into the job's own kind cluster.
 * - NewBinaryExecuted: jobs download and run tools (kind, helm, opencode,
 *   go-built test binaries).
 */
export const CI_SUPPRESSED_FINDING_TYPES = [
  'PrivilegeEscalation:Runtime/ContainerMountsHostDirectory',
  'PrivilegeEscalation:Runtime/DockerSocketAccessed',
  'Execution:Runtime/SuspiciousCommand',
  'Execution:Runtime/NewBinaryExecuted',
];

export class CiSecurityStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: CiSecurityStackProps) {
    super(scope, id, props);
    const cfg = props.config;

    let detectorId = cfg.guardDutyDetectorId;
    if (!cfg.sharedAccount) {
      const detector = new guardduty.CfnDetector(this, 'Detector', {
        enable: true,
        findingPublishingFrequency: 'FIFTEEN_MINUTES',
        features: [
          { name: 'EKS_AUDIT_LOGS', status: 'ENABLED' },
          {
            name: 'RUNTIME_MONITORING',
            status: 'ENABLED',
            additionalConfiguration: [{ name: 'EKS_ADDON_MANAGEMENT', status: 'ENABLED' }],
          },
        ],
      });
      detectorId = detector.attrId;
    }

    new guardduty.CfnFilter(this, 'SuppressArcRunnersJobRuntime', {
      detectorId,
      name: 'llmsafespaces-ci-arc-runners-job-runtime',
      // GuardDuty allows only alphanumerics, whitespace and - . : _ ( ) { } [ ] /
      // in a filter description; the '§' in the first version failed
      // CreateFilter with "description is invalid". Keep it plain ASCII.
      description:
        'Archive four runtime finding types from cluster llmsafespaces-ci namespace arc-runners only: kind host mounts and DinD socket access and kubectl exec into the job kind cluster and newly downloaded job binaries are expected CI behaviour (docs/ci-runners/DESIGN.md section 10).',
      action: 'ARCHIVE',
      rank: 1,
      findingCriteria: {
        // CloudFormation criterion JSON (passed through as-is): every
        // condition must match, so the filter only ever covers these four
        // finding types in this one namespace of this one cluster.
        criterion: {
          type: { Eq: [...CI_SUPPRESSED_FINDING_TYPES] },
          'resource.eksClusterDetails.name': { Eq: [CI_CLUSTER_NAME] },
          'resource.kubernetesDetails.kubernetesWorkloadDetails.namespace': { Eq: ['arc-runners'] },
        },
      },
    });

    if (!cfg.budgetEnabled) return;
    if (!cfg.alertEmail) throw new Error('llmsafespaces-ci:alertEmail is required when budgetEnabled=true');

    const notify = (type: 'ACTUAL' | 'FORECASTED', threshold: number) => ({
      notification: {
        notificationType: type,
        comparisonOperator: 'GREATER_THAN',
        threshold,
        thresholdType: 'PERCENTAGE',
      },
      subscribers: [{ subscriptionType: 'EMAIL', address: cfg.alertEmail }],
    });

    new budgets.CfnBudget(this, 'MonthlyBudget', {
      budget: {
        budgetName: 'llmsafespaces-ci-monthly',
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: cfg.monthlyBudgetUsd, unit: 'USD' },
        ...(cfg.sharedAccount
          ? { costFilters: { TagKeyValue: [`user:project$${CI_PROJECT_TAG}`] } }
          : {}),
      },
      notificationsWithSubscribers: [
        notify('ACTUAL', 50),
        notify('ACTUAL', 80),
        notify('ACTUAL', 100),
        notify('FORECASTED', 100),
      ],
    });
  }
}
