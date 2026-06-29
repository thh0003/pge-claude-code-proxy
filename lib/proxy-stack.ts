import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { Construct } from 'constructs';
import {
  PROXY_PORT,
  SQUID_LOG_GROUP,
  SQUID_DIAG_LOG_GROUP,
  renderSquidConf,
  renderCloudWatchAgentConfig,
} from './proxy-config';

export interface ProxyStackProps extends cdk.StackProps {
  /** Corporate source CIDRs allowed to reach the proxy. Overrides `corpCidrs` context when set. */
  readonly corpCidrs?: string[];
  /** EC2 instance type for the proxy. Overrides `instanceType` context when set. */
  readonly instanceType?: string;
  /** Fully-qualified custom hostname for the proxy (e.g. claude-proxy.example.com). Required. */
  readonly domainName?: string;
  /** Route53 hosted zone ID for the zone that owns domainName. Required. */
  readonly hostedZoneId?: string;
  /** Route53 hosted zone name (e.g. example.com). Required. */
  readonly hostedZoneName?: string;
}

export class ProxyStack extends cdk.Stack {
  /** Resolved corporate source CIDRs allowed inbound to the proxy. */
  public readonly corpCidrs: string[];
  /** Resolved EC2 instance type string (e.g. "t4g.micro"). */
  public readonly instanceTypeName: string;
  /** Resolved custom hostname for the proxy (e.g. claude-proxy.example.com). */
  public readonly domainName: string;
  /** Dedicated VPC hosting the proxy (single public subnet, no NAT). */
  public readonly vpc: ec2.Vpc;
  /** Security group: inbound proxy port from corporate CIDRs only. */
  public readonly securityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: ProxyStackProps = {}) {
    super(scope, id, props);

    // corpCidrs MUST be validated before domain: synth({}) must throw a corpCidrs error, not a domainName error.
    this.corpCidrs = parseCorpCidrs(props.corpCidrs ?? this.node.tryGetContext('corpCidrs'));

    const rawInstanceType = props.instanceType ?? this.node.tryGetContext('instanceType');
    this.instanceTypeName =
      typeof rawInstanceType === 'string' && rawInstanceType.trim() !== ''
        ? rawInstanceType.trim()
        : 't4g.micro';

    const { domainName, hostedZoneId, hostedZoneName } = parseProxyDomain(
      props.domainName ?? (this.node.tryGetContext('domainName') as string | undefined),
      props.hostedZoneId ?? (this.node.tryGetContext('hostedZoneId') as string | undefined),
      props.hostedZoneName ?? (this.node.tryGetContext('hostedZoneName') as string | undefined),
    );
    this.domainName = domainName;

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
    // Diagnostics: Squid cache.log + cloud-init bootstrap output, so start/crash
    // failures are visible in CloudWatch instead of requiring an SSM session.
    const diagLogGroup = new logs.LogGroup(this, 'ProxyDiagnosticsLogGroup', {
      logGroupName: SQUID_DIAG_LOG_GROUP,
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
    diagLogGroup.grantWrite(role);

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
      // Enforce IMDSv2 (token-required) so a proxied/SSRF GET cannot read the
      // instance role credentials from the metadata endpoint.
      requireImdsv2: true,
    });

    // --- Elastic IP for a stable address (preserved across auto-recovery) ---
    const eip = new ec2.CfnEIP(this, 'ProxyEip', { domain: 'vpc' });
    new ec2.CfnEIPAssociation(this, 'ProxyEipAssociation', {
      allocationId: eip.attrAllocationId,
      instanceId: instance.instanceId,
    });

    // --- Route53 A record: stable hostname pointing at the EIP ---
    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'ProxyHostedZone', {
      hostedZoneId,
      zoneName: hostedZoneName,
    });
    new route53.ARecord(this, 'ProxyARecord', {
      zone,
      recordName: domainName,
      target: route53.RecordTarget.fromIpAddresses(eip.ref),
      ttl: cdk.Duration.minutes(5),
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

    // --- Outputs: EIP, hostname, and the ready-to-use HTTPS_PROXY value ---
    new cdk.CfnOutput(this, 'ProxyElasticIp', {
      value: eip.ref,
      description: 'Elastic IP of the Claude Code forward proxy',
    });
    new cdk.CfnOutput(this, 'ProxyDomainName', {
      value: domainName,
      description: 'Custom hostname for the proxy (Route53 A record target)',
    });
    new cdk.CfnOutput(this, 'HttpsProxyValue', {
      value: `http://${domainName}:${PROXY_PORT}`,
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
    if (trimmed === '' || trimmed === UNSET_PLACEHOLDER) {
      throw new Error(MISSING);
    }
    try {
      const parsed = JSON.parse(trimmed);
      cidrs = Array.isArray(parsed) ? parsed.map(String) : [String(parsed)];
    } catch {
      if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        throw new Error(
          `ProxyStack: 'corpCidrs' looks like JSON but failed to parse (${trimmed}). ` +
            'Use a valid JSON array, e.g. ["203.0.113.0/24"].',
        );
      }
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

const DNS_NAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
// Route53 zone IDs are always uppercase (Z + uppercase alphanumeric) - no /i flag
const ZONE_ID_RE = /^Z[A-Z0-9]+$/;
const UNSET_PLACEHOLDER = 'SET_THIS';

/**
 * Resolve and validate the three required custom-domain props: domainName, hostedZoneId,
 * hostedZoneName. Throws a clear, synth-time error on missing or invalid input.
 * Domain must be within the zone using a label-boundary check (not a bare endsWith),
 * so 'notexample.com' is rejected for zone 'example.com'.
 */
export function parseProxyDomain(
  domainName: string | undefined,
  hostedZoneId: string | undefined,
  hostedZoneName: string | undefined,
): { domainName: string; hostedZoneId: string; hostedZoneName: string } {
  const dn = typeof domainName === 'string' ? domainName.trim() : '';
  const zid = typeof hostedZoneId === 'string' ? hostedZoneId.trim() : '';
  const zn = typeof hostedZoneName === 'string' ? hostedZoneName.trim() : '';

  if (!dn || dn === UNSET_PLACEHOLDER) {
    throw new Error(
      "ProxyStack: 'domainName' is required - the custom hostname for the proxy (e.g. claude-proxy.example.com). " +
        "Pass -c domainName=claude-proxy.example.com or set it in cdk.json context.",
    );
  }
  if (!zid || zid === UNSET_PLACEHOLDER) {
    throw new Error(
      "ProxyStack: 'hostedZoneId' is required - the Route53 hosted zone ID (e.g. Z1234567890ABCDEFGHIJ). " +
        "Pass -c hostedZoneId=Z1234567890ABCDEFGHIJ or set it in cdk.json context.",
    );
  }
  if (!zn || zn === UNSET_PLACEHOLDER) {
    throw new Error(
      "ProxyStack: 'hostedZoneName' is required - the Route53 hosted zone name (e.g. example.com). " +
        "Pass -c hostedZoneName=example.com or set it in cdk.json context.",
    );
  }
  if (!ZONE_ID_RE.test(zid)) {
    throw new Error(
      `ProxyStack: 'hostedZoneId' must start with 'Z' followed by alphanumeric characters (got '${zid}'). ` +
        'Find your zone ID in the Route53 console or via aws route53 list-hosted-zones.',
    );
  }
  if (!DNS_NAME_RE.test(dn)) {
    throw new Error(`ProxyStack: 'domainName' is not a valid DNS hostname (got '${dn}').`);
  }
  if (!DNS_NAME_RE.test(zn)) {
    throw new Error(`ProxyStack: 'hostedZoneName' is not a valid DNS hostname (got '${zn}').`);
  }
  // Label-boundary aware within-zone check: apex (dn === zn) or strict subdomain (dn ends with '.' + zn).
  // Normalize case so EXAMPLE.COM matches example.com (DNS is case-insensitive).
  const dnLower = dn.toLowerCase();
  const znLower = zn.toLowerCase();
  if (dnLower !== znLower && !dnLower.endsWith(`.${znLower}`)) {
    throw new Error(
      `ProxyStack: 'domainName' '${dn}' is not within 'hostedZoneName' '${zn}'. ` +
        `Supply a subdomain of the zone (e.g. claude-proxy.${zn}) or the apex name itself.`,
    );
  }

  return { domainName: dn, hostedZoneId: zid, hostedZoneName: zn };
}
