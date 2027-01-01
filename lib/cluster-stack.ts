import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as eks from 'aws-cdk-lib/aws-eks';
import * as iam from 'aws-cdk-lib/aws-iam';
// EKS version + kubectl layer. Per docs/runbooks/eks-1.35-flux-upgrade.md
// Phase 3, EKS upgrades are sequential one-minor-version-per-deploy hops:
// 1.32 -> 1.33 -> 1.34 -> 1.35. Swap BOTH the import below and the
// `version`/`kubectlLayer` values in buildCluster() together, one hop at
// a time, deploying and verifying cluster health between each swap.
// Hops 1 (1.32->1.33, + Flux 2.19.0) and 2 (1.33->1.34) both completed
// successfully 2026-12-19 (UPDATE_COMPLETE; verified live each time).
// Current target: V1_35 (hop 3 of 3, final hop).
import { KubectlV35Layer } from '@aws-cdk/lambda-layer-kubectl-v35';
import { Construct } from 'constructs';

import { ArmNodeCapacityType, HaPosture } from './config';
import { buildGvisorInstaller } from './gvisor-installer';

function toEksCapacityType(t: ArmNodeCapacityType): eks.CapacityType {
  return t === 'ON_DEMAND' ? eks.CapacityType.ON_DEMAND : eks.CapacityType.SPOT;
}

/**
 * Inference-profile ARNs allowlisted for Bedrock-via-IRSA invocation.
 * Live-verified (design doc §6.2, account 572169125554, us-west-2):
 * every current Anthropic Claude model on Bedrock in this account
 * supports ONLY the INFERENCE_PROFILE inference type — a
 * foundation-model ARN alone authorizes nothing invocable. Using two
 * currently-ACTIVE, non-legacy models (Sonnet 4.6, Opus 4.8) as the
 * initial allowlist; extend/narrow this list to change which models
 * are available, independent of the role/trust-policy code above it.
 *
 * RESOLVED 2026-12-22 (the design's own flagged-but-untested
 * question, §6.2/§8 point 3): yes, the underlying regional
 * foundation-model ARNs ALSO need bedrock:InvokeModel* permission,
 * confirmed by a real failed invocation from a real workspace pod:
 * "User: .../BedrockInvokeRole/... is not authorized to perform:
 * bedrock:InvokeModelWithResponseStream on resource:
 * arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-6
 * because no identity-based policy allows the
 * bedrock:InvokeModelWithResponseStream action" -- the role had only
 * the inference-profile ARN, and the inference profile's own routing
 * fanned the request out to a foundation-model ARN in a DIFFERENT
 * region (us-east-1) than the profile's home region (us-west-2),
 * which an inference-profile-only policy cannot anticipate or scope
 * with a single wildcard-free ARN.
 *
 * The real destination-region list is authoritative per model, per
 * source region, and not inferable from the profile's "us." prefix
 * alone (AWS's own docs: "Don't rely on the geographic prefix in an
 * inference profile ID alone to determine where requests can be
 * routed" -- this is a genuinely-general AWS note, not foreshadowing
 * a known failure mode on these two models). Queried directly via the
 * real `aws bedrock get-inference-profile --region us-west-2` API
 * (the authoritative method AWS's own docs recommend) for each model
 * in BEDROCK_INVOKE_MODEL_ARNS, rather than assumed: both
 * us.anthropic.claude-sonnet-4-6 and us.anthropic.claude-opus-4-8
 * resolve, from this account/source-region, to exactly
 * [us-east-1, us-east-2, us-west-2] foundation-model ARNs -- re-query
 * before adding a new model to BEDROCK_INVOKE_MODEL_ARNS, since this
 * set is not guaranteed stable across models or if AWS changes a
 * profile's destination-Region list over time.
 */
function BEDROCK_INVOKE_FOUNDATION_MODEL_REGIONS(): string[] {
  return ['us-east-1', 'us-east-2', 'us-west-2'];
}

/** Cross-region inference-profile prefixes this stack knows how to
 * grant IAM for. Each one has its own, genuinely different fan-out
 * shape (see bedrockFoundationModelArnsFor) -- adding a new prefix
 * (e.g. "eu.") means adding its real, get-inference-profile-queried
 * fan-out there too, not just a new string here. */
type BedrockProfilePrefix = 'us' | 'global';

/** One allowlisted Bedrock model, vendor-agnostic: the foundation-model
 * ID exactly as it appears in the AWS model card's "Programmatic
 * Access" table (e.g. `anthropic.claude-opus-5-5`,
 * `openai.gpt-6.2-sol` -- no vendor prefix is assumed or added by this
 * file), plus which cross-region inference-profile prefixes are
 * granted for it. Only the listed prefixes produce an IAM grant and a
 * BEDROCK_INVOKE_MODEL_IDS entry -- a model whose card lists "Not
 * supported" for a geo/global ID must simply omit that prefix.
 *
 * Note there is deliberately no "in-Region" (bare foundation ID)
 * option: every model here is invoked through an inference profile,
 * and the bare foundation ID is never emitted into
 * BEDROCK_INVOKE_MODEL_IDS. The foundation-model ARNs still appear in
 * the IAM policy, but only as the fan-out destinations of the
 * profiles (which Bedrock checks too -- see the comment above
 * BEDROCK_INVOKE_FOUNDATION_MODEL_REGIONS), not as directly-invocable
 * IDs. Several models (all current Anthropic ones in this account,
 * and both OpenAI GPT-6.x models below per their model cards) do not
 * support in-Region invocation on bedrock-runtime at all. */
