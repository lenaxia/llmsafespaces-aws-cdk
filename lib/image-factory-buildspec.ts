/**
 * The CDK-owned buildspec for the image factory's CodeBuild project
 * (design 01-design.md §5.4).
 *
 * The API (the `codebuild-ecr` provider, platform story S4) can NOT change
 * what runs: this buildspec is inline in the project, and the API role's
 * IAM policy denies any `buildspecOverride` (see image-factory-stack.ts).
 * The API supplies only the S3 source location and the three contract
 * environment variables below.
 *
 * CONTRACT — the constants in this file are the build-side half of the
 * provider contract. The platform repo's `provider/codebuildecr` unit test
 * mirrors the same literal list as test/image-factory.test.ts; change both
 * repos together or neither.
 */

/** The only environment variable names the API may pass (IAM-enforced). */
export const CONTRACT_ENV_NAMES = ['BUILD_ID', 'IMAGE_REPO', 'IMAGE_TAG'] as const;

/** Exported by the `merge` task: the digest of the final multi-arch index. */
export const EXPORTED_DIGEST_VAR = 'IMAGE_DIGEST';

/**
 * Per-arch child tags are `<IMAGE_REPO>:staging-<BUILD_ID>-<arch>`. The ECR
 * repo keeps this prefix mutable (tag-mutability exclusion) and expires it
 * after 3 days; every other tag is immutable.
 */
export const STAGING_TAG_PREFIX = 'staging-';

/**
 * The fixed platform pair every factory image carries (owner ruling,
 * design §3.11). There is deliberately no ARCHS variable: the graph always
 * builds both.
 */
export const PLATFORMS = ['linux/amd64', 'linux/arm64'] as const;

/**
 * The buildspec `version` — a NUMBER, never the string '0.2'. CodeBuild's
 * batch-spec parser unmarshals `version` into a float64 and rejects a string
 * (`YAML_FILE_ERROR … cannot unmarshal !!str \`0.2\` into float64`): every
 * batch then fails in DOWNLOAD_SOURCE / DOWNLOAD_BATCHSPEC with CLIENT_ERROR
 * (operator acceptance Phase 1, 2026-12-27; batches f311bce1, 7e01dd24).
 * Single builds tolerate the string form, so only a real batch catches it;
 * test/image-factory.test.ts guards every CodeBuild project's rendered spec.
 */
export const BUILDSPEC_VERSION = 0.2;

/** Build-graph task identifiers. */
export const TASK_AMD64 = 'amd64';
export const TASK_ARM64 = 'arm64';
export const TASK_MERGE = 'merge';

/** Compute types the batch may use (also the batch restriction list). */
export const ALLOWED_COMPUTE_TYPES = ['BUILD_GENERAL1_SMALL', 'BUILD_GENERAL1_MEDIUM'] as const;
export type FactoryComputeType = typeof ALLOWED_COMPUTE_TYPES[number];

export interface ImageFactoryBuildSpecOptions {
  /** CodeBuild curated x86_64 image (amd64 build task + merge task). */
  readonly x86Image: string;
  /** CodeBuild curated aarch64 image (arm64 build task). */
  readonly armImage: string;
  /** Compute type of the two per-arch build tasks. */
  readonly buildComputeType: FactoryComputeType;
  /** Compute type of the merge task. */
  readonly mergeComputeType: FactoryComputeType;
}

// The per-task build script. `TASK` / `PLATFORM` come from the build-graph
// entry, never from the API. See design §5.4 for the failure table.
const BUILD_SCRIPT = `set -euo pipefail
if [ "$TASK" = build ]; then
  ARCH="\${PLATFORM#linux/}"
  [ "$(uname -m)" = "$( [ "$ARCH" = arm64 ] && echo aarch64 || echo x86_64 )" ] \\
    || { echo "host arch mismatch for $PLATFORM"; exit 1; }
  docker buildx create --use >/dev/null
  docker buildx build --platform "$PLATFORM" --provenance=false --progress=plain \\
    --tag "$IMAGE_REPO:${STAGING_TAG_PREFIX}$BUILD_ID-$ARCH" --push .
else
  SRC="$IMAGE_REPO:${STAGING_TAG_PREFIX}$BUILD_ID-${TASK_AMD64} $IMAGE_REPO:${STAGING_TAG_PREFIX}$BUILD_ID-${TASK_ARM64}"
  # the final (immutable) tag is written ONLY here, ONLY after both children exist
  docker buildx imagetools create --tag "$IMAGE_REPO:$IMAGE_TAG" $SRC
  RAW="$(docker buildx imagetools inspect --raw "$IMAGE_REPO:$IMAGE_TAG")"
  for p in ${TASK_AMD64} ${TASK_ARM64}; do
    echo "$RAW" | jq -e --arg a "$p" '.manifests[] | select(.platform.os=="linux" and .platform.architecture==$a)' >/dev/null \\
      || { echo "index lacks linux/$p"; exit 1; }
  done
  ${EXPORTED_DIGEST_VAR}="$(docker buildx imagetools inspect "$IMAGE_REPO:$IMAGE_TAG" --format '{{json .Manifest.Digest}}' | tr -d '"')"
fi
`;

/**
 * The buildspec object (rendered into the project with
 * `codebuild.BuildSpec.fromObject`). One `StartBuildBatch` runs the graph:
 * `amd64` ∥ `arm64` natively on their own fleets, then `merge` once both
 * succeeded; `fast-fail` stops the sibling when one arch fails.
 */
export function imageFactoryBuildSpec(opts: ImageFactoryBuildSpecOptions): Record<string, unknown> {
  const [amd64, arm64] = PLATFORMS;
  return {
    version: BUILDSPEC_VERSION,
    batch: {
      'fast-fail': true,
      'build-graph': [
        {
          identifier: TASK_AMD64,
          env: {
            type: 'LINUX_CONTAINER',
            image: opts.x86Image,
            'compute-type': opts.buildComputeType,
            'privileged-mode': true,
            variables: { TASK: 'build', PLATFORM: amd64 },
          },
        },
        {
          identifier: TASK_ARM64,
          env: {
            type: 'ARM_CONTAINER',
            image: opts.armImage,
            'compute-type': opts.buildComputeType,
            'privileged-mode': true,
            variables: { TASK: 'build', PLATFORM: arm64 },
          },
        },
        {
          identifier: TASK_MERGE,
          'depend-on': [TASK_AMD64, TASK_ARM64],
          env: {
            type: 'LINUX_CONTAINER',
            image: opts.x86Image,
            'compute-type': opts.mergeComputeType,
            'privileged-mode': true,
            variables: { TASK: 'merge' },
          },
        },
      ],
    },
    env: {
      shell: 'bash',
      'exported-variables': [EXPORTED_DIGEST_VAR],
    },
    phases: {
      pre_build: {
        commands: [
          'REGISTRY="${IMAGE_REPO%%/*}"',
          'aws ecr get-login-password --region "$AWS_REGION" | docker login -u AWS --password-stdin "$REGISTRY"',
        ],
      },
      build: {
        commands: [BUILD_SCRIPT],
      },
    },
  };
}
