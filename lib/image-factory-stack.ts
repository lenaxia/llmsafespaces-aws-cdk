import * as cdk from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as eks from 'aws-cdk-lib/aws-eks';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

import {
  ALLOWED_COMPUTE_TYPES,
  BASE_MIRROR_REPOSITORY_NAME,
  BASE_MIRROR_TEST_DENY_HOSTS,
  CONTRACT_ENV_NAMES,
  OPTIONAL_CONTRACT_ENV_NAMES,
  baseMirrorBuildSpec,
  FactoryComputeType,
  STAGING_TAG_PREFIX,
  imageFactoryBuildSpec,
} from './image-factory-buildspec';

/** ECR repository every factory image is pushed to (one repo, many tags). */
export const IMAGE_FACTORY_REPOSITORY_NAME = 'llmsafespaces/ws';
/** The CodeBuild batch project the API starts. */
export const IMAGE_FACTORY_PROJECT_NAME = 'llmsafespaces-imagefactory';
/** The S7 test project: the factory project with ghcr.io made unresolvable. */
export const IMAGE_FACTORY_MIRROR_TEST_PROJECT_NAME = 'llmsafespaces-imagefactory-mirrortest';
/** The scheduled base-mirror copy project (story S7). */
export const BASE_MIRROR_PROJECT_NAME = 'llmsafespaces-imagefactory-basemirror';
/** How often the copy job runs; a new base is used upstream until then. */
export const BASE_MIRROR_SCHEDULE_HOURS = 6;
/**
 * cluster-config key of the mirror repository URI, present only when the
 * base mirror is enabled (ops-prod: providers.codebuild-ecr.baseMirror).
 */
export const BASE_MIRROR_CLUSTER_CONFIG_KEY = 'IMAGE_FACTORY_BASE_MIRROR_REPO_URI';
/** CloudWatch Logs group for every build task. */
export const IMAGE_FACTORY_LOG_GROUP_NAME = '/llmsafespaces/imagefactory';
/** Key prefix in the context bucket the API writes `<buildID>.zip` under. */
export const CONTEXT_PREFIX = 'contexts/';
/** The chart's API ServiceAccount (fullname `llmsafespaces`, namespace `llmsafespaces`). */
export const API_SERVICE_ACCOUNT_SUB = 'system:serviceaccount:llmsafespaces:llmsafespaces-api';

/** Per-task, queue and whole-batch timeouts (design §5.6). */
export const BUILD_TIMEOUT_MINUTES = 30;
export const QUEUED_TIMEOUT_MINUTES = 60;
export const BATCH_TIMEOUT_MINUTES = 120;
/** amd64 + arm64 + merge (design §5.9 cost guard). */
export const MAXIMUM_BUILDS_ALLOWED = 3;

/**
 * StartBuild/StartBuildBatch request fields the API must never set. Each one
 * gets its own Deny with `Null: false` (any presence denies). Every key is
 * listed for StartBuildBatch in the Service Authorization Reference
 * (checked 2026-12-27); `codebuild:buildBatchConfig` is StartBuildBatch-only,
 * so on StartBuild (which the role is not allowed anyway) it is inert.
 */
export const DENIED_OVERRIDE_KEYS = [
  'codebuild:source.buildspec',
  'codebuild:environment.image',
  'codebuild:environment.type',
  'codebuild:environment.computeType',
  'codebuild:environment.privilegedMode',
  'codebuild:serviceRole',
  'codebuild:buildBatchConfig',
] as const;

/**
 * The CDK → Flux hand-off for the codebuild-ecr provider (design §5.10,
 * story S8): what PlatformStack writes into the `cluster-config` ConfigMap
 * when the factory is enabled, and what this stack emits as CfnOutputs.
 */
export interface ImageFactoryHandoff {
  /** IRSA role the API ServiceAccount is annotated with. */
  readonly apiRoleArn: string;
  /** CodeBuild batch project name (`llmsafespaces-imagefactory`). */
  readonly projectName: string;
  /** `<acct>.dkr.ecr.<region>.amazonaws.com/llmsafespaces/ws`. */
  readonly ecrRepoUri: string;
  /** Context bucket NAME (not ARN). */
  readonly contextBucket: string;
  /** CloudWatch Logs group name (`/llmsafespaces/imagefactory`). */
  readonly logGroup: string;
  /**
   * ECR base-mirror repository URI (story S7). Set only when the base
   * mirror is enabled; emitted as IMAGE_FACTORY_BASE_MIRROR_REPO_URI.
   */
  readonly baseMirrorRepoUri?: string;
}