interface BedrockModel {
  readonly foundationModelId: string;
  readonly profilePrefixes: readonly BedrockProfilePrefix[];
}

function BEDROCK_INVOKE_MODELS(): BedrockModel[] {
  return [
    // Per explicit user instruction 2026-12-22: no 4.6/4.8-generation
    // models anymore, only 5.5 or later -- every currently-ACTIVE 5.5+
    // Sonnet/Opus/Haiku profile (confirmed via `aws bedrock
    // list-inference-profiles --region us-west-2 --type-equals
    // SYSTEM_DEFINED`). Per explicit user instruction 2026-12-23:
    // "global." profiles too, alongside (not instead of) "us.".
    { foundationModelId: 'anthropic.claude-sonnet-5-5', profilePrefixes: ['us', 'global'] },
    { foundationModelId: 'anthropic.claude-sonnet-5-6', profilePrefixes: ['us', 'global'] },
    { foundationModelId: 'anthropic.claude-opus-5-5', profilePrefixes: ['us', 'global'] },
    // claude-opus-5-6 removed 2026-12-23: confirmed BROKEN on Bedrock
    // itself, independent of this platform or any IAM/config issue --
    // `aws bedrock-runtime converse --model-id us.anthropic.claude-opus-5-6`
    // (and the global.* profile) both return a real
    // ValidationException: "The model returned the following errors:
    // data retention mode 'default' is not available for this model".
    // Its model card (model-card-anthropic-claude-opus-5-6.html, "Data
    // Retention") says: "To use this model, set your data retention
    // mode to aws_review using the Data Retention API" -- an ACCOUNT
    // setting (Enterprise Frontier Safeguards / Enterprise Data
    // Controls), not something IAM or this stack can grant. Re-add
    // only once the account's data retention mode is changed (an
    // owner decision: aws_review means Bedrock retains inputs/outputs
    // for up to 30 days with possible human review).
    { foundationModelId: 'anthropic.claude-haiku-5-5', profilePrefixes: ['us', 'global'] },
    // Added 2026-12-27 per explicit owner request for the GLOBAL
    // profile. Model card (model-card-anthropic-claude-fable-5-2.html,
    // "Programmatic Access"): model ID anthropic.claude-fable-5-2,
    // in-Region "N/A", geo us.anthropic.claude-fable-5-2, global
    // global.anthropic.claude-fable-5-2. Only "global" is granted: the
    // owner asked for global, and the us. profile is not added
    // unasked.
    //
    // KNOWN RISK -- same class as opus-5-6 above: Fable 5.2's card
    // carries the identical "set your data retention mode to
    // aws_review" requirement (and, unlike opus-5-6's, no ZDR
    // exception). If this account is still on the default retention
    // mode, IAM below will authorize the call but Bedrock will reject
    // it with a ValidationException ("data retention mode 'default'
    // is not available for this model"). Verify post-deploy; remove
    // this entry (or change the account's retention mode) if it fails.
    { foundationModelId: 'anthropic.claude-fable-5-2', profilePrefixes: ['global'] },
    // Added 2026-12-27. Model cards (model-card-openai-gpt-6-2-sol.html,
    // model-card-openai-gpt-6-3-astra.html, "Programmatic Access"):
    // on bedrock-runtime, "Direct in-Region invocation is not
    // supported" -- only the us. (US geo) and global. cross-region
    // inference IDs work. (The bare openai.* ID is only invocable on
    // the separate bedrock-mantle endpoint in us-east-1, which this
    // platform does not use.) Both prefixes granted, matching the
    // existing models' us.+global. pairing.
    { foundationModelId: 'openai.gpt-6.2-sol', profilePrefixes: ['us', 'global'] },
    { foundationModelId: 'openai.gpt-6.3-astra', profilePrefixes: ['us', 'global'] },
  ];
}

function modelsWithPrefix(prefix: BedrockProfilePrefix): BedrockModel[] {
  return BEDROCK_INVOKE_MODELS().filter((m) => m.profilePrefixes.includes(prefix));
}

/** Foundation-model ARNs one inference profile fans out to, by prefix.
 *
 * "us.": the 3-region [us-east-1, us-east-2, us-west-2] fan-out (see
 * BEDROCK_INVOKE_FOUNDATION_MODEL_REGIONS). For the 2026-12-27
 * additions (us.openai.gpt-6.2-sol, us.openai.gpt-6.3-astra) this
 * comes from each model card's "Geo inference details" table (source
 * us-west-2 -> us-east-1, us-east-2, us-west-2), NOT from a live
 * get-inference-profile query.
 *
 * "global.": every model's `global.*` profile real-queried
 * (2026-12-23, via `aws bedrock get-inference-profile
 * --inference-profile-identifier global.anthropic.<model> --region
 * us-west-2`) to exactly two `models[].modelArn` entries: a
 * REGION-LESS foundation-model ARN
 * (`arn:aws:bedrock:::foundation-model/<id>`, matching Bedrock's own
 * "global" routing -- a region-less ARN segment matches an invocation
 * from any AWS region, which is the mechanism that makes a "global."
 * profile route "globally across all supported AWS Regions" per its
 * own GetInferenceProfile description) and the local
 * `us-west-2`-scoped one. The two profile types have genuinely
 * different destination shapes.
 *
 * NOT LIVE-VERIFIED for the 2026-12-27 additions
 * (global.anthropic.claude-fable-5-2, global.openai.gpt-6.2-sol,
 * global.openai.gpt-6.3-astra, us.openai.gpt-6.2-sol,
 * us.openai.gpt-6.3-astra): the pod that wrote this change cannot call
 * bedrock:GetInferenceProfile, so the shapes above are assumed to
 * carry over. Whoever deploys must re-run, for each of those IDs,
 *   aws bedrock get-inference-profile \
 *     --inference-profile-identifier <id> --region us-west-2 \
 *     --query 'models[].modelArn'
 * and fix this function if the result differs. A mismatch shows up
 * as an AccessDeniedException naming a foundation-model ARN not in
 * this list (the same signature as the 2026-12-22 incident above).
 */
