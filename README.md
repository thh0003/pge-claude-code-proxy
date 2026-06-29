# Claude Code Forwarding Proxy (AWS)

A transparent HTTPS `CONNECT` forward proxy for Claude Code, deployed to AWS with
the CDK. Desktops point `HTTPS_PROXY` at it and all Claude Code traffic tunnels
to Anthropic through one AWS egress point. The proxy is **opaque**: it relays
encrypted bytes without decrypting, inspecting, or modifying them (end-to-end TLS
is preserved), and it enforces **no destination allowlist** - access is bounded
by source IP only.

## Architecture

- **One `t4g.micro` Amazon Linux 2023 (ARM64) instance** running Squid, in a
  **dedicated VPC** with a single public subnet and an internet gateway. There
  is **no NAT gateway**.
- **Security group** allows inbound TCP `3128` **only from the corporate CIDRs**
  you supply. Outbound is unrestricted so the proxy can resolve DNS and reach
  arbitrary HTTPS hosts. The inbound source-CIDR lock is the access control.
- **Elastic IP** gives a stable address; an **EC2 auto-recovery alarm** on the
  system status check replaces the box on host failure (single-instance v1).
- **Operator access via SSM Session Manager** (no SSH, no key pair).
- **Connection-level access logs** (host, time, bytes - never payload) are
  shipped to **CloudWatch Logs** (`/claude-code-proxy/squid/access`).

```
desktop (HTTPS_PROXY) --CONNECT--> [ Squid on EC2 / Elastic IP ] --TLS--> api.anthropic.com
                                          ^ inbound: corp CIDRs only
```

## Prerequisites

1. **Corporate egress CIDRs** - the public IP ranges your desktops appear as on
   the internet. These become the security-group ingress allowlist. There is no
   `0.0.0.0/0` default; synth fails if they are not supplied.
2. **An AWS account + region**, with the CDK bootstrapped once per account/region:
   ```
   npx cdk bootstrap aws://<ACCOUNT_ID>/<REGION>
   ```
3. **An existing Route53 public hosted zone** and its ID. The stack adds one A
   record to the zone for the proxy hostname; it does not create or own the zone.
   Find the zone ID in the Route53 console or with:
   ```
   aws route53 list-hosted-zones --query 'HostedZones[?Name==`example.com.`].Id'
   ```
4. **Network routing / reachability prerequisite (important).** This stack
   creates a *new, dedicated VPC*. Desktops reach the proxy at its Elastic IP
   (via the custom hostname), so the corporate network must be allowed to route
   to that public IP and must egress from the CIDRs in step 1. **Until that
   routing/reachability is established, the proxy is deployed but unusable.** No
   VPC peering is required for the public-IP model, but corporate firewall/proxy
   egress rules to the Elastic IP may be.

## Deploy

Install dependencies and synthesize/deploy, passing your corporate CIDRs and
custom domain. All four context keys are required; synth fails if any is missing.

```
npm install
npx cdk synth \
  -c corpCidrs='["203.0.113.0/24","198.51.100.0/24"]' \
  -c domainName=claude-proxy.example.com \
  -c hostedZoneId=Z1234567890ABCDEFGHIJ \
  -c hostedZoneName=example.com
npx cdk deploy \
  -c corpCidrs='["203.0.113.0/24","198.51.100.0/24"]' \
  -c domainName=claude-proxy.example.com \
  -c hostedZoneId=Z1234567890ABCDEFGHIJ \
  -c hostedZoneName=example.com
```

Instead of repeating `-c ...` on every invocation, set the values persistently
in `cdk.json` under `context`:

```json
{
  "context": {
    "corpCidrs": ["203.0.113.0/24", "198.51.100.0/24"],
    "instanceType": "t4g.micro",
    "domainName": "claude-proxy.example.com",
    "hostedZoneId": "Z1234567890ABCDEFGHIJ",
    "hostedZoneName": "example.com"
  }
}
```

On success the stack prints three outputs:

- `ProxyElasticIp` - the proxy's Elastic IP (also the A record target).
- `ProxyDomainName` - the custom hostname (`claude-proxy.example.com`).
- `HttpsProxyValue` - the ready-to-use proxy URL, e.g. `http://claude-proxy.example.com:3128`.

## Developer setup (point Claude Code at the proxy)

Claude Code honors the standard `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`
environment variables. Copy the `HttpsProxyValue` stack output (e.g.
`http://claude-proxy.example.com:3128`) and set it in your shell profile:

```bash
# macOS / Linux
export HTTPS_PROXY="http://claude-proxy.example.com:3128"
export HTTP_PROXY="http://claude-proxy.example.com:3128"
# Do not proxy internal / corporate hosts or instance metadata:
export NO_PROXY="localhost,127.0.0.1,169.254.169.254,.internal,.corp"
```

```powershell
# Windows (PowerShell, persistent)
setx HTTPS_PROXY "http://claude-proxy.example.com:3128"
setx HTTP_PROXY  "http://claude-proxy.example.com:3128"
setx NO_PROXY    "localhost,127.0.0.1,169.254.169.254,.internal,.corp"
```

Then run Claude Code as usual - its traffic now tunnels through the proxy.

### End-to-end smoke test (operator acceptance)

After deploy and once reachability is established:

1. On a corporate desktop, `export HTTPS_PROXY=http://claude-proxy.example.com:3128`.
2. Run `claude` (or `curl -x http://claude-proxy.example.com:3128 https://api.anthropic.com/`).
3. Confirm the connection appears in CloudWatch Logs group
   `/claude-code-proxy/squid/access` - you will see the destination host, time,
   and byte counts, but **no request/response content** (the tunnel is encrypted
   end-to-end).

## Operator troubleshooting

- **View access logs:** CloudWatch Logs group `/claude-code-proxy/squid/access`
  (log stream per instance id). Metadata only.
- **Connect to the instance:** AWS Systems Manager **Session Manager** (no SSH):
  ```
  aws ssm start-session --target <INSTANCE_ID>
  ```
- **Restart Squid / check status:**
  ```
  sudo systemctl restart squid
  sudo systemctl status squid
  sudo tail -f /var/log/squid/access.log
  ```
- **If clients cannot connect:** confirm their source IP is within the configured
  `corpCidrs`, that routing/reachability to the Elastic IP is allowed, and that
  the security group ingress on `3128` lists the right CIDRs.

## Operations: patching

OS and Squid patching is the operator's responsibility - it is **not** managed by
this stack. Patch the long-lived instance via **SSM Patch Manager** (apply your
organization's standard patch baseline) or periodic instance replacement. Because
the instance is accessed through SSM, Patch Manager can manage it without SSH.

## Tightening the destination policy (optional)

By design the proxy forwards `CONNECT` to **any** host on port 443. If policy
later requires restricting destinations, add a domain-allowlist ACL to the
rendered Squid config (`lib/proxy-config.ts`) - for example an allowlist of
`.anthropic.com` - and gate `http_access` on it. This is a one-line change to
`renderSquidConf`.

## Tests

```
npm test          # Jest assertions over the synthesized CloudFormation template
npx cdk synth \
  -c corpCidrs='["203.0.113.0/24"]' \
  -c domainName=claude-proxy.example.com \
  -c hostedZoneId=Z0123456789ABCDEFGHIJ \
  -c hostedZoneName=example.com
```