/**
 * cluster-config key for each hand-off field. A public API: ops-prod's
 * HelmRelease consumes these as `${IMAGE_FACTORY_*}` postBuild
 * substitutions (story S9) — renaming one is a breaking change there.
 */
export const IMAGE_FACTORY_CLUSTER_CONFIG_KEYS: Readonly<Record<Exclude<keyof ImageFactoryHandoff, 'baseMirrorRepoUri'>, string>> = {
  apiRoleArn: 'IMAGE_FACTORY_API_ROLE_ARN',
  projectName: 'IMAGE_FACTORY_PROJECT_NAME',
  ecrRepoUri: 'IMAGE_FACTORY_ECR_REPO_URI',
  contextBucket: 'IMAGE_FACTORY_CONTEXT_BUCKET',
  logGroup: 'IMAGE_FACTORY_LOG_GROUP',
};

/**
 * The five `IMAGE_FACTORY_*` cluster-config entries. Every value is a plain
 * scalar string (an ARN, a name, a URI) — never a list or a JSON blob, so
 * Flux's substitution into a quoted HelmRelease scalar cannot be re-parsed
 * by YAML as a sequence/mapping (the BEDROCK_INVOKE_MODEL_IDS incident,
 * platform-stack.ts).
 */
export function imageFactoryClusterConfigData(h: ImageFactoryHandoff): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of Object.keys(IMAGE_FACTORY_CLUSTER_CONFIG_KEYS) as Array<keyof typeof IMAGE_FACTORY_CLUSTER_CONFIG_KEYS>) {
    const value = h[field];
    if (typeof value !== 'string' || value === '') {
      throw new Error(`image factory hand-off: ${field} must be a non-empty string`);
    }
    out[IMAGE_FACTORY_CLUSTER_CONFIG_KEYS[field]] = value;
  }
  if (h.baseMirrorRepoUri !== undefined) {
    if (typeof h.baseMirrorRepoUri !== 'string' || h.baseMirrorRepoUri === '') {
      throw new Error('image factory hand-off: baseMirrorRepoUri must be a non-empty string');
    }
    out[BASE_MIRROR_CLUSTER_CONFIG_KEY] = h.baseMirrorRepoUri;
  }
  return out;
}

/** 'IMAGE_FACTORY_API_ROLE_ARN' -> 'ImageFactoryApiRoleArn' (CfnOutput logical IDs are alphanumeric). */
export function clusterConfigKeyToOutputId(key: string): string {
  return key.toLowerCase().split('_').map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
}

export interface ImageFactoryStackProps extends cdk.StackProps {
  /** The EKS cluster whose OIDC provider the API's IRSA role trusts. */
  readonly cluster: eks.Cluster;
  readonly x86Image: string;
  readonly armImage: string;
  readonly buildComputeType: FactoryComputeType;
  readonly mergeComputeType: FactoryComputeType;
  /** The ECR base mirror (story S7); absent = no mirror resources at all. */
  readonly baseMirror?: BaseMirrorProps;
}

export interface BaseMirrorProps {
  /** Upstream base repository, registry-qualified, no tag. */
  readonly upstream: string;
  /** Extended regex of the upstream tags to mirror. */
  readonly tagPattern: string;
  /**
   * Also deploy the S7 acceptance-test project: the factory project with
   * ghcr.io made unresolvable inside every build task (and the mirror
   * required). Off by default; never the production project.
   */
  readonly testProject: boolean;
}

/**
 * Image factory backend for the `codebuild-ecr` provider (design
 * 01-design.md §5, story S6): ECR repo, context bucket, log group, the
 * CodeBuild batch project with its CDK-owned buildspec, the project's
 * service role, and the API's IRSA role.
 *
 * Zero GitHub dependency: no GitHub OIDC provider, principal or token —
 * every credential is IRSA or the CodeBuild service role.
 */