function bedrockFoundationModelArnsFor(prefix: BedrockProfilePrefix, foundationModelId: string): string[] {
  switch (prefix) {
    case 'us':
      return BEDROCK_INVOKE_FOUNDATION_MODEL_REGIONS().map(
        (region) => `arn:aws:bedrock:${region}::foundation-model/${foundationModelId}`,
      );
    case 'global':
      return [
        `arn:aws:bedrock:::foundation-model/${foundationModelId}`,
        `arn:aws:bedrock:us-west-2::foundation-model/${foundationModelId}`,
      ];
  }
}

/** The inference-profile IDs this stack allowlists, in the order
 * emitted into BEDROCK_INVOKE_MODEL_IDS: every "us." profile first,
 * then every "global." profile (preserving the pre-refactor order). */
function BEDROCK_INVOKE_PROFILE_IDS(): string[] {
  const prefixes: BedrockProfilePrefix[] = ['us', 'global'];
  return prefixes.flatMap((prefix) =>
    modelsWithPrefix(prefix).map((m) => `${prefix}.${m.foundationModelId}`),
  );
}

/** Foundation-model ARNs the inference profiles above can fan out to
 * (see bedrockFoundationModelArnsFor -- the single definition of each
 * prefix's fan-out shape). Foundation-model ARNs carry no account
 * segment (they are AWS-owned, not account-owned resources).
 * Deduplicated: a model granted under both "us." and "global." shares
 * the us-west-2 foundation-model ARN. */
function BEDROCK_INVOKE_FOUNDATION_MODEL_ARNS(): string[] {
  const prefixes: BedrockProfilePrefix[] = ['us', 'global'];
  const arns = prefixes.flatMap((prefix) =>
    modelsWithPrefix(prefix).flatMap((m) => bedrockFoundationModelArnsFor(prefix, m.foundationModelId)),
  );
  return [...new Set(arns)];
}

function BEDROCK_INVOKE_MODEL_ARNS(account: string, region: string): string[] {
  return BEDROCK_INVOKE_PROFILE_IDS().map(
    (profileId) => `arn:aws:bedrock:${region}:${account}:inference-profile/${profileId}`,
  );
}

export interface ClusterStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  readonly ha: HaPosture;
  /** IAM role ARN granted cluster-admin via access entry. */
  readonly adminRoleArn: string;
  /** Instance types for the spot/on-demand node group. */
  readonly nodeInstanceTypes: readonly string[];
  /** Whether to use spot capacity for the node group. */
  readonly nodeSpot: boolean;
  /** Whether to keep the original x86 managed node group. */
  readonly x86NodeEnabled: boolean;
  /** Whether to add the second, arm64 (Graviton) managed node group. */
  readonly armNodeEnabled: boolean;
  /** Instance types for the arm64 node group (only used when armNodeEnabled is true). */
  readonly armNodeInstanceTypes: readonly string[];
  /** Capacity type of the original arm64 group (`ArmNodes`). Default 'SPOT'. */
  readonly armNodeCapacityType?: ArmNodeCapacityType;
  /**
   * Whether the original arm64 group (`ArmNodes`) renders. Default true.
   * Set false only once a migration group (armNodeMigrationCapacityType)
   * has taken over its workloads.
   */
  readonly armNodeOriginalGroupEnabled?: boolean;
  /**
   * When set, adds a second arm64 group with this capacity type
   * alongside `ArmNodes` (logical ID `ArmNodesOnDemand` / `ArmNodesSpot`).
   * Capacity type is immutable on an EKS managed node group, so changing
   * it means a new group; running both lets nodes be cordoned and drained
   * in a chosen order instead of EKS replacing every node at once.
   */
  readonly armNodeMigrationCapacityType?: ArmNodeCapacityType;
  /** Instance types for the migration group. Default: armNodeInstanceTypes. */
  readonly armNodeMigrationInstanceTypes?: readonly string[];
  /** Region for output messages. */
  readonly displayRegion: string;
  /** AWS CLI profile name (cosmetic, for the KubectlCmd output). */
  readonly awsProfile: string;
  /** Git URL of the ops-prod repo (Flux GitRepository source). */
  readonly opsRepoUrl: string;
  /** Branch / ref of the ops-prod repo. */
  readonly opsRepoBranch: string;
}

