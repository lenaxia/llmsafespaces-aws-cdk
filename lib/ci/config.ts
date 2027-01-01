import * as cdk from 'aws-cdk-lib';

/**
 * Configuration for the CI-only runner cluster (bin/ci.ts). Read from CDK
 * context keys prefixed `llmsafespaces-ci:`. Deliberately separate from
 * lib/config.ts so nothing about the prod app can leak into this one.
 *
 * See docs/ci-runners/DESIGN.md.
 */
export interface CiConfig {
  /** Target account. Recommended: a dedicated Isengard account (DESIGN §2). */
  readonly account: string;
  readonly region: string;
  /**
   * true = fallback mode: the CI cluster shares an account with prod.
   * Skips the account-wide GuardDuty detector (one detector per account;
   * prod's already exists) and filters the Budget by the
   * `project=llmsafespaces-ci` cost allocation tag instead of the whole
   * account.
   */
  readonly sharedAccount: boolean;
  /** IAM role ARN granted cluster-admin via an EKS access entry. */
  readonly adminRoleArn: string;
  /**
   * CIDRs allowed to reach the public EKS endpoint. Must be operator
   * addresses only: the NAT instances' public IPs must never be in this
   * list, or runner pods could reach the API through the NAT.
   */
  readonly apiAllowedCidrs: readonly string[];
  /** Budget alert recipient (only used when budgetEnabled). */
  readonly alertEmail: string;
  /**
   * Create the AWS Budget + email alerts. Default false: owner decision
   * 2027-01-01 6:44 PM PT ("cost isn't a concern, do not create the
   * budget"). Opt in with -c llmsafespaces-ci:budgetEnabled=true.
   */
  readonly budgetEnabled: boolean;
  /** Monthly AWS Budget limit in USD (only when budgetEnabled). */
  readonly monthlyBudgetUsd: number;
  readonly vpcCidr: string;
  /** Kubernetes Service CIDR (fixed so NetworkPolicies can exclude it). */
  readonly serviceCidr: string;
  /** NAT instance type (arm64). */
  readonly natInstanceType: string;
  /** System node group instance type (arm64, On-Demand). */
  readonly systemInstanceType: string;
  readonly opsRepoUrl: string;
  readonly opsRepoBranch: string;
  /** Karpenter Helm chart version. */
  readonly karpenterVersion: string;
  /**
   * The existing GuardDuty detector ID. Required in shared-account mode,
   * where the detector is not CloudFormation-managed, so CiSecurity can
   * attach the CI suppression filter to it. Ignored otherwise (the stack's
   * own detector is used).
   */
  readonly guardDutyDetectorId: string;
}

export const CI_CLUSTER_NAME = 'llmsafespaces-ci';
export const CI_PROJECT_TAG = 'llmsafespaces-ci';
/** Fixed so the Flux-managed EC2NodeClass can name it. */
export const CI_KARPENTER_NODE_ROLE_NAME = 'LlmSafeSpacesCi-KarpenterNode';

const P = 'llmsafespaces-ci:';

function str(app: cdk.App, key: string, dflt?: string): string {
  const v = app.node.tryGetContext(P + key);
  if (v === undefined || v === null || v === '') {
    if (dflt === undefined) {
      throw new Error(`Missing required CDK context '${P}${key}' (see docs/ci-runners/DESIGN.md)`);
    }
    return dflt;
  }
  return String(v);
}

function list(app: cdk.App, key: string): string[] {
  const v = app.node.tryGetContext(P + key);
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === 'string' && v.length > 0) return v.split(',').map((s) => s.trim()).filter(Boolean);
  throw new Error(`Missing required CDK context '${P}${key}' (list of CIDRs)`);
}

export function resolveCiConfig(app: cdk.App): CiConfig {
  const account = str(app, 'account');
  if (!/^\d{12}$/.test(account)) throw new Error(`${P}account must be a 12-digit AWS account ID`);

  const apiAllowedCidrs = list(app, 'apiAllowedCidrs');
  for (const c of apiAllowedCidrs) {
    if (!/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(c)) throw new Error(`${P}apiAllowedCidrs: '${c}' is not an IPv4 CIDR`);
    const bits = Number(c.split('/')[1]);
    if (bits < 16) {
      throw new Error(`${P}apiAllowedCidrs: '${c}' is wider than /16; the public EKS endpoint must be limited to operator addresses`);
    }
  }

  const budget = Number(str(app, 'monthlyBudgetUsd', '2000'));
  if (!Number.isFinite(budget) || budget <= 0) throw new Error(`${P}monthlyBudgetUsd must be a positive number`);

  const budgetFlag = str(app, 'budgetEnabled', 'false');
  if (budgetFlag !== 'true' && budgetFlag !== 'false') throw new Error(`${P}budgetEnabled must be true or false`);

  const shared = str(app, 'sharedAccount', 'false');
  if (shared !== 'true' && shared !== 'false') throw new Error(`${P}sharedAccount must be true or false`);

  const guardDutyDetectorId = shared === 'true' ? str(app, 'guardDutyDetectorId') : str(app, 'guardDutyDetectorId', '');
  if (guardDutyDetectorId !== '' && !/^[0-9a-f]{32}$/.test(guardDutyDetectorId)) {
    throw new Error(`${P}guardDutyDetectorId must be a 32-character lowercase hex GuardDuty detector ID`);
  }

  return {
    account,
    region: str(app, 'region', 'us-west-2'),
    sharedAccount: shared === 'true',
    adminRoleArn: str(app, 'adminRoleArn'),
    apiAllowedCidrs,
    alertEmail: str(app, 'alertEmail', ''),
    budgetEnabled: budgetFlag === 'true',
    monthlyBudgetUsd: budget,
    vpcCidr: str(app, 'vpcCidr', '10.60.0.0/16'),
    serviceCidr: str(app, 'serviceCidr', '172.20.0.0/16'),
    natInstanceType: str(app, 'natInstanceType', 'c7gn.medium'),
    systemInstanceType: str(app, 'systemInstanceType', 't4g.large'),
    opsRepoUrl: str(app, 'opsRepoUrl', 'https://github.com/lenaxia/llmsafespaces-ops-prod'),
    opsRepoBranch: str(app, 'opsRepoBranch', 'main'),
    karpenterVersion: str(app, 'karpenterVersion', '1.16.0'),
    guardDutyDetectorId,
  };
}
