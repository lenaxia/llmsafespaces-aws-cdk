import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';

import { CI_CLUSTER_NAME } from './config';

export interface CiNetworkStackProps extends cdk.StackProps {
  readonly vpcCidr: string;
  readonly natInstanceType: string;
}

/**
 * CI-only VPC. No peering, no TGW attachment, no VPN: nothing here routes
 * to the prod VPC (10.42.0.0/16). Egress goes through one NAT *instance*
 * per AZ (no per-GB processing charge, which dominates NAT gateway cost
 * at CI image-pull volume; DESIGN §4 "NAT options").
 */
export class CiNetworkStack extends cdk.Stack {
  public readonly vpc: ec2.Vpc;

  constructor(scope: Construct, id: string, props: CiNetworkStackProps) {
    super(scope, id, props);

    const nat = ec2.NatProvider.instanceV2({
      instanceType: new ec2.InstanceType(props.natInstanceType),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64 }),
      defaultAllowedTraffic: ec2.NatTrafficDirection.OUTBOUND_ONLY,
      associatePublicIpAddress: true,
    });

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(props.vpcCidr),
      maxAzs: 2,
      natGatewayProvider: nat,
      natGateways: 2,
      restrictDefaultSecurityGroup: true,
      subnetConfiguration: [
        { cidrMask: 24, name: 'public', subnetType: ec2.SubnetType.PUBLIC, mapPublicIpOnLaunch: false },
        { cidrMask: 20, name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      ],
      gatewayEndpoints: {
        // ECR image layers are served from S3; the gateway endpoint is free.
        S3: { service: ec2.GatewayVpcEndpointAwsService.S3 },
      },
    });

    // Only traffic from inside this VPC may use the NAT instances.
    nat.connections.allowFrom(ec2.Peer.ipv4(props.vpcCidr), ec2.Port.allTraffic(), 'NAT for CI VPC only');

    // Karpenter discovers node subnets by tag.
    for (const s of this.vpc.privateSubnets) {
      cdk.Tags.of(s).add('karpenter.sh/discovery', CI_CLUSTER_NAME);
    }

    // IMDSv2 on the NAT instances too.
    cdk.Aspects.of(this).add(new ec2.InstanceRequireImdsv2Aspect());
  }
}
