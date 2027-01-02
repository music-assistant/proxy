# Registration rollout for Music Assistant

**Proposed v1 contract for Marcel’s MA agent and the proxy team.** This is a coordinated change across two repositories. The endpoints and flags below are planned. Existing production behavior is described in [the current client interface](INTERFACE.md). Implement the client behind a switch until the proxy team confirms readiness.

## Decisions

Start with 1,000 of 1,000,000 buckets eligible, 1,000 new identities per hour and burst 20 across the whole fleet. Expand manually through 2,000 and 4,000/hour as measurements allow. Keep threshold, rate and pause independent. Each bucket can hold zero or many installs. A threshold increase is cumulative and does not guarantee that many registrations. Offline installs can return later.

Use the cohort to reduce traffic and a server-side bucket to control writes. The rate is a refill target. In any hour the upper bound is the configured hourly rate plus one burst, e.g. 1,020 admissions at the initial setting, assuming intact state and constant policy. At 1,000/hour full enrollment takes roughly 42 days at capacity, or 10.4 days at 4,000/hour. These are lower-bound estimates. If an absolute ceiling of 1,000 is required, set refill to 980 with burst 20. Per-address abuse controls remain independent.

## MA handoff — implement in the server repository

1. Generate and securely persist one Ed25519 key pair per install before scheduling anything. Reuse the existing case-sensitive RFC 7638 client ID, the unpadded base64url SHA-256 thumbprint of the public JWK. Never generate another key to change cohorts. A registered install skips discovery entirely, including on restart. Keep normal token renewal based on the returned `expires_in`.
2. For a new identity persist a first check uniformly distributed over the next 0–60 minutes. Use a single background task per identity. Local MA functionality continues while waiting. Persist the absolute UTC next-attempt time, retry stage and registration success across restarts. Add fresh short jitter to overdue work on boot. Never start registration from every provider call.
3. Fetch **GET /.well-known/ma-proxy-rollout** from the configured proxy origin over HTTPS, with no credentials, query, cookies or client ID. Expect HTTP 200, JSON and `Cache-Control: public, max-age=60, s-maxage=60`. Example response

```json
{"version":1,"enabled":true,"admission_threshold":1000,"check_interval_seconds":3600}
```

Require version 1, a boolean enabled, an integer threshold in [0, 1000000] and an integer check interval in [300, 86400] seconds. Ignore extra fields. Missing, malformed, unsupported or unavailable discovery (including 404) means wait. Never fall back to unrestricted enrollment. False means paused. True with zero admits nobody, true with 1000000 admits everybody subject to capacity.

4. Compute the cohort locally. Hash the UTF-8 bytes of the literal prefix below followed immediately by the exact client ID, with no whitespace. Read the first eight digest bytes as an unsigned big-endian integer. Use integer modulo before converting to a JS number. Admit only when enabled and **cohort < admission_threshold**. Equality waits. Keep the prefix fixed across deployments.

```python
import hashlib

def cohort(client_id: str) -> int:
    digest = hashlib.sha256(("ma-proxy-rollout-v1:" + client_id).encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big") % 1_000_000
```

```js
import { createHash } from 'node:crypto'
function cohort(clientId) {
  const digest = createHash('sha256').update('ma-proxy-rollout-v1:' + clientId, 'utf8').digest()
  return Number(digest.readBigUInt64BE(0) % 1_000_000n)
}
```

Shared synthetic thumbprint vectors for both suites

| Client ID | First eight bytes (hex) | Cohort |
| --- | --- | ---: |
| AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA | 18709e288bc70af6 | 821878 |
| AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE | f1eccba6cfe8fe3b | 510203 |
| AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI | a7df6b415627ce0a | 937098 |

5. When eligible, wait a uniform 0–30 minutes once, then send the existing `POST /register` body. Never send a claimed cohort. The proxy rechecks current policy. On 200 or 201 verify the returned ID, persist success and request a token. If a response was lost, retry with the same key. Schedule one action at a time using this table.

| Result | MA action |
| --- | --- |
| Paused or outside cohort, including HTTP 429 `slow_down` with reason `rollout_paused` or `rollout_cohort` | Rediscover after 0.75–1.25 × check interval, normally 45–75 minutes. |
| HTTP 429 `slow_down`, reason `rollout_capacity` | Rediscover after 6–18 hours uniformly. Keep the same identity. |
| Other 429, including edge responses | Respect address limits. Retry after the server delay plus 0–15 minutes of jitter, using one hour if absent. |
| Discovery failure, timeout, 5xx or ambiguous registration | Retry the failed step with jittered exponential backoff. Start at 5–10 minutes, double the upper bound to 12 hours, sample between half and all of that bound. |
| Registration 400/413, ID mismatch or token reason `revoked` | Stop automatic enrollment and surface a diagnostic without secrets. |
| Token 401 `not_registered` | Re-enter discovery with the existing key. Other token errors follow the current interface. Use fresh assertions on token retries. |

