import * as cdk from 'aws-cdk-lib';
import * as path from 'path';
import { Template } from 'aws-cdk-lib/assertions';

import { NetworkStack } from '../lib/network-stack';
import { ClusterStack } from '../lib/cluster-stack';
import { haPostureFor } from '../lib/config';

const TEST_OUTDIR = path.join(__dirname, '..', 'cdk.out.gp3-storageclass-test');

function synthClusterStack() {
  const app = new cdk.App({ outdir: TEST_OUTDIR });
  const env = { account: '123456789012', region: 'us-west-2' };
  const ha = haPostureFor('mvp');
  const tags = { project: 'llmsafespaces', tier: 'mvp' };

  const network = new NetworkStack(app, 'mvp-Network', { env, tags, ha });
  const cluster = new ClusterStack(app, 'mvp-Cluster', {
    env, tags, vpc: network.vpc, ha,
    adminRoleArn: 'arn:aws:iam::123456789012:role/Admin',
    nodeInstanceTypes: ['m6a.xlarge'],
    nodeSpot: true,
    x86NodeEnabled: true,
    armNodeEnabled: false,
    armNodeInstanceTypes: ['r7g.2xlarge'],
    displayRegion: 'us-west-2',
    awsProfile: 'test',
    opsRepoUrl: 'https://github.com/example/ops.git',
    opsRepoBranch: 'main',
  });
  return Template.fromStack(cluster);
}

// Finds the gp3 StorageClass object inside the cluster.addManifest()
// custom resource's Manifest property. That property's exact JS shape
// (a real array already, vs. a JSON string, vs. a CFN Fn::Join over
// string fragments) depends on whether this manifest has any
// cross-stack token references -- it has none, so CDK's assertions
// layer hands it back as the already-parsed array it really is.
function extractGp3Manifest(template: Template): any {
  const resources = template.findResources('Custom::AWSCDK-EKS-KubernetesResource');
  for (const key of Object.keys(resources)) {
    const manifestProp = resources[key].Properties.Manifest;
    const parsed: any = typeof manifestProp === 'string' ? JSON.parse(manifestProp) : manifestProp;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const sc = list.find((o: any) => o && o.kind === 'StorageClass' && o.metadata?.name === 'gp3');
    if (sc) return sc;
  }
  throw new Error('gp3 StorageClass manifest not found');
}

describe('gp3 StorageClass allowVolumeExpansion', () => {
  const sc = extractGp3Manifest(synthClusterStack());

  test('allowVolumeExpansion is true', () => {
    expect(sc.allowVolumeExpansion).toBe(true);
  });

  test('everything else about the StorageClass is unchanged', () => {
    expect(sc.provisioner).toBe('ebs.csi.aws.com');
    expect(sc.volumeBindingMode).toBe('WaitForFirstConsumer');
    expect(sc.reclaimPolicy).toBe('Delete');
    expect(sc.parameters).toEqual({ type: 'gp3', encrypted: 'true' });
    expect(sc.metadata.annotations).toEqual({ 'storageclass.kubernetes.io/is-default-class': 'true' });
  });
});
