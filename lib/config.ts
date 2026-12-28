import { Construct } from 'constructs';

import {
  ALLOWED_COMPUTE_TYPES,
  BASE_MIRROR_DEFAULT_TAG_PATTERN,
  BASE_MIRROR_DEFAULT_UPSTREAM,
  FactoryComputeType,
} from './image-factory-buildspec';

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
   * Capacity type of the original arm64 group (`ArmNodes`). Default
   * 'SPOT' (the previous hard-coded value). Separate from nodeSpot, which
   * belongs to the x86 group. Capacity type is immutable on an EKS managed
   * node group: changing this on a live group replaces it and drains every
   * node at once. To change it with a controlled drain, use
   * armNodeMigrationCapacityType instead.
   */
  readonly armNodeCapacityType: ArmNodeCapacityType;
  /**
   * Whether `ArmNodes` renders. Default true. Set false at the end of a
   * migration, once the migration group runs every workload; requires
   * armNodeMigrationCapacityType.
   */
  readonly armNodeOriginalGroupEnabled: boolean;
  /**
   * When set, adds a second arm64 group with this capacity type
   * (`ArmNodesOnDemand` / `ArmNodesSpot`) alongside `ArmNodes`, so the
   * old nodes can be cordoned and drained in a chosen order.
   */
  readonly armNodeMigrationCapacityType?: ArmNodeCapacityType;
  /** Instance types for the migration group. Default: armNodeInstanceTypes. */
  readonly armNodeMigrationInstanceTypes: readonly string[];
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
  /**
   * Whether to deploy ImageFactoryStack (ECR repo, context bucket, log
   * group, CodeBuild batch project, build role, API IRSA role) — design
   * 01-design.md §5.10. Default false: with it off the synth is byte-for-byte
   * what it was before the stack existed (snapshot-tested).
   */
  readonly imageFactoryEnabled: boolean;
  /** CodeBuild curated x86_64 image for the amd64 + merge tasks. */
  readonly imageFactoryX86Image: string;
  /** CodeBuild curated aarch64 image for the arm64 task. */
  readonly imageFactoryArmImage: string;
  /** Compute type of the per-arch build tasks (SMALL or MEDIUM). */
  readonly imageFactoryBuildComputeType: FactoryComputeType;
  /** Compute type of the merge task (SMALL or MEDIUM). */
  readonly imageFactoryMergeComputeType: FactoryComputeType;
  /**
   * Story S7 (optional): deploy the ECR base mirror (`llmsafespaces/base`,
   * a scheduled copy project, build-role pull, and IAM allowing the
   * provider's BASE_CONTEXT). Default false; requires imageFactoryEnabled.
   */
  readonly imageFactoryBaseMirrorEnabled: boolean;
  /** Upstream base repository the mirror copies (registry-qualified, no tag). */
  readonly imageFactoryBaseMirrorUpstream: string;
  /** Extended regex of upstream tags to mirror (default: CalVer YYYY.MM.x). */
  readonly imageFactoryBaseMirrorTagPattern: string;
  /**
   * Also deploy the S7 acceptance-test project (ghcr.io DNS-denied inside
   * every build task). Default false; requires imageFactoryBaseMirrorEnabled.
   */
  readonly imageFactoryBaseMirrorTestProject: boolean;
}

const CTX = 'llmsafespaces:';

export type ArmNodeCapacityType = 'SPOT' | 'ON_DEMAND';

