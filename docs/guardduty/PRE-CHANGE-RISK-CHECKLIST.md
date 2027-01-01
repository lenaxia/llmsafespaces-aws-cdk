# GuardDuty pre-change risk checklist

Account 572169125554 (us-west-2) runs both the prod cluster `llmsafespaces`
and the CI cluster `llmsafespaces-ci`, under one GuardDuty detector. To the
SOC every finding comes from a production account. On 2027-01-01 an upstream
PowerShell file inside a CI image build became a Sev-2 SOC ticket and a
CRITICAL attack-sequence finding before we knew about either. This page
lists what our own workloads make GuardDuty report, which of those reach
the SOC, and the rule for changes that add such a workload.

## 1. Our workloads and the findings they cause

Observed 2026-12-02 to 2027-01-01 (see the baseline audit of that date).
Severity is GuardDuty's score: 1-3 low, 4-6 medium, 7-8.9 high, 9+ critical.

| Workload | Where | Finding type(s) | Sev | Suppressed? |
|---|---|---|---|---|
| kind inside the privileged DinD sidecar (systemd in the kind node mounts `/dev/shm`, `/run/credentials`) | CI `arc-runners` | `PrivilegeEscalation:Runtime/ContainerMountsHostDirectory` | 5 | Yes, filter `llmsafespaces-ci-arc-runners-kind-host-mounts` (CI, `arc-runners`, this type only) |
| Downloading and running tools in the job workspace (`kind`, `kubectl`, test binaries) | CI | `Execution:Runtime/NewBinaryExecuted` | 5 | No (owner decision) |
| `docker` CLI talking to the DinD socket | CI | `PrivilegeEscalation:Runtime/DockerSocketAccessed` | 1 | No. **It also triggers an EBS malware scan of the node.** |
| `kubectl exec` in tests (posture gate, pi e2e, full suite) | CI | `Execution:Runtime/SuspiciousCommand` | 1 | No |
| Third-party archives that contain Windows scripts or downloaders (e.g. `pi-source.tar.gz` → `pi-1.10.0/apps/p4-windows/tools/ui-test.ps1`), unpacked into DinD storage | CI node EBS | `Execution:EC2/MaliciousFile` (Malware Protection, Bitdefender `Generic.PWSH.Downloader`) | 8 | No, and it must never be |
| Several of the above within hours on one cluster | CI | `AttackSequence:EKS/CompromisedCluster` | 9 | No, and it must never be |
| Flux install or upgrade: CDK's `flux2` Helm chart (run by the cluster creation role) and ops-prod's self-managed `flux-manifests` Kustomization each (re)apply a `cluster-admin` ClusterRoleBinding (`cluster-reconciler`, `cluster-reconciler-flux-system`) | Prod | `PrivilegeEscalation:Kubernetes/AnomalousBehavior.RoleBindingCreated` | 8 | No |
| Flux reconciling app RBAC (`kubernetes-mcp-*` Roles, RoleBindings, ClusterRoles) | Prod | `...AnomalousBehavior.RoleBindingCreated`, `.RoleCreated` | 2-5 | No |
| Privileged DaemonSets with host mounts (Falco) | Prod `security` | `...AnomalousBehavior.WorkloadDeployed!PrivilegedContainer`, `Persistence:...!ContainerWithSensitiveMount` | 8 | No |
| New images rolled out by Flux | Prod | `Execution:Kubernetes/AnomalousBehavior.WorkloadDeployed` | 2 | No |
| Operator `kubectl exec` into `kube-system` pods (e.g. `hubble observe` in cilium) | Prod | `Execution:Kubernetes/ExecInKubeSystemPod` | 5 | No |
| User or agent code in workspace pods resolving hostile names (IMDS rebind `169.254.169.254.nip.io`, threat-intel domains) | Prod, reported against the **CoreDNS node** | `UnauthorizedAccess:EC2/MetadataDNSRebind`, `Trojan:EC2/PhishingDomainRequest!DNS`, likely also other `...!DNS` types | 8 | No |

Notes:

- DNS findings name the node that runs CoreDNS, not the pod that asked.
  Without DNS query logs the source pod cannot be found afterwards.
- A suppressed finding is archived. It is not sent to EventBridge or
  Security Hub, does not trigger a malware scan and is **not used as an
  attack-sequence signal**. Suppression hides a finding from us as well as
  from noise. It is a last resort for one proven-benign type in one
  namespace, never for malware, attack sequences or prod.
- Runtime findings exist only where Runtime Monitoring and the agent run.
  Today that is the CI cluster only (enabled 2026-12-31 7:03 PM PT). If the
  agent is added to prod, the prod rows above will grow.

## 2. What reaches the SOC

We do not know the SOC's exact routing rule. What we know from 2027-01-01 is
that one `Execution:EC2/MaliciousFile` finding became Sev-2 SOC ticket
P607889637 with a Sauron action item. Assume these escalate:

1. **Any Malware Protection threat** (`Execution:EC2/MaliciousFile`,
   `...MaliciousFile!Snapshot`, S3 object scan `THREATS_FOUND`).
