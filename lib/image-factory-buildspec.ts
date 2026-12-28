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

/**
 * The optional base-mirror override (story S7). Allowed by IAM only when
 * the stack deploys the base mirror (`imageFactoryBaseMirrorEnabled`). Its
 * value is `<FROM ref>=docker-image://<mirror ref>`; the provider sends it
 * only when its `baseMirror` mapping covers the request's base. Mirrored by
 * the platform's `codebuildecr.OptionalEnvNames`.
 */
export const BASE_CONTEXT_ENV = 'BASE_CONTEXT';
export const OPTIONAL_CONTRACT_ENV_NAMES = [BASE_CONTEXT_ENV] as const;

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
  /**
   * The ECR base-mirror repository NAME (story S7), in IMAGE_REPO's
   * registry (a name, not a URI, so the buildspec stays token-free). When set, a build task
   * honours BASE_CONTEXT, but only for a reference inside this repository
   * that resolves to an index carrying the task's platform; otherwise it
   * logs a miss and builds from the upstream base exactly as without the
   * mirror. When unset the buildspec is byte-identical to the pre-S7 one.
   */
  readonly baseMirrorRepositoryName?: string;
  /**
   * TEST PROJECT ONLY (story S7 acceptance): hosts the build tasks make
   * unresolvable (`0.0.0.0` in /etc/hosts, shared with buildkitd through
   * host networking) before building, proving the build needs none of
   * them. With it set, a mirror miss fails the task instead of falling
   * back. Never set on the production project.
   */
  readonly denyUpstreamHosts?: readonly string[];
}

// TEST PROJECT ONLY (story S7): make the upstream registry hosts
// unresolvable, then prove it — the build fails loudly if any is still
// reachable, so a passing test-project build is real evidence.
function denyScript(hosts: readonly string[]): string {
  const list = hosts.join(' ');
  return `  for h in ${list}; do echo "0.0.0.0 $h" >> /etc/hosts; done
  for h in ${list}; do
    if curl -sS -m 10 -o /dev/null "https://$h/v2/" 2>/dev/null; then echo "upstream deny ineffective: $h is reachable"; exit 1; fi
  done
  echo "S7 upstream deny: ${list} unreachable from this build"
`;
}

// The base-mirror override (story S7). BASE_CONTEXT is honoured only for a
// reference inside the mirror repository (same registry as IMAGE_REPO, the
// one this task logged in to), and only when that reference resolves to
// an index carrying this task's platform. A miss builds from the upstream
// base exactly as without the mirror (or, in the test project, fails).
function mirrorScript(repositoryName: string, required: boolean): string {
  const miss = required
    ? 'echo "base mirror: miss $MIRROR_REF (required in the test project)"; exit 1'
    : 'echo "base mirror: miss $MIRROR_REF, building from the upstream base"';
  return `  CTX_ARGS=()
  if [ -n "\${${BASE_CONTEXT_ENV}:-}" ]; then
    MIRROR_REPO="\${IMAGE_REPO%%/*}/${repositoryName}"
    MIRROR_REF="\${${BASE_CONTEXT_ENV}#*=docker-image://}"
    case "$MIRROR_REF" in
      "$MIRROR_REPO:"*|"$MIRROR_REPO@"*) ;;
      *) echo "${BASE_CONTEXT_ENV} is outside the base mirror $MIRROR_REPO"; exit 1 ;;
    esac
    if docker buildx imagetools inspect --raw "$MIRROR_REF" 2>/dev/null \\
        | jq -e --arg a "$ARCH" '.manifests[]? | select(.platform.os=="linux" and .platform.architecture==$a)' >/dev/null; then
      echo "base mirror: hit $MIRROR_REF"
      CTX_ARGS=(--build-context "$${BASE_CONTEXT_ENV}")
    else
      ${miss}
    fi
  fi
`;
}

