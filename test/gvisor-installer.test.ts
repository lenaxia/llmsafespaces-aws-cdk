import * as cdk from 'aws-cdk-lib';
import * as path from 'path';
import { Template } from 'aws-cdk-lib/assertions';

import { NetworkStack } from '../lib/network-stack';
import { ClusterStack } from '../lib/cluster-stack';
import { haPostureFor } from '../lib/config';

// Repo-local outdir (already gitignored), same convention as
// test/stacks.test.ts: a plain `new cdk.App()` leaves a fresh
// /tmp/cdk.outXXXXXX behind on every call and never cleans it up, and
// even a FIXED name under os.tmpdir() trips stacks.test.ts's own
// hygiene check (it scans os.tmpdir() for any new cdk.out* entry) when
// both files run in the same Jest pass. A repo-local dir avoids both.
const TEST_OUTDIR = path.join(__dirname, '..', 'cdk.out.gvisor-installer-test');

function synthClusterStack() {
  const app = new cdk.App({ outdir: TEST_OUTDIR });
  const env = { account: '123456789012', region: 'us-west-2' };
  const ha = haPostureFor('mvp');
  const tags = { project: 'llmsafespaces', tier: 'mvp' };

  const network = new NetworkStack(app, 'mvp-Network', { env, tags, ha });
  const cluster = new ClusterStack(app, 'mvp-Cluster', {
    env, tags, vpc: network.vpc, ha,
    adminRoleArn: 'arn:aws:iam::123456789012:role/Admin',
    nodeInstanceTypes: ['m6a.large', 't3a.large'],
    nodeSpot: true,
    x86NodeEnabled: true,
    armNodeEnabled: false,
    armNodeInstanceTypes: ['r7g.large'],
    displayRegion: 'us-west-2',
    awsProfile: 'test',
    opsRepoUrl: 'https://github.com/example/ops.git',
    opsRepoBranch: 'main',
  });
  return Template.fromStack(cluster);
}

function extractInstallScript(template: Template): string {
  const resources = template.findResources('Custom::AWSCDK-EKS-KubernetesResource');
  for (const key of Object.keys(resources)) {
    const manifestText = JSON.stringify(resources[key].Properties.Manifest);
    if (manifestText.includes('gvisor-install-script')) {
      // Manifest is a Fn::Join'd JSON string of the k8s objects array; the
      // ConfigMap's data["install.sh"] value is embedded as an escaped JSON
      // string inside it. Reconstruct it the same way CDK would (resolve
      // the Fn::Join), then JSON.parse to get the real array of objects.
      const resolvedJoin = resolveFnJoin(resources[key].Properties.Manifest);
      const parsed = JSON.parse(resolvedJoin);
      const configMap = parsed.find(
        (o: any) => o.kind === 'ConfigMap' && o.metadata?.name === 'gvisor-install-script'
      );
      return configMap.data['install.sh'];
    }
  }
  throw new Error('gvisor-install-script ConfigMap not found in synthesized template');
}

function resolveFnJoin(node: any): string {
  if (typeof node === 'string') return node;
  if (node['Fn::Join']) {
    const [sep, parts] = node['Fn::Join'];
    return parts.map((p: any) => resolveFnJoin(p)).join(sep);
  }
  // Any other intrinsic (Fn::GetAtt, Ref, etc.) — replace with a stable
  // placeholder so it doesn't appear in the install.sh text we care about
  // (none of the cluster's own CFN refs land inside install.sh today).
  return '__INTRINSIC__';
}

describe('gvisor-installer arm64 fix', () => {
  const script = extractInstallScript(synthClusterStack());

  test('does not hard-code EXPECTED_ARCH to x86_64', () => {
    expect(script).not.toMatch(/EXPECTED_ARCH='x86_64'/);
  });

  test('derives arch from uname -m and gates on a supported-arch set including aarch64', () => {
    expect(script).toMatch(/HOST_ARCH=\$\(uname -m\)/);
    expect(script).toMatch(/SUPPORTED_ARCHES='x86_64 aarch64'/);
    expect(script).toMatch(/EXPECTED_ARCH="\$HOST_ARCH"/);
  });

  test('download URLs use $EXPECTED_ARCH, not a literal x86_64', () => {
    const downloadLines = script
      .split('\n')
      .filter((l) => l.includes('storage.googleapis.com/gvisor'));
    expect(downloadLines.length).toBeGreaterThan(0);
    for (const line of downloadLines) {
      expect(line).not.toMatch(/\/x86_64\//);
      expect(line).toMatch(/\$EXPECTED_ARCH|\$BASE_URL/);
    }
  });

  test('verifies checksums for both binaries before install', () => {
    expect(script).toMatch(/runsc\.sha512/);
    expect(script).toMatch(/containerd-shim-runsc-v1\.sha512/);
    expect(script).toMatch(/sha512sum -c runsc\.sha512/);
    expect(script).toMatch(/sha512sum -c containerd-shim-runsc-v1\.sha512/);
  });

  test('installs coreutils (for sha512sum -c) alongside the pre-existing packages', () => {
    expect(script).toMatch(/apk add --no-cache curl util-linux file coreutils/);
  });

  test('x86 file-type arch check is unchanged (x86-64 / ARMaarch64 mapping preserved)', () => {
    expect(script).toMatch(/x86_64\)\s+expected_file_arch='x86-64'/);
    expect(script).toMatch(/aarch64\) expected_file_arch='ARMaarch64'/);
  });

  test('still uses the pinned GVISOR_RELEASE for the version string check', () => {
    expect(script).toMatch(/RELEASE='20260622'/);
    expect(script).toMatch(/expected_version="runsc version release-\$RELEASE"/);
  });
});
