import * as cdk from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as guardduty from 'aws-cdk-lib/aws-guardduty';
import { Construct } from 'constructs';

import { CI_PROJECT_TAG, CiConfig } from './config';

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
 */
export class CiSecurityStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: CiSecurityStackProps) {
    super(scope, id, props);
    const cfg = props.config;

    if (!cfg.sharedAccount) {
      new guardduty.CfnDetector(this, 'Detector', {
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
    }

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
