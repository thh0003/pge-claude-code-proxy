# Proxy Custom Domain + Route53 Record Implementation Plan

Created: 2026-06-29
Author: tholmes@pgesoftware.com
Agent: Claude Code
Status: VERIFIED
Approved: Yes
Iterations: 0
Worktree: No
Type: Feature

## Summary

**Goal:** Make the proxy reachable at a stable custom hostname: add three required props (`domainName`, `hostedZoneId`, `hostedZoneName`) and create a Route53 A record in an existing hosted zone that points the hostname at the proxy's Elastic IP. Desktops then set `HTTPS_PROXY` to `http://<domainName>:3128` instead of a raw IP.

## Out of Scope

- **Creating/owning the hosted zone** — the zone is pre-existing and operator-managed; the stack only adds one A record to it (per decision: existing zone).
- **TLS/HTTPS termination at the proxy** — the endpoint stays plain `http://host:3128` CONNECT tunneling (the tunnel payload is still end-to-end TLS). No ACM cert, no ALB; a hostname does not change the proxy protocol.
- **`fromLookup` / credentialed synth** — the zone is referenced by explicit ID + name so `cdk synth` stays credential-free and unit-testable (per decision).
- **Multiple records / health checks / weighted routing** — one simple A record to the EIP.

## Approach

**Chosen:** Extend `ProxyStack` (`lib/proxy-stack.ts`) with required `domainName` / `hostedZoneId` / `hostedZoneName` props (resolved from props ?? CDK context, mirroring the existing `corpCidrs` pattern), validated at synth by a new exported `parseProxyDomain` helper. Reference the zone via `route53.HostedZone.fromHostedZoneAttributes` and create one `route53.ARecord` whose target is `RecordTarget.fromIpAddresses(eip.ref)`.
**Why:** `aws-route53` ships inside the existing `aws-cdk-lib` dependency (no new dependency), and explicit zone attributes keep synth deterministic and credential-free so the existing Jest-over-template test strategy still works — at the cost of the operator supplying two extra context values instead of one.

## Context for Implementer

- **`domainName` is now REQUIRED** (user decision). This is a behavior change: a `cdk synth`/`deploy` that previously passed with only `corpCidrs` will now fail until `domainName` + `hostedZoneId` + `hostedZoneName` are supplied. This deliberately ripples into the test suite — the `synth()` helper's default context and every positive-synth call site must supply the three new keys (see Task 1 Key Decisions), and the README/`cdk.json` guidance must list them as required.
- **`eip.ref` already resolves to the Elastic IP address string** (it is reused at `lib/proxy-stack.ts:163` and `:167`). `RecordTarget.fromIpAddresses(eip.ref)` therefore points the A record straight at the EIP with no new attribute lookup.
- **Validation philosophy matches `parseCorpCidrs`** (`lib/proxy-stack.ts:195`): fail loudly at synth on missing/garbage input rather than producing a broken record at deploy. Reuse the same throw-on-invalid style.

## Assumptions

- The operator owns an existing Route53 **public** hosted zone and will supply its real zone ID and zone name — Task 1 (record creation) and Task 2 (docs) depend on this.
- `domainName` is a fully-qualified name within `hostedZoneName` (e.g. `claude-proxy.example.com` in zone `example.com`) — Task 1's within-zone validation depends on this.

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| Making `domainName` required silently breaks the existing test suite and current `cdk.json` deploys | High | Medium | Task 1 updates the `synth()` test helper default + all positive-synth call sites; Task 2 documents the three required keys. A dedicated test asserts synth throws a clear error when each key is missing. |
| `domainName` not actually inside `hostedZoneName` → record created in the wrong place / CDK appends the zone and produces an unexpected FQDN | Medium | Medium | `parseProxyDomain` validates `domainName` ends with `hostedZoneName` and throws a clear synth error otherwise; `recordName` is the validated FQDN. |

## Goal Verification

### Truths

