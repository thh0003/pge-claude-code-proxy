import * as cdk from 'aws-cdk-lib';
import { AmazonLinuxCpuType } from 'aws-cdk-lib/aws-ec2';
import { Template } from 'aws-cdk-lib/assertions';
import { ProxyStack, parseCorpCidrs, parseProxyDomain, cpuTypeForInstanceType } from '../lib/proxy-stack';

const SAMPLE_CIDRS = ['203.0.113.0/24'];
const VALID_DOMAIN_CONTEXT = {
  domainName: 'claude-proxy.example.com',
  hostedZoneId: 'Z0123456789ABCDEFGHIJ',
  hostedZoneName: 'example.com',
};

function synth(context: Record<string, unknown> = { corpCidrs: SAMPLE_CIDRS, ...VALID_DOMAIN_CONTEXT }): Template {
  const app = new cdk.App({ context });
  const stack = new ProxyStack(app, 'TestProxyStack');
  return Template.fromStack(stack);
}

describe('ProxyStack scaffold', () => {
  it('should synthesize the proxy instance when corpCidrs is supplied', () => {
    const template = synth();
    template.resourceCountIs('AWS::EC2::Instance', 1);
  });

  it('should throw when corpCidrs is missing', () => {
    expect(() => synth({})).toThrow(/corpCidrs/);
  });

  it('should throw when corpCidrs is the unset placeholder', () => {
    expect(() => synth({ corpCidrs: 'SET_THIS' })).toThrow(/corpCidrs/);
  });
});

describe('ProxyStack networking', () => {
  it('should allow inbound 3128 only from the corporate CIDRs when synthesized', () => {
    const template = synth({ corpCidrs: ['203.0.113.0/24'], ...VALID_DOMAIN_CONTEXT });
    const sgs = template.findResources('AWS::EC2::SecurityGroup');
    const ingress = Object.values(sgs).flatMap(
      (sg: { Properties?: { SecurityGroupIngress?: Array<Record<string, unknown>> } }) =>
        sg.Properties?.SecurityGroupIngress ?? [],
    );
    const proxyIngress = ingress.filter((r) => r.FromPort === 3128 && r.ToPort === 3128);
    expect(proxyIngress.length).toBeGreaterThan(0);
    expect(proxyIngress.map((r) => r.CidrIp)).toContain('203.0.113.0/24');
    expect(ingress.map((r) => r.CidrIp)).not.toContain('0.0.0.0/0');
  });

  it('should permit all outbound traffic so DNS and package installs work', () => {
    const template = synth();
    const sgs = template.findResources('AWS::EC2::SecurityGroup');
    const egress = Object.values(sgs).flatMap(
      (sg: { Properties?: { SecurityGroupEgress?: Array<Record<string, unknown>> } }) =>
        sg.Properties?.SecurityGroupEgress ?? [],
    );
    expect(egress.some((r) => r.CidrIp === '0.0.0.0/0' && r.IpProtocol === '-1')).toBe(true);
  });

  it('should create a public subnet with an internet gateway and no NAT when synthesized', () => {
    const template = synth();
    template.resourceCountIs('AWS::EC2::NatGateway', 0);
    template.resourceCountIs('AWS::EC2::InternetGateway', 1);
    template.hasResourceProperties('AWS::EC2::Subnet', { MapPublicIpOnLaunch: true });
  });
});

