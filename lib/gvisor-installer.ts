import * as eks from 'aws-cdk-lib/aws-eks';

/**
 * Pinned gVisor release. Verify ARM64 + AMD64 binaries exist on GCS
 * before bumping: `curl -fsSI https://storage.googleapis.com/gvisor/
 * releases/release/<release>/x86_64/runsc` should return 200.
 *
 * Bumping requires re-installing on every node (delete /usr/local/bin/
 * runsc on each, restart the DaemonSet). The version-aware install
 * script handles this automatically.
 */
const GVISOR_RELEASE = '20260622';

/**
 * gVisor publishes releases per-architecture at GCS paths keyed by
 * `uname -m` directly: .../release/<release>/x86_64/... and
 * .../release/<release>/aarch64/..., each with a matching binary and
 * a GNU-sha512sum-format .sha512 file alongside it. The installer
 * derives the arch from the node's own `uname -m` at runtime (see
 * HOST_ARCH in buildInstallScript) rather than hard-coding one; this
 * list is only the set of architectures we've confirmed exist at
 * GVISOR_RELEASE and are willing to run.
 */
const GVISOR_SUPPORTED_ARCHES = ['x86_64', 'aarch64'];

/**
 * Install runsc + containerd-shim-runsc-v1 on every node via a
 * privileged DaemonSet, then register the `gvisor` RuntimeClass.
 *
 * Design:
 *
 *   1. RuntimeClass `gvisor` — referenced by the chart's workspace pods
 *      (default-runtime-class flag in controller).
 *      NOTE: the chart's templates/runtime-class.yaml ALSO creates this
 *      RuntimeClass. The chart's manifest wins on `helm install`;
 *      this one is here for CDK-only deploys (no chart). On clusters
 *      with both, the chart manifest takes precedence due to creation
 *      order (Helm applies after CDK). If you deploy CDK-only, the
 *      chart's manifest is absent and ours is the source of truth.
 *
 *   2. DaemonSet `gvisor-installer` in namespace `gvisor-system`.
 *      Each pod:
 *      - Checks if the installed runsc binary architecture matches
 *        `uname -m`. If not, removes the stale binary.
 *      - Checks if `runsc --version` matches the pinned release. If
 *        not, downloads and installs.
 *      - Splices the containerd runtime handler into
 *        /host/etc/containerd/config.toml (idempotent grep guard).
 *      - Restarts containerd via `nsenter` into PID 1's namespaces.
 *      - Sets NodeCondition `GvisorReady=True` on the host node via
 *        the K8s API.
 *      - Idles.
 *
 *   3. Chart's workspace pods set `nodeAffinity` requiring
 *      `node.status.conditions[GvisorReady]=True`. (To be added to
 *      values.aws.yaml as `workspace.nodeAffinity` once the chart
 *      supports it; for now, the DaemonSet writes the condition and
 *      operators can scope their workspace pods to gVisor-ready nodes.)
 *
 * Robustness over the previous version (issues #11, #6):
 *   - Arch check prevents stale aarch64 binaries from persisting after
 *     an ARM→AMD node group replacement
 *   - Version check enables automatic upgrades when GVISOR_RELEASE
 *     bumps
 *   - NodeCondition gives the scheduler a signal that gVisor is ready
 *     on this node (so workspace pods don't schedule onto a node where
 *     the installer hasn't finished yet)
 */