1. With `domainName` + `hostedZoneId` + `hostedZoneName` supplied, `cdk synth` produces exactly one `AWS::Route53::RecordSet` of `Type: A` whose name is the supplied domain and whose `ResourceRecords` reference the proxy's Elastic IP; with any of the three missing, or `domainName` outside the zone, synth fails with a clear error (no partial/incorrect record).
2. The stack's `HttpsProxyValue` output is the hostname-based URL `http://<domainName>:3128`, so operators copy a stable hostname rather than the raw EIP.

## Progress Tracking

- [x] Task 1: Add required domain/zone props, validation, and the Route53 A record (+ tests)
- [x] Task 2: Document the required custom-domain context keys and hostname endpoint

## Implementation Tasks

### Task 1: Add required domain/zone props, validation, and the Route53 A record

**Objective:** Add three required props (`domainName`, `hostedZoneId`, `hostedZoneName`) to `ProxyStack`, validate them at synth via a new exported `parseProxyDomain` helper, reference the existing hosted zone by explicit attributes, and create one A record that points the hostname at the proxy Elastic IP. Switch the `HttpsProxyValue` output to the hostname-based URL.

**Files:**

- Modify: `lib/proxy-stack.ts`
- Modify: `test/proxy-stack.test.ts`

**Key Decisions / Notes:**

- Add to `ProxyStackProps`: `readonly domainName?: string; readonly hostedZoneId?: string; readonly hostedZoneName?: string;` Resolve each as `props.X ?? this.node.tryGetContext('X')`, mirroring `corpCidrs`/`instanceType` (`lib/proxy-stack.ts:35-41`).
- Add the three resolved values to `ProxyStackProps` resolution alongside `corpCidrs`/`instanceType`. **⛔ Ordering matters:** keep the existing `this.corpCidrs = parseCorpCidrs(...)` call FIRST (`lib/proxy-stack.ts:35`), then resolve+validate the domain AFTER it. The existing negative test `:21` (`synth({})` → `/corpCidrs/`) only passes if `corpCidrs` is validated before the domain — placing domain validation earlier would make `synth({})` throw a `domainName` error and break `:21`. Resolve each value as `props.X ?? this.node.tryGetContext('X')`. (Context values are plain strings — no array/JSON parsing like `corpCidrs` needs.)
- New exported helper `parseProxyDomain(domainName, hostedZoneId, hostedZoneName): { domainName: string; hostedZoneId: string; hostedZoneName: string }` (exported like `parseCorpCidrs` at `:195` for unit testing; same `ProxyStack: ...` throw style). Throws a clear error when: any value is missing/empty/`SET_THIS`; `hostedZoneId` does not match `/^Z[A-Z0-9]+$/i`; `domainName`/`hostedZoneName` is not a valid DNS hostname; or `domainName` is not within the zone. **The within-zone check must be label-boundary aware — NOT a bare `endsWith`**: accept only `domainName === hostedZoneName` (apex) OR `domainName.endsWith('.' + hostedZoneName)`. A plain `domainName.endsWith(hostedZoneName)` wrongly accepts `notexample.com` for zone `example.com` and would emit the record in the wrong place. Add a `parseProxyDomain` unit test for this exact sibling case (`notexample.com` / `example.com` → throws).
- Import `* as route53 from 'aws-cdk-lib/aws-route53'` — **verified present in the installed `aws-cdk-lib ^2.0.0`; no new dependency**. `HostedZone.fromHostedZoneAttributes`, `ARecord`, and `RecordTarget.fromIpAddresses` are all confirmed to exist. Create `route53.HostedZone.fromHostedZoneAttributes(this, 'ProxyHostedZone', { hostedZoneId, zoneName: hostedZoneName })` then `new route53.ARecord(this, 'ProxyAliasRecord', { zone, recordName: domainName, target: route53.RecordTarget.fromIpAddresses(eip.ref), ttl: cdk.Duration.minutes(5) })`. Place after the EIP/association block (`lib/proxy-stack.ts:136-140`) so `eip.ref` is in scope.
- Change the `HttpsProxyValue` output value (`lib/proxy-stack.ts:166-169`) to `http://${domainName}:${PROXY_PORT}`. Keep `ProxyElasticIp` (`:162-165`). Add a `ProxyDomainName` output with the FQDN. Expose `public readonly domainName: string` on the stack.
- **Test-helper ripple (required because domain is now mandatory):** update `test/proxy-stack.test.ts` `synth()` default (`:8`) so a no-arg `synth()` resolves a complete valid context (add `domainName: 'claude-proxy.example.com'`, `hostedZoneId: 'Z0123456789ABCDEFGHIJ'`, `hostedZoneName: 'example.com'` alongside `corpCidrs: SAMPLE_CIDRS`, e.g. via a shared `VALID_CONTEXT` const). Update the three positive-synth call sites that pass partial context (`:31`, `:62`, `:134`) to spread the valid context so they keep synthesizing. Leave the negative tests (`:21` `synth({})` → `/corpCidrs/`; `:25` `synth({ corpCidrs: 'SET_THIS' })`) asserting the existing throws.
- New tests in the SAME file (reuse the one functional test file — no new test class): a new `describe('ProxyStack custom domain')` with (a) exactly one `AWS::Route53::RecordSet` of `Type: A` whose `Name` matches `claude-proxy.example.com` and whose `ResourceRecords` reference the EIP logical id; (b) ONE synth-level throw (`domainName` missing) to prove the stack wires the validation in — deeper validation cases are covered at the unit level, not duplicated here. **Parsimony:** extend the EXISTING output test (`:106-110`) to also assert the output contains the hostname `claude-proxy.example.com` rather than adding a separate output test.
- New `describe('parseProxyDomain')` unit block (thorough validation coverage, mirroring the `parseCorpCidrs` block at `:139`): valid input → returns the object; missing `domainName` → throws; bad `hostedZoneId` → throws; `domainName` outside the zone → throws.

