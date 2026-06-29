# Claude Code Forwarding Proxy on AWS

Created: 2026-06-29
Author: tholmes@pgesoftware.com
Agent: Claude Code
Category: Infrastructure
Status: Draft
Research: None

## Problem Statement

Developers run Claude Code on their desktops, and each session talks directly to
Anthropic's public endpoints. We want all of that traffic to flow through a
single forwarding point inside our AWS account instead of leaving each desktop
independently. The proxy is a **dumb pass-through**: it relays the encrypted
connection between a desktop Claude Code session and Anthropic's public
endpoints, without decrypting, inspecting, authenticating, or rewriting
anything. This gives us one controlled egress path for Claude Code traffic with
the smallest possible build and operational footprint.

## Core User Flows

### Flow 1: Developer routes Claude Code through the proxy
1. Developer sets the standard proxy environment variables in their shell/profile
   (e.g. `HTTPS_PROXY=http://<proxy-host>:3128`, plus `HTTP_PROXY` and a
   `NO_PROXY` for internal hosts).
2. Developer launches Claude Code as usual.
3. Claude Code issues an HTTP `CONNECT` to the proxy for each Anthropic host it
   needs.
4. The proxy opens a TCP tunnel to that host on port 443 and forwards bytes in
   both directions, untouched. TLS remains end-to-end between Claude Code and
   Anthropic — the proxy never sees plaintext.
5. Claude Code behaves exactly as it would without the proxy.

### Flow 2: Operator deploys / updates the proxy
1. Operator runs the AWS CDK deploy from this repo.
2. CDK provisions the EC2 instance, security group, networking, and Squid
   configuration.
3. The proxy comes up and is reachable on the corporate network at a stable
   address.

### Flow 3: Operator confirms it's working / troubleshoots
1. Operator views the proxy's connection-level access logs in CloudWatch Logs.
2. Logs show which destination hosts were tunneled, when, source, and byte
   counts — enough to confirm Claude Code is connecting and to diagnose a host
   that's being refused. No request/response content is ever logged (it's
   encrypted end-to-end).

## Scope

### In Scope
- A **transparent HTTP `CONNECT` forward proxy** (Squid) that tunnels TLS
  connections from Claude Code to Anthropic's public endpoints without
  decrypting them.
- Devices connect via the standard `HTTPS_PROXY` mechanism Claude Code already
  supports — no Claude Code modifications.
- **Single EC2 instance** (small Graviton, Amazon Linux) running Squid,
  self-healing on hardware failure (EC2 auto-recovery or a single-instance Auto
  Scaling Group).
- **Private-network-only reachability**: inbound restricted to corporate network
  CIDRs; no general public access.
- **No destination restrictions** — the proxy tunnels `CONNECT` requests to any
  host the client asks for. It is a general-purpose forward proxy; access is
  bounded by *who* can reach it (corporate-network only), not by *where* it can
  connect.
- **Connection-level access logging** (host, time, source, bytes — no payload)
  shipped to CloudWatch Logs.
- **AWS CDK** stack that provisions everything (compute, networking, security
  group, Squid config, log shipping).
- A short **developer setup snippet/runbook** for configuring the proxy env vars
  on a desktop, and an **operator runbook** for deploy and basic troubleshooting.

### Explicitly Out of Scope
- **TLS interception / payload inspection / content logging** — the proxy is
  opaque by design; this is the core constraint, not a missing feature.
- **Authentication, credential, or key management** — TLS is end-to-end, so the
  proxy never sees the Anthropic API key; the key stays on the desktop.
- **Bedrock / Vertex routing or any backend translation** — traffic goes to
  Anthropic's public endpoints unchanged.
- **Cost / token / usage tracking** — impossible without decrypting payloads,
  and not wanted.
- **High availability / multi-AZ redundancy** — v1 is a single self-healing
  instance; HA can be added later if the availability trade-off proves
  unacceptable.
- **Public-internet exposure** — private network only.
- **Response caching, rate limiting, or quota enforcement** — a `CONNECT` tunnel
  can't cache or shape encrypted traffic, and none of these were requested.
- **ECS Fargate** — evaluated and rejected for v1 (more components/cost for the
  same job); see Key Decisions.

## Technical Context