export function buildGvisorInstaller(cluster: eks.Cluster) {
  const script = buildInstallScript();

  return cluster.addManifest(
    'GvisorInstaller',
    // Namespace
    {
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: { name: 'gvisor-system' },
    },
    // ServiceAccount (assumes node role; needs Node patch via host kubelet)
    {
      apiVersion: 'v1',
      kind: 'ServiceAccount',
      metadata: { name: 'gvisor-installer', namespace: 'gvisor-system' },
    },
    // ClusterRole — permission to patch Node status (NodeCondition)
    {
      apiVersion: 'rbac.authorization.k8s.io/v1',
      kind: 'ClusterRole',
      metadata: { name: 'gvisor-installer-node-patcher' },
      rules: [{
        apiGroups: [''],
        resources: ['nodes', 'nodes/status'],
        verbs: ['get', 'patch', 'update'],
      }],
    },
    {
      apiVersion: 'rbac.authorization.k8s.io/v1',
      kind: 'ClusterRoleBinding',
      metadata: { name: 'gvisor-installer-node-patcher' },
      subjects: [{
        kind: 'ServiceAccount',
        name: 'gvisor-installer',
        namespace: 'gvisor-system',
      }],
      roleRef: {
        kind: 'ClusterRole',
        name: 'gvisor-installer-node-patcher',
        apiGroup: 'rbac.authorization.k8s.io',
      },
    },
    {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: 'gvisor-install-script', namespace: 'gvisor-system' },
      data: { 'install.sh': script },
    },
    {
      apiVersion: 'apps/v1',
      kind: 'DaemonSet',
      metadata: { name: 'gvisor-installer', namespace: 'gvisor-system' },
      spec: {
        selector: { matchLabels: { app: 'gvisor-installer' } },
        // Force pod recreation when ConfigMap content changes — Helm
        // pattern. Without an annotation that varies with content,
        // `kubectl rollout restart` is required after a script update.
        // CDK doesn't templating, so we'd have to compute a hash; for
        // now operators run `kubectl rollout restart` after upgrades.
        template: {
          metadata: { labels: { app: 'gvisor-installer' } },
          spec: {
            serviceAccountName: 'gvisor-installer',
            hostPID: true,
            tolerations: [{ operator: 'Exists' }],
            containers: [{
              name: 'installer',
              image: 'public.ecr.aws/docker/library/alpine:3.20',
              securityContext: { privileged: true },
              command: ['/bin/sh', '/scripts/install.sh'],
              env: [{
                name: 'NODE_NAME',
                valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } },
              }],
              volumeMounts: [
                { name: 'host-root', mountPath: '/host' },
                { name: 'script', mountPath: '/scripts' },
                { name: 'kube-api-access', mountPath: '/var/run/secrets/kubernetes.io/serviceaccount', readOnly: true },
              ],
              resources: {
                requests: { cpu: '50m', memory: '64Mi' },
                limits: { cpu: '500m', memory: '256Mi' },
              },
            }],
            volumes: [
              { name: 'host-root', hostPath: { path: '/' } },
              { name: 'script', configMap: { name: 'gvisor-install-script', defaultMode: 0o755 } },
              { name: 'kube-api-access', projected: { sources: [{ serviceAccountToken: { path: 'token' } }] } },
            ],
          },
        },
      },
    },
  );
}

