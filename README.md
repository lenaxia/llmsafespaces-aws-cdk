# llmsafespaces-aws-cdk

AWS CDK project that provisions the foundational infrastructure for
[lenaxia/LLMSafeSpaces](https://github.com/lenaxia/LLMSafeSpaces) on EKS,
plus a FluxCD bootstrap pointing at the companion ops repo
[lenaxia/llmsafespaces-ops-prod](https://github.com/lenaxia/llmsafespaces-ops-prod).

This is the live setup for [safespaces.thekao.cloud](https://safespaces.thekao.cloud).

## Three-repo architecture

| Repo | Concern |
|---|---|
| [lenaxia/LLMSafeSpaces](https://github.com/lenaxia/LLMSafeSpaces) | The app itself: code, Helm chart, container images |
| **this repo** | AWS-side foundational infrastructure: VPC, EKS, RDS, Valkey, ACM, IAM roles, Flux installation |
| [lenaxia/llmsafespaces-ops-prod](https://github.com/lenaxia/llmsafespaces-ops-prod) | K8s state continuously reconciled by Flux: HelmReleases, ExternalSecrets, NetworkPolicies, monitoring stack |

The split: **CDK owns cloud-API resources** (one-shot, infrequent changes),
**ops-prod owns cluster state** (continuously reconciled).

## What this builds

| Stack | Resources |
|---|---|
| `Network` | VPC, 2 AZs, tier-driven NAT redundancy, public/private/isolated subnets with ALB discovery tags |
| `Cluster` | EKS 1.32, AL2023 AMD64 nodes (spot for mvp, on-demand for prod), EBS CSI driver, AWS Load Balancer Controller, gVisor installer DaemonSet, **FluxCD installed and pointed at ops-prod** |
| `Data` | RDS Postgres 17.10, ElastiCache Valkey 8 |
| `Platform` | ACM cert, llmsafespaces + flux-system namespaces, four app-level Secrets Manager secrets, **cluster-config ConfigMap exposing all ARNs/endpoints to Flux** |
| `ImageFactory` (opt-in, `imageFactoryEnabled`) | Backend for the API's `codebuild-ecr` image-factory provider: ECR repo `llmsafespaces/ws` (immutable final tags, mutable `staging-*`), S3 context bucket, log group, CodeBuild batch project `llmsafespaces-imagefactory` (native amd64 + arm64 builds merged into one index; CDK-owned buildspec in `lib/image-factory-buildspec.ts`), its service role, and the API's IRSA role. No GitHub credential or OIDC provider. When enabled, `cluster-config` gains five scalar keys for Flux — `IMAGE_FACTORY_API_ROLE_ARN`, `IMAGE_FACTORY_PROJECT_NAME`, `IMAGE_FACTORY_ECR_REPO_URI`, `IMAGE_FACTORY_CONTEXT_BUCKET`, `IMAGE_FACTORY_LOG_GROUP` — also emitted as stack outputs (`ImageFactoryApiRoleArn`, …). |

Everything beyond that — the chart install, ExternalSecrets, cert-manager,
external-secrets-operator, future monitoring/security apps — lives in
ops-prod and is applied by Flux.

## Cost (us-west-2 spot)

| Tier | Monthly cost |
|---|---|
| `mvp`  | ~$205–230 (spot nodes, 1 NAT, single-AZ data) |
| `prod` | ~$700–900 (on-demand nodes, 2 NATs, Multi-AZ data, replicated Valkey) |

## Prerequisites

- AWS account, AWS CLI v2 configured
- Node.js 22+
- `kubectl` 1.32+, `helm` 3.13+, `jq`, `curl`
- `flux` CLI 2.7+ (for verification only; install is automated)
- `age` private key matching the SOPS recipient in
  [llmsafespaces-ops-prod/.sops.yaml](https://github.com/lenaxia/llmsafespaces-ops-prod/blob/main/.sops.yaml)
- A DNS zone you control where you can add CNAMEs

## Quick start

```bash
git clone https://github.com/lenaxia/llmsafespaces-aws-cdk.git
cd llmsafespaces-aws-cdk

# 1. Copy and edit the context file
cp cdk.context.example.json cdk.context.json
# Edit cdk.context.json with your account, hostname, admin role ARN, etc.

# 2. Install dependencies
npm install

# 3. Bootstrap CDK in your account (one-time)
export AWS_PROFILE=your-profile
npx cdk bootstrap

# 4. Synth + diff to preview
npm test                     # 22 tests
npx cdk synth --quiet
npx cdk diff

# 5. Deploy (~30 minutes; control plane is slowest)
npx cdk deploy 'LlmSafeSpaces/*'

# DURING DEPLOY: the Platform stack waits on ACM DNS validation.
# Open ACM console, find the pending cert, copy the validation CNAME,
# add it to your DNS provider. CFN polls and unblocks within ~5 min
# after propagation.

# 6. Wire kubectl
aws eks update-kubeconfig --name llmsafespaces --region us-west-2

# 7. Create the SOPS age key Secret so Flux can decrypt secrets in ops-prod
kubectl create secret generic sops-age -n flux-system \
  --from-file=age.agekey=$HOME/.config/sops/age/keys.txt

# 8. Watch Flux take over
flux get all -A
# Within ~5 min you should see ExternalSecret, cert-manager, llmsafespaces
# all reconciled.

# 9. Get the ALB hostname and update DNS
kubectl -n llmsafespaces get ingress llmsafespaces-frontend \
  -o jsonpath='{.status.loadBalancer.ingress[0].hostname}'
# CNAME <your hostname> -> <ALB hostname>
```

## Configuration

All configuration lives in `cdk.context.json` (gitignored).
`cdk.context.example.json` is the committed template.

| Key | Required | Default | Notes |
|---|---|---|---|
| `llmsafespaces:account` | yes | — | 12-digit AWS account ID |
| `llmsafespaces:region` | no | `us-west-2` | |
| `llmsafespaces:hostname` | yes | — | Public hostname for the ALB |
| `llmsafespaces:adminRoleArn` | yes | — | IAM role granted cluster-admin |
| `llmsafespaces:awsProfile` | no | `default` | Cosmetic, for output strings |
| `llmsafespaces:tier` | no | `mvp` | `mvp` or `prod` |
| `llmsafespaces:nodeInstanceTypes` | no | `[m6a, m5a, t3a].large` | Spot pool diversity |
| `llmsafespaces:nodeSpot` | no | tier-derived | Spot vs on-demand |
| `llmsafespaces:valkeyTls` | no | `false` | Off until lenaxia/LLMSafeSpaces#465 |
| `llmsafespaces:opsRepoUrl` | no | `https://github.com/lenaxia/llmsafespaces-ops-prod.git` | Flux GitRepository source |
| `llmsafespaces:opsRepoBranch` | no | `main` | |
| `llmsafespaces:imageFactoryEnabled` | no | `false` | Deploy `ImageFactoryStack`. Off = synth unchanged (snapshot-tested) |
| `llmsafespaces:imageFactoryX86Image` | no | `aws/codebuild/amazonlinux-x86_64-standard:6.0` | amd64 + merge task image |
| `llmsafespaces:imageFactoryArmImage` | no | `aws/codebuild/amazonlinux-aarch64-standard:4.0` | arm64 task image |
| `llmsafespaces:imageFactoryBuildComputeType` | no | `BUILD_GENERAL1_MEDIUM` | Per-arch tasks; `SMALL` or `MEDIUM` only (batch restriction) |
| `llmsafespaces:imageFactoryMergeComputeType` | no | `BUILD_GENERAL1_SMALL` | Merge task; `SMALL` or `MEDIUM` only |
| `llmsafespaces:imageFactoryBaseMirrorEnabled` | no | `false` | Story S7: ECR base mirror `llmsafespaces/base` + 6-hourly copy project `llmsafespaces-imagefactory-basemirror`; the factory buildspec honours the provider's `BASE_CONTEXT` (buildx named-context override, Dockerfile unchanged, upstream fallback on a miss). Adds cluster-config `IMAGE_FACTORY_BASE_MIRROR_REPO_URI`. Requires `imageFactoryEnabled` |
| `llmsafespaces:imageFactoryBaseMirrorUpstream` | no | `ghcr.io/lenaxia/llmsafespaces/base` | Repository the copy job mirrors (anonymous read) |
| `llmsafespaces:imageFactoryBaseMirrorTagPattern` | no | `^[0-9]{4}\.[0-9]{2}\.[0-9]+$` | Anchored ERE of tags to mirror (CalVer bases; legacy `0.x` bases stay upstream-only) |
| `llmsafespaces:imageFactoryBaseMirrorTestProject` | no | `false` | S7 acceptance: also deploy `llmsafespaces-imagefactory-mirrortest`, the factory project with `ghcr.io` DNS-denied (and the mirror required) in every build task. Not for production |

## Multi-environment deploy

```bash
# Dev environment in a separate account
npx cdk deploy 'Dev/*' \
  --context stage=Dev \
  --context llmsafespaces:account=111111111111 \
  --context llmsafespaces:hostname=dev.example.com \
  --context llmsafespaces:adminRoleArn=arn:aws:iam::111111111111:role/Admin \
  --context llmsafespaces:tier=mvp
```

Stack names are namespaced by stage: `Dev-Network`, `Dev-Cluster`, etc.

## Operations

### Platform versions

Platform image versions are NOT set here. The Flux GitRepository ref in
`lenaxia/llmsafespaces-ops-prod` (`kubernetes/flux/repositories/git/llmsafespaces.yaml`)
pins the chart release, and the chart pins every image to its own
`appVersion` (the base image to the catalog-seed CalVer). Bumping a
release is one ops-repo PR; no `cdk deploy`.

### Image factory: post-deploy smoke batch (operator)

Run after every `cdk deploy LlmSafeSpaces/ImageFactory` (owner/operator
step; needs AWS credentials for the account). Unit tests cannot catch a
buildspec that CodeBuild's **batch** parser rejects — a string
`version: "0.2"` passes single builds but fails every `StartBuildBatch` in
`DOWNLOAD_BATCHSPEC` with `YAML_FILE_ERROR … cannot unmarshal !!str` —
so S6 acceptance includes one real 1-build batch:

```bash
PROJECT=llmsafespaces-imagefactory REGION=us-west-2
SPEC=$(aws codebuild batch-get-projects --names "$PROJECT" --region "$REGION" \
  --query 'projects[0].source.buildspec' --output text)
# 1. the deployed buildspec's version is the NUMBER 0.2
echo "$SPEC" | jq -e '(.version|type) == "number" and .version == 0.2'
# 2. a 1-build batch that keeps the deployed `version` verbatim, runs `echo`
SMOKE=$(echo "$SPEC" | jq -c '{version,
  batch: {"build-graph": [{identifier: "smoke"}]},
  phases: {build: {commands: ["echo image-factory-smoke-ok"]}}}')
BATCH=$(aws codebuild start-build-batch --project-name "$PROJECT" --region "$REGION" \
  --source-type-override NO_SOURCE --buildspec-override "$SMOKE" \
  --query 'buildBatch.id' --output text)
for i in $(seq 1 40); do   # bounded: ~10 min
  S=$(aws codebuild batch-get-build-batches --ids "$BATCH" --region "$REGION" \
    --query 'buildBatches[0].buildBatchStatus' --output text)
  [ "$S" != IN_PROGRESS ] && break; sleep 15
done
aws codebuild batch-get-build-batches --ids "$BATCH" --region "$REGION" \
  --query 'buildBatches[0].[buildBatchStatus, phases[].[phaseType, phaseStatus]]'
```

Pass: `DOWNLOAD_BATCHSPEC` is `SUCCEEDED` and the batch status is
`SUCCEEDED`. A `CLIENT_ERROR` in `DOWNLOAD_SOURCE`/`DOWNLOAD_BATCHSPEC`
means the deployed spec does not parse as a batch spec — do not hand the
factory to the API. (`test/image-factory.test.ts` guards the numeric
`version` for every CodeBuild project the stacks synthesize.)

### Tests
```bash
npm test          # 22 tests covering Network/Cluster/Data/Platform + config validation
```

### Teardown
```bash
./scripts/teardown.sh
```

Uninstalls everything in reverse order: Helm releases via Flux,
finalizer cleanup, CDK destroy. ~15 min. RDS uses `removalPolicy: SNAPSHOT`
so a final snapshot is taken; Valkey data is lost.

## Design choices

| Choice | Why |
|---|---|
| **CDK + Flux split** | CDK is great at cloud APIs, bad at continuous reconciliation. Flux is the opposite. Each does one thing well. |
| **`cdk.Stage` + per-environment instantiation** | Lets one repo deploy dev + prod with no code duplication |
| **Context-driven config** (`lib/config.ts`) | Single source of truth, validated at synth time |
| **EKS API auth mode + access entries** | Modern IAM-driven access control |
| **AL2023 AMD64 nodes** | gVisor needs writable containerd config; AMD64 because lenaxia/LLMSafeSpaces#462 |
| **Tier-driven HA posture** | `mvp` → single-AZ/spot; `prod` → Multi-AZ/on-demand. One toggle flips ~7 knobs |
| **Spot capacity with 3 instance families** | Avoids `UnfulfillableCapacity` in any single pool |
| **Secrets Manager + ESO** | Replaces previous synth-time secret hacks. Values stable across synths, materialized at apply time, rotatable |
| **gVisor via DaemonSet** | Privileged DaemonSet installs runsc post-bootstrap. Validates arch + version; sets `GvisorReady` NodeCondition |
| **Flux installed by CDK, then self-managing** | One-button deploy: `cdk deploy --all` results in a Flux-managed cluster pointing at ops-prod |
| **Manual sops-age secret bootstrap** | One unavoidable manual step. Operator brings their age private key; CDK creates the Secret would require pre-storing it in SM, chicken-and-egg |

## Known issues (upstream)

Workarounds for these live in ops-prod, not here.

- [lenaxia/LLMSafeSpaces#454](https://github.com/lenaxia/LLMSafeSpaces/issues/454) GHCR tag GC
- [#462](https://github.com/lenaxia/LLMSafeSpaces/issues/462) arm64 image has x86-64 binary
- [#465](https://github.com/lenaxia/LLMSafeSpaces/issues/465) No Redis TLS support
- [#468](https://github.com/lenaxia/LLMSafeSpaces/issues/468) frontend copy-html PSA restricted
- [#469](https://github.com/lenaxia/LLMSafeSpaces/issues/469) controller CM watch RBAC
- [#473](https://github.com/lenaxia/LLMSafeSpaces/issues/473) frontend ingress /api prefix not stripped
- [#474](https://github.com/lenaxia/LLMSafeSpaces/issues/474) chart defaults relay URL to private CF Worker
- [#476](https://github.com/lenaxia/LLMSafeSpaces/issues/476) chart image template doesn't support digest pinning

Track production hardening in [issue #12](https://github.com/lenaxia/llmsafespaces-aws-cdk/issues/12).

## License