*Lightweight notes for the implementer — `/spec` owns the detailed design.*

- **IaC:** AWS CDK. Language not yet fixed — **assumed TypeScript** unless the
  team standardizes on Python (resolve in `/spec`).
- **Compute:** One EC2 Graviton instance (e.g. `t4g.micro`) on Amazon Linux,
  Squid installed via user-data or a baked AMI, managed by systemd. Use SSM
  Session Manager for operator access (no SSH keys / no inbound SSH).
- **Self-healing:** EC2 instance auto-recovery alarm, or an Auto Scaling Group
  with min/max/desired = 1, so the box is replaced on hardware failure even
  though it's a single instance.
- **Squid configuration:** `CONNECT` tunneling with **no destination allowlist**
  (any host permitted); ACL restricting client source to corporate CIDRs is the
  only access control (defense in depth alongside the security group);
  `access.log` enabled and shipped to CloudWatch via the CloudWatch agent. Decide
  in `/spec` whether to permit only standard TLS port 443 or any port.
- **Proxy listener:** plain `CONNECT` listener on an internal port (e.g. 3128).
  The tunneled payload is already TLS end-to-end, so the desktop→proxy hop
  exposes only the destination host (same as the proxy's own logs). TLS-wrapping
  the proxy hop itself is a possible hardening add-on but is not required for v1.
- **Networking / egress (decide in `/spec`, flagged for security review):**
  - *Default (cheapest):* instance in a **public subnet** with an **Elastic IP**;
    security group inbound limited to corporate CIDRs, outbound 443 to the
    internet. Egress goes straight out via the internet gateway — **no NAT
    gateway cost**. The box has a public IP but is firewalled to corp ranges.
  - *Stricter alternative:* instance in a **private subnet** with a **NAT
    gateway** for egress and no public IP anywhere (~$32/mo + data more). Choose
    this if the security team objects to any public IP on the instance.
- **Destinations:** unrestricted — the proxy forwards to any host requested. No
  allowlist to maintain. Because reachability is corporate-network-only, the
  proxy is an open forwarder *to internal clients*, not an internet-facing open
  relay; the source-CIDR restriction is what prevents abuse.
- **Stable address:** Elastic IP (public-subnet option) or a fixed private IP /
  internal Route 53 record so the desktop `HTTPS_PROXY` value doesn't change
  across instance replacements.
- **Observability:** Squid `access.log` → CloudWatch Logs; a CloudWatch alarm on
  `StatusCheckFailed` driving auto-recovery.
- **Patching:** OS patching is our responsibility on EC2 — use SSM Patch Manager
  or periodic instance refresh.
- **Rough cost:** on the order of ~$10–15/month (instance + EIP + logs) for the
  public-subnet default; add ~$32/mo + data if the NAT-gateway option is chosen.

## Key Decisions

| Decision | Choice | Why |
|----------|--------|-----|
| Proxy mode | Transparent HTTP `CONNECT` tunnel via `HTTPS_PROXY` | Opaque pass-through preserves end-to-end TLS, covers every endpoint Claude Code touches, and is the simplest possible build. |
| Reachability | Private network only | No public exposure; minimal attack surface; no open-relay risk. |
| Compute | Single EC2 Graviton instance running Squid | Leanest option — no load balancer or NAT required, cheapest, trivially debuggable. |
| Availability | Single instance, self-healing (auto-recovery / ASG=1) | HA was deemed unnecessary for v1; brief outage on failure is acceptable, and the instance self-replaces. |
| IaC | AWS CDK | Team preference for infrastructure-as-code in a general-purpose language. |
| Egress topology | Public subnet + EIP + locked SG (default); private subnet + NAT as stricter alternative | Avoids NAT cost for the lean default while leaving a no-public-IP path for security review. |
| Destination scope | Unrestricted — forwards to any host | Per request: the proxy enforces no destination allowlist. Abuse is bounded by corporate-network-only reachability (source-CIDR restriction), not by destination filtering. |
| Inspection / logging | Connection-level only, no payload | Opaque-by-design is the whole point; payload is encrypted end-to-end. |
| Rejected: ECS Fargate | Not used | Needs an internal NLB + NAT for the same job — more components and ~$50+/mo more for no benefit at this scale. |
