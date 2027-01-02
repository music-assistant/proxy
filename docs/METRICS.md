# Prometheus metrics for the Music Assistant proxy

Scrape each worker directly on the private network. The app allows unauthenticated access to `GET /metrics`, so keep the public nginx block in place. Request Prometheus text format 0.0.4 explicitly for a manual check.

```sh
curl -fsS -H 'Accept: text/plain; version=0.0.4' http://127.0.0.1:3002/metrics
```

No preference or a plain wildcard returns JSON. The [runbook](RUNBOOK.md) describes that JSON snapshot. This reference covers the worker exporter. The JSON compatibility set has 29 counter families and two gauges. Additional telemetry below is Prometheus-only. A worker restart resets its counters. Provider definitions, minters, aggregate kinds, priorities and resolution reasons start at zero, even if unconfigured. The unknown provider appears only for actual provider events. JSON stays sparse and reports null for an unknown expiry. Use a separate scrape target per worker and calculate rates before summing them. Do not use a load-balanced target.

## Current counters

Each row names one metric family. A dash means no application labels.

| Metric | Label keys | What increments it |
|---|---|---|
| `ma_proxy_cache_hit_total` | provider | Fresh cache answers, including a successful second check |
| `ma_proxy_cache_miss_total` | provider | Answers classified as MISS, including some upstream errors |
| `ma_proxy_cache_stale_total` | provider | Stale answers served |
| `ma_proxy_coalesced_total` | provider | Callers joining an existing in-flight fetch on this worker |
| `ma_proxy_upstream_error_total` | provider | Fetch failures, 429, 5xx and selected provider failures |
| `ma_proxy_rejected_total` | reason | Provider resolution failures, either unknown or unconfigured |
| `ma_proxy_bypass_total` | provider | Requests bypassing the cache |
| `ma_proxy_credential_rejected_total` | provider | Client-supplied credentials refused |
| `ma_proxy_path_rejected_total` | provider | Unsafe or disallowed paths refused |
| `ma_proxy_bypass_refused_total` | provider | Cache bypass denied to protect an app credential |
| `ma_proxy_cool_down_refused_total` | provider | Requests refused during a cool-down without stale fallback |
| `ma_proxy_cool_down_started_total` | provider | Cool-downs initiated by this worker |
| `ma_proxy_upstream_auth_failure_total` | provider | Upstream authentication failures hidden from the client |
| `ma_proxy_secret_echo_total` | provider | Responses detected echoing configured secrets. Investigate any increase |
| `ma_proxy_budget_points_charged_total` | provider | Budget points charged after applying the client ramp |
| `ma_proxy_budget_rejected_total` | provider | Misses denied by client budget |
| `ma_proxy_minter_forced_refresh_total` | provider | Token refreshes forced by upstream refusal |
| `ma_proxy_pace_refused_total` | provider | Misses refused by provider request pacing |
| `ma_proxy_auth_fail_open_tokens_total` | — | Fail-open registration lookup decisions before token signing. For successful issuance use `ma_proxy_tokens_issued_total{mode="fail_open"}` |
| `ma_proxy_auth_address_limit_unavailable_total` | — | Auth requests allowed without an address limit verdict |
| `ma_proxy_auth_proxy_tokens_rejected_total` | — | Tokens claiming this issuer that failed verification |
| `ma_proxy_budget_insurance_total` | — | In-memory fallback limiter calls, possibly multiple per request |
| `ma_proxy_budget_unavailable_total` | — | Misses allowed without a budget verdict or charge |
| `ma_proxy_fleet_unavailable_total` | — | Misses refused because shared fleet state was unavailable |
| `ma_proxy_fleet_refused_total` | provider, priority | Fleet cap refusals, split into background and interactive |
| `ma_proxy_aggregates_total` | kind, result | Artist, album or track answers, split into complete and incomplete |
| `ma_proxy_aggregate_pieces_total` | result | Pieces classified as hit, miss, stale or deferred |
| `ma_proxy_minter_refresh_ok_total` | minter | Successful app token exchanges |
| `ma_proxy_minter_refresh_failed_total` | minter | Failed app token exchanges |

## Current gauges

| Metric | Meaning |
|---|---|
| `ma_proxy_auth_postgres_down_seconds` | Whole seconds the worker has observed the primary unreachable, zero when reachable |
| `ma_proxy_credentials_apple_music_token_days_to_expiry` | Whole days remaining, negative after expiry. Omitted if unconfigured or unreadable |

Neither gauge has application labels. The exporter has no separate JSON-style totals. For example, the fraction of incomplete aggregate answers over five minutes is

```promql
sum by (kind) (rate(ma_proxy_aggregates_total{result="incomplete"}[5m]))
/
sum by (kind) (rate(ma_proxy_aggregates_total[5m]))
```

Provider counters include internal lookups. A single aggregate can produce several upstream operations, and an upstream error may also count as a stale answer. Adding these families will overstate client traffic.

## Request and runtime telemetry

All application names below begin with `ma_proxy_`. The five route groups are `register`, `token`, `provider`, `aggregate` and `other`. Provider names come from the [18 definitions](../src/providers/provider-registry.ts), plus `unknown` only for path and credential refusals. Minters are spotify and tidal. Kinds are artist, album and track. The scraper adds job and instance. Never add request targets, IDs, IPs, keys or error text.

