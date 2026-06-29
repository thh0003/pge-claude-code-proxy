# Claude Code Forwarding Proxy on AWS — Implementation Plan

Created: 2026-06-29
Author: tholmes@pgesoftware.com
Agent: Claude Code
Status: VERIFIED
Approved: Yes
Iterations: 0
Worktree: No
Type: Feature

## Summary

**Goal:** Provision (via AWS CDK in TypeScript) a single-instance Squid `CONNECT` forward proxy on EC2 so Claude Code desktops, by setting `HTTPS_PROXY`, tunnel all traffic to Anthropic through one AWS egress point. The proxy is opaque (end-to-end TLS preserved, no destination allowlist) and reachable only from corporate source IPs.

## Out of Scope

- **TLS interception / payload inspection / content logging** — the proxy only tunnels encrypted bytes; only connection-level metadata is logged.
- **Auth / credential / API-key management** — TLS is end-to-end; the key never reaches the proxy.
- **Destination allowlist** — per decision, the proxy forwards `CONNECT` to any host; access is bounded by source IP only.
- **Bedrock/Vertex routing, cost/usage tracking, response caching, rate limiting** — none requested; impossible without decrypting.
- **High availability / multi-AZ** — v1 is one self-healing instance.
- **Private-subnet + NAT egress variant** — the chosen topology is public subnet + Elastic IP + locked security group.
- **Network reachability to the new VPC** — wiring corporate routing so desktops can reach the proxy's Elastic IP is an operator prerequisite, not built here (see Assumptions/Risks).

## Approach

**Chosen:** A dedicated AWS CDK (TypeScript) app with one `ProxyStack` that creates a new VPC (single public subnet, internet gateway, **zero NAT gateways**), a security group locked to corporate CIDRs on the proxy port, and a `t4g.micro` Amazon Linux 2023 instance running Squid, bootstrapped via user-data, accessed via SSM (no SSH), self-healed via an EC2 auto-recovery alarm, with an Elastic IP for a stable address.
**Why:** Squid is the off-the-shelf `CONNECT` forwarder, so the build is configuration not code; a single instance with EIP + auto-recovery is the cheapest topology that still survives host failure, at the cost of no multi-AZ redundancy and a public IP firewalled by the security group.

## Context for Implementer

- **The security group, not network topology, enforces "private."** The instance sits in a public subnet with a public Elastic IP; inbound is default-deny except the proxy port from the supplied corporate egress CIDRs. Desktops reach the proxy at the EIP; only corporate source IPs are admitted. There is no SSH ingress — operator access is via SSM Session Manager only.
- **Live verification is AWS-deploy-gated.** The automated gate for every task is `npx cdk synth` + Jest assertions on the synthesized template (no AWS credentials needed). A real end-to-end check (deploy, set `HTTPS_PROXY`, run Claude Code, confirm a tunnel appears in the access log) requires an AWS account with CDK bootstrap and corporate reachability to the EIP; document it as the operator acceptance step rather than gating implementation on it.
- **Configs are rendered in TypeScript and written inline by user-data (no CDK Assets / S3).** A pure helper renders `squid.conf` with the `corpCidrs` interpolated into the client ACL; the CloudWatch-agent config is a constant. User-data installs the packages, writes both files via heredoc, and enables the services. This avoids the `s3:GetObject` permission a CDK `Asset` upload would require. Auto-recovery reuses the same EBS volume, so config persists across a recovery reboot.
- **Testing posture is parsimonious:** one functional test file (`test/proxy-stack.test.ts`) using `aws-cdk-lib/assertions` covers the whole stack. Do not add a test file per construct.

## Assumptions