/**
 * EKS 1.35 cluster + add-ons. (Migrating 1.32 -> 1.35; see
 * docs/runbooks/eks-1.35-flux-upgrade.md in llmsafespaces-ops-prod for the
 * full sequential hop plan. This file reflects hop 3 of 3, the final hop:
 * 1.34 -> 1.35 — the version the LLMSafeSpaces chart requires via
 * kubeVersion: ">=1.35.0-0".)
 *
 * Pulls in:
 *   - Managed node group (AL2023, AMD64, tier-driven sizing) plus an
 *     optional second, arm64/Graviton managed node group
 *     (armNodeEnabled) for the Graviton migration
 *   - EBS CSI driver addon (workspace PVCs) + gp3 default StorageClass
 *   - AWS Load Balancer Controller (ALB ingress)
 *   - cert-manager (chart's validating webhooks need it)
 *   - external-secrets-operator (materializes K8s Secrets from
 *     Secrets Manager — see lib/platform-stack.ts)
 *   - gVisor installer DaemonSet + RuntimeClass `gvisor`
 *
 * Why AL2023 and not Bottlerocket: gVisor install requires writes to
 * /etc/containerd/config.toml. Bottlerocket's containerd config is
 * partially immutable; AL2023's is editable. Both have cgroup v2.
 *
 * AMD64-only history, now resolved: lenaxia/LLMSafeSpaces#462 found
 * the chart's arm64 image manifests contained x86-64 binaries, so the
 * node group stayed AMD64-only (CrashLoopBackOff with `exec format
 * error` on arm64). As of 2026-12-26 every image the platform actually
 * runs (live and on-demand) has been confirmed multi-arch — including
 * a from-scratch multi-arch rebuild of reloader and the tunnels
 * sidecar, and the gVisor installer's own arm64 fix
 * (llmsafespaces-aws-cdk#23) — so armNodeEnabled adds a real, usable
 * Graviton node group rather than reopening #462.
 */
export class ClusterStack extends cdk.Stack {
  public readonly cluster: eks.Cluster;
  public readonly clusterSecurityGroup: ec2.ISecurityGroup;
  /** IAM role with permission to read Secrets Manager via IRSA. */
  public readonly externalSecretsRole: iam.Role;
  /** IAM role with permission to invoke allowlisted Bedrock models via IRSA. */
  public readonly bedrockInvokeRole: iam.Role;
  /**
   * The real, currently-enabled Bedrock model allowlist (per user decision
   * 2026-12-22: CDK/IAM stays the single source of truth for this list --
   * it has to be defined somewhere, and the IAM policy's resource ARNs are
   * the real, AWS-enforced security boundary -- but the platform app must
   * DERIVE its own allowlist from this value rather than keeping a second,
   * hand-synced copy (pkg/secrets/credential_identity.go's
   * BedrockInvokeModelIDs). Flows through to the platform the same way
   * BedrockInvokeRoleArn already does: PlatformStack reads this property
   * and writes it into the cluster-config ConfigMap (a new
   * BEDROCK_INVOKE_MODEL_IDS key, JSON-encoded) for ensureBedrockCredential
   * (api/internal/app/secrets_adapters.go) to read at API startup instead
   * of using its own hardcoded Go slice.
   */
  public readonly bedrockInvokeModelIds: string[];
  /** IAM role for the Tunnels (tunnels.lab.aws.dev) AWS-mode sidecar on the frontend Pod. */
  public readonly tunnelsSidecarRole: iam.Role;

  constructor(scope: Construct, id: string, props: ClusterStackProps) {
    super(scope, id, props);

    this.cluster = this.buildCluster(props);
    this.clusterSecurityGroup = this.cluster.clusterSecurityGroup;

    const nodeGroup = props.x86NodeEnabled ? this.buildNodeGroup(props) : undefined;
    const armOriginalEnabled = props.armNodeOriginalGroupEnabled ?? true;
    if (props.armNodeEnabled && !armOriginalEnabled && !props.armNodeMigrationCapacityType) {
      throw new Error(
        'ClusterStack: armNodeOriginalGroupEnabled=false requires armNodeMigrationCapacityType -- otherwise both arm64 node groups are disabled.'
      );
    }
    const armNodeGroup = props.armNodeEnabled && armOriginalEnabled
      ? this.buildArmNodeGroup(props)
      : undefined;
    const armMigrationNodeGroup = props.armNodeEnabled && props.armNodeMigrationCapacityType
      ? this.buildArmMigrationNodeGroup(props, props.armNodeMigrationCapacityType)
      : undefined;
    if (!nodeGroup && !armNodeGroup && !armMigrationNodeGroup) {
      throw new Error(
        'ClusterStack: at least one of x86NodeEnabled or armNodeEnabled must be true -- a cluster with zero node groups cannot schedule anything, including the ALB controller this stack installs next.'
      );
    }
    // Anything below that just needs SOME node group to exist before
    // it can schedule (the ALB controller's webhook pod, Flux's own
    // controllers, the gVisor installer DaemonSet) uses whichever
    // group is actually present -- never specifically the x86 one, so
    // Phase 5 (x86NodeEnabled=false) doesn't dangle a dependency on a
    // node group that no longer exists.
    const primaryNodeGroup = nodeGroup ?? armNodeGroup ?? armMigrationNodeGroup!;
    this.grantClusterAdmin(props.adminRoleArn);
    this.installEbsCsiDriver();
    const albController = this.installAlbController(primaryNodeGroup);
    this.externalSecretsRole = this.buildExternalSecretsRole();
    this.bedrockInvokeRole = this.buildBedrockInvokeRole();
    // Per explicit user instruction 2026-12-23: enable the "global."
    // cross-region inference profiles too, not just "us." -- the real
    // live Bedrock chat path was hitting an empty-turn failure
    // (platform-side evidence: generation produced no content, a
    // documented pre-existing silence class this platform cannot
    // surface the real cause of -- almost certainly a us.*-pool
    // capacity/429 that Bedrock swallows at the harness translation
    // layer) and widening to the global pool gives the request a
    // second, larger inference-profile capacity pool to route
    // through. Both prefixes are offered side by side (not a
    // replacement of us.*): a user/org can still pick the
    // region-pinned us.* profile where that matters, or global.* for
    // the wider pool.
    // Built per model from BEDROCK_INVOKE_MODELS's profilePrefixes --
    // a model only gets the prefixes its model card supports (and the
    // owner asked for), never a bare/in-Region foundation ID.
    this.bedrockInvokeModelIds = BEDROCK_INVOKE_PROFILE_IDS();
    this.tunnelsSidecarRole = this.buildTunnelsSidecarRole();
    this.installFlux(primaryNodeGroup, albController, props);

    const gvisorInstaller = buildGvisorInstaller(this.cluster);
    gvisorInstaller.node.addDependency(primaryNodeGroup);

    this.emitOutputs(props);
  }

