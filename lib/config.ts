import { Construct } from 'constructs';

/**
 * Deployment tier — controls HA posture (NAT redundancy, RDS Multi-AZ,
 * Valkey replicas, node group sizing). Read from context as
 * `llmsafespaces:tier`.
 *
 * `mvp`     — single-AZ, smallest viable, spot capacity. ~$200/mo.
 * `prod`    — multi-AZ, multi-NAT, RDS Multi-AZ, Valkey replicated, mixed
 *             on-demand+spot capacity. ~$700/mo.
 */
export type Tier = 'mvp' | 'prod';

/**
 * Per-image OCI reference for the chart's four images. Each can be
 * either an immutable digest (`@sha256:...`) or a mutable tag.
 *
 * Digests are strongly recommended because lenaxia/LLMSafeSpaces#454
 * garbage-collects timestamp tags after some retention window.
 */
export interface ImageRefs {
  readonly api: string;
  readonly controller: string;
  readonly frontend: string;
  readonly base: string;
}

/**
 * Resolved, validated configuration for an environment.
 *
 * Construction reads CDK context (cdk.context.json or `cdk deploy -c key=val`)
 * with the prefix `llmsafespaces:*`. Defaults are MVP-tier values that
 * make sense for a personal/dev deploy.
 */
export interface ResolvedConfig {
  /** AWS account ID (12 digits). Required. */
  readonly account: string;
  /** AWS region. Defaults to us-west-2. */
  readonly region: string;
  /** Public hostname for the ALB. Required. */
  readonly hostname: string;
  /** IAM role ARN granted cluster-admin via access entry. Required. */
  readonly adminRoleArn: string;
  /** AWS CLI profile name to suggest in operator-facing output. */
  readonly awsProfile: string;
  /** Deployment tier — drives HA posture. */
  readonly tier: Tier;
  /** Image references. */
  readonly imageRefs: ImageRefs;
  /** EC2 instance type strings for the EKS node group. */
  readonly nodeInstanceTypes: readonly string[];
  /** Whether to use spot capacity for node group. */
  readonly nodeSpot: boolean;
  /**
   * Whether to keep the original x86 managed node group. Default true
   * (unchanged behavior). Phase 5 of the Graviton migration runbook
   * flips this to false once every workload has soaked cleanly on the
   * arm64 node group -- removes the x86 group rather than leaving it
   * at desired=0, since an idle-but-present node group still costs
   * nothing but adds no value once the migration is done.
   */
  readonly x86NodeEnabled: boolean;
  /**
   * Whether to add a second, arm64 (Graviton) managed node group
   * alongside the existing x86 one. Off by default so existing
   * deployments are unaffected until explicitly opted in; the
   * Graviton migration runbook flips this once the gVisor installer
   * and every DaemonSet are confirmed arm64-ready.
   */
  readonly armNodeEnabled: boolean;
  /**
   * EC2 instance type strings for the arm64 node group (only used when
   * armNodeEnabled is true). Kept as its own list, the same way
   * nodeInstanceTypes is, rather than a hard-coded literal in
   * cluster-stack.ts -- so the Graviton family can be changed without
   * a code change, same as the x86 list already can be.
   */
  readonly armNodeInstanceTypes: readonly string[];
  /**
   * Whether to enable ElastiCache Valkey transit encryption + AUTH.
   * Off by default because lenaxia/LLMSafeSpaces#465 means the chart's
   * Redis client doesn't support TLS yet. Flip when that ships upstream.
   */
  readonly valkeyTls: boolean;
  /** GitOps repo URL (Flux GitRepository source). */
  readonly opsRepoUrl: string;
  /** GitOps repo branch / ref. */
  readonly opsRepoBranch: string;
  /** Monthly cost budget alarm threshold in USD. */
  readonly monthlyBudgetUsd: number;
  /** Email address for budget + fallback alerts. */
  readonly alertEmail: string;
  /**
   * Optional pre-provisioned ACM cert ARN. When set, PlatformStack
   * imports the cert instead of creating one. Recommended for prod so
   * the cert's lifecycle (SAN additions, revalidation) is decoupled
   * from the CDK stack — adding a SAN otherwise forces a full cert
   * replacement which stalls `cdk deploy` on manual DNS validation.
   *
   * Provision the cert once out-of-band (Terraform, console, or a
   * throwaway CDK stack), then set this. Leave unset for greenfield
   * deploys — CDK will create + validate a cert covering hostname +
   * `grafana.hostname`.
   */
  readonly certificateArn?: string;
}

