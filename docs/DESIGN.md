# Music Assistant Proxy — Design

## Problem & Goals

Every Music Assistant (MA) install calls a handful of public/anonymous third-party music-metadata APIs directly. With a fleet of thousands of installs, these public endpoints are independently hammered by identical requests and quickly rate-limited, degrading the experience for everyone.

**Goal:** introduce a single transparent shared caching reverse-proxy in front of these public APIs so the whole fleet shares one cached payload, dramatically cutting upstream request volume.

Specific goals:

- **Transparent.** Never transform, merge, or mix payloads. On a HIT, replay the exact stored bytes, status code, and content-headers. On a MISS, forward to the real upstream, store the response, and return it.
- **Shared.** A response fetched once for the fleet is served from cache to all subsequent callers until it expires.
- **Manage only TTL.** Honor the upstream `Cache-Control`/`Expires`; apply a per-provider floor when absent or too short; cap at a sane maximum.
- **Operationally boring.** Standard OHF stack, health endpoints, structured logs, Prometheus metrics.

## Non-goals

- **No payload transformation.** The proxy is a byte-faithful cache, not an aggregator or normalizer.
- **No private/authenticated providers.** Only public/anonymous APIs. The only secrets in play are shared **app-level** keys injected server-side (TheAudioDB, Fanart.tv), never per-user credentials.
- **MusicBrainz is excluded.** OHF runs its own dedicated MusicBrainz mirror; it is not proxied here.
- **No write/mutating traffic.** `GET` (and `HEAD`) only.

## Architecture

Routing is a path-prefix allowlist:

```
GET /v1/<provider>/<upstream-path>?<query>
```

`<provider>` must be in the allowlist (below). The remainder of the path and the query string are forwarded to the upstream base URL for that provider.

### Request flow

**Cache HIT**

1. `ProxyController` validates the provider against the allowlist.
2. `CacheKeyService` canonicalizes the request into a key.
3. `RedisCacheService` finds a stored entry.
4. The stored status, content-headers, and body bytes are replayed verbatim. `MetricsService` records a hit.

**Cache MISS**

1. Steps 1–3 as above, but no entry is found.
2. **Single-flight:** if another in-flight request for the same key is already fetching, this request waits on (coalesces into) that fetch instead of issuing its own.
3. `UpstreamClient` forwards to the real upstream: it strips/normalizes inbound headers, requests standard compression (`gzip, deflate, br` — decoded transparently by fetch, so stored bytes are always uncompressed), and injects the `User-Agent` plus any shared app-level key for the provider.
4. The TTL policy decides whether and for how long the response is cacheable.
5. If cacheable, `RedisCacheService` stores the entry (one Hash, pipelined `hset` + `expire`) subject to `MAX_CACHEABLE_BYTES`.
6. The response is returned to the caller. `MetricsService` records a miss.

## Provider Allowlist (v1)

> MusicBrainz is intentionally **excluded** — OHF runs its own mirror.

| Provider key    | Upstream base URL              | TTL floor | Notes                                  |
| --------------- | ------------------------------ | --------- | -------------------------------------- |
| `theaudiodb`    | https://theaudiodb.com         | 30d       | v2 needs `X-API-KEY`; v1 key in path   |
| `fanarttv`      | http://webservice.fanart.tv    | 30d       | HTTP only; needs `api_key` query param |
| `lrclib`        | https://lrclib.net             | 14d       |                                        |
| `tunein`        | https://opml.radiotime.com     | 1h        | OPML directory                         |
| `radioparadise` | https://api.radioparadise.com  | 7d        |                                        |
| `itunes`        | https://itunes.apple.com       | 30d       |                                        |
| `archive`       | https://archive.org            | 7d        | Can return large binaries              |
| `phishin`       | https://phish.in               | 7d        |                                        |
| `radiobrowser`  | https://api.radio-browser.info | 1d        |                                        |

Shared app-level keys (injected server-side, **not** user secrets):

- `theaudiodb`: `X-API-KEY` header on v2 (v1 embeds the key in the path).
- `fanarttv`: `api_key` query parameter.

## Cache-key Canonicalization

The cache key is a SHA-256 over a canonical representation, prefixed with `mapx:v1:`.

Canonical inputs:

- **provider** (allowlist key)
- **method** — `HEAD` shares the same key as `GET` (a HEAD can be served from a stored GET body's headers/status).
- **normalized path** — percent-encoding normalized, no trailing-slash ambiguity.
- **sorted query parameters** — sorted by key (then value) so parameter order doesn't fragment the cache.
- **`Accept` and `Accept-Language`** — these can vary the representation, so they participate in the key.

Explicitly **excluded** from the key:

- The injected shared key parameter/header (e.g. fanarttv `api_key`, theaudiodb `X-API-KEY`) — it is constant per provider and must not fragment or leak into the key.
- `Accept-Encoding` — the proxy always requests standard compression and stores the decoded (uncompressed) bytes, so encoding never varies the stored representation.

```
key = "mapx:v1:" + sha256( provider | method(GET/HEAD→GET) | normPath | sortedQuery(minus injected key) | Accept | Accept-Language )
```

## TTL Policy

1. If the upstream response is `Cache-Control: no-store` or `private`, it is **uncacheable** — pass through, do not store.
2. Otherwise the candidate TTL is taken in priority order: `s-maxage` > `max-age` > `Expires` (converted to a relative TTL).
3. The result is clamped to the **per-provider floor** (from the table / `TTL_FLOOR_*` overrides) when the upstream value is absent or shorter than the floor.
4. A global **cap of ~60 days** is applied so nothing is stored effectively forever.

## Header Handling

**On the inbound (client → upstream) leg:**

- Forward **only** an allowlist of client headers (`Accept`, `Accept-Language`, `Range`) — everything else (`Cookie`, `Authorization`, `X-Forwarded-*`, hop-by-hop headers, etc.) is structurally excluded.
- Set `Accept-Encoding: gzip, deflate, br`. (Not `identity`: several upstream WAFs/CDNs challenge that unusual value. fetch decodes the body transparently and `Content-Encoding` is never stored, so this stays byte-transparent.)
- Inject the proxy `User-Agent` and the provider's shared app-level key.

**On the outbound (upstream → client) leg:**

- Strip `Set-Cookie` and the upstream cache/age headers (`Cache-Control`, `Expires`, `Age`, `Pragma`) — TTL is managed internally, not leaked.
- **Store only a whitelist** of content-describing headers: `Content-Type`, `Content-Language`, `ETag`, `Last-Modified`, `Content-Disposition`.

## Redis Value Schema

Each cached entry is **one Redis Hash** keyed by the cache key, with fields:

| Field      | Contents                                                        |
| ---------- | --------------------------------------------------------------- |
| `status`   | HTTP status code of the stored response                         |
| `headers`  | JSON object of the whitelisted content-headers                  |
| `storedAt` | Timestamp the entry was written                                 |
| `upstream` | Resolved upstream URL, injected secrets redacted (debug/audit)  |
| `canon`    | The canonical key input string (debug/audit)                    |
| `body`     | The raw response body as a Buffer (uncompressed bytes)          |

Writes use a pipeline: `hset` of all fields followed by `expire` with the computed TTL. Bodies larger than `MAX_CACHEABLE_BYTES` are **not** stored — the response is still streamed to the client, just not cached.

## Negative / Error Caching

- `404` / `410`: cached briefly (`ERROR_TTL_SECONDS`) to absorb repeated misses for genuinely-missing resources.
- `5xx`: **never cached** — always re-attempt upstream.
- `429`: **passed through** to the client (including the upstream `Retry-After`), **not cached**.
- Requests carrying a `Range` header **bypass** the cache entirely (forwarded and returned, not stored), to avoid storing/serving partial bodies.

## Single-flight

Per-instance request coalescing: concurrent requests for the same cache key share a single in-flight upstream fetch, so a cold key under a thundering herd produces one upstream call, not N.

> Cross-replica note: single-flight is per-instance. With multiple replicas, up to one in-flight fetch per replica is possible for the same cold key. This is an acceptable, bounded amplification at the current fleet/replica ratio; a cross-replica lock (e.g. a short Redis `SET NX` lease) can be added later if needed.

## Music Assistant Integration

Integration is **env-gated** in Music Assistant via `MASS_PUBLIC_PROXY_BASE`:

- When set (e.g. `http://localhost:3002`), MA transparently routes the nine allowlisted public hosts through `<MASS_PUBLIC_PROXY_BASE>/v1/<provider>/...` instead of calling them directly.
- When unset, MA calls the upstreams directly — the proxy is a transparent optimization, never a hard dependency.

**Implementation (single chokepoint, not 9 file edits).** Rather than rewriting each provider's hardcoded base URL (fragile, and `radiobrowser`'s URL is library-managed), MA is patched at the one place every provider shares — the `aiohttp` session factory in `music_assistant/helpers/aiohttp_client.py`. A new helper `music_assistant/helpers/public_proxy.py` holds a host→provider allowlist and `maybe_rewrite_public_url()`, and the session factory returns a thin `MassClientSession(aiohttp.ClientSession)` whose `_request()` rewrites matching URLs. This:

- Covers all nine providers (including the library-driven `radiobrowser`, whose rotating `*.api.radio-browser.info` mirror hosts are matched by suffix) through the shared `mass.http_session`.
- Leaves **private/auth** hosts (Spotify, Tidal, Qobuz, …) and **MusicBrainz** (OHF mirror) completely untouched — their traffic is never sent to the shared cache.
- Requires **no changes to MA's parsing code** — the proxy is byte-transparent; only the request URL host changes.

This patch is local-only for integration testing (kept under `.local/ma-server`, never committed/pushed). It is small and self-contained, so it is straightforward to propose upstream later.