- **Corporate egress CIDRs are known and supplied as CDK context** (`corpCidrs`). The security group ingress (Task 2) and the deploy runbook (Task 5) depend on this; a missing value must fail synth loudly, not default to `0.0.0.0/0`.
- **Desktops can route to the Elastic IP with a corporate source IP** (corp network egresses from those CIDRs to the EIP). Tasks 2 and 5 assume this path exists; establishing it is an operator prerequisite.
- **Claude Code honors the standard `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` environment variables** (standard Node behavior). The Task 5 developer snippet depends on this.
- **An AWS account/region with CDK v2 bootstrap is available** for the operator to deploy.

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| New VPC unreachable from desktops until routing to the EIP is permitted | Medium | High | Documented operator prerequisite (Task 5); synth is inert and harmless until corp CIDRs are supplied and reachability allowed. |
| Public IP on the instance broadens attack surface | Medium | Medium | Default-deny SG, ingress only corp CIDRs on the proxy port, no SSH (SSM-only), no destination allowlist offset by source-IP lock. |
| Single instance is a SPOF | Medium | Medium | EC2 auto-recovery alarm on `StatusCheckFailed_System`; accepted v1 trade-off, EIP + EBS preserved on recovery. |
| Open forwarder usable by any corporate-CIDR source (insider / lateral use) | Low | Medium | Accepted for v1 — the inbound source-CIDR SG lock is the enforcement boundary. Upgrade trigger: if the threat model changes, add a `dstdomain` allowlist (e.g. `*.anthropic.com`) to the rendered `squid.conf` (one-line extension, noted in Task 3). |
| OS / Squid patching drift on the long-lived instance | Medium | Medium | Documented in the README (Task 5) as an operator obligation via SSM Patch Manager / periodic instance refresh; no app-managed patching in v1. |

## Goal Verification

### Truths

1. From a clean checkout with `corpCidrs` supplied, `npx cdk synth` produces a deployable template containing exactly one `t4g.micro` proxy instance, an Elastic IP, a security group with no `0.0.0.0/0` ingress, and **zero** NAT gateways.
2. After deploy (AWS-gated), a desktop with `HTTPS_PROXY` set to the stack's output endpoint runs Claude Code successfully and the connection appears in the Squid access log shipped to CloudWatch — with no request/response body content logged.

## Progress Tracking

- [x] Task 1: Scaffold the AWS CDK (TypeScript) app with context-driven parameters
- [x] Task 2: Networking — dedicated VPC, public subnet, security group locked to corp CIDRs
- [x] Task 3: Squid + CloudWatch-agent config rendering (TypeScript, corp CIDRs injected)
- [x] Task 4: EC2 instance, IAM (SSM), Elastic IP, user-data bootstrap, auto-recovery, outputs
- [x] Task 5: Documentation — deploy runbook, developer `HTTPS_PROXY` setup, operator troubleshooting

## Implementation Tasks

### Task 1: Scaffold the AWS CDK (TypeScript) app

**Objective:** Create a CDK v2 TypeScript project skeleton with an empty `ProxyStack` that synthesizes cleanly and reads its parameters (`corpCidrs`, `instanceType`) from CDK context. This establishes the project that the remaining tasks add resources to.

**Files:**

- Create: `package.json`, `cdk.json`, `tsconfig.json`, `jest.config.js`, `.gitignore`
- Create: `bin/claude-proxy.ts` (CDK app entry, instantiates `ProxyStack`)
- Create: `lib/proxy-stack.ts` (stack class; reads context params, validates `corpCidrs` present)
- Create: `test/proxy-stack.test.ts` (the single functional test file for the stack)

**Key Decisions / Notes:**

- Use `aws-cdk-lib` v2 + `constructs`; Node 18+. Read params via `this.node.tryGetContext('corpCidrs')` etc., with a clear `throw` when `corpCidrs` is absent/empty (no `0.0.0.0/0` fallback).
- `cdk.json` includes a placeholder `context` entry (e.g. `"corpCidrs": "SET_THIS"`) so operators have a persistent place to set the value instead of repeating `-c corpCidrs=...`; the synth-time validation rejects the placeholder/absent value.
- Test runner: Jest + `ts-jest`, assertions via `aws-cdk-lib/assertions` `Template`.
- Verify exact CDK construct signatures against CDK v2 docs (context7 `/aws/aws-cdk` if unsure) — do not guess method names.

**Definition of Done:**

- [ ] `npm install` succeeds and `npx cdk synth -c corpCidrs='["203.0.113.0/24"]'` emits a CloudFormation template for `ProxyStack` with no errors
- [ ] Synth without `corpCidrs` throws a clear, named error (not a stack trace about `undefined`)
- [ ] Verify: `npm test` (test asserting the stack synthesizes with sample context, and that missing `corpCidrs` throws)

### Task 2: Networking — dedicated VPC, public subnet, security group

**Objective:** Add a new dedicated VPC with a single public subnet and internet gateway (no NAT), and a security group that admits inbound TCP on the proxy port (3128) only from the supplied corporate CIDRs and allows outbound TCP 443 to the internet. This is the firewall boundary that keeps the proxy private-by-source while letting it egress to Anthropic.

**Files:**

- Modify: `lib/proxy-stack.ts`
- Modify: `test/proxy-stack.test.ts`

**Key Decisions / Notes:**