2. **Any `AttackSequence:*` finding.**
3. **Any high or critical finding (severity 7 or more)**, since the whole
   account counts as production.
4. Any finding on a prod node or the prod cluster that our workloads do
   not explain (for example the DNS-rebind and phishing-domain findings).

Rows 1-9 of the table are low or medium on their own. They escalate when
they combine into an attack sequence, or when `DockerSocketAccessed`
triggers a malware scan that finds something in the node's disks.

## 3. The rule

Any change that adds or changes one of these needs a **GuardDuty dry run**
and sign-off from the orchestrator (thread 149) **before** it merges:

- a privileged container, DinD, or a container with host mounts;
- `kind`, or anything else that mounts host paths inside a container;
- access to a Docker or containerd socket;
- `kubectl exec` or `kubectl debug` from a workload or a job;
- downloading and running binaries in a job, or running a new tool;
- pulling, unpacking or building from a third-party archive or source
  tree that may contain Windows scripts, installers, or samples
  (`*.ps1`, `*.bat`, `*.exe`, `*.vbs`, `*.js` droppers, test malware);
- new RBAC Roles or RoleBindings, privileged DaemonSets, or `kube-system`
  workloads in prod;
- a Flux install, upgrade or version bump (CDK `flux2` chart or ops-prod
  `flux-manifests` tag). These re-apply `cluster-admin` bindings and raise
  sev-8 findings. Keep the two versions in step; on 2026-12-18 they drifted
  (chart 2.19.0 vs manifests v2.7.5);
- new egress, DNS, or network paths for workspace pods;
- any GuardDuty filter (suppression rule), detector feature, or
  Runtime Monitoring coverage change.

"Signed off" means 149 has replied yes in the thread, quoting the PR.

## 4. GuardDuty dry run

1. **Predict.** In the PR description, list the finding types from the
   table above that the change will cause, with expected counts per run.
2. **Scan third-party content locally first.** Before an archive is used
   in CI, list any Windows or script payloads in it
   (`tar tzf x.tar.gz | grep -Ei '\.(ps1|bat|cmd|vbs|exe|dll|scr)$'`).
   Strip them in the build, or get sign-off for them. Malware Protection
   scans the whole node disk, including DinD layers and tarballs.
3. **Run once, watched.** Run the change one time on the CI cluster, on
   a branch, while the alerts stack (section 5) is live. Then list the new
   findings, including archived ones:

   ```bash
   aws guardduty list-findings --detector-id a6cb24f8b721c276808dd8e2e0e2c5bc \
     --finding-criteria '{"Criterion":{"updatedAt":{"Gte":<epoch-ms-start>}}}'
   ```

   Wait at least 60 minutes. Malware scans take up to 2 hours and
   attack sequences can appear hours later.
4. **Compare.** Attach the actual list to the PR. Any finding that was
   not predicted, any Malware Protection threat, any `AttackSequence:*`,
   or any severity 7+ blocks the merge until 149 signs off.
5. **Never** use `CreateSampleFindings`, archive findings, or add a
   suppression filter to make a dry run pass.

## 5. How we hear about findings first

Stack `LlmSafeSpaces-GuardDutyAlerts` (`bin/guardduty-alerts.ts`, a separate
CDK app) emails the owner through an encrypted SNS topic. The subject reads
like `[GD HIGH 8] <type> on <resource>`:

| Rule | Catches |
|---|---|
| R1 | every GuardDuty finding except attack sequences, all severities |
| R2 | `AttackSequence:*`, subject `CRITICAL ATTACK SEQUENCE` |
| R3 | GuardDuty Malware Protection events (EC2 malware also arrives as an R1 `Execution:EC2/MaliciousFile` finding) |
| R4 | canary: source `llmsafespaces.gd-alerts-test` only |
| R5 | hourly: findings archived in the last hour, plus the current filter list. Suppressed findings never reach EventBridge, so R1-R3 can't see them |
| R6 | real-time `[GD CONFIG CHANGE]` on CreateFilter, UpdateFilter, DeleteFilter, ArchiveFindings, UnarchiveFindings, UpdateDetector, UpdateMalwareScanSettings, DeleteDetector, CreateSampleFindings, UpdateOrganizationConfiguration |

Alarms on the alert path itself (failed rule invocations, failed formatter
runs, digest errors, DLQ depth) email the same topic.

Safe end-to-end test (never `CreateSampleFindings`, which can page the SOC):

```bash
aws events put-events --entries '[{"Source":"llmsafespaces.gd-alerts-test","DetailType":"GuardDuty Finding","Detail":"{\"type\":\"Test:Canary/Alerting\",\"severity\":1,\"service\":{\"archived\":false}}"}]'
```

The email's subject starts with `[TEST]`.

DNS attribution: Route 53 Resolver query logging on the prod VPC goes to
`/aws/vendedlogs/llmsafespaces-route53-resolver-prod-vpc` (30 days). It
records CoreDNS as the source for pod queries. The pod itself needs the
CoreDNS `log` plugin (draft: `COREDNS-QUERY-LOGGING.md`). Security Hub is not
enabled in this account.
