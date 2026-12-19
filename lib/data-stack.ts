import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';

import { HaPosture } from './config';

/**
 * Tag a SecretsManager Secret with `llmsafespaces:role=app-secret` so the
 * IRSA role used by external-secrets-operator (whose policy is scoped via
 * a ResourceTag condition) can read it.
 *
 * Subtle: `rds.DatabaseInstance.secret` returns the SecretTargetAttachment,
 * not the underlying SM Secret. The actual `CfnSecret` is at
 * `<db>/Secret/Resource`. We walk up to find it; works for both the RDS
 * pattern and a standalone secretsmanager.Secret (where defaultChild
 * already is the CfnSecret).
 */
function tagAppSecret(secret: secretsmanager.ISecret): void {
  // Try defaultChild first — works for standalone Secret constructs.
  let target = secret.node.defaultChild as cdk.CfnResource | undefined;

  // For RDS-managed secrets, .secret returns the attachment; the real
  // CfnSecret is a sibling under .secret.node.scope (the DatabaseSecret).
  if (target && target.cfnResourceType === 'AWS::SecretsManager::SecretTargetAttachment') {
    const databaseSecret = secret.node.scope;
    target = databaseSecret?.node.defaultChild as cdk.CfnResource | undefined;
  }

  if (!target || target.cfnResourceType !== 'AWS::SecretsManager::Secret') {
    throw new Error(
      `tagAppSecret: couldn't resolve CfnSecret for ${secret.node.path} ` +
      `(found ${target?.cfnResourceType ?? 'nothing'})`,
    );
  }
  cdk.Tags.of(target).add('llmsafespaces:role', 'app-secret');
}

export interface DataStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  readonly clusterSecurityGroup: ec2.ISecurityGroup;
  readonly ha: HaPosture;
  /**
   * Enable Valkey transit encryption + AUTH token. Defaults to false
   * because lenaxia/LLMSafeSpaces#465: the chart's Redis client has no
   * TLS support. Flip when that ships.
   */
  readonly valkeyTls: boolean;
}

/**
 * Persistence layer: RDS Postgres + ElastiCache Valkey.
 *
 * Both are reachable only from the EKS cluster security group on their
 * respective ports. Sizing and HA posture are driven by `ha` props.
 *
 * ## Postgres: imported, not managed (as of 2026-12-19)
 *
 * The original CDK-managed instance (logical ID `Postgres9DC8BB04`,
 * physical ID `llmsafespaces-data-postgres9dc8bb04-tkotwtdwkvmn`) and its
 * paired `rds.Credentials.fromGeneratedSecret` Secret
 * (`LlmSafeSpacesDataPostgresSe-...`) were both deleted on the AWS side
 * out-of-band during the EKS 1.32->1.35 outage window. Verified live
 * 2026-12-19: `rds describe-db-instances` returns nothing for the old
 * identifier; `secretsmanager describe-secret` on the old secret ARN
 * 404s (ResourceNotFoundException).
 *
 * CloudFormation's own model did not agree: `LlmSafeSpaces-Data` stack
 * events show four separate attempts (05:54, 05:57, 05:59, 06:01 UTC on
 * 2026-12-19) to update/replace `Postgres9DC8BB04` — including a prior
 * version of this file that renamed the construct to force a fresh
 * logical ID — and all four failed identically: CFN tried to resolve the
 * old instance's `{{resolve:secretsmanager:...}}` MasterUserPassword
 * dynamic reference (needed to snapshot-then-replace per the removal
 * policy) and got `ResourceNotFoundException` because that secret is
 * also gone. Each attempt rolled back to `UPDATE_ROLLBACK_COMPLETE`,
 * leaving `Postgres9DC8BB04` and its SecretTargetAttachment stuck in
 * CFN's model as `UPDATE_COMPLETE`/`CREATE_COMPLETE` for resources that
 * do not physically exist. A second blocker compounds this: the stack's
 * `Postgres9DC8BB04` CFN export is still consumed by `MonitoringStack`'s
 * cross-stack reference, so CFN also refuses to delete it for that
 * reason alone ("Delete canceled... in use by LlmSafeSpaces-Monitoring").
 *
 * Given that: no further CDK/CFN-native recreation of `Postgres9DC8BB04`
 * is attempted here. The user created a genuinely new instance manually,
 * outside CDK: `llmsafespaces-data-postgres-manual` (confirmed live,
 * `available`, Postgres 17.10, db.t4g.micro, 20GB GP3 encrypted,
 * single-AZ, 7-day backups — matches the original's config). It uses
 * RDS-native managed master-user-password (an `AWS::RDS::DBInstance`
 * with `ManageMasterUserPassword`, auto-rotating every 7 days) rather
 * than a CDK-owned Secrets Manager secret, and is tagged
 * `llmsafespaces:role=app-secret` directly on the RDS-managed secret so
 * the ExternalSecrets IRSA role (scoped by that resource tag) can read it
 * — confirmed live.
 *
 * `this.postgres` below is imported via `fromDatabaseInstanceAttributes`,
 * which creates ZERO CloudFormation resources: CDK claims no lifecycle
 * ownership, so a future `cdk deploy` of this stack can never attempt to
 * create, modify, or delete the manual instance. It still implements
 * `IDatabaseInstance`, which is all `MonitoringStack.buildRdsAlarms` and
 * `bin/app.ts` need (the CloudWatch `metric*` helpers + `dbInstanceEndpointAddress`).
 * `this.postgresSecret` is imported by ARN for the same reason — it is
 * the real, live, rotating RDS-managed secret; CDK does not own or tag
 * it (the tag is already correct and applied by whoever created the
 * instance, not by this code).
 *
 * The dead `Postgres9DC8BB04` logical resource and its secret are
 * deliberately left out of this file's model entirely, rather than kept
 * and marked for deletion: CDK would otherwise re-attempt the same
 * replace-on-deploy that has failed four times tonight, for a resource
 * that is already gone. The CFN-side cleanup of that stuck logical
 * resource (and the cross-stack export blocking its removal) is a
 * separate, stack-level operation — likely a targeted `UpdateStack`
 * removing both the resource and the Monitoring export consumer, done
 * by a human or a dedicated follow-up — and is out of scope for this
 * reconciliation, which is about CDK's *source* model, not live-account
 * stack surgery. `cdk diff` against the live stack is expected to show
 * this gap explicitly (see repo README / task report) rather than hide
 * it.
 */