**Definition of Done:**

- [ ] `npx cdk synth -c corpCidrs='["203.0.113.0/24"]' -c domainName=claude-proxy.example.com -c hostedZoneId=Z0123456789ABCDEFGHIJ -c hostedZoneName=example.com` emits one `AWS::Route53::RecordSet` (Type A, Name `claude-proxy.example.com.`) whose `ResourceRecords` reference the EIP, and `HttpsProxyValue` is `http://claude-proxy.example.com:3128`.
- [ ] `npx cdk synth -c corpCidrs='["203.0.113.0/24"]'` (no domain) fails with a clear `domainName` error (no template emitted).
- [ ] Verify: `npx tsc --noEmit && npx jest`

### Task 2: Document the required custom-domain context keys and hostname endpoint

**Objective:** Update `README.md` so operators know `domainName`, `hostedZoneId`, and `hostedZoneName` are now required context keys, how the A record is created in an existing zone, and that `HTTPS_PROXY` now uses the hostname. Docs-only change kept in sync with the code (no production code, no test).

**Files:**

- Modify: `README.md`

**Key Decisions / Notes:**

- Docs-only — no TDD (per testing rule, docs/config changes skip RED). Do NOT invent the operator's real domain/zone values; use placeholders (`claude-proxy.example.com`, `Z0123456789ABCDEFGHIJ`, `example.com`).
- Update: Prerequisites (add "existing Route53 hosted zone + its ID/name" as a required input); the Deploy `-c` examples and the `cdk.json` context sample (add the three keys next to `corpCidrs`); the Outputs list (add `ProxyDomainName`, note `HttpsProxyValue` is now hostname-based); the `HTTPS_PROXY` developer snippet (use `http://<DOMAIN>:3128`). Do not edit the real `cdk.json` to add unknown values — document the keys only.

**Definition of Done:**

- [ ] README lists `domainName`, `hostedZoneId`, `hostedZoneName` as required context keys with placeholder examples, documents the Route53 A record into an existing zone, and shows the hostname-based `HTTPS_PROXY` value.
- [ ] Verify: `grep -nE 'domainName|hostedZoneId|hostedZoneName' README.md` shows all three documented.