export class ImageFactoryStack extends cdk.Stack {
  public readonly repository: ecr.Repository;
  public readonly contextBucket: s3.Bucket;
  public readonly logGroup: logs.LogGroup;
  public readonly project: codebuild.Project;
  public readonly buildRole: iam.Role;
  public readonly apiRole: iam.Role;
  /** The base mirror (story S7), when enabled. */
  public readonly baseMirrorRepository?: ecr.Repository;
  public readonly baseMirrorProject?: codebuild.Project;
  public readonly mirrorTestProject?: codebuild.Project;
  /** Values PlatformStack writes into cluster-config (cross-stack references). */
  public readonly handoff: ImageFactoryHandoff;

  constructor(scope: Construct, id: string, props: ImageFactoryStackProps) {
    super(scope, id, props);

    // --- ECR (§5.7) -------------------------------------------------------
    // Final tags immutable; staging-* children stay mutable so a retried
    // task can re-push. CDK's L2 exposes IMMUTABLE_WITH_EXCLUSION directly
    // (aws-cdk-lib 2.279.0) — no CfnRepository escape hatch needed.
    this.repository = new ecr.Repository(this, 'Repository', {
      repositoryName: IMAGE_FACTORY_REPOSITORY_NAME,
      imageTagMutability: ecr.TagMutability.IMMUTABLE_WITH_EXCLUSION,
      imageTagMutabilityExclusionFilters: [
        ecr.ImageTagMutabilityExclusionFilter.wildcard(`${STAGING_TAG_PREFIX}*`),
      ],
      imageScanOnPush: true,
      encryption: ecr.RepositoryEncryption.AES_256,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      emptyOnDelete: false,
      lifecycleRules: [
        {
          rulePriority: 1,
          description: 'Expire per-arch staging children (orphans of failed merges)',
          tagStatus: ecr.TagStatus.TAGGED,
          tagPrefixList: [STAGING_TAG_PREFIX],
          maxImageAge: cdk.Duration.days(3),
        },
        {
          rulePriority: 2,
          description: 'Expire untagged images',
          tagStatus: ecr.TagStatus.UNTAGGED,
          maxImageAge: cdk.Duration.days(7),
        },
        // No rule for final s-… tags: no GC in v1 (0046 #28).
      ],
    });

    // --- Context bucket (§5.3) -------------------------------------------
    this.contextBucket = new s3.Bucket(this, 'ContextBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: false,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      autoDeleteObjects: false,
      lifecycleRules: [
        { id: 'ExpireContexts', prefix: CONTEXT_PREFIX, expiration: cdk.Duration.days(14) },
      ],
    });

    // --- Logs --------------------------------------------------------------
    this.logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: IMAGE_FACTORY_LOG_GROUP_NAME,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const logStreamsArn = this.formatArn({
      service: 'logs',
      resource: 'log-group',
      resourceName: `${IMAGE_FACTORY_LOG_GROUP_NAME}:log-stream:*`,
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    });
    const contextObjectsArn = this.contextBucket.arnForObjects(`${CONTEXT_PREFIX}*`);

