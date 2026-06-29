import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import {
  PROXY_PORT,
  SQUID_LOG_GROUP,
  renderSquidConf,
  renderCloudWatchAgentConfig,
} from './proxy-config';

export interface ProxyStackProps extends cdk.StackProps {
  /** Corporate source CIDRs allowed to reach the proxy. Overrides `corpCidrs` context when set. */
  readonly corpCidrs?: string[];
  /** EC2 instance type for the proxy. Overrides `instanceType` context when set. */
  readonly instanceType?: string;
}

export class ProxyStack extends cdk.Stack {
  /** Resolved corporate source CIDRs allowed inbound to the proxy. */
  public readonly corpCidrs: string[];
  /** Resolved EC2 instance type string (e.g. "t4g.micro"). */
  public readonly instanceTypeName: string;
  /** Dedicated VPC hosting the proxy (single public subnet, no NAT). */
  public readonly vpc: ec2.Vpc;
  /** Security group: inbound proxy port from corporate CIDRs only. */
  public readonly securityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: ProxyStackProps = {}) {
    super(scope, id, props);

    this.corpCidrs = parseCorpCidrs(props.corpCidrs ?? this.node.tryGetContext('corpCidrs'));

    const rawInstanceType = props.instanceType ?? this.node.tryGetContext('instanceType');
    this.instanceTypeName =
      typeof rawInstanceType === 'string' && rawInstanceType.trim() !== ''
        ? rawInstanceType.trim()
        : 't4g.micro';

    // --- Networking: dedicated VPC, single public subnet, no NAT gateway ---
    this.vpc = new ec2.Vpc(this, 'ProxyVpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
      ],
    });

    // --- Security group: inbound proxy port from corporate CIDRs only ---
    // allowAllOutbound is intentional. The proxy must reach arbitrary TCP-443
    // destinations plus DNS; restricting egress would silently break DNS,
    // Squid hostname resolution, the SSM and CloudWatch agents, and dnf. The
    // inbound source-CIDR lock is the access control, not egress filtering.
    this.securityGroup = new ec2.SecurityGroup(this, 'ProxySg', {
      vpc: this.vpc,
      description: 'Claude Code forward proxy - inbound from corporate CIDRs only',
      allowAllOutbound: true,
    });
    for (const cidr of this.corpCidrs) {
      this.securityGroup.addIngressRule(
        ec2.Peer.ipv4(cidr),
        ec2.Port.tcp(PROXY_PORT),
        'Claude Code desktops (corporate egress range)',
      );
    }

    // --- CloudWatch log group, declared in IaC so `cdk destroy` removes it and
    // retention is enforced declaratively (not left to the agent config). ---
    const accessLogGroup = new logs.LogGroup(this, 'ProxyAccessLogGroup', {
      logGroupName: SQUID_LOG_GROUP,
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // --- IAM role: SSM Session Manager + CloudWatch agent permissions ---
    // CloudWatchAgentServerPolicy is required for log shipping; SSM core alone
    // does not grant logs:PutLogEvents, so the agent would silently drop lines.
    const role = new iam.Role(this, 'ProxyInstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('CloudWatchAgentServerPolicy'),
      ],
      description: 'Claude Code proxy instance role (SSM Session Manager + CloudWatch agent)',
    });
    accessLogGroup.grantWrite(role);

    // --- User-data: install Squid + CloudWatch agent, write configs inline ---
    // Configs are written via heredoc (not CDK Assets), so no s3:GetObject is
    // needed. renderSquidConf injects the runtime corporate CIDRs.
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euxo pipefail',
      'dnf install -y squid amazon-cloudwatch-agent',
      `cat > /etc/squid/squid.conf <<'SQUIDCONF'\n${renderSquidConf(this.corpCidrs)}\nSQUIDCONF`,
      `cat > /opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json <<'CWAGENTCONF'\n${renderCloudWatchAgentConfig()}\nCWAGENTCONF`,
      // Auto-restart Squid on crash. The system-status auto-recovery alarm only
      // covers host failure, not a Squid process crash, which would otherwise
      // leave the box reachable-but-not-forwarding.
      'mkdir -p /etc/systemd/system/squid.service.d',
      "printf '[Service]\\nRestart=always\\nRestartSec=5\\n' > /etc/systemd/system/squid.service.d/override.conf",
      'systemctl daemon-reload',
      'systemctl enable --now squid',
      '/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s -c file:/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json',
    );

    // --- EC2 instance: Amazon Linux 2023; CPU arch derived from the instance
    // type so a non-Graviton override does not get an ARM64 AMI. ---
    const instance = new ec2.Instance(this, 'ProxyInstance', {
      vpc: this.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType: new ec2.InstanceType(this.instanceTypeName),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({
        cpuType: cpuTypeForInstanceType(this.instanceTypeName),
      }),
      securityGroup: this.securityGroup,
      role,
      userData,
    });

    // --- Elastic IP for a stable address (preserved across auto-recovery) ---
    const eip = new ec2.CfnEIP(this, 'ProxyEip', { domain: 'vpc' });
    new ec2.CfnEIPAssociation(this, 'ProxyEipAssociation', {
      allocationId: eip.attrAllocationId,
      instanceId: instance.instanceId,
    });

    // --- Auto-recovery on system status-check failure (single-instance HA) ---
    const recoveryAlarm = new cloudwatch.Alarm(this, 'SystemStatusRecoveryAlarm', {
      metric: new cloudwatch.Metric({
        namespace: 'AWS/EC2',
        metricName: 'StatusCheckFailed_System',
        dimensionsMap: { InstanceId: instance.instanceId },
        statistic: 'Maximum',
        period: cdk.Duration.minutes(1),
      }),
      threshold: 1,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      alarmDescription: 'Recover the proxy instance when the system status check fails',
    });
    // Partition-aware ARN so the action is valid in GovCloud / China too.
    (recoveryAlarm.node.defaultChild as cloudwatch.CfnAlarm).alarmActions = [
      `arn:${this.partition}:automate:${this.region}:ec2:recover`,
    ];

    // --- Outputs: the EIP and the HTTPS_PROXY value to hand to desktops ---
    new cdk.CfnOutput(this, 'ProxyElasticIp', {
      value: eip.ref,
      description: 'Elastic IP of the Claude Code forward proxy',
    });
    new cdk.CfnOutput(this, 'HttpsProxyValue', {
      value: `http://${eip.ref}:${PROXY_PORT}`,
      description: 'Set HTTPS_PROXY and HTTP_PROXY to this value on desktops',
    });
  }
}