const CTX = 'llmsafespaces:';

function required<T>(scope: Construct, key: string): T {
  const v = scope.node.tryGetContext(`${CTX}${key}`) as T | undefined;
  if (v === undefined || v === null || v === '') {
    throw new Error(
      `Missing required context value '${CTX}${key}'. ` +
      `Set it in cdk.context.json or pass --context ${CTX}${key}=<value>.`,
    );
  }
  return v;
}

function optional<T>(scope: Construct, key: string, fallback: T): T {
  const v = scope.node.tryGetContext(`${CTX}${key}`) as T | undefined;
  return v ?? fallback;
}

/**
 * Resolve configuration from CDK context for the current scope.
 *
 * Single source of truth for stack inputs. Stacks should call this
 * once and pass the result around as a prop.
 */
export function resolveConfig(scope: Construct): ResolvedConfig {
  const account = required<string>(scope, 'account');
  if (!/^\d{12}$/.test(account)) {
    throw new Error(`'${CTX}account' must be 12 digits, got '${account}'.`);
  }

  const tier = optional<Tier>(scope, 'tier', 'mvp');
  if (tier !== 'mvp' && tier !== 'prod') {
    throw new Error(`'${CTX}tier' must be 'mvp' or 'prod', got '${tier}'.`);
  }

  const adminRoleArn = required<string>(scope, 'adminRoleArn');
  if (!adminRoleArn.startsWith('arn:aws:iam::')) {
    throw new Error(`'${CTX}adminRoleArn' must be an IAM role ARN, got '${adminRoleArn}'.`);
  }

  return {
    account,
    region: optional<string>(scope, 'region', 'us-west-2'),
    hostname: required<string>(scope, 'hostname'),
    adminRoleArn,
    awsProfile: optional<string>(scope, 'awsProfile', 'default'),
    tier,
    imageRefs: optional<ImageRefs>(scope, 'imageRefs', {
      // Fallback used only when `llmsafespaces:imageRefs` is absent from
      // context. Updated 2026-12-19 to match the live, verified
      // cluster-config ConfigMap and the registry. api/controller/frontend
      // track the platform semver release train (`release.yml`); `base`
      // does not — `release.yml` documents tagging `base:${VERSION}` (see
      // design/0053, which proposes retiring that coupling and has not
      // landed yet) but no semver tag for `base` actually exists in
      // ghcr.io/lenaxia/llmsafespaces/base today, only `ts-<timestamp>`,
      // `sha-<commit>`, and `dev`. `ts-1783140093` is the tag the live
      // cluster is actually running (verified via the ConfigMap and
      // confirmed present in the registry); re-verify before reusing this
      // as a long-lived default.
      api: 'ghcr.io/lenaxia/llmsafespaces/api:0.44.51',
      controller: 'ghcr.io/lenaxia/llmsafespaces/controller:0.44.51',
      frontend: 'ghcr.io/lenaxia/llmsafespaces/frontend:0.44.51',
      base: 'ghcr.io/lenaxia/llmsafespaces/base:ts-1783140093',
    }),
    // 4 vCPU / 16 GiB AMD64 spot pool diversity. Used as launchTemplate
    // instance type list for spot capacity diversity (avoids
    // UnfulfillableCapacity on a single instance type).
    //
    // Sized up from .large (2 vCPU/8 GiB) on 2026-12-24: the .large
    // pool was hitting real scheduling failures (0/3 nodes available:
    // Insufficient cpu) under ordinary workspace-pod demand — each
    // workspace pod requests 500m CPU, and three .large nodes'
    // combined ~5.8 vCPU allocatable was already ~85-93% committed
    // with under 10 pods. .xlarge doubles per-node capacity, so the
    // same nodeMaxSize ceiling now holds roughly twice the workspace
    // fleet before hitting the same wall.
    nodeInstanceTypes: optional<readonly string[]>(scope, 'nodeInstanceTypes', [
      'm6a.xlarge',
      'm5a.xlarge',
      't3a.xlarge',
    ]),
    nodeSpot: optional<boolean>(scope, 'nodeSpot', tier === 'mvp'),
    // Phase 5 of the Graviton migration runbook: flip to false once
    // the arm64 node group has soaked workloads cleanly, to remove the
    // original x86 group rather than leaving it at desired=0.
    x86NodeEnabled: optional<boolean>(scope, 'x86NodeEnabled', true),
    // Graviton node group (Phase 3 of the arm64 migration runbook).
    // r7g/r6g/r8g.2xlarge: 8 vCPU / 64 GiB, spot ~$0.14-0.21/hr each in
    // us-west-2 as of 2026-12. Off by default -- flip armNodeEnabled
    // once the gVisor installer's arm64 fix (llmsafespaces-aws-cdk#23)
    // and every DaemonSet (Cilium, Falco, vector, node-exporter, EBS
    // CSI) are confirmed arm64-ready on this cluster.
    armNodeEnabled: optional<boolean>(scope, 'armNodeEnabled', false),
    armNodeInstanceTypes: optional<readonly string[]>(scope, 'armNodeInstanceTypes', [
      'r7g.2xlarge',
      'r6g.2xlarge',
      'r8g.2xlarge',
    ]),
    valkeyTls: optional<boolean>(scope, 'valkeyTls', false),
    opsRepoUrl: optional<string>(scope, 'opsRepoUrl',
      'https://github.com/lenaxia/llmsafespaces-ops-prod.git'),
    opsRepoBranch: optional<string>(scope, 'opsRepoBranch', 'main'),
    monthlyBudgetUsd: optional<number>(scope, 'monthlyBudgetUsd', 300),
    alertEmail: required<string>(scope, 'alertEmail'),
    certificateArn: optional<string | undefined>(scope, 'certificateArn', undefined),
  };
}