For every retry, honor `Retry-After` as a floor. If the floor dominates, jitter after it. Reset backoff on success. Persist deadlines before sleeping. At one million waiting clients hourly polling averages 278 CDN requests/s. A 12-hour mean capacity retry averages 23 requests/s if all are waiting on capacity. Neither average bounds synchronized peaks.

## Implementation checklist

### Phase 1 — Freeze the contract and stage discovery

- [ ] 1. Proxy and MA owners copy the vectors into tests. Agree on the route, exact bytes, reasons, timer persistence and deployment order. Verify against an actual MA-generated public JWK and proxy-derived ID. Keep the current unversioned registration request compatible.
- [ ] 2. In AuthModule add a private rollout service and a dedicated @Public() discovery controller. Override defaultNoStore only on successful public JSON. Add OpenAPI, an exact nginx location before the catch-all and a CDN rule caching only successful discovery responses. No cache on auth POSTs or errors. Strip credentials and avoid cache variation by client.
- [ ] 3. Add validated `REGISTER_ROLLOUT_ENFORCE=false` deployment wiring in config schema, .env.example, Compose and test setup. False preserves legacy auth and publishes paused discovery. True requires shared policy, including on restart. Stage all workers in enforcement mode before MA enables discovery. Keep the release switch off during mixed deployments.
- [ ] 4. Provide an operator-only command to initialize, inspect and atomically update versioned state Valkey policy. Use compare-and-set revisions, explicit pause/resume, threshold, rate and burst. Validate bounds and reject stale updates. Seed paused, threshold 1000, rate 1000/h, burst 20. No public write route. Read policy once per decision, avoid per-worker buckets and stale authorizations.

**Gate 1** — Exercise discovery through nginx, including 404 fallback, missing policy, invalid JSON, cache expiry, paused and full thresholds. Cross-check both languages at threshold minus one, equality and plus one. Confirm no credential or ID appears in discovery traffic.

### Phase 2 — Enforce new registrations across workers

- [ ] 5. Keep address middleware before parsing. In AuthService after parseRegistration derive the cohort from the server-computed thumbprint. In controlled mode check pending records strictly and authoritative primary records before gating. Preserve 200 replay metadata even while paused or full, subject to address limits. Keep revoked clients refused for tokens. Distinguish absence from lookup failure in AuthStateService.
- [ ] 6. Implement a single atomic state Valkey decision using server time and integer credit units. One admission costs 3,600,000 units. Add elapsed milliseconds × hourly rate, clamp elapsed to the time needed to fill, cap at burst × cost and never move time backward. Refill under the previous policy before edits, clamp on burst reduction, freeze refill while paused. Never reset credits on deploy, duplicate updates or resume. Keep policy and balance durable, without TTL on the noeviction state store. Missing or unreadable state returns 503. Recovery requires an explicit safe reseed with zero credit.
- [ ] 7. Check pause, cohort and capacity inside that decision. Serialize concurrent same-ID attempts with a unique expiring ownership token and bounded storage wait. Followers recheck storage or get a short 503. Recheck after acquisition, retain insertIfAbsent as the uniqueness boundary and return 201 only for creation. Refund only a confirmed unused reservation once by matching ownership, capped at burst. Never refund ambiguous writes, timeouts or expired ownership. Do not let delayed owners clear newer reservations. Bound insert time below lease duration. A lost slot reduces throughput safely.
- [ ] 8. While enforcing, suspend new outage queue admissions if the primary cannot confirm absence. Preserve known queued replays and drain previously accepted entries without another debit. In registrationCreatedAt/failOpen retain revocation checks and allow positively known rows or admitted queued keys only. Unknown identity during database outage gets 503, never an unregistered token. Continue honoring issued tokens. Keep legacy outage behavior with enforcement off.
- [ ] 9. Extend OAuthRefusalReason, auth models and interface examples. Return 429 slow_down with the matching rollout reason and positive Retry-After seconds (2700 for pause/cohort, 21600 for capacity). Use 503 temporarily_unavailable with Retry-After on dependency failure. Preserve address and token semantics, no-store headers and stable machine-readable fields. Never disclose identity details.
- [ ] 10. Add memory, integration and real PostgreSQL/Valkey tests with two independent workers. Cover a shared burst, refill boundaries, policy races, duplicate and lost replies, concurrent drain, state loss, primary outage, mixed pause/eligibility, stale CDN, existing identities and direct token bypass. Verify that retries of a successful key consume no extra admission.