/**
 * Pick the Amazon Linux 2023 CPU architecture matching the instance type, so a
 * non-Graviton `instanceType` override is not scheduled onto an ARM64 AMI
 * (which fails opaquely at deploy). Graviton families carry a digit-then-'g' in
 * the family token (t4g, c7g, m7gd, r7gd, im4gn, x2gd, ...).
 */
export function cpuTypeForInstanceType(instanceType: string): ec2.AmazonLinuxCpuType {
  return /\dg[a-z]*\./.test(instanceType)
    ? ec2.AmazonLinuxCpuType.ARM_64
    : ec2.AmazonLinuxCpuType.X86_64;
}

/**
 * Resolve and STRICTLY validate the corporate CIDR list from CDK context or props.
 *
 * Accepts an array (e.g. from `cdk.json` context), a JSON-array string
 * (e.g. `-c corpCidrs='["203.0.113.0/24"]'`), or a comma-separated string.
 * Every entry must be a well-formed IPv4 CIDR; `0.0.0.0/0` and any `/0` prefix
 * are rejected outright so a typo or copy-paste cannot turn this into an open
 * proxy, and malformed/garbage/injected values fail at synth rather than
 * breaking Squid at boot. There is deliberately no `0.0.0.0/0` fallback.
 */
export function parseCorpCidrs(raw: unknown): string[] {
  const MISSING =
    "ProxyStack: 'corpCidrs' is required - the corporate source CIDRs allowed to reach the proxy. " +
    'Pass -c corpCidrs=\'["203.0.113.0/24"]\' or set it in cdk.json context (there is no 0.0.0.0/0 default).';

  let cidrs: string[];
  if (Array.isArray(raw)) {
    cidrs = raw.map(String);
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed === 'SET_THIS') {
      throw new Error(MISSING);
    }
    try {
      const parsed = JSON.parse(trimmed);
      cidrs = Array.isArray(parsed) ? parsed.map(String) : [String(parsed)];
    } catch {
      cidrs = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    }
  } else {
    throw new Error(MISSING);
  }

  if (cidrs.length === 0) {
    throw new Error("ProxyStack: 'corpCidrs' resolved to an empty list - supply at least one corporate CIDR.");
  }
  cidrs.forEach(validateIpv4Cidr);
  return cidrs;
}

const IPV4_CIDR_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;

/** Throw a clear, synth-time error unless `c` is a well-formed, non-/0 IPv4 CIDR. */
function validateIpv4Cidr(c: string): void {
  const m = IPV4_CIDR_RE.exec(c);
  if (!m) {
    throw new Error(
      `ProxyStack: '${c}' is not a valid IPv4 CIDR (expected e.g. 203.0.113.0/24; IPv6 is not supported).`,
    );
  }
  if ([m[1], m[2], m[3], m[4]].some((o) => Number(o) > 255)) {
    throw new Error(`ProxyStack: '${c}' has an octet greater than 255.`);
  }
  const mask = Number(m[5]);
  if (mask > 32) {
    throw new Error(`ProxyStack: '${c}' has an invalid prefix length /${mask} (max /32).`);
  }
  if (mask === 0) {
    throw new Error(
      `ProxyStack: '${c}' (prefix /0) would allow the entire internet - refusing to create an open proxy. ` +
        'Supply specific corporate CIDRs.',
    );
  }
}