  private buildCluster(props: ClusterStackProps): eks.Cluster {
    const mastersRole = new iam.Role(this, 'MastersRole', {
      assumedBy: new iam.AccountRootPrincipal(),
      description: 'Cluster-admin role (paired with EKS API auth mode)',
    });

    return new eks.Cluster(this, 'Cluster', {
      clusterName: 'llmsafespaces',
      version: eks.KubernetesVersion.V1_35,
      kubectlLayer: new KubectlV35Layer(this, 'KubectlLayer'),
      vpc: props.vpc,
      vpcSubnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
      endpointAccess: eks.EndpointAccess.PUBLIC_AND_PRIVATE,
      defaultCapacity: 0,
      authenticationMode: eks.AuthenticationMode.API,
      mastersRole,
      clusterLogging: [
        eks.ClusterLoggingTypes.API,
        eks.ClusterLoggingTypes.AUDIT,
        eks.ClusterLoggingTypes.AUTHENTICATOR,
      ],
    });
  }

  private buildNodeGroup(props: ClusterStackProps): eks.Nodegroup {
    const nodeRole = new iam.Role(this, 'NodeRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEKSWorkerNodePolicy'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEKS_CNI_Policy'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEC2ContainerRegistryReadOnly'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });

    // Renamed from 'Nodes' to 'NodesRestored': the original nodegroup
    // (logical ID ClusterNodegroupNodes417D2EBB) was deleted on the EKS
    // side out-of-band sometime after 2026-07, but CloudFormation's
    // bookkeeping never found out -- it still shows CREATE_COMPLETE for
    // a nodegroup `describe-nodegroup` 404s on. `cdk diff` doesn't
    // surface this (it compares desired template vs. CFN's last-known
    // state, not a fresh EKS API call), so a plain redeploy would see
    // "no changes" and never attempt to recreate it. Renaming the
    // construct forces a fresh logical ID: CFN deletes the old (already-
    // gone) logical resource record as a no-op and creates a genuinely
    // new nodegroup. See docs/runbooks/eks-1.35-flux-upgrade.md Phase 5
    // and its Pre-flight findings section for the full split-brain
    // writeup.
    return this.cluster.addNodegroupCapacity('NodesRestored', {
      instanceTypes: props.nodeInstanceTypes.map((t) => new ec2.InstanceType(t)),
      amiType: eks.NodegroupAmiType.AL2023_X86_64_STANDARD,
      capacityType: props.nodeSpot ? eks.CapacityType.SPOT : eks.CapacityType.ON_DEMAND,
      nodeRole,
      minSize: props.ha.nodeMinSize,
      maxSize: props.ha.nodeMaxSize,
      desiredSize: props.ha.nodeDesiredSize,
      diskSize: 50,
      labels: { workload: 'platform' },
    });
  }

  /**
   * Second, arm64 (Graviton) managed node group, added ALONGSIDE the
   * existing x86 group (buildNodeGroup above) rather than modifying it
   * in place -- an AMI type or instance-type change on an existing
   * managed node group replaces it (every node drains/recreates at
   * once), which is exactly the all-at-once blast radius the Graviton
   * migration runbook (Phase 3) is designed to avoid. This group gets
   * its own role, its own logical ID, and its own instance-type list
   * (armNodeInstanceTypes, configurable the same way nodeInstanceTypes
   * is -- not a second hard-coded literal).
   *
   * Sizing (min 2 / max 4 / desired 2) is fixed rather than derived
   * from props.ha: the x86 group's HA posture already covers prod vs.
   * mvp tiering for the platform's steady-state capacity, and this
   * group exists purely to host the arm64 migration/workload split, so
   * it intentionally does not grow with tier the way the primary group
   * does. Revisit if/when this becomes the sole node group (Phase 5 of
   * the runbook removes the x86 group once the migration has soaked).
   */
  private buildArmNodeGroup(props: ClusterStackProps): eks.Nodegroup {
    const armNodeRole = new iam.Role(this, 'ArmNodeRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEKSWorkerNodePolicy'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEKS_CNI_Policy'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEC2ContainerRegistryReadOnly'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });

    return this.cluster.addNodegroupCapacity('ArmNodes', {
      instanceTypes: props.armNodeInstanceTypes.map((t) => new ec2.InstanceType(t)),
      amiType: eks.NodegroupAmiType.AL2023_ARM_64_STANDARD,
      capacityType: toEksCapacityType(props.armNodeCapacityType ?? 'SPOT'),
      nodeRole: armNodeRole,
      minSize: 2,
      maxSize: 4,
      desiredSize: 2,
      diskSize: 50,
      labels: { workload: 'platform' },
    });
  }

  /**
   * Temporary second arm64 group for a capacity-type change (see
   * armNodeMigrationCapacityType). Same shape as buildArmNodeGroup except
   * capacity type and instance types, with its own role so removing either
   * group later removes only that group's role.
   */
  private buildArmMigrationNodeGroup(
    props: ClusterStackProps,
    capacityType: ArmNodeCapacityType,
  ): eks.Nodegroup {
    const suffix = capacityType === 'ON_DEMAND' ? 'OnDemand' : 'Spot';
    const role = new iam.Role(this, `ArmNodeRole${suffix}`, {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEKSWorkerNodePolicy'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEKS_CNI_Policy'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEC2ContainerRegistryReadOnly'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });
    const instanceTypes = props.armNodeMigrationInstanceTypes ?? props.armNodeInstanceTypes;
    return this.cluster.addNodegroupCapacity(`ArmNodes${suffix}`, {
      instanceTypes: instanceTypes.map((t) => new ec2.InstanceType(t)),
      amiType: eks.NodegroupAmiType.AL2023_ARM_64_STANDARD,
      capacityType: toEksCapacityType(capacityType),
      nodeRole: role,
      minSize: 2,
      maxSize: 4,
      desiredSize: 2,
      diskSize: 50,
      labels: { workload: 'platform' },
    });
  }

  private grantClusterAdmin(adminRoleArn: string): void {
    new eks.AccessEntry(this, 'AdminAccess', {
      cluster: this.cluster,
      principal: adminRoleArn,
      accessPolicies: [
        eks.AccessPolicy.fromAccessPolicyName('AmazonEKSClusterAdminPolicy', {
          accessScopeType: eks.AccessScopeType.CLUSTER,
        }),
      ],
    });
  }

  private installEbsCsiDriver(): void {
    // The EKS managed addon creates and annotates `ebs-csi-controller-sa`
    // itself, so we just create the IAM role and hand the ARN to the
    // addon. Using cluster.addServiceAccount() would race the addon.
    const role = new iam.Role(this, 'EbsCsiRole', {
      assumedBy: new iam.FederatedPrincipal(
        this.cluster.openIdConnectProvider.openIdConnectProviderArn,
        {
          StringEquals: new cdk.CfnJson(this, 'EbsCsiRoleTrustCondition', {
            value: {
              [`${this.cluster.clusterOpenIdConnectIssuer}:sub`]:
                'system:serviceaccount:kube-system:ebs-csi-controller-sa',
              [`${this.cluster.clusterOpenIdConnectIssuer}:aud`]: 'sts.amazonaws.com',
            },
          }),
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonEBSCSIDriverPolicy'),
      ],
    });

    new eks.CfnAddon(this, 'EbsCsiAddon', {
      addonName: 'aws-ebs-csi-driver',
      clusterName: this.cluster.clusterName,
      serviceAccountRoleArn: role.roleArn,
      resolveConflicts: 'OVERWRITE',
    });

    this.cluster.addManifest('Gp3StorageClass', {
      apiVersion: 'storage.k8s.io/v1',
      kind: 'StorageClass',
      metadata: {
        name: 'gp3',
        annotations: { 'storageclass.kubernetes.io/is-default-class': 'true' },
      },
      provisioner: 'ebs.csi.aws.com',
      volumeBindingMode: 'WaitForFirstConsumer',
      reclaimPolicy: 'Delete',
      // Lets a workspace's PVC be resized in place (kubectl patch pvc
      // ... spec.resources.requests.storage, or any future platform
      // disk-size-bump path) instead of requiring a delete+recreate
      // of the volume. gp3 (the EBS CSI driver backing this class)
      // supports online expansion; this was simply never turned on.
      allowVolumeExpansion: true,
      parameters: { type: 'gp3', encrypted: 'true' },
    });
  }

  private installAlbController(nodeGroup: eks.Nodegroup): eks.AlbController {
    const controller = new eks.AlbController(this, 'AlbController', {
      cluster: this.cluster,
      version: eks.AlbControllerVersion.V2_8_2,
    });
    // The controller pods need somewhere to schedule before they can
    // accept the post-install webhook. Without this dep, CFN times out.
    controller.node.addDependency(nodeGroup);
    return controller;
  }

  /**
   * IRSA role for external-secrets-operator. The operator itself is
   * installed by Flux (lenaxia/llmsafespaces-ops-prod) — CDK only
   * creates the IAM role because IAM is a cloud-API resource.
   *
   * Read scope is constrained via ResourceTag: `llmsafespaces:role=app-secret`.
   * PlatformStack tags every SM secret it creates with that key/value,
   * so the operator can read them but not arbitrary other secrets in
   * the account.
   */
  private buildExternalSecretsRole(): iam.Role {
    const role = new iam.Role(this, 'ExternalSecretsRole', {
      assumedBy: new iam.FederatedPrincipal(
        this.cluster.openIdConnectProvider.openIdConnectProviderArn,
        {
          StringEquals: new cdk.CfnJson(this, 'ExternalSecretsRoleTrust', {
            value: {
              [`${this.cluster.clusterOpenIdConnectIssuer}:sub`]:
                'system:serviceaccount:external-secrets:external-secrets',
              [`${this.cluster.clusterOpenIdConnectIssuer}:aud`]: 'sts.amazonaws.com',
            },
          }),
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
      description: 'IRSA role for external-secrets-operator to read Secrets Manager',
    });

    role.addToPolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
      resources: ['*'],
      conditions: {
        StringEquals: {
          'aws:ResourceTag/llmsafespaces:role': 'app-secret',
        },
      },
    }));

    return role;
  }

  /**
   * IRSA role for Bedrock-via-IRSA inference (opencode's built-in
   * `amazon-bedrock` provider). Design: `bedrock-irsa-design-sketch.md`
   * (threads 169/170/176), synth-verified in that doc's §7.1.
   *
   * One shared role for every workspace agentd pod, not per-workspace —
   * the blast-radius control is the IAM *policy's* model-ARN allowlist
   * below, not per-tenant role/trust-condition isolation (design §1,
   * reconfirmed §7.2 after the user's explicit sign-off on the wildcard
   * trust scope 2026-12-20).
   *
   * Trust condition: `StringLike` on the per-workspace ServiceAccount
   * pattern this cluster actually uses — `bootstrapSAName()` in
   * controller/internal/workspace/constants.go names every workspace
   * pod's ServiceAccount `workspace-<workspaceName>` (wired at the pod
   * spec in pod_builder.go), confirmed live against the running cluster
   * (design §6.1). `workspace-*` means every current and future
   * workspace's ServiceAccount can assume this role with zero
   * additional IAM configuration — the deliberate, user-confirmed
   * design (§7.2), not a shortcut.
   *
   * Policy: scoped to `bedrock:InvokeModel`/`InvokeModelWithResponseStream`
   * on specific inference-profile ARNs only. Every current-generation
   * Anthropic Claude model in this account reports
   * `inferenceTypesSupported: ["INFERENCE_PROFILE"]` ONLY (live-checked,
   * design §6.2) — a foundation-model-ARN-only policy would authorize
   * nothing invocable (the OpenAI GPT-6.x models' cards likewise say
   * in-Region invocation is not supported on bedrock-runtime). Which
   * models to allowlist is a product/cost call for the user, not fixed
   * by this method — adjust BEDROCK_INVOKE_MODELS to change it.
   *
   * Converse/ConverseStream have no IAM actions of their own: Bedrock
   * authorizes them as bedrock:InvokeModel /
   * bedrock:InvokeModelWithResponseStream respectively, so the two
   * actions below cover all four runtime APIs.
   */
  private buildBedrockInvokeRole(): iam.Role {
    const role = new iam.Role(this, 'BedrockInvokeRole', {
      assumedBy: new iam.FederatedPrincipal(
        this.cluster.openIdConnectProvider.openIdConnectProviderArn,
        {
          StringLike: new cdk.CfnJson(this, 'BedrockInvokeRoleTrust', {
            value: {
              [`${this.cluster.clusterOpenIdConnectIssuer}:sub`]:
                'system:serviceaccount:llmsafespaces:workspace-*',
            },
          }),
          StringEquals: new cdk.CfnJson(this, 'BedrockInvokeRoleAudCondition', {
            value: {
              [`${this.cluster.clusterOpenIdConnectIssuer}:aud`]: 'sts.amazonaws.com',
            },
          }),
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
      description: 'IRSA role for workspace agentd pods to invoke allowlisted Bedrock models',
    });

    role.addToPolicy(new iam.PolicyStatement({
      sid: 'InvokeAllowlistedModelsViaInferenceProfile',
      effect: iam.Effect.ALLOW,
      actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
      resources: BEDROCK_INVOKE_MODEL_ARNS(this.account, this.region),
    }));

    // Resolves the design's own flagged-but-untested §6.2/§8 point 3 --
    // see BEDROCK_INVOKE_FOUNDATION_MODEL_REGIONS's comment above for the
    // real failed-invocation evidence and the authoritative
    // get-inference-profile query this ARN set came from.
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'InvokeAllowlistedModelsViaUnderlyingFoundationModel',
      effect: iam.Effect.ALLOW,
      actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
      resources: BEDROCK_INVOKE_FOUNDATION_MODEL_ARNS(),
    }));

    return role;
  }

  /**
   * IRSA role for the Tunnels (tunnels.lab.aws.dev) AWS-mode sidecar running
   * alongside the LLMSafeSpaces frontend Pod. Design:
   * tunnels-irsa-design-sketch.md.
   *
   * Grants exactly the permission Tunnels' own CLI says `--aws` mode needs
   * (`tunnel aws policy`, re-verified live 2026-12-22): execute-api:Invoke on
   * Tunnels' own API Gateway in its service account (447014802794), nothing
   * broader. Trust is a FIXED ServiceAccount
   * (system:serviceaccount:llmsafespaces:llmsafespaces-frontend) — not a
   * wildcard like the workspace-* Bedrock role above — since the frontend is
   * a singleton Deployment, not a per-workspace sandbox.
   */
  private buildTunnelsSidecarRole(): iam.Role {
    const role = new iam.Role(this, 'TunnelsSidecarRole', {
      assumedBy: new iam.FederatedPrincipal(
        this.cluster.openIdConnectProvider.openIdConnectProviderArn,
        {
          StringEquals: new cdk.CfnJson(this, 'TunnelsSidecarRoleTrust', {
            value: {
              [`${this.cluster.clusterOpenIdConnectIssuer}:sub`]:
                'system:serviceaccount:llmsafespaces:llmsafespaces-frontend',
              [`${this.cluster.clusterOpenIdConnectIssuer}:aud`]: 'sts.amazonaws.com',
            },
          }),
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
      description: 'IRSA role for the Tunnels AWS-mode sidecar on the LLMSafeSpaces frontend Pod',
    });

    role.addToPolicy(new iam.PolicyStatement({
      sid: 'TunnelsAwsApiInvoke',
      effect: iam.Effect.ALLOW,
      actions: ['execute-api:Invoke'],
      resources: ['arn:aws:execute-api:us-east-1:447014802794:*/prod/*/aws/*'],
    }));

    return role;
  }

  /**
   * Install FluxCD pointing at lenaxia/llmsafespaces-ops-prod.
   *
   * After this lands:
   *   1. Flux is running in flux-system namespace
   *   2. GitRepository `llmsafespaces-ops` is fetching the ops repo
   *   3. Top-level `cluster` Kustomization is applied
   *   4. Flux reconciles everything under kubernetes/ continuously
   *
   * Out-of-band manual step (one time): operator must create the
   * `sops-age` Secret in flux-system from the team's age private key.
   * Without it, encrypted secrets in the ops repo can't be decrypted
   * (Flux Kustomizations stuck waiting). Documented in README.
   */
  private installFlux(
    nodeGroup: eks.Nodegroup,
    albController: eks.AlbController,
    props: ClusterStackProps,
  ): void {
    // Install Flux from the published OCI manifests.
    const fluxInstall = this.cluster.addManifest('FluxNamespace', {
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: {
        name: 'flux-system',
        labels: {
          'pod-security.kubernetes.io/enforce': 'baseline',
          'app.kubernetes.io/instance': 'flux-system',
          'app.kubernetes.io/part-of': 'flux',
        },
      },
    });
    fluxInstall.node.addDependency(nodeGroup);

    // Flux's own install via Helm — `fluxcd-community/flux2` chart.
    // Pinned to 2.19.0 (a tagged release; verified via
    // github.com/fluxcd-community/helm-charts/releases and Chart.yaml on
    // that repo's main, which is at chart version 2.20.0 / Flux
    // appVersion 2.10.0 as of this migration -- i.e. well past the "Flux
    // 2.8+" floor this bump exists to satisfy). Rides along with the
    // final EKS hop (1.34 -> 1.35) per
    // docs/runbooks/eks-1.35-flux-upgrade.md Phase 4: Flux 2.8+ requires
    // K8s 1.33+, so do not deploy this chart bump before the cluster is
    // already at 1.33+. v2.17.2/Flux 2.7.5 was the floor for K8s 1.32.
    // Re-check the chart's current release at execution time (this
    // dependency moves independently of this repo) before deploying.
    const fluxChart = this.cluster.addHelmChart('Flux', {
      chart: 'flux2',
      release: 'flux2',
      repository: 'https://fluxcd-community.github.io/helm-charts',
      namespace: 'flux-system',
      version: '2.19.0',
      createNamespace: false,
      // Retain: removing this construct must never run `helm uninstall`
      // (the chart owns Flux's 14 CRDs and 6 controllers; see
      // docs/runbooks/remove-duplicate-flux-helm.md).
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      timeout: cdk.Duration.minutes(10),
      values: {
        // HA: 2 replicas per controller so a single node reclaim doesn't
        // stop reconciliation. Trade-off: helm-controller and
        // kustomize-controller use leader election, so effectively one
        // active + one standby; source-controller is read-only and
        // scales horizontally.
        helmController: {
          replicas: 2,
          extraArgs: ['--concurrent=8', '--kube-api-qps=500', '--kube-api-burst=1000'],
        },
        kustomizeController: {
          replicas: 2,
          extraArgs: ['--concurrent=8', '--kube-api-qps=500', '--kube-api-burst=1000'],
        },
        sourceController: {
          replicas: 2,
          extraArgs: ['--concurrent=8', '--kube-api-qps=500', '--kube-api-burst=1000'],
        },
        notificationController: {
          replicas: 2,
        },
        imageAutomationController: {
          replicas: 2,
        },
        imageReflectorController: {
          replicas: 2,
        },
      },
    });
    fluxChart.node.addDependency(fluxInstall);
    // The Flux chart creates Services that get mutated by the AWS LBC
    // webhook. If LBC isn't fully ready (webhook Service has endpoints),
    // Flux Service creation 503s and the chart install fails. Wait.
    fluxChart.node.addDependency(albController);

    // Bootstrap manifest: a GitRepository pointing at ops-prod and a
    // root Kustomization that points at kubernetes/flux/config.
    //
    // After Flux applies this, ops-prod's own kubernetes/flux/config/cluster.yaml
    // takes over as the source of truth (self-managing).
    const bootstrap = this.cluster.addManifest('FluxBootstrap',
      {
        apiVersion: 'source.toolkit.fluxcd.io/v1',
        kind: 'GitRepository',
        metadata: { name: 'llmsafespaces-ops', namespace: 'flux-system' },
        spec: {
          interval: '2m',
          url: props.opsRepoUrl,
          ref: { branch: props.opsRepoBranch },
          ignore: '/*\n!/kubernetes\n',
        },
      },
      {
        apiVersion: 'kustomize.toolkit.fluxcd.io/v1',
        kind: 'Kustomization',
        metadata: { name: 'flux-system', namespace: 'flux-system' },
        spec: {
          interval: '10m',
          path: './kubernetes/flux/config',
          prune: true,
          wait: true,
          sourceRef: { kind: 'GitRepository', name: 'llmsafespaces-ops' },
          decryption: {
            provider: 'sops',
            secretRef: { name: 'sops-age' },
          },
        },
      },
    );
    bootstrap.node.addDependency(fluxChart);
  }

  private emitOutputs(props: ClusterStackProps): void {
    new cdk.CfnOutput(this, 'ClusterName', { value: this.cluster.clusterName });
    new cdk.CfnOutput(this, 'KubectlCmd', {
      value: `aws eks update-kubeconfig --name ${this.cluster.clusterName} ` +
             `--region ${props.displayRegion} --profile ${props.awsProfile}`,
      description: 'Run this to point kubectl at the cluster',
    });
    new cdk.CfnOutput(this, 'ExternalSecretsRoleArn', {
      value: this.externalSecretsRole.roleArn,
    });
    new cdk.CfnOutput(this, 'BedrockInvokeRoleArn', {
      value: this.bedrockInvokeRole.roleArn,
    });

    new cdk.CfnOutput(this, 'TunnelsSidecarRoleArn', {
      value: this.tunnelsSidecarRole.roleArn,
    });
  }
}