**Gate 2** — At 1,000/hour and burst 20, a simultaneous wave admits at most 20 before refill. One credit returns after 3,600 ms, or 900 ms at 4,000/hour. Check the bound over sliding intervals, a restart and a policy update. Verify pause stops new decisions immediately even with a cached eligible response. In-flight accepted writes may finish.

### Phase 3 — MA integration and production rollout

- [ ] 11. MA owner implements the handoff above behind a release switch. Test restarts, offline catch-up, concurrency, retry floors, unsupported versions, lost responses, revoked and existing keys, rollback and operation without proxy identity.
- [ ] 12. Proxy owner adds bounded admission counters for admitted, replay, paused, cohort, capacity and unavailable, plus active policy revision, threshold and rate gauges. Keep registrations_total outcomes compatible. Count actual onboarding via new + queued, separately from reservations. Never label by client, IP or bucket. Update docs/METRICS.md and dashboards. Check discovery traffic at the CDN separately from origin.
- [ ] 13. Document policy commands, Valkey ACLs and persistence, saturation safeguards, shared-state recovery and rollback in docs/RUNBOOK.md. Load test synthetic clients through staging without contacting real providers. Measure token renewals using actual expires_in, startup cache misses, provider 429s, primary pool saturation, Valkey latency, admission failures and CDN hit rate.
- [ ] 14. Deploy capable workers, initialize paused state and confirm uniform enforcement before enabling MA. Test a small internal cohort, then open the first 1,000 buckets for 24 hours. Advance threshold manually based on actual installs and backlog. Raise rate only after checks pass. Pause on unexpected auth failures, sustained provider throttling or resource saturation. Hold threshold steady to observe late arrivals. At full threshold retain rate protection until backlog clears.

**Gate 3** — Run the following proxy checks with the project toolchain and isolated test services. Run the MA repository’s own lint, typing and test commands against the shared fixtures. Rehearse pause, resume and rollback end to end before production.

```sh
pnpm exec eslint "{src,apps,libs,test}/**/*.ts"
pnpm exec prettier --check "src/**/*.ts" "test/**/*.ts"
pnpm exec tsc --noEmit
pnpm test
pnpm build
mise run test:real
```

## Risks and validation questions

- **Can a client skip discovery?** Yes. The registration service repeats eligibility and rate checks. Keys can be regenerated, so keep per-address limits and the fleet cap.
- **Can a pause strand legitimate installs?** Existing tokens and confirmed renewals continue. During an outage a previously registered client lacking any verifiable record may temporarily lose renewal. This is an explicit availability cost of controlled enrollment. Pause via policy, never by turning enforcement off. Before binary rollback stop MA enrollment and protect POST /register at the edge until every worker enforces the same policy.
- **Does this bound all load?** No. Ineligible traffic can still reach address checks and replay lookups. Exercise these under load. The bound assumes authoritative Valkey state. After suspected state rollback pause, reconcile and reseed conservatively. Confirm capacity targets against production measurements before automating increases.

Out of scope are automated rate increases, a management UI, changes to token lifetime and a public operator API. The proxy and MA teams should review this proposal together before enabling it.

## Draft validation

On 2027-01-02 the extracted Python and Node examples agreed on all three vectors and produced identical ordered results for one million synthetic IDs. To reproduce, encode SHA-256 of UTF-8 `ma-synthetic-{i}` as unpadded base64url for decimal i from 0 through 999999. Hash the resulting decimal cohort numbers in order with one LF after each. The SHA-256 checksum is `03671a59efc7eacc13c558f1e50109d5efde686bd0ff9af99e03c92ad5354666`. Thresholds 0, 1000, 50000 and 1000000 admitted 0, 1007, 50067 and 1000000 eligible IDs respectively before rate limiting.

An independent arithmetic model checked the initial burst, one millisecond before refill, exact refill and one hour including both endpoints at all three proposed rates. Existing auth integration and app module suites passed 122 tests. These checks validate the proposal and baseline only. Distributed enforcement, MA integration and production load remain implementation gates.
