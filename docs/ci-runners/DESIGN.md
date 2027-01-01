# Self-hosted GitHub Actions runners for lenaxia/LLMSafeSpaces (CI-only EKS cluster)

Status: **design + build, not deployed.** Nothing here may be deployed
until the owner approves the cost estimate (hard gate, 2027-01-01).
Author: worker w276, 2026-12-31 PT.

## 1. Why

CI is the bottleneck. A full PR CI fan-out is ~31-39 jobs. GitHub-hosted
concurrency for this account is 20 jobs (lenaxia is a **user account on
GitHub Free**; the repo is public), and ~66 approved PRs are queued.

Measured 2026-12-31 (`job-sizing.py`, 20 full-fan-out PR SHAs, execution
time = first step start to last step end, so queue wait is excluded):

| metric | value |
|---|---|
| jobs per PR CI run | median 16 (many runs were cancelled or path-filtered); full runs 31-39 |
| execution job-min per run | median 91, mean 98, max 223 (full run incl. kind legs) |
| runner labels (job-min/run) | `ubuntu-latest` 89.6, `ubuntu-24.04` 6.3, `ubuntu-24.04-arm` 2.1 |
| heaviest jobs | Posture Gate (kind) 22 min, CI/Test 19, pi e2e (kind) 19, TLA 12, PR Review 10, workspace lifecycle (kind) 12 |

Cost model input: **expected 175 job-min/run** (owner's ~140 + ~35 of
kind/e2e legs), low 100, high 230.

## 2. Account decision (owner action required)

Account `572169125554` is **not in an AWS Organization**
(`organizations:DescribeOrganization` → `AWSOrganizationsNotInUseException`);
it is an Isengard account. A new account therefore comes from
Isengard/Merlon, not from Organizations, and only the owner can create it.

**Recommendation: a new Isengard account `llmsafespaces-ci`.** Reasons
specific to this design:

- A privileged DinD runner that escapes to its node gets the node's AWS
  identity. The VPC CNI needs `ec2:CreateNetworkInterface`,
  `AssignPrivateIpAddresses`, `DetachNetworkInterface`, … on `*`. In the
  prod account that reaches prod node ENIs. In a CI-only account it
  reaches nothing of value.
- GuardDuty: the prod account already has detector
  `a6cb24f8…` with `EKS_RUNTIME_MONITORING` **disabled**. Enabling runtime
  monitoring in the same account is a detector-level (prod) change. A new
  account gets its own detector.
- The Budget alarm can be account-wide instead of relying on a cost
  allocation tag that has to be activated in Billing first.

**Owner steps (≈10 min):**