- `ec2.Vpc` with `maxAzs: 1`, one `PUBLIC` subnet, `natGateways: 0`.
- `ec2.SecurityGroup` with **`allowAllOutbound: true`** (the CDK default); add one ingress rule per corp CIDR for TCP 3128. No ingress from `0.0.0.0/0`. **Do not restrict egress to 443 only** — that blocks DNS (UDP/TCP 53), which silently breaks Squid hostname resolution, the SSM/CloudWatch agents, and `dnf` installs at boot. For a forward proxy whose purpose is arbitrary TCP-443 egress, egress filtering adds fragility without security; the inbound source-CIDR lock is the control.
- Extension point (not implemented): if policy later requires egress filtering, tighten to TCP 443 + UDP/TCP 53 to the VPC resolver (and 80 if package mirrors need it).
- Port 3128 only for inbound; CONNECT to arbitrary destination hosts is allowed inside Squid (Task 3), not via extra SG rules.

**Definition of Done:**

- [ ] Synthesized template has a security group whose only port-3128 ingress sources are the corporate CIDRs, with **no** ingress rule using CIDR `0.0.0.0/0`
- [ ] The security group permits outbound traffic (no 443-only egress restriction that would block DNS); the template has a public subnet + internet gateway and `resourceCountIs('AWS::EC2::NatGateway', 0)`
- [ ] Verify: `npm test` (assertions: corp-CIDR ingress present, no `0.0.0.0/0` ingress, NAT-gateway count is 0)

### Task 3: Squid + CloudWatch-agent config rendering (TypeScript)

**Objective:** Implement a pure config-rendering module producing the Squid configuration — a transparent `CONNECT` forwarder on 3128 that tunnels to any host on the SSL port from a client ACL built from the runtime `corpCidrs`, with NO destination allowlist and access logging on — plus the CloudWatch-agent config that ships Squid's access log to CloudWatch Logs. Rendering in TypeScript (rather than a static file) is required because the corp CIDRs are public IPs known only at synth time and must be injected into the Squid client ACL; Task 4's user-data writes the rendered strings to disk.

**Files:**

- Create: `lib/proxy-config.ts` — `renderSquidConf(corpCidrs: string[]): string` + the CloudWatch-agent config constant
- Create: `test/proxy-config.test.ts` — the one unit test class for this module

**Key Decisions / Notes:**

- `renderSquidConf` emits: `http_port 3128`; `acl corporate_clients src <each corpCidr>`; `acl SSL_ports port 443`; `acl CONNECT method CONNECT`; `http_access allow corporate_clients` then a terminal `http_access deny all`; `access_log` to a defined path. **No `dstdomain` allowlist.** Keep Squid's stock "deny CONNECT to non-SSL ports" line (a port rule, not a destination allowlist). The default `localnet` ACL is NOT used — corp desktops source from public IPs, so the ACL is built from `corpCidrs`.
- Extension point (not implemented): a `dstdomain` allowlist (e.g. `*.anthropic.com`) is a one-line addition if the open-forwarder posture must tighten (see Risks).
- CloudWatch-agent config: tail the Squid `access.log` into a CloudWatch Logs group; metadata only (Squid never logs payload).

**Definition of Done:**

- [ ] `renderSquidConf(['203.0.113.0/24'])` returns a config containing `http_port 3128`, an `acl corporate_clients src 203.0.113.0/24` line, `http_access allow corporate_clients`, a terminal `http_access deny all`, and `access_log` — and contains **no** `dstdomain` line
- [ ] The CloudWatch-agent config constant references the Squid access-log path and a CloudWatch Logs group
- [ ] Verify: `npm test` (unit tests asserting the rendered Squid config injects the sample CIDR and omits any destination allowlist)

### Task 4: EC2 instance, IAM (SSM), Elastic IP, user-data bootstrap, auto-recovery, outputs

**Objective:** Add the `t4g.micro` Amazon Linux 2023 instance in the public subnet with an IAM role for SSM Session Manager (no SSH), an Elastic IP for a stable address, and user-data that installs Squid + the CloudWatch agent, writes the Task 3 assets, and enables the services. Add a CloudWatch auto-recovery alarm and stack outputs exposing the EIP and the ready-to-use `HTTPS_PROXY` value.

**Files:**

- Modify: `lib/proxy-stack.ts`
- Modify: `test/proxy-stack.test.ts`

**Key Decisions / Notes:**