| Family | Labels | Type and boundary |
|---|---|---|
| http_requests_total | route, status_class | Counter from middleware before parsing, limits and guards. Finish counts 1xx through 5xx, early close counts aborted. Excludes GET and HEAD probes and scrapes. Unmatched methods and case-sensitive path mismatches count as other. |
| http_request_duration_seconds | route | Histogram from entry to that same boundary |
| http_requests_in_flight | route | Gauge of requests inside that boundary |
| upstream_requests_total | provider, outcome | Counter per network hop, including redirects and retries. 1xx through 5xx except separate 429, timeout, cancelled (including local body limits), network_error. Hits make no attempts. |
| upstream_request_duration_seconds | provider | Histogram through body completion, redirect disposal, error or cancellation |
| aggregate_duration_seconds | kind | Histogram from service entry through answer assembly |
| aggregate_fan_out | kind | Histogram of attempted pieces including cache-only and deadline refusals, excluding reused answers. Buckets 0, 1, 2, 3, 5, 8, 13, 21 |
| aggregate_deferrals_total | kind, reason | Counter once per incomplete answer. First cause is deadline, budget, points (aggregate cap), fleet, cool_down, body_size, aggregate_size, worker_memory, upstream or other. A stale answer alone is successful. |
| single_flight_in_flight | — | Gauge of active worker-local leaders |
| single_flight_wait_seconds | provider | Histogram per joined promise through success or failure. Retried joins count again. |
| cool_down_remaining_seconds | provider | Gauge from the local clock, floored at zero |
| cache_lookup_duration_seconds | — | Histogram per cache Valkey read, including misses and failures |
| store_errors_total | store, operation | Counter per failed cache read/write/delete/ping, state command or postgres read/write/ping. Includes corrupt cache entries. A repository fallback can make two queries. |
| registration_queue_depth | queue | Gauge of pending or dead hash size sampled during minute maintenance. Absent on failure, before sampling or after two minutes. Use max across workers sharing a queue. |
| registration_admission_total | outcome | Decisions for validated requests under rollout enforcement. Outcomes are admitted, replay, paused, cohort, capacity and unavailable. Address refusals precede this check. |
| registration_policy | field | Last shared policy read on this worker during discovery or admission. Fields are revision, enabled (0 or 1), threshold, rate (identities/hour) and burst. Absent before observation. Quiet workers may lag. |
| registrations_total | outcome | Counter per service decision. new means inserted, queued means newly enqueued, existing includes replays in either store, failed includes service validation. A queued key may already exist in Postgres. Drain never counts again. |
| tokens_issued_total | mode | Counter at successful return. normal includes confirmed queued keys. fail_open denotes unconfirmed registration. |

Durations use monotonic seconds. Classic buckets are 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 4, 5, 6, 10 and 30. Each histogram adds +Inf, sum and count. The fully populated test yields **1,559 application samples per worker**. The original 368 include both unknown refusals. HTTP adds 120, provider telemetry 792, aggregates 114, cache timing 17, store errors 8, queues 2, auth 6 and active flights 1. Batching and background writes add 120. Registration rollout adds 11. Each provider starts with zero 429s. All eight store and operation pairs start at zero. Unobserved labelled histograms, other attempt outcomes and deferrals can be absent. Do not interpret missing targets as zero. The contractual days gauge triggers a promtool base-unit lint warning. The Node client also generates five naming warnings for its three active-count gauges and two event-loop utilization families. Prometheus accepts these samples.

The Node client adds platform-dependent process series outside that bound. Linux exposes `process_cpu_seconds_total`, `process_resident_memory_bytes`, `process_open_fds`, `process_max_fds`, `nodejs_heap_size_used_bytes`, `nodejs_heap_size_total_bytes`, `nodejs_eventloop_lag_seconds` and `nodejs_gc_duration_seconds` (histogram by kind after GC). File descriptors and some memory readings require Linux procfs. Active resource types and heap spaces depend on runtime activity. Uptime is `time() - process_start_time_seconds`.

```promql
sum by (route) (rate(ma_proxy_http_requests_total{job="ma-proxy"}[5m]))
histogram_quantile(0.95, sum by (provider, le) (rate(ma_proxy_upstream_request_duration_seconds_bucket{job="ma-proxy"}[5m])))
max by (queue) (ma_proxy_registration_queue_depth{job="ma-proxy"})
```

See [monitoring setup and alert runbooks](../observability/README.md) for dashboard queries, smoke tests and rollback.

## Batching

All names below include the `ma_proxy_` prefix in the scrape. The provider loader groups distinct leaders. A pending cache read happens after a flight and is counted separately from a single-flight join.

| Family | Labels | Meaning |
| --- | --- | --- |
| `spotify_batch_size` | kind | Histogram of dispatched IDs. Use _count for batches and _sum for items. |
| `spotify_batch_wait_seconds` | kind | Histogram from opening a group until dispatch, including slot waits |
| `spotify_batch_item_failures_total` | kind | Failed or missing slots, including nulls, transport slot timeouts and queued items dropped at shutdown |
| `cache_pending_writes` | none | Scheduled, waiting and active jobs on this worker |
| `cache_pending_bytes` | none | Reserved job payload and framing bytes |
| `cache_pipeline_size` | none | Histogram of writes submitted per pipeline |
| `cache_pipeline_duration_seconds` | none | Histogram of elapsed pipeline time |
| `cache_writer_events_total` | event | reuse, skipped, saturated, conflict or drain_timeout |

Kinds are artists, albums and tracks. Compare batch counts with upstream attempts, which include retries. A local cool-down refusal before dispatch increments the refusal counter without recording a batch or provider failure. A failed provider response counts once for the batch in upstream error or authentication metrics. Item failures count affected slots individually. A conflict means another writer changed the observed entry. Check `store_errors_total{store="cache",operation="write"}` for storage failures. A successful early response alone does not establish that a write was acknowledged.