describe('ProxyStack compute', () => {
  const template = synth({ corpCidrs: ['203.0.113.0/24'], ...VALID_DOMAIN_CONTEXT });
  const json = JSON.stringify(template.toJSON());

  it('should run a t4g.micro ARM64 Amazon Linux 2023 instance by default', () => {
    template.hasResourceProperties('AWS::EC2::Instance', { InstanceType: 't4g.micro' });
    expect(json).toContain('al2023');
    expect(json).toContain('arm64');
  });

  it('should grant the instance role both SSM and CloudWatch-agent managed policies', () => {
    expect(json).toContain('AmazonSSMManagedInstanceCore');
    expect(json).toContain('CloudWatchAgentServerPolicy');
  });

  it('should allocate and associate an Elastic IP when synthesized', () => {
    template.resourceCountIs('AWS::EC2::EIP', 1);
    template.resourceCountIs('AWS::EC2::EIPAssociation', 1);
  });

  it('should add a partition-aware system-status auto-recovery alarm', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'StatusCheckFailed_System',
      Namespace: 'AWS/EC2',
    });
    expect(json).toContain(':automate:');
    expect(json).toContain(':ec2:recover');
  });

  it('should declare access and diagnostics CloudWatch log groups with 90-day retention', () => {
    template.resourceCountIs('AWS::Logs::LogGroup', 2);
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/claude-code-proxy/squid/access',
      RetentionInDays: 90,
    });
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/claude-code-proxy/diagnostics',
      RetentionInDays: 90,
    });
  });

  it('should enforce IMDSv2 (token required) on the instance', () => {
    expect(json).toMatch(/"HttpTokens":\s*"required"/);
  });

  it('should output a ready-to-use HTTPS_PROXY value on the proxy port', () => {
    const httpsProxyOutput = JSON.stringify(template.findOutputs('HttpsProxyValue'));
    expect(httpsProxyOutput).toContain('http://');
    expect(httpsProxyOutput).toContain('3128');
    expect(httpsProxyOutput).toContain('claude-proxy.example.com');
  });

  it('should bootstrap squid via user-data with the runtime corp CIDR injected', () => {
    expect(json).toContain('squid');
    expect(json).toContain('acl corporate_clients src 203.0.113.0/24');
  });

  it('should configure systemd to auto-restart squid on crash', () => {
    expect(json).toContain('Restart=always');
  });
});

describe('cpuTypeForInstanceType', () => {
  it('should select ARM64 when the instance type is a Graviton family', () => {
    expect(cpuTypeForInstanceType('t4g.micro')).toBe(AmazonLinuxCpuType.ARM_64);
    expect(cpuTypeForInstanceType('m7gd.large')).toBe(AmazonLinuxCpuType.ARM_64);
  });

  it('should select x86_64 when the instance type is not Graviton', () => {
    expect(cpuTypeForInstanceType('t3.micro')).toBe(AmazonLinuxCpuType.X86_64);
    expect(cpuTypeForInstanceType('m5.large')).toBe(AmazonLinuxCpuType.X86_64);
  });

  it('should select an x86_64 AMI when an x86 instance type is configured', () => {
    const template = synth({ corpCidrs: SAMPLE_CIDRS, instanceType: 't3.micro', ...VALID_DOMAIN_CONTEXT });
    expect(JSON.stringify(template.toJSON())).toContain('x86_64');
  });
});

describe('parseCorpCidrs', () => {
  it('should parse a comma-separated string', () => {
    expect(parseCorpCidrs('203.0.113.0/24, 198.51.100.0/24')).toEqual([
      '203.0.113.0/24',
      '198.51.100.0/24',
    ]);
  });

  it('should parse a JSON-array string', () => {
    expect(parseCorpCidrs('["203.0.113.0/24"]')).toEqual(['203.0.113.0/24']);
  });

  it('should reject a non-CIDR value', () => {
    expect(() => parseCorpCidrs('not-a-cidr')).toThrow(/IPv4 CIDR/);
  });

  it('should reject 0.0.0.0/0 to prevent an open proxy', () => {
    expect(() => parseCorpCidrs('0.0.0.0/0')).toThrow(/open proxy/);
  });

  it('should reject any /0 prefix to prevent an open proxy', () => {
    expect(() => parseCorpCidrs('10.0.0.0/0')).toThrow(/open proxy/);
  });

  it('should reject an out-of-range octet', () => {
    expect(() => parseCorpCidrs('300.0.0.0/24')).toThrow(/octet/);
  });

  it('should reject an invalid prefix length', () => {
    expect(() => parseCorpCidrs('10.0.0.0/33')).toThrow(/prefix length/);
  });

  it('should reject an IPv6 range', () => {
    expect(() => parseCorpCidrs('2001:db8::/32')).toThrow(/IPv4 CIDR/);
  });

  it('should reject a value with an injected newline', () => {
    expect(() => parseCorpCidrs('203.0.113.0/24\nhttp_access allow all')).toThrow();
  });

  it('should give a clear JSON error for malformed JSON input', () => {
    expect(() => parseCorpCidrs('["203.0.113.0/24",]')).toThrow(/JSON/);
  });
});