function armCapacityType(scope: Construct, key: string): ArmNodeCapacityType | undefined {
  const v = optional<unknown>(scope, key, undefined);
  if (v === undefined) return undefined;
  if (v === 'SPOT' || v === 'ON_DEMAND') return v;
  throw new Error(`'${CTX}${key}' must be 'SPOT' or 'ON_DEMAND', got '${String(v)}'.`);
}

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

  const imageFactoryBuildComputeType = factoryComputeType(scope, 'imageFactoryBuildComputeType', 'BUILD_GENERAL1_MEDIUM');
  const imageFactoryMergeComputeType = factoryComputeType(scope, 'imageFactoryMergeComputeType', 'BUILD_GENERAL1_SMALL');

  const imageFactoryEnabled = flag(scope, 'imageFactoryEnabled', false);
  const imageFactoryBaseMirrorEnabled = flag(scope, 'imageFactoryBaseMirrorEnabled', false);
  const imageFactoryBaseMirrorTestProject = flag(scope, 'imageFactoryBaseMirrorTestProject', false);
  if (imageFactoryBaseMirrorEnabled && !imageFactoryEnabled) {
    throw new Error(`'${CTX}imageFactoryBaseMirrorEnabled' requires '${CTX}imageFactoryEnabled'.`);
  }
  if (imageFactoryBaseMirrorTestProject && !imageFactoryBaseMirrorEnabled) {
    throw new Error(`'${CTX}imageFactoryBaseMirrorTestProject' requires '${CTX}imageFactoryBaseMirrorEnabled'.`);
  }
  const imageFactoryBaseMirrorUpstream = optional<string>(scope, 'imageFactoryBaseMirrorUpstream', BASE_MIRROR_DEFAULT_UPSTREAM);
  if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*\.[a-z0-9]+(?::[0-9]{1,5})?\/[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/.test(imageFactoryBaseMirrorUpstream)) {
    throw new Error(`'${CTX}imageFactoryBaseMirrorUpstream' must be a registry-qualified repository without tag or digest, got '${imageFactoryBaseMirrorUpstream}'.`);
  }
  const imageFactoryBaseMirrorTagPattern = optional<string>(scope, 'imageFactoryBaseMirrorTagPattern', BASE_MIRROR_DEFAULT_TAG_PATTERN);
  // Used only as a quoted grep -E argument; anchoring keeps a typo from
  // mirroring every tag (each base is ~2 GiB).
  if (!imageFactoryBaseMirrorTagPattern.startsWith('^') || !imageFactoryBaseMirrorTagPattern.endsWith('$')) {
    throw new Error(`'${CTX}imageFactoryBaseMirrorTagPattern' must be anchored (^…$), got '${imageFactoryBaseMirrorTagPattern}'.`);
  }

  const armNodeInstanceTypes = optional<readonly string[]>(scope, 'armNodeInstanceTypes', [
    'r7g.2xlarge',
    'r6g.2xlarge',
    'r8g.2xlarge',
  ]);
  const armNodeOriginalGroupEnabled = flag(scope, 'armNodeOriginalGroupEnabled', true);
  const armNodeMigrationCapacityType = armCapacityType(scope, 'armNodeMigrationCapacityType');
  if (!armNodeOriginalGroupEnabled && !armNodeMigrationCapacityType) {
    throw new Error(`'${CTX}armNodeOriginalGroupEnabled=false' requires '${CTX}armNodeMigrationCapacityType'.`);
  }

  return {
    account,
    region: optional<string>(scope, 'region', 'us-west-2'),
    hostname: required<string>(scope, 'hostname'),
    adminRoleArn,
    awsProfile: optional<string>(scope, 'awsProfile', 'default'),
    tier,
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
    armNodeInstanceTypes,
    armNodeCapacityType: armCapacityType(scope, 'armNodeCapacityType') ?? 'SPOT',
    armNodeOriginalGroupEnabled,
    armNodeMigrationCapacityType,
    armNodeMigrationInstanceTypes: optional<readonly string[]>(
      scope, 'armNodeMigrationInstanceTypes', armNodeInstanceTypes),
    valkeyTls: optional<boolean>(scope, 'valkeyTls', false),
    opsRepoUrl: optional<string>(scope, 'opsRepoUrl',
      'https://github.com/lenaxia/llmsafespaces-ops-prod.git'),
    opsRepoBranch: optional<string>(scope, 'opsRepoBranch', 'main'),
    monthlyBudgetUsd: optional<number>(scope, 'monthlyBudgetUsd', 300),
    alertEmail: required<string>(scope, 'alertEmail'),
    certificateArn: optional<string | undefined>(scope, 'certificateArn', undefined),
    imageFactoryEnabled,
    // Curated CodeBuild images (both ship docker + buildx; design §5.4).
    imageFactoryX86Image: optional<string>(scope, 'imageFactoryX86Image',
      'aws/codebuild/amazonlinux-x86_64-standard:6.0'),
    imageFactoryArmImage: optional<string>(scope, 'imageFactoryArmImage',
      'aws/codebuild/amazonlinux-aarch64-standard:4.0'),
    imageFactoryBuildComputeType,
    imageFactoryMergeComputeType,
    imageFactoryBaseMirrorEnabled,
    imageFactoryBaseMirrorUpstream,
    imageFactoryBaseMirrorTagPattern,
    imageFactoryBaseMirrorTestProject,
  };
}

// A boolean context flag. `cdk deploy -c key=false` delivers the STRING
// 'false', which a plain optional<boolean> would treat as truthy, so the
// string forms are parsed explicitly and anything else is rejected.
function flag(scope: Construct, key: string, fallback: boolean): boolean {
  const v = optional<unknown>(scope, key, fallback);
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  throw new Error(`'${CTX}${key}' must be true or false, got '${String(v)}'.`);
}

// The batch's computeTypesAllowed restriction is SMALL/MEDIUM only (cost
// guard, design §5.9); a pin outside it would fail every batch at runtime,
// so reject it at synth.
function factoryComputeType(scope: Construct, key: string, fallback: FactoryComputeType): FactoryComputeType {
  const v = optional<string>(scope, key, fallback);
  if (!(ALLOWED_COMPUTE_TYPES as readonly string[]).includes(v)) {
    throw new Error(`'${CTX}${key}' must be one of ${ALLOWED_COMPUTE_TYPES.join(', ')}, got '${v}'.`);
  }
  return v as FactoryComputeType;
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