/**
 * Convenience: HA posture toggles derived from tier. Exposed as a
 * separate function so callers can override individual settings via
 * context if needed (e.g. set tier=prod but force single-AZ Valkey).
 */
export interface HaPosture {
  readonly natGatewayCount: number;
  readonly rdsMultiAz: boolean;
  readonly valkeyClusters: number;
  readonly valkeyAutoFailover: boolean;
  readonly nodeMinSize: number;
  readonly nodeMaxSize: number;
  readonly nodeDesiredSize: number;
  readonly rdsDeletionProtection: boolean;
  readonly rdsBackupRetentionDays: number;
}

export function haPostureFor(tier: Tier): HaPosture {
  if (tier === 'prod') {
    return {
      natGatewayCount: 2,
      rdsMultiAz: true,
      valkeyClusters: 2,
      valkeyAutoFailover: true,
      nodeMinSize: 3,
      nodeMaxSize: 10,
      nodeDesiredSize: 3,
      rdsDeletionProtection: true,
      rdsBackupRetentionDays: 30,
    };
  }
  return {
    natGatewayCount: 1,
    rdsMultiAz: false,
    valkeyClusters: 1,
    valkeyAutoFailover: false,
    nodeMinSize: 2,
    nodeMaxSize: 4,
    nodeDesiredSize: 2,
    rdsDeletionProtection: false,
    rdsBackupRetentionDays: 7,
  };
}