function buildInstallScript(): string {
  return `#!/bin/sh
# gVisor installer — runs once per node, validates arch + version,
# installs runsc, registers containerd handler, sets NodeCondition.

set -eu

NODE_NAME="\${NODE_NAME:?NODE_NAME env var required}"
HOST_ARCH=$(uname -m)
RELEASE='${GVISOR_RELEASE}'
SUPPORTED_ARCHES='${GVISOR_SUPPORTED_ARCHES.join(' ')}'
RUNSC=/host/usr/local/bin/runsc
SHIM=/host/usr/local/bin/containerd-shim-runsc-v1
CONFIG=/host/etc/containerd/config.toml
HANDLER_MARKER='containerd.runtimes.runsc'

log() { printf '[gvisor-installer] %s\\n' "$*"; }
fatal() { log "FATAL: $*"; exit 1; }

# gVisor's GCS release layout keys each binary's path by \`uname -m\`
# directly (x86_64, aarch64), so HOST_ARCH is used as-is below — it is
# not translated through any arch-name table. Only gate on the set of
# arches we've actually confirmed exist at GVISOR_RELEASE.
case " $SUPPORTED_ARCHES " in
  *" $HOST_ARCH "*) ;;
  *) fatal "host arch $HOST_ARCH not in supported set ($SUPPORTED_ARCHES); node group misconfigured?" ;;
esac
EXPECTED_ARCH="$HOST_ARCH"

apk add --no-cache curl util-linux file coreutils >/dev/null

# Verify existing install: file exists AND is correct architecture
# AND reports the expected version. Otherwise, reinstall.
needs_install=true
if [ -x "$RUNSC" ]; then
  installed_arch=$(file -b "$RUNSC" | awk -F, '{print $2}' | tr -d ' ')
  case "$HOST_ARCH" in
    x86_64)  expected_file_arch='x86-64' ;;
    aarch64) expected_file_arch='ARMaarch64' ;;
    *) fatal "unsupported host arch $HOST_ARCH" ;;
  esac

  if [ "$installed_arch" = "$expected_file_arch" ]; then
    installed_version=$(chroot /host /usr/local/bin/runsc --version 2>/dev/null | head -1 || echo "")
    expected_version="runsc version release-$RELEASE"
    if [ "$installed_version" = "$expected_version" ]; then
      log "correct binary present (arch=$installed_arch version=$installed_version); skipping download"
      needs_install=false
    else
      log "version mismatch: installed='$installed_version' expected='$expected_version'; reinstalling"
    fi
  else
    log "arch mismatch: installed binary is '$installed_arch' but host is '$HOST_ARCH'; reinstalling"
  fi
fi

if [ "$needs_install" = "true" ]; then
  log "downloading runsc release $RELEASE for $EXPECTED_ARCH"
  BASE_URL="https://storage.googleapis.com/gvisor/releases/release/$RELEASE/$EXPECTED_ARCH"
  curl -fsSL -o /tmp/runsc "$BASE_URL/runsc"
  curl -fsSL -o /tmp/containerd-shim-runsc-v1 "$BASE_URL/containerd-shim-runsc-v1"
  curl -fsSL -o /tmp/runsc.sha512 "$BASE_URL/runsc.sha512"
  curl -fsSL -o /tmp/containerd-shim-runsc-v1.sha512 "$BASE_URL/containerd-shim-runsc-v1.sha512"

  # Each .sha512 file is GNU sha512sum format ("<hash>  <basename>"),
  # keyed to the basename as published (runsc /
  # containerd-shim-runsc-v1), so check it against the download
  # directly rather than renaming anything.
  ( cd /tmp && sha512sum -c runsc.sha512 ) || fatal "runsc checksum mismatch for $EXPECTED_ARCH release $RELEASE"
  ( cd /tmp && sha512sum -c containerd-shim-runsc-v1.sha512 ) || fatal "containerd-shim-runsc-v1 checksum mismatch for $EXPECTED_ARCH release $RELEASE"

  install -m 755 /tmp/runsc "$RUNSC"
  install -m 755 /tmp/containerd-shim-runsc-v1 "$SHIM"
  rm -f /tmp/runsc.sha512 /tmp/containerd-shim-runsc-v1.sha512
  log "installed runsc + shim (checksums verified)"
fi

# Splice handler into containerd config (idempotent).
if ! grep -q "$HANDLER_MARKER" "$CONFIG"; then
  log "appending runsc handler to containerd config"
  cat >> "$CONFIG" <<EOF

[plugins."io.containerd.cri.v1.runtime".containerd.runtimes.runsc]
  runtime_type = "io.containerd.runsc.v1"
EOF
  needs_restart=true
else
  needs_restart=false
fi

if [ "$needs_install" = "true" ] || [ "$needs_restart" = "true" ]; then
  log "restarting containerd"
  nsenter -t 1 -m -u -i -n -p systemctl restart containerd
  # Give containerd a moment to start before declaring the node ready.
  sleep 5
fi

# Mark NodeCondition GvisorReady=True via the K8s API. Apps that need
# gVisor should set nodeAffinity requiring this condition.
log "patching NodeCondition GvisorReady=True on $NODE_NAME"
K8S_HOST=\${KUBERNETES_SERVICE_HOST:-kubernetes.default.svc}
K8S_PORT=\${KUBERNETES_SERVICE_PORT:-443}
TOKEN=$(cat /var/run/secrets/kubernetes.io/serviceaccount/token)
CACERT=/var/run/secrets/kubernetes.io/serviceaccount/ca.crt

NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
PATCH=$(printf '{"status":{"conditions":[{"type":"GvisorReady","status":"True","reason":"InstallerComplete","message":"runsc %s installed","lastHeartbeatTime":"%s","lastTransitionTime":"%s"}]}}' \\
  "$RELEASE" "$NOW" "$NOW")

# Use /status subresource for node condition updates.
HTTP_STATUS=$(curl -sk --cacert "$CACERT" \\
  -X PATCH \\
  -H "Authorization: Bearer $TOKEN" \\
  -H "Content-Type: application/strategic-merge-patch+json" \\
  -o /tmp/patch-resp \\
  -w "%{http_code}" \\
  --data "$PATCH" \\
  "https://$K8S_HOST:$K8S_PORT/api/v1/nodes/$NODE_NAME/status")

if [ "$HTTP_STATUS" != "200" ]; then
  log "warning: NodeCondition patch returned HTTP $HTTP_STATUS"
  cat /tmp/patch-resp
fi

log "done; idling"
exec sleep infinity
`;
}