- `ec2.Instance`: `MachineImage.latestAmazonLinux2023({ cpuType: AmazonLinuxCpuType.ARM_64 })`, `InstanceType.of(BURSTABLE4_GRAVITON, MICRO)` (t4g.micro), in the public subnet, the Task 2 SG.
- IAM role with **both** `ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')` (Session Manager) **and** `ManagedPolicy.fromAwsManagedPolicyName('CloudWatchAgentServerPolicy')` (the CloudWatch agent's `logs:*` permissions — SSM core does NOT grant these, so log shipping would silently fail without it); no key pair.
- `ec2.UserData.forLinux()`: `dnf install -y squid amazon-cloudwatch-agent`, then write the Squid config (`renderSquidConf(corpCidrs)` from Task 3) and the CloudWatch-agent config **inline via heredoc** — no CDK `Asset`/S3 upload, so no `s3:GetObject` permission is needed. Then `systemctl enable --now squid` and start the agent.
- `ec2.CfnEIP` + `ec2.CfnEIPAssociation` to the instance.
- `cloudwatch.Alarm` on `StatusCheckFailed_System` with the `arn:aws:automate:<region>:ec2:recover` action.
- `CfnOutput`: the EIP, and the `HTTPS_PROXY` string `http://<EIP>:3128`.
- Verify EIP/recover/user-data construct APIs against CDK v2 docs before coding.

**Definition of Done:**

- [ ] Template has an EC2 instance on an ARM64 AL2023 image, type `t4g.micro`, attached to the Task 2 SG, with an instance profile whose role includes **both** `AmazonSSMManagedInstanceCore` and `CloudWatchAgentServerPolicy`
- [ ] An Elastic IP is allocated and associated to the instance; a CloudWatch alarm on `StatusCheckFailed_System` has an EC2 `recover` action; outputs expose the EIP and the `http://<eip>:3128` proxy value
- [ ] The instance user-data installs and enables `squid` and writes the rendered `squid.conf` inline — the user-data string contains the `acl corporate_clients src` line with the runtime CIDR (confirming injection, not a static config)
- [ ] Verify: `npm test` (assertions for the instance, both IAM managed policies, EIP + association, recover alarm, outputs; user-data string contains `squid` and the sample corp CIDR)

### Task 5: Documentation — deploy runbook, developer setup, operator troubleshooting

**Objective:** Write the README so an operator can deploy and a developer can use the proxy. Cover architecture, prerequisites (corporate egress CIDRs, AWS account/region + bootstrap, that routing to the EIP must be permitted), the `cdk deploy` procedure with required context, the developer `HTTPS_PROXY` snippet, and operator troubleshooting (CloudWatch access logs, SSM access, restarting Squid).

**Files:**

- Create: `README.md`

**Key Decisions / Notes:**

- Developer snippet sets `HTTPS_PROXY`/`HTTP_PROXY` to `http://<EIP>:3128` (the Task 4 output) and a sensible `NO_PROXY` for internal hosts; state that Claude Code honors these standard proxy env vars.
- Call out the new-VPC reachability prerequisite and the public-IP-but-SG-locked posture explicitly so neither is a surprise.
- Document that `corpCidrs` can be set persistently in `cdk.json` context instead of repeating `-c corpCidrs=...` on every invocation.
- Note the operator OS/Squid patching obligation: AL2023 + Squid are patched via SSM Patch Manager / periodic instance refresh (not app-managed); point operators at the org's standard patch baseline.
- Include the AWS-deploy-gated end-to-end smoke test (set `HTTPS_PROXY`, run `claude`, confirm a tunnel in the CloudWatch access log) as the operator acceptance step.

**Definition of Done:**

- [ ] README contains: architecture overview, prerequisites (corp egress CIDRs + reachability + bootstrap), `cdk deploy` steps with the required `-c corpCidrs=...` context (and the `cdk.json` alternative), a copy-pasteable developer `HTTPS_PROXY` snippet, an operator troubleshooting section (CloudWatch access logs, SSM Session Manager, `systemctl restart squid`), and the OS/Squid patching obligation
- [ ] README explicitly warns that routing from the corporate network to the Elastic IP must be established before the proxy is usable (new dedicated VPC)
- [ ] Verify (each must return a match): `grep -E 'http://[^ ]*3128' README.md` (proxy URL format), `grep -E 'cdk deploy.*corpCidrs' README.md` (deploy command includes the context flag), `grep -Ei 'prerequisite|routing|reachab' README.md` (reachability warning), `grep -Ei 'patch' README.md` (patching obligation)