1. Open Merlon **[Create Account (AWS)](https://iad.merlon.amazon.dev/create-account/aws)**
   (or [Isengard → Create/Register Account](https://isengard.amazon.com/registration)).
2. Name `llmsafespaces-ci`, email `<you>+llmsafespaces-ci@amazon.com`,
   description "CI-only EKS cluster for lenaxia/LLMSafeSpaces self-hosted
   GitHub Actions runners. No production data."
3. Classification **Non-Production**, **Does not contain sensitive data**.
   Financial owner and bindle: same as `572169125554`.
4. After creation: Manage → Console Roles → add the one-click **Admin**
   and **ReadOnly** roles for yourself.
5. Send the new 12-digit account ID to the orchestrator. We then run
   `cdk bootstrap aws://<id>/us-west-2` and deploy (after your go).

**Fallback (if you don't want a second account):** same account, separate
VPC `10.60.0.0/16`, no peering and no TGW (none exist today: verified
`DescribeVpcPeeringConnections` and `DescribeTransitGateways` are empty),
no IAM role shared with the prod stacks. Residual risk: the CNI blast
radius above, and GuardDuty runtime monitoring has to be enabled on the
shared detector with agent management **off** and the agent add-on
installed only on the CI cluster. The CDK supports both via the
`ciAccount` / `ciSharedAccount` context keys.

### Shared-account fallback: extra controls (owner chose this on 2027-01-01)

Found while checking the fallback against 572169125554, fixed in code:

1. **Own-account ECR:** every node role has an explicit Deny on pulls from
   this account's repos except `ecr-public/*`, so prod's `llmsafespaces/ws`
   and `llmsafespaces/base` can't be pulled from a CI node.
2. **Karpenter instance profiles:** create/tag/add/remove/delete are
   tag-scoped to `kubernetes.io/cluster/llmsafespaces-ci=owned`, so prod's
   node-group profile can't be touched.
3. **Budget:** the fallback budget filters on tag `project`; the key must
   be an active cost-allocation tag (it wasn't). Activated out of band.
4. **VPC CNI:** custom policy, mutating ENI actions conditioned on
   `ec2:Vpc = <CI VPC>`; attach/detach only on instances tagged for this
   cluster. `AmazonEKS_CNI_Policy` is not used.
5. **GuardDuty:** the shared detector gets `RUNTIME_MONITORING=ENABLED`
   with `EKS_ADDON_MANAGEMENT` (and EC2/ECS agent management) **disabled**,
   out of band (detector is not CloudFormation-managed). The CI cluster
   gets the `aws-guardduty-agent` add-on and a `guardduty-data` endpoint
   from CDK; prod gets no agent and no runtime-monitoring cost. Anyone
   turning on automatic agent management later would enroll prod too.
   The shared detector's ID is passed as context
   `llmsafespaces-ci:guardDutyDetectorId` (required in this mode) so
   `CiSecurity` can attach the one CI suppression filter (§10) to it.

**Budget dropped (owner, 2027-01-01 6:44 PM PT):** "cost isn't a concern".
`CiSecurity` creates no AWS Budget unless `-c llmsafespaces-ci:budgetEnabled=true`.
The `project` cost-allocation tag stays active for reporting.

**Allowed CIDRs on the CI cluster's public EKS endpoint** (context
`llmsafespaces-ci:apiAllowedCidrs`, owner-accepted 2027-01-01):

| CIDR | what |
|---|---|
| `52.94.133.143/32` | operator devbox egress (checkip) |
| `72.21.198.67/32` | operator devbox egress (checkip, second NAT) |
| `205.251.233.0/24` | Amazon corp egress the devbox uses toward AWS API endpoints (seen in CloudTrail `sourceIPAddress`) |

The CI NAT instances' public IPs are not in this list, so runner pods
can't reach the public endpoint; the canary confirmed the private
endpoint and ClusterIP are blocked by NetworkPolicy.

## 3. Architecture

```
GitHub (lenaxia/LLMSafeSpaces) <── HTTPS long-poll ──┐   (no ingress, no webhook)
                                                      │
┌ AWS account llmsafespaces-ci, us-west-2 ────────────┼───────────────────────────┐
│ VPC 10.60.0.0/16, 2 AZs, no peering/TGW             │                           │
│  public /24 x2 ── fck-nat c7gn.medium x2 (1/AZ) ── IGW                          │
│  private /20 x2                                     │                           │
│   ├ system MNG: 2x t4g.large On-Demand, label role=system                       │
│   │   karpenter (IRSA) · gha-runner-scale-set-controller + listener ──┘         │
│   │   flux (reads public ops repo, no creds) · coredns · zot · athens           │
│   └ Karpenter NodePool "ci-runners": Spot, amd64, 8 vCPU/32 GiB m5/m6/m7 families│
│       taint ci.llmsafespaces.dev/runner=true:NoSchedule, expireAfter 3h,        │
│       consolidate WhenEmpty after 60s, IMDSv2 hop limit 1, 150 GiB gp3 root     │
│         └ ns arc-runners (PSA privileged): ephemeral runner pods, 2 per node    │
│             runner container + dind sidecar, emptyDir only                      │
│  S3 gateway endpoint (free). EKS endpoint: private + public restricted to       │
│  operator CIDRs (NAT EIPs are NOT allowed, so runners can't reach it).          │
│  GuardDuty detector: EKS audit logs + EKS runtime monitoring (managed agent)    │
│  EKS control-plane logs (api, audit, authenticator) → CloudWatch, 30 d          │
│  AWS Budget: monthly limit, email at 50/80/100% actual, 100% forecast           │
└─────────────────────────────────────────────────────────────────────────────────┘
Publishing (registry push, releases, anything with secrets) stays on GitHub-hosted.
```

Caches (zot, Athens) use `emptyDir` on the system nodes: a cache lost on
pod restart is acceptable, and it avoids installing the EBS CSI driver
(one more IRSA credential).

Repos and paths:

- **CDK** (`llmsafespaces-aws-cdk`): new app entrypoint `bin/ci.ts` with a
  `LlmSafeSpacesCi` stage: `CiNetwork`, `CiCluster`, `CiSecurity` stacks.
  Separate from `bin/app.ts`, so `cdk deploy --all` on the prod app can
  never touch it and vice versa.
- **Flux** (`llmsafespaces-ops-prod`): new top-level `ci-cluster/` tree.
  Prod Flux only reconciles `./kubernetes/flux/config`, so nothing under
  `ci-cluster/` can reach the prod cluster. The CI cluster's Flux
  reconciles only `./ci-cluster/flux`.

Versions: EKS 1.35 (same as prod), ARC `gha-runner-scale-set(-controller)`
**0.15.1** (latest, 2026-10-23), Karpenter 1.x pinned in CDK.

## 4. Threat model mapped to the 8 requirements

Attacker model: any trusted-actor PR author's code runs as root inside a
privileged DinD pod. Assume it escapes to the node. Goal: it can't reach
prod, can't steal publish credentials, can't persist into the next job at
a different trust level, and we notice.

| # | Requirement | Control | Residual / note |
|---|---|---|---|
| 1 | Isolation | Separate account (recommended) or separate VPC, no peering/TGW, own IAM roles. Never the prod cluster. | Fallback shares account-level surfaces (see §2). |
| 2 | ARC, outbound-only, GitHub App | Scale-set mode: listener long-polls `api.github.com`/`broker.actions.githubusercontent.com`; no webhook, no Service/Ingress/LB. GitHub App owned by user `lenaxia`, installed on `LLMSafeSpaces` only, repo perms **Administration: Read and write** + **Metadata: Read-only** ([ARC docs: Authenticating ARC with a GitHub App](https://docs.github.com/en/actions/tutorials/use-actions-runner-controller/authenticate-to-the-api#authenticating-arc-with-a-github-app); Administration R/W is "only required when … register[ing] at the repository scope", which is our case; the org-level "Self-hosted runners" permission doesn't apply to a user account). | **Deviation, needs owner OK (D1):** ARC reads `githubConfigSecret` from the namespace the `gha-runner-scale-set` release is installed in, which is also where runner pods are created (chart `values.yaml`: "Kubernetes secret in the same namespace that the gha-runner-scale-set is going to deploy"). The key can't live only in `arc-systems`. Mitigation: no runner pod mounts it (runners get a per-job JIT config secret); runner SA has no RBAC and no token; NetworkPolicy blocks the API; listener is pinned to system nodes, so no CI node's kubelet is ever authorised to read it (Node authorizer). |
| 3 | Ephemeral runners | ARC EphemeralRunner: one job per pod, pod deleted after the job; `runnerScaleSetName: llmsafespaces-ci`; `minRunners: 0`, `maxRunners: 60`. Karpenter Spot NodePool, scale to zero, `expireAfter: 3h`. Pod limits (runner 3.5 CPU/8 GiB + dind 3.5 CPU/8 GiB, 60 GiB ephemeral storage). Pod `activeDeadlineSeconds: 5400` as a cluster-side job timeout cap on top of workflow `timeout-minutes`. | Spot interruption kills the running job (2-min notice); rerun. Jobs with `timeout-minutes` > 90 (nightlies, soak) stay on GitHub-hosted. |
| 4 | DinD only in runner ns on tainted nodes | PSA `enforce: privileged` only on `arc-runners`; every other namespace `baseline`/`restricted`. Runner nodes tainted; only runner pods tolerate it; runner pods `nodeSelector` the pool. Storage is pod `emptyDir` only, no hostPath. Single trust level (same-repo + trusted-actor guard, already merged in `tsk-quaint-noodle-mines`). | Node reuse within the same trust level is allowed (2 concurrent runners per node, then more jobs until empty or 3 h). A second trust level (e.g. fork PRs) would get its own NodePool+taint+scale set. |
| 5 | No credentials in the cluster reachable from runners | Node role: `AmazonEKSWorkerNodeMinimalPolicy` + `AmazonEC2ContainerRegistryPullOnly` only. VPC CNI perms via IRSA on `aws-node`, Karpenter via IRSA on system nodes. No S3/Secrets Manager/KMS. IMDSv2 required, hop limit 1. Runner SA: `automountServiceAccountToken: false`, no IRSA/Pod Identity (no Pod Identity agent installed at all). NetworkPolicy (VPC CNI enforcement): default-deny; egress only DNS to kube-dns and `0.0.0.0/0` **except** `10.60.0.0/16`, service CIDR, `169.254.0.0/16`; EKS public endpoint allowlist excludes the NAT EIPs. | Node escape still reaches the node role (pull-only ECR) and the `aws-node` IRSA token on that node (CNI perms, CI account only). Karpenter's creds are never on CI nodes. |
| 6 | Publishing stays hosted | No registry/release/cloud credentials in the CI account or cluster. The workflow switch (`vars.CI_RUNNER`) is only wired into test/build-verify jobs by `tsk-quaint-noodle-mines`; `release.yml`, `base-image.yml`, `publish-*` stay on `ubuntu-latest`. ARC's per-repo registration means no other repo can target these runners. | Verify in the cutover PR that no job with `secrets.*` or `packages: write` uses `vars.CI_RUNNER`. |
| 7 | Monitoring + caches | GuardDuty detector: `EKS_AUDIT_LOGS` + `RUNTIME_MONITORING` (EKS add-on management on). EKS control-plane logs api/audit/authenticator, 30-day retention. AWS Budget with email alerts. Caches: ECR pull-through (ECR Public upstream, no creds) for node-level images (runner, dind); in-cluster **zot** registry in proxy mode as Docker Hub/ghcr/quay mirror for dockerd; **Athens** GOPROXY for Go modules (checksums still verified via `sum.golang.org`). No shared `GOCACHE`. NAT: fck-nat instances (no per-GB charge) instead of NAT gateway. | **Deviation, needs owner OK (D2):** requirement 5 says "no cluster services except DNS", requirement 7 asks for a mirror. The design adds exactly two egress allows: `ci-cache/zot:5000` and `ci-cache/athens:3000`. Both are pull-through and read-only (push disabled). Self-hosted runners hit Docker Hub's anonymous rate limit through 2 shared NAT IPs without a mirror ([Actions limits](https://docs.github.com/en/actions/reference/limits): "Self-hosted runners pulling public or private images: Pulling images from Docker Hub is always subject to the rate limit"). If you say no, drop both and accept Docker Hub throttling. |
| 8 | Capacity | 30 nodes max × 2 runners = 60 concurrent jobs. Karpenter NodePool `limits.cpu: 256`. Spot vCPU quota in 572169125554 is 1152 (new account: request ≥ 256 Spot vCPUs before go-live). | New accounts often start with low Spot quotas; quota request link in the runbook. |

### NAT options (req 7)

| option | fixed $/mo | per-GB | verdict |
|---|---|---|---|
| NAT gateway x2 | $66 | $0.045 processed, both directions. Expected ~18 TB/mo pulled → ~$820 | too expensive for CI pull volume |
| fck-nat `c7gn.medium` x2 (1/AZ) + EIPs | ~$100 | $0 | **chosen**. Single instance per AZ; ASG self-heals; CI tolerates a few minutes of outage |
| public-subnet nodes, no NAT | $0 + $0.005/h per node IP (~$36) | $0 | cheapest, but puts public IPs on privileged nodes; rejected |
| interface VPC endpoints (ECR, STS) | ~$15/endpoint | $0.01 | not needed: ECR layers go via the free S3 gateway endpoint; NAT instance has no per-GB cost |

## 5. Cost estimate (us-west-2 list prices, $/month)

Model: `cost-model.py`. 2 runners per 8 vCPU/32 GiB Spot node, 1.5 min
overhead per job (pod start, dockerd, image pull), node packing
utilisation 70/60/50 %. Spot prices sampled 2026-12-31:
m5.2xlarge $0.142, c7i.2xlarge $0.143, m6i.2xlarge $0.151, m6a $0.162,
m7i $0.165/h.

| line item | low | expected | high |
|---|---:|---:|---:|
| PR CI runs/day × job-min/run | 50 × 100 | 75 × 175 | 100 × 230 |
| Spot node-hours/month | 2,352 | 7,204 | 14,693 |
| EKS control plane | 73 | 73 | 73 |
| system nodes (2x t4g.large OD + 100 GiB gp3; hosts controllers, Flux, zot/Athens on emptyDir) | 114 | 114 | 114 |
| Spot CI nodes | 341 | 1,117 | 2,571 |
| CI node EBS (150 GiB gp3, prorated) | 39 | 118 | 242 |
| NAT (2x fck-nat c7gn.medium + EIPs) | 100 | 100 | 100 |
| internet egress (uploads: artifacts, caches, logs) | 18 | 94 | 401 |
| GuardDuty runtime ($1.50/vCPU-mo) | 39 | 118 | 242 |
| GuardDuty EKS audit logs | 9 | 26 | 69 |
| CloudWatch control-plane logs | 3 | 8 | 21 |
| ECR pull-through storage | 3 | 3 | 3 |
| GuardDuty agent VPC endpoint (created by GuardDuty, 2 AZ) | 15 | 15 | 15 |
| misc (SQS, Budgets) | 3 | 3 | 3 |
| **total** | **~$760** | **~$1,790** | **~$3,850** |

Idle floor (no CI traffic at all): **~$320/month** (control plane,
system nodes, NAT, GuardDuty endpoint).

### Against GitHub-hosted at the same volume

- **Actual GitHub-hosted cost for this repo is $0**: standard hosted
  runners are free for public repositories
  ([Billing and usage](https://docs.github.com/en/actions/concepts/billing-and-usage)).
  List-price equivalent at the 4-core rate ($0.012/min): $2,000 / $5,300 /
  $9,100 per month. Self-hosted runners carry no GitHub charge.
- **Cheaper lever to flag:** concurrency is a plan limit, not a price.
  Free = 20, **Pro = 40**, Team = 60 concurrent standard hosted jobs
  ([Actions limits](https://docs.github.com/en/actions/reference/limits)).
  Upgrading the `lenaxia` user to GitHub Pro (about $4/month) doubles
  concurrency with zero infrastructure. Team needs the repo in an
  organisation. The self-hosted cluster still buys 60 concurrent jobs on
  bigger boxes plus the queue headroom, but at ~$1,800/month expected.
  Owner decision (D3).

## 6. Owner decisions and actions

| id | what | default if no answer |
|---|---|---|
| A1 | Create Isengard account `llmsafespaces-ci` (§2 steps) | fallback: same account, separate VPC |
| A2 | Create the GitHub App (§7) | blocks ARC install |
| A3 | Approve cost (gate) | nothing billable is deployed |
| D1 | Accept App key Secret in `arc-runners` (ARC limitation) with the mitigations in §4 | blocks ARC install |
| D2 | Allow the two cache egress exceptions (zot, Athens) | no in-cluster caches |
| D3 | Consider GitHub Pro first (doubles hosted concurrency for ~$4/mo) | proceed with self-hosted |

## 7. GitHub App creation (owner)

1. Open **[New GitHub App (personal account)](https://github.com/settings/apps/new)**.
2. Name `llmsafespaces-arc`; Homepage URL `https://github.com/actions/actions-runner-controller`.
3. **Webhook: uncheck "Active"** (ARC scale sets don't use webhooks).
4. Repository permissions: **Administration: Read and write**, **Metadata: Read-only**
   (auto-selected). Leave everything else "No access". No organisation or
   account permissions. No event subscriptions.
5. "Where can this GitHub App be installed?" → **Only on this account**. Create.
6. Note the **App ID** on the app page. Under *Private keys* → **Generate a private key**; keep the `.pem` offline.
7. **Install App** (left menu) → Install on `lenaxia` → **Only select repositories** → `LLMSafeSpaces` only.
   The URL then reads `https://github.com/settings/installations/<INSTALLATION_ID>`; note the ID.
8. Hand over App ID, installation ID and the `.pem` through the agreed
   secret channel (not chat). We create the Secret with `kubectl create
   secret generic arc-github-app -n arc-runners …` from a file and delete
   the local copy. It is never committed (not even SOPS-encrypted), so
   the public ops repo never holds it.

## 8. Verification plan (after the go)

From a canary job (`runs-on: llmsafespaces-ci`, dispatch-only workflow):

| check | command | pass |
|---|---|---|
| IMDS unreachable | `curl -m 3 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60'`, also from a DinD container | timeout / no token |
| Pod Identity agent absent | `curl -m 3 http://169.254.170.23/` | timeout |
| kube API unreachable | `curl -m 5 -k https://kubernetes.default.svc/version`, `curl -m 5 -k https://$EKS_PRIVATE_ENDPOINT/version`, public endpoint | all time out |
| no SA token | `ls /var/run/secrets/kubernetes.io/serviceaccount` | absent |
| cluster services blocked | `nc -zvw3 <coredns-svc> 53` ok, `nc -zvw3 <athens> 3000` ok (if D2), any other svc/pod IP | only allowed ones connect |
| DinD works | `docker run --rm alpine true`; `kind create cluster` | ok |
| pod deleted after job | `kubectl -n arc-runners get pods` before/after (operator side) | runner pod gone |
| scale to zero | 10 min idle: `kubectl get nodes -l karpenter.sh/nodepool=ci-runners` | 0 nodes |
| GuardDuty | `aws guardduty list-coverage` | CI cluster HEALTHY |

## 9. Build status

- CDK: `bin/ci.ts`, `lib/ci/{config,network-stack,cluster-stack,security-stack,stage}.ts`,
  `test/ci.test.ts` (15 tests pinning the requirement-5/7 controls).
  `cdk diff` against 572169125554 in shared-account fallback mode:
  3 new stacks, 121 resource/output additions, **0 modifications or
  removals** to anything existing (`cdk-diff-shared-account-fallback.txt`).
  Prod app synth is byte-identical with and without this change.
- Flux: `llmsafespaces-ops-prod` `ci-cluster/` (separate PR). The ARC
  scale-set HelmRelease ships `suspend: true` until the GitHub App Secret
  exists.

## 10. Known risks

- The ARC runner image (`ghcr.io/actions/actions-runner`) is much smaller
  than `ubuntu-latest`. Jobs that assume preinstalled tools (jq, make,
  gcc, yq, helm) may fail. Plan: canary first, then a thin custom image
  built and pushed **by a GitHub-hosted workflow** if needed.
- The node role uses `AmazonEKSWorkerNodeMinimalPolicy` plus `ec2:DescribeInstances`
  (AL2023 nodeadm needs it to join; confirmed on first deploy).
- `ubuntu-24.04-arm` jobs (~2 job-min/run) stay on GitHub-hosted (no arm64 pool).
- Spot interruptions fail the running job; expected rate is low for
  m5/m6/m7 8-vCPU pools across 2 AZs.
- **GuardDuty suppression (residual risk, owner-approved 2027-01-01).**
  Four runtime finding types fire on ordinary CI jobs in `arc-runners`:
  `ContainerMountsHostDirectory` (kind in the privileged DinD sidecar mounts
  host paths), `DockerSocketAccessed` (the runner uses its DinD socket),
  `SuspiciousCommand` (`kubectl exec` into the job's own kind cluster) and
  `NewBinaryExecuted` (jobs download and run kind, helm, opencode and
  go-built test binaries). `CiSecurity` archives those four types, and only
  when the cluster is `llmsafespaces-ci` AND the namespace is `arc-runners`
  (GuardDuty filter `llmsafespaces-ci-arc-runners-job-runtime`; the list is
  `CI_SUPPRESSED_FINDING_TYPES`). The risk it leaves: a malicious job or a
  compromised dependency that drops and runs a new binary, mounts a host
  path or drives the DinD socket inside a runner pod is no longer alerted
  on. `NewBinaryExecuted` is the one that matters most; it is in the list
  because every job downloads tools, so it carries no signal there. The
  pod is ephemeral, runs on a throwaway Spot node and holds no credentials
  (req 5), and every other finding type from the same pod (reverse shells,
  crypto mining, IMDS or API access, credential exfiltration, backdoor or
  C2 traffic, and so on) still alerts. Findings raised before the filter
  existed stay un-archived. `test/ci.test.ts` pins the criteria exactly.