    // --- CodeBuild service role (§5.5, §5.10) ---------------------------
    // Explicit, exact policy. The project gets an immutable view of the
    // role so CDK's implicit grants (default /aws/codebuild log group,
    // report groups, whole-bucket S3 read) are NOT added on top.
    this.buildRole = new iam.Role(this, 'ImageFactoryBuildRole', {
      assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
      description: 'CodeBuild service role for the image factory: read contexts, push llmsafespaces/ws, write logs',
    });
    this.buildRole.addToPolicy(new iam.PolicyStatement({
      sid: 'WriteBuildLogs',
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [logStreamsArn],
    }));
    this.buildRole.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadContexts',
      actions: ['s3:GetObject', 's3:GetObjectVersion'],
      resources: [contextObjectsArn],
    }));
    this.buildRole.addToPolicy(new iam.PolicyStatement({
      sid: 'ContextBucketMetadata',
      actions: ['s3:GetBucketAcl', 's3:GetBucketLocation'],
      resources: [this.contextBucket.bucketArn],
    }));
    this.buildRole.addToPolicy(new iam.PolicyStatement({
      sid: 'EcrLogin',
      actions: ['ecr:GetAuthorizationToken'],
      resources: ['*'], // AWS requires '*' for GetAuthorizationToken
    }));
    this.buildRole.addToPolicy(new iam.PolicyStatement({
      sid: 'PushFactoryRepo',
      actions: [
        'ecr:BatchCheckLayerAvailability',
        'ecr:InitiateLayerUpload',
        'ecr:UploadLayerPart',
        'ecr:CompleteLayerUpload',
        'ecr:PutImage',
        'ecr:BatchGetImage',
        'ecr:GetDownloadUrlForLayer',
        'ecr:DescribeImages',
      ],
      resources: [this.repository.repositoryArn],
    }));

    // --- ECR base mirror (§5.8, story S7) -------------------------------
    // Optional. The factory's FROM stays ghcr.io/…/base:<tag> (the
    // Dockerfile is byte-identical); the build resolves that reference from
    // this ECR copy through buildx's named build-context override when the
    // provider sends BASE_CONTEXT. A scheduled copy job keeps it current.
    const mirror = props.baseMirror;
    if (mirror) {
      this.baseMirrorRepository = new ecr.Repository(this, 'BaseMirrorRepository', {
        repositoryName: BASE_MIRROR_REPOSITORY_NAME,
        // A mirrored tag is a byte-for-byte copy (same index digest);
        // it never changes, and nothing may overwrite it.
        imageTagMutability: ecr.TagMutability.IMMUTABLE,
        imageScanOnPush: true,
        encryption: ecr.RepositoryEncryption.AES_256,
        removalPolicy: cdk.RemovalPolicy.RETAIN,
        emptyOnDelete: false,
        lifecycleRules: [
          {
            rulePriority: 1,
            description: 'Expire untagged images',
            tagStatus: ecr.TagStatus.UNTAGGED,
            maxImageAge: cdk.Duration.days(7),
          },
          // No expiry of mirrored tags: a config pinned to a base must keep
          // resolving from the mirror for as long as it exists.
        ],
      });
      this.buildRole.addToPolicy(new iam.PolicyStatement({
        sid: 'PullBaseMirror',
        actions: ['ecr:BatchCheckLayerAvailability', 'ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'],
        resources: [this.baseMirrorRepository.repositoryArn],
      }));

      const mirrorRole = new iam.Role(this, 'BaseMirrorRole', {
        assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
        description: 'CodeBuild service role for the image factory base mirror: copy the upstream base into llmsafespaces/base',
      });
      mirrorRole.addToPolicy(new iam.PolicyStatement({
        sid: 'WriteBuildLogs',
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [logStreamsArn],
      }));
      mirrorRole.addToPolicy(new iam.PolicyStatement({
        sid: 'EcrLogin',
        actions: ['ecr:GetAuthorizationToken'],
        resources: ['*'], // AWS requires '*' for GetAuthorizationToken
      }));
      mirrorRole.addToPolicy(new iam.PolicyStatement({
        sid: 'PushBaseMirror',
        actions: [
          'ecr:BatchCheckLayerAvailability',
          'ecr:InitiateLayerUpload',
          'ecr:UploadLayerPart',
          'ecr:CompleteLayerUpload',
          'ecr:PutImage',
          'ecr:BatchGetImage',
          'ecr:GetDownloadUrlForLayer',
          'ecr:DescribeImages',
          'ecr:ListImages',
        ],
        resources: [this.baseMirrorRepository.repositoryArn],
      }));
      this.baseMirrorProject = new codebuild.Project(this, 'BaseMirrorProject', {
        projectName: BASE_MIRROR_PROJECT_NAME,
        description: `LLMSafeSpaces image factory base mirror: copy ${mirror.upstream} tags into ECR (anonymous upstream read, digest-preserving)`,
        role: mirrorRole.withoutPolicyUpdates(),
        buildSpec: codebuild.BuildSpec.fromObject(baseMirrorBuildSpec({
          upstream: mirror.upstream,
          tagPattern: mirror.tagPattern,
        })),
        environment: {
          buildImage: codebuild.LinuxBuildImage.fromCodeBuildImageId(props.x86Image),
          computeType: codebuild.ComputeType.SMALL,
          // docker login talks to the daemon (same [verify] as the merge task).
          privileged: true,
          environmentVariables: {
            MIRROR_REPO: { value: this.baseMirrorRepository.repositoryUri },
          },
        },
        timeout: cdk.Duration.minutes(BUILD_TIMEOUT_MINUTES),
        queuedTimeout: cdk.Duration.minutes(QUEUED_TIMEOUT_MINUTES),
        logging: { cloudWatch: { logGroup: this.logGroup, prefix: 'base-mirror' } },
      });
      new events.Rule(this, 'BaseMirrorSchedule', {
        description: `Refresh the image factory base mirror every ${BASE_MIRROR_SCHEDULE_HOURS}h`,
        schedule: events.Schedule.rate(cdk.Duration.hours(BASE_MIRROR_SCHEDULE_HOURS)),
        targets: [new targets.CodeBuildProject(this.baseMirrorProject)],
      });
    }

    // --- CodeBuild batch project (§5.4, §5.6, §5.9) ----------------------
    const factoryProject = (id: string, projectName: string, description: string, denyUpstreamHosts?: readonly string[]) => {
      const project = new codebuild.Project(this, id, {
        projectName,
        description,
        role: this.buildRole.withoutPolicyUpdates(),
        // Placeholder; every StartBuildBatch overrides it with
        // <bucket>/contexts/<buildID>.zip (IAM-restricted to that prefix).
        source: codebuild.Source.s3({ bucket: this.contextBucket, path: `${CONTEXT_PREFIX}placeholder.zip` }),
        buildSpec: codebuild.BuildSpec.fromObject(imageFactoryBuildSpec({
          x86Image: props.x86Image,
          armImage: props.armImage,
          buildComputeType: props.buildComputeType,
          mergeComputeType: props.mergeComputeType,
          ...(mirror ? { baseMirrorRepositoryName: BASE_MIRROR_REPOSITORY_NAME } : {}),
          ...(denyUpstreamHosts ? { denyUpstreamHosts } : {}),
        })),
        environment: {
          buildImage: codebuild.LinuxBuildImage.fromCodeBuildImageId(props.x86Image),
          computeType: codebuild.ComputeType.MEDIUM,
          privileged: true,
        },
        timeout: cdk.Duration.minutes(BUILD_TIMEOUT_MINUTES),
        queuedTimeout: cdk.Duration.minutes(QUEUED_TIMEOUT_MINUTES),
        logging: { cloudWatch: { logGroup: this.logGroup } },
        // No VPC in v1 (§5.8).
      });
      // CDK creates the batch service role (StartBuild/StopBuild/RetryBuild
      // on this project). Restrictions + batch timeout have no L2 prop yet.
      project.enableBatchBuilds();
      const cfnProject = project.node.defaultChild as codebuild.CfnProject;
      cfnProject.addPropertyOverride('BuildBatchConfig.Restrictions', {
        MaximumBuildsAllowed: MAXIMUM_BUILDS_ALLOWED,
        ComputeTypesAllowed: [...ALLOWED_COMPUTE_TYPES],
      });
      cfnProject.addPropertyOverride('BuildBatchConfig.TimeoutInMins', BATCH_TIMEOUT_MINUTES);
      return project;
    };
    this.project = factoryProject('Project', IMAGE_FACTORY_PROJECT_NAME,
      'LLMSafeSpaces image factory: amd64 + arm64 native builds merged into one index (codebuild-ecr provider)');
    if (mirror?.testProject) {
      // Story S7 acceptance: the same project, buildspec and roles, except
      // every build task first makes ghcr.io unresolvable and requires the
      // mirror. A build that succeeds here needed nothing from ghcr.
      this.mirrorTestProject = factoryProject('MirrorTestProject', IMAGE_FACTORY_MIRROR_TEST_PROJECT_NAME,
        'LLMSafeSpaces image factory S7 test: the factory project with ghcr.io DNS-denied (base mirror required)',
        BASE_MIRROR_TEST_DENY_HOSTS);
    }

    // --- API IRSA role (§5.2, §5.10) -------------------------------------
    const issuer = props.cluster.clusterOpenIdConnectIssuer;
    this.apiRole = new iam.Role(this, 'ImageFactoryApiRole', {
      assumedBy: new iam.FederatedPrincipal(
        props.cluster.openIdConnectProvider.openIdConnectProviderArn,
        {
          StringEquals: new cdk.CfnJson(this, 'ImageFactoryApiRoleTrustCondition', {
            value: {
              [`${issuer}:sub`]: API_SERVICE_ACCOUNT_SUB,
              [`${issuer}:aud`]: 'sts.amazonaws.com',
            },
          }),
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
      description: 'IRSA role for the LLMSafeSpaces API: start/stop/read image-factory batches, write contexts, read the factory repo',
    });

    const startActions = ['codebuild:StartBuild', 'codebuild:StartBuildBatch'];
    this.apiRole.addToPolicy(new iam.PolicyStatement({
      sid: 'StartStopReadFactoryProject',
      actions: [
        'codebuild:StartBuildBatch',
        'codebuild:StopBuildBatch',
        'codebuild:BatchGetBuildBatches',
        'codebuild:BatchGetBuilds',
        'codebuild:BatchGetProjects',
      ],
      resources: [this.project.projectArn, ...(this.mirrorTestProject ? [this.mirrorTestProject.projectArn] : [])],
    }));
    for (const key of DENIED_OVERRIDE_KEYS) {
      this.apiRole.addToPolicy(new iam.PolicyStatement({
        sid: denySid(key),
        effect: iam.Effect.DENY,
        actions: startActions,
        resources: ['*'],
        conditions: { Null: { [key]: 'false' } },
      }));
    }
    // [verify] resolved: codebuild:source.location carries the request's
    // sourceLocationOverride verbatim. For S3 that is `<bucket>/<key>`
    // (ProjectSource.location docs); the ARN form is allowed too so either
    // spelling the provider uses is confined to contexts/. An ABSENT
    // override makes StringNotLike true, i.e. a batch without a context is
    // denied — intended, the placeholder location holds nothing.
    this.apiRole.addToPolicy(new iam.PolicyStatement({
      sid: 'OnlyFactoryContexts',
      effect: iam.Effect.DENY,
      actions: ['codebuild:StartBuildBatch'],
      resources: ['*'],
      conditions: {
        StringNotLike: {
          'codebuild:source.location': [
            `${this.contextBucket.bucketName}/${CONTEXT_PREFIX}*`,
            `${contextObjectsArn}`,
          ],
        },
      },
    }));
    this.apiRole.addToPolicy(new iam.PolicyStatement({
      sid: 'OnlyContractEnvNames',
      effect: iam.Effect.DENY,
      actions: ['codebuild:StartBuildBatch'],
      resources: ['*'],
      conditions: {
        'ForAnyValue:StringNotEquals': {
          // BASE_CONTEXT only on a stack that deploys the base mirror: a
          // provider configured with baseMirror against a stack without
          // it fails dispatch with AccessDenied (a deploy defect), never
          // silently. (story S7)
          'codebuild:environment.environmentVariables.name': [
            ...CONTRACT_ENV_NAMES,
            ...(mirror ? OPTIONAL_CONTRACT_ENV_NAMES : []),
          ],
        },
      },
    }));
    this.apiRole.addToPolicy(new iam.PolicyStatement({
      sid: 'WriteContexts',
      actions: ['s3:PutObject'],
      resources: [contextObjectsArn],
    }));
    this.apiRole.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadFactoryRepo',
      actions: ['ecr:DescribeImages', 'ecr:BatchGetImage'],
      resources: [this.repository.repositoryArn],
    }));
    this.apiRole.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadFailureLogs',
      actions: ['logs:GetLogEvents'],
      resources: [logStreamsArn],
    }));
    // sts:GetCallerIdentity needs no permission (AWS: "No permissions are
    // required to perform this operation"); the statement documents the
    // provider's Probe call and is harmless.
    this.apiRole.addToPolicy(new iam.PolicyStatement({
      sid: 'ProbeIdentity',
      actions: ['sts:GetCallerIdentity'],
      resources: ['*'],
    }));

    // --- Hand-off to Flux (§5.10, S8) --------------------------------------
    this.handoff = {
      apiRoleArn: this.apiRole.roleArn,
      projectName: this.project.projectName,
      ecrRepoUri: this.repository.repositoryUri,
      contextBucket: this.contextBucket.bucketName,
      logGroup: this.logGroup.logGroupName,
      ...(this.baseMirrorRepository ? { baseMirrorRepoUri: this.baseMirrorRepository.repositoryUri } : {}),
    };
    for (const [key, value] of Object.entries(imageFactoryClusterConfigData(this.handoff))) {
      new cdk.CfnOutput(this, clusterConfigKeyToOutputId(key), {
        value,
        description: `cluster-config ${key} (flux-system/cluster-config, consumed by ops-prod as \${${key}})`,
      });
    }
  }
}

// 'codebuild:environment.privilegedMode' -> 'DenyEnvironmentPrivilegedModeOverride'
function denySid(key: string): string {
  const name = key.replace(/^codebuild:/, '')
    .split(/[^A-Za-z0-9]+/)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('');
  return `Deny${name}Override`;
}