export class DataStack extends cdk.Stack {
  public readonly postgres: rds.IDatabaseInstance;
  public readonly postgresSecret: secretsmanager.ISecret;
  public readonly valkey: elasticache.CfnReplicationGroup;
  /**
   * AUTH token Secret. Only populated when `valkeyTls` is true.
   * When TLS is off, ElastiCache rejects AUTH tokens, so we don't
   * create one — callers should treat redis-password as empty in
   * that case.
   */
  public readonly valkeyAuthSecret?: secretsmanager.ISecret;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);

    this.postgres = this.importPostgres();
    this.postgresSecret = secretsmanager.Secret.fromSecretCompleteArn(
      this,
      'PostgresManualSecret',
      // RDS-managed master-user-password secret for
      // llmsafespaces-data-postgres-manual. Imported by ARN, not created
      // or tagged here — see the class doc comment above for why.
      'arn:aws:secretsmanager:us-west-2:572169125554:secret:rds!db-7203cbea-d47e-4dd4-bde1-a5dad938555e-LNdeYB',
    );

    const valkey = this.buildValkey(props);
    this.valkey = valkey.replicationGroup;
    this.valkeyAuthSecret = valkey.authSecret;
    if (this.valkeyAuthSecret) {
      tagAppSecret(this.valkeyAuthSecret);
    }

    this.emitOutputs(props.valkeyTls);
  }

  /**
   * Import the manually-created Postgres instance by attribute, claiming
   * no CFN lifecycle ownership. See the class doc comment for why.
   *
   * All values below were read live from `aws rds describe-db-instances`
   * on 2026-12-19 and cross-checked against the live `cluster-config`
   * Flux ConfigMap (`POSTGRES_HOST` / `POSTGRES_SECRET_ARN`), which
   * agree. Re-verify before trusting this if it's been a while --
   * nothing stops a future manual recreation from changing the
   * identifier, endpoint, or security group.
   *
   * No security group is created here (there is nothing to attach it
   * to): `sg-09185f9a2465392ff` is the SG the manual instance already
   * has, already permitting EKS-pod ingress on 5432 -- CDK does not own
   * or modify it, it's passed through purely so `IDatabaseInstance`'s
   * `connections` is accurate for anything that inspects it.
   */
  private importPostgres(): rds.IDatabaseInstance {
    const sg = ec2.SecurityGroup.fromSecurityGroupId(
      this,
      'PostgresManualSg',
      'sg-09185f9a2465392ff',
      { mutable: false },
    );

    return rds.DatabaseInstance.fromDatabaseInstanceAttributes(this, 'PostgresManual', {
      instanceIdentifier: 'llmsafespaces-data-postgres-manual',
      instanceEndpointAddress:
        'llmsafespaces-data-postgres-manual.cpeq4aegqba3.us-west-2.rds.amazonaws.com',
      port: 5432,
      securityGroups: [sg],
      engine: rds.DatabaseInstanceEngine.postgres({
        version: rds.PostgresEngineVersion.of('17.10', '17'),
      }),
    });
  }

  private buildValkey(props: DataStackProps): {
    replicationGroup: elasticache.CfnReplicationGroup;
    authSecret?: secretsmanager.ISecret;
  } {
    const sg = new ec2.SecurityGroup(this, 'ValkeySg', {
      vpc: props.vpc,
      description: 'ElastiCache Valkey - EKS pods only',
      allowAllOutbound: false,
    });
    sg.addIngressRule(
      ec2.Peer.securityGroupId(props.clusterSecurityGroup.securityGroupId),
      ec2.Port.tcp(6379),
      'EKS pods to Valkey',
    );

    const subnetGroup = new elasticache.CfnSubnetGroup(this, 'ValkeySubnetGroup', {
      description: 'Valkey subnets (isolated)',
      subnetIds: props.vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_ISOLATED }).subnetIds,
      cacheSubnetGroupName: cdk.Names.uniqueResourceName(this, { maxLength: 50 }).toLowerCase(),
    });

    // AUTH token only when TLS is enabled. ElastiCache rejects authToken
    // without transitEncryption. See lenaxia/LLMSafeSpaces#465 — the
    // chart's Redis client can't speak TLS yet, so we default to off.
    let authSecret: secretsmanager.ISecret | undefined;
    let authToken: string | undefined;
    if (props.valkeyTls) {
      const s = new secretsmanager.Secret(this, 'ValkeyAuthToken', {
        description: 'ElastiCache Valkey AUTH token',
        generateSecretString: {
          passwordLength: 32,
          excludePunctuation: true,
          includeSpace: false,
        },
      });
      authSecret = s;
      // Resolve at synth via dynamic reference. CFN expands this in the
      // CFN-native AuthToken field; ElastiCache reads the plaintext on
      // replication group creation. NOT exposed to K8s.
      authToken = s.secretValue.unsafeUnwrap();
    }

    const replicationGroup = new elasticache.CfnReplicationGroup(this, 'Valkey', {
      replicationGroupDescription: 'llmsafespaces Valkey',
      engine: 'valkey',
      engineVersion: '8.0',
      cacheNodeType: 'cache.t4g.micro',
      numCacheClusters: props.ha.valkeyClusters,
      automaticFailoverEnabled: props.ha.valkeyAutoFailover,
      multiAzEnabled: props.ha.valkeyAutoFailover,
      cacheSubnetGroupName: subnetGroup.cacheSubnetGroupName!,
      securityGroupIds: [sg.securityGroupId],
      transitEncryptionEnabled: props.valkeyTls,
      atRestEncryptionEnabled: true,
      authToken,
      port: 6379,
    });
    replicationGroup.addDependency(subnetGroup);

    return { replicationGroup, authSecret };
  }

  private emitOutputs(tls: boolean): void {
    new cdk.CfnOutput(this, 'PostgresEndpoint', { value: this.postgres.dbInstanceEndpointAddress });
    new cdk.CfnOutput(this, 'PostgresSecretArn', {
      value: this.postgresSecret.secretArn,
      description: 'Secrets Manager ARN; JSON contains {username,password,host,port,dbname,engine}',
    });
    new cdk.CfnOutput(this, 'ValkeyPrimaryEndpoint', { value: this.valkey.attrPrimaryEndPointAddress });
    new cdk.CfnOutput(this, 'ValkeyTls', { value: tls ? 'true' : 'false' });
    if (this.valkeyAuthSecret) {
      new cdk.CfnOutput(this, 'ValkeyAuthSecretArn', { value: this.valkeyAuthSecret.secretArn });
    }
  }
}