// The per-task build script. `TASK` / `PLATFORM` come from the build-graph
// entry, never from the API. See design §5.4 for the failure table. With
// no base mirror and no deny list it is byte-identical to the pre-S7 one.
function buildScript(opts: ImageFactoryBuildSpecOptions): string {
  const deny = opts.denyUpstreamHosts ?? [];
  const mirror = opts.baseMirrorRepositoryName;
  const pre = (deny.length > 0 ? denyScript(deny) : '') + (mirror ? mirrorScript(mirror, deny.length > 0) : '');
  const builder = deny.length > 0 ? ' --driver-opt network=host' : '';
  const ctx = mirror ? ' ${CTX_ARGS[@]+"${CTX_ARGS[@]}"}' : '';
  return `set -euo pipefail
if [ "$TASK" = build ]; then
  ARCH="\${PLATFORM#linux/}"
  [ "$(uname -m)" = "$( [ "$ARCH" = arm64 ] && echo aarch64 || echo x86_64 )" ] \\
    || { echo "host arch mismatch for $PLATFORM"; exit 1; }
${pre}  docker buildx create --use${builder} >/dev/null
  docker buildx build --platform "$PLATFORM" --provenance=false --progress=plain${ctx} \\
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
}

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
        commands: [buildScript(opts)],
      },
    },
  };
}

/** Base-mirror defaults (story S7). */
export const BASE_MIRROR_REPOSITORY_NAME = 'llmsafespaces/base';
export const BASE_MIRROR_DEFAULT_UPSTREAM = 'ghcr.io/lenaxia/llmsafespaces/base';
/**
 * CalVer base tags only (`YYYY.MM.x`, catalog.seed.yaml): the current
 * scheme. Legacy `0.x.y` bases are not mirrored by default (each one is
 * ~2 GiB of storage); configs on them pull from upstream, as before.
 */
export const BASE_MIRROR_DEFAULT_TAG_PATTERN = '^[0-9]{4}\\.[0-9]{2}\\.[0-9]+$';
/** The hosts the S7 test project makes unresolvable (ghcr.io + its blob CDN). */
export const BASE_MIRROR_TEST_DENY_HOSTS = ['ghcr.io', 'pkg-containers.githubusercontent.com'] as const;

export interface BaseMirrorBuildSpecOptions {
  /** Upstream repository, registry-qualified, no tag (e.g. ghcr.io/lenaxia/llmsafespaces/base). */
  readonly upstream: string;
  /** Extended regex every mirrored tag matches. */
  readonly tagPattern: string;
}

// The mirror copy job. MIRROR_REPO (the mirror's URI) is a project
// environment variable so this buildspec stays token-free. The upstream is
// read anonymously over the registry v2 token flow (no credential of any
// kind: the ECR path keeps zero GitHub dependency); each missing tag is
// copied with `imagetools create`, which re-pushes a single index source
// unchanged, so the mirror tag has the SAME index digest (asserted) and
// digest-pinned bases resolve from the mirror too.
const MIRROR_SCRIPT = `set -euo pipefail
REGISTRY="\${MIRROR_REPO%%/*}"
aws ecr get-login-password --region "$AWS_REGION" | docker login -u AWS --password-stdin "$REGISTRY"
UP_HOST="\${UPSTREAM%%/*}"
UP_PATH="\${UPSTREAM#*/}"
TOKEN="$(curl -fsS "https://$UP_HOST/token?scope=repository:$UP_PATH:pull" | jq -r .token)"
TAGS=""
LAST=""
while :; do
  PAGE="$(curl -fsS -H "Authorization: Bearer $TOKEN" "https://$UP_HOST/v2/$UP_PATH/tags/list?n=1000\${LAST:+&last=$LAST}" | jq -r '.tags[]?')"
  [ -z "$PAGE" ] && break
  TAGS="$TAGS"$'\\n'"$PAGE"
  [ "$(printf '%s\\n' "$PAGE" | wc -l)" -lt 1000 ] && break
  LAST="$(printf '%s\\n' "$PAGE" | tail -n 1)"
done
WANT="$(printf '%s\\n' "$TAGS" | grep -E "$TAG_PATTERN" | sort -u || true)"
HAVE="$(aws ecr list-images --repository-name "\${MIRROR_REPO#*/}" --filter tagStatus=TAGGED --query 'imageIds[].imageTag' --output text | tr '\\t' '\\n')"
COPIED=0
for t in $WANT; do
  if printf '%s\\n' "$HAVE" | grep -qxF "$t"; then continue; fi
  docker buildx imagetools create --tag "$MIRROR_REPO:$t" "$UPSTREAM:$t"
  SRC_DIGEST="$(docker buildx imagetools inspect "$UPSTREAM:$t" --format '{{json .Manifest.Digest}}' | tr -d '"')"
  DST_DIGEST="$(docker buildx imagetools inspect "$MIRROR_REPO:$t" --format '{{json .Manifest.Digest}}' | tr -d '"')"
  [ "$SRC_DIGEST" = "$DST_DIGEST" ] || { echo "mirror digest mismatch for $t: $SRC_DIGEST != $DST_DIGEST"; exit 1; }
  RAW="$(docker buildx imagetools inspect --raw "$MIRROR_REPO:$t")"
  for a in ${TASK_AMD64} ${TASK_ARM64}; do
    echo "$RAW" | jq -e --arg a "$a" '.manifests[]? | select(.platform.os=="linux" and .platform.architecture==$a)' >/dev/null \\
      || { echo "mirrored $t lacks linux/$a"; exit 1; }
  done
  echo "base mirror: copied $UPSTREAM:$t -> $MIRROR_REPO:$t ($DST_DIGEST)"
  COPIED=$((COPIED + 1))
done
echo "base mirror: $COPIED new tag(s); $(printf '%s\\n' "$WANT" | grep -c . || true) tag(s) match $TAG_PATTERN"
`;

/** The base-mirror copy project's buildspec (story S7). */
export function baseMirrorBuildSpec(opts: BaseMirrorBuildSpecOptions): Record<string, unknown> {
  return {
    version: BUILDSPEC_VERSION,
    env: {
      shell: 'bash',
      variables: { UPSTREAM: opts.upstream, TAG_PATTERN: opts.tagPattern },
    },
    phases: {
      build: { commands: [MIRROR_SCRIPT] },
    },
  };
}