## Security Hardening

- **No secret in loggable material.** The upstream URL is built in two variants: the real one (used only for the network call) and a redacted one (injected key replaced with `REDACTED`) used for all logs, exceptions, and the Redis `upstream` audit field. Error tooling (Sentry etc.) can therefore never capture a live key.
- **Bounded download size.** `MAX_FETCH_BYTES` (default 100 MiB) is a hard cap on how many bytes are read from an upstream response; the fetch is aborted beyond it. This is distinct from `MAX_CACHEABLE_BYTES`, which only decides whether a fully fetched response is *stored*.
- **Bounded metrics cardinality.** Requests for unknown providers are counted under a constant `unknown` bucket, never under the raw client-supplied string — otherwise the in-memory counter map could be grown without bound.
- **Cache/URL path parity.** The same slash-collapsing normalization is applied to the path both when deriving the cache key and when building the upstream URL, so two requests can never share a key while fetching different upstream resources.
- **Rate limiting is external.** The app itself has no per-IP throttling; production deployments must sit behind an edge that enforces it — in the intended deployment, Cloudflare rate-limiting/WAF rules in front of the `cloudflared` tunnel (set per-IP limits generously to tolerate CGNAT users sharing a carrier IP, and keep `/metrics` and the health endpoints out of public reach). Because cache keys derive from client-controlled URLs, the cache store must run with a memory bound and eviction (e.g. Valkey `maxmemory` + `allkeys-lru`, as in `docker-compose.yml`) so unique-URL floods degrade into evictions rather than unbounded growth.
- **Swagger UI is dev-only.** The `/api` docs endpoint is only mounted when `NODE_ENV !== 'production'`.

## Risks & Edge Cases

- **Compression truthfulness.** The proxy requests standard compression upstream but fetch decodes bodies transparently, and `Content-Encoding` is never stored — the stored bytes are always the decoded representation. We must never store a `Content-Encoding` header that doesn't match the stored bytes.
- **Large binaries.** `archive.org` (and others) can return large media. `MAX_CACHEABLE_BYTES` caps what we store; oversized responses pass through uncached.
- **Set-Cookie leakage.** Shared cache must never replay a `Set-Cookie` to other clients — it is stripped before storage.
- **`Vary`.** A naive shared cache can serve the wrong representation under `Vary`. We pin the varying dimensions we support into the key (`Accept`, `Accept-Language`) and force `identity` encoding; other `Vary` values are a known limitation to watch.
- **HTTP-only fanarttv.** `webservice.fanart.tv` is plain HTTP; outbound to it is not TLS-protected. The injected `api_key` is a shared app-level key, not a user secret, which bounds the exposure.
- **TheAudioDB key-in-path.** v1 embeds the key in the path; the canonicalization must avoid persisting/leaking that key into logs or the visible key material, and treat the v2 `X-API-KEY` header as injected-and-excluded.
- **Redirect following.** Upstream 3xx redirects are followed without re-validating the target host against the allowlist. Redirect targets are controlled by the (trusted, allowlisted) upstreams, so this is not client-exploitable, but a compromised upstream — or a MITM on the plain-HTTP fanarttv leg — could steer a fetch elsewhere. Validating redirect targets is a candidate hardening step.

## Deployment

Intended OHF deployment (documented for later; **out of local-dev scope**):

- **Compute:** a Scaleway bare-metal host running the app and Valkey containers.
- **Ingress:** the host is not exposed directly — traffic enters exclusively through a Cloudflare Tunnel (`cloudflared`), so no inbound ports are open on the machine. Cloudflare terminates TLS at the edge and is where per-IP rate limiting / WAF rules are enforced (see Security Hardening). Optional Cloudflare Cache Rules can additionally serve repeat hits from the edge.
- **Cache:** Valkey (Redis-compatible) as the shared cache store, colocated on the host with `maxmemory` + `allkeys-lru` (as in `docker-compose.yml`).
- **Delivery:** the container image is published to GHCR on release; deployment to the host is driven by Ansible, which pulls the released image.

Local development uses `docker compose up -d redis` plus `mise dev`.

## Observability

- **Logs:** structured JSON via pino (`LOG_NAME`, `LOG_LEVEL`).
- **Metrics:** in-memory per-provider counters (hits, misses, coalesced, upstream errors, rejected, bypass) served as a JSON snapshot at `GET /metrics`. Prometheus-format export is a candidate follow-up.
- **Health:** `/__heartbeat__`, `/__lbheartbeat__`, `/__version__`.
- **Errors:** Sentry via `@sentry/nestjs` (`SENTRY_DSN`; disabled when unset). Errors only by default (`SENTRY_TRACES_SAMPLE_RATE=0`), and http breadcrumbs/URLs are scrubbed of injected key parameters before sending, matching the app's log-redaction policy.
- **Dashboards:** Grafana per OHF standards.
