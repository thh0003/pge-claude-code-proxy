import {
  renderSquidConf,
  renderCloudWatchAgentConfig,
  SQUID_ACCESS_LOG,
} from '../lib/proxy-config';

describe('renderSquidConf', () => {
  const conf = renderSquidConf(['203.0.113.0/24']);

  it('should listen on the proxy port 3128', () => {
    expect(conf).toContain('http_port 3128');
  });

  it('should build a corporate_clients ACL from the supplied CIDRs', () => {
    expect(conf).toContain('acl corporate_clients src 203.0.113.0/24');
  });

  it('should allow only CONNECT from corporate clients and deny everything else', () => {
    expect(conf).toContain('http_access allow CONNECT corporate_clients');
    expect(conf).toMatch(/^http_access deny all\s*$/m);
    // No blanket all-methods allow that would permit plain-HTTP relay.
    expect(conf).not.toMatch(/^http_access allow corporate_clients\s*$/m);
  });

  it('should deny proxying to instance metadata and loopback (SSRF defense)', () => {
    expect(conf).toContain('169.254.0.0/16');
    expect(conf).toMatch(/http_access deny to_metadata/);
    expect(conf).toMatch(/http_access deny to_loopback/);
  });

  it('should log access and contain no destination allowlist', () => {
    expect(conf).toContain(`access_log ${SQUID_ACCESS_LOG}`);
    expect(conf).not.toMatch(/dstdomain/);
  });

  it('should include every CIDR when several are supplied', () => {
    const multi = renderSquidConf(['203.0.113.0/24', '198.51.100.0/24']);
    expect(multi).toContain('203.0.113.0/24');
    expect(multi).toContain('198.51.100.0/24');
  });

  it('should throw when given an empty CIDR list', () => {
    expect(() => renderSquidConf([])).toThrow();
  });
});

describe('renderCloudWatchAgentConfig', () => {
  it('should ship the squid access log to a CloudWatch log group', () => {
    const cfg = renderCloudWatchAgentConfig();
    expect(cfg).toContain(SQUID_ACCESS_LOG);
    expect(cfg).toContain('log_group_name');
    const parsed = JSON.parse(cfg);
    expect(parsed.logs.logs_collected.files.collect_list[0].file_path).toBe(SQUID_ACCESS_LOG);
  });

  it('should also ship cache.log and the cloud-init bootstrap log for diagnostics', () => {
    const cfg = renderCloudWatchAgentConfig();
    expect(cfg).toContain('cache.log');
    expect(cfg).toContain('cloud-init-output.log');
  });
});