describe('ProxyStack custom domain', () => {
  const template = synth();

  it('should create one Route53 A record pointing at the proxy EIP', () => {
    template.resourceCountIs('AWS::Route53::RecordSet', 1);
    const records = template.findResources('AWS::Route53::RecordSet');
    const record = Object.values(records)[0] as { Properties: Record<string, unknown> };
    expect(record.Properties['Type']).toBe('A');
    expect(String(record.Properties['Name'])).toBe('claude-proxy.example.com.');
    // ResourceRecords must reference the EIP (resolved via Ref -> IP address)
    expect(JSON.stringify(records)).toContain('ProxyEip');
  });

  it('should throw at synth when domainName is missing', () => {
    expect(() => synth({ corpCidrs: SAMPLE_CIDRS, hostedZoneId: 'Z0123456789ABCDEFGHIJ', hostedZoneName: 'example.com' })).toThrow(/domainName/);
  });

  it('should throw at synth when hostedZoneId is missing', () => {
    expect(() => synth({ corpCidrs: SAMPLE_CIDRS, domainName: 'claude-proxy.example.com', hostedZoneName: 'example.com' })).toThrow(/hostedZoneId/);
  });

  it('should throw at synth when hostedZoneName is missing', () => {
    expect(() => synth({ corpCidrs: SAMPLE_CIDRS, domainName: 'claude-proxy.example.com', hostedZoneId: 'Z0123456789ABCDEFGHIJ' })).toThrow(/hostedZoneName/);
  });
});

describe('parseProxyDomain', () => {
  it('should return a validated object when all three values are valid', () => {
    expect(parseProxyDomain('claude-proxy.example.com', 'Z0123456789ABCDEFGHIJ', 'example.com')).toEqual({
      domainName: 'claude-proxy.example.com',
      hostedZoneId: 'Z0123456789ABCDEFGHIJ',
      hostedZoneName: 'example.com',
    });
  });

  it('should accept apex domain (domainName === hostedZoneName)', () => {
    expect(() => parseProxyDomain('example.com', 'Z0123456789ABCDEFGHIJ', 'example.com')).not.toThrow();
  });

  it('should throw when domainName is missing', () => {
    expect(() => parseProxyDomain('', 'Z0123456789ABCDEFGHIJ', 'example.com')).toThrow(/domainName/);
  });

  it('should throw when hostedZoneId is missing', () => {
    expect(() => parseProxyDomain('claude-proxy.example.com', '', 'example.com')).toThrow(/hostedZoneId/);
  });

  it('should throw when hostedZoneId has an invalid format', () => {
    expect(() => parseProxyDomain('claude-proxy.example.com', 'not-a-zone-id', 'example.com')).toThrow(/hostedZoneId/);
  });

  it('should throw when domainName is not within hostedZoneName (sibling domain)', () => {
    expect(() => parseProxyDomain('notexample.com', 'Z0123456789ABCDEFGHIJ', 'example.com')).toThrow(/domainName/);
  });

  it('should throw when domainName is not within hostedZoneName (unrelated domain)', () => {
    expect(() => parseProxyDomain('claude-proxy.other.com', 'Z0123456789ABCDEFGHIJ', 'example.com')).toThrow(/domainName/);
  });
});
