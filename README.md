# Music Assistant Proxy

> [!WARNING]
> **Work in progress.** This project is under active development and not fully tested yet — expect rough edges and breaking changes. It is not yet deployed for the Music Assistant fleet.

A transparent, shared caching reverse-proxy that sits in front of the public/anonymous third-party music-metadata APIs used by [Music Assistant](https://www.music-assistant.io/). Built with NestJS + TypeScript.

## What & Why

Every Music Assistant install calls third-party metadata APIs directly. With thousands of installs, the same public endpoints get hammered independently and quickly rate-limited, and the providers that need an app key cannot be offered to everyone without handing that key out.

This proxy lets the whole fleet share one cached payload per request and keeps the app keys server-side.

- **One cache for the fleet.** A **HIT** replays the stored bytes, status and content headers. A **MISS** goes to the provider once (concurrent requests for the same key share the fetch), is stored in Valkey and returned. Payloads are never transformed or merged.
- **Server-side credentials.** The proxy injects its own app-level keys and mints its own Spotify and Tidal app tokens. It refuses any credential a client sends, and never forwards a user's token.
- **Every client is known.** Each install registers an Ed25519 key and exchanges a signed assertion for a 15-minute proxy token. Each upstream fetch a client leads costs it budget points; hits and coalesced requests are free. New keys start with a smaller budget.
- **Policy per endpoint.** A per-provider policy table sets how long each kind of answer is fresh, what a miss costs, how long a not-found is kept, and how long an expired entry may still be served when the provider fails.

The client contract (routes, auth flow, status codes, headers, budget) is [docs/INTERFACE.md](docs/INTERFACE.md).

## Architecture

```
MA install ──TLS──▶ nginx ──▶ 4–6 app workers per node ──▶ provider APIs
                              │        │         │
                              ▼        ▼         ▼
                         cache Valkey  state Valkey  Postgres
                         (allkeys-lfu) (noeviction)  (registrations)
```

- **nginx** terminates TLS, spreads requests over the local workers with `hash $request_uri consistent` (so one URL lands on one worker and its single-flight), and keeps everything but `/register`, `/token` and `/v1/` off the public internet. Reference: [docs/deploy/nginx.reference.conf](docs/deploy/nginx.reference.conf).
- **Cache Valkey** holds cached responses only. Losing it costs hit rate, never correctness.
- **State Valkey** (`noeviction`) holds budgets, per-address limits, assertion replay ids, the revoked-client mirror and registrations queued during a Postgres outage.
- **Postgres** holds the `registrations` table. The app reads it through a replica, writes the primary, and fails open when it is unreachable (see the runbook).

More: the full design in [docs/DESIGN.md](docs/DESIGN.md) and the C4 model in [docs/architecture/](docs/architecture/) (LikeC4 sources, render with [`likec4`](https://likec4.dev/)).

Routes:

| Route | Auth | Purpose |
| --- | --- | --- |
| `POST /register` | public | Register a client key (RFC 7591) |
| `POST /token` | public | Exchange a signed assertion for a proxy token |
| `GET /v1/aggregate/{artist\|album\|track}?<evidence>` | proxy token | One item's MusicBrainz answers, in Music Assistant's lookup order ([INTERFACE.md](docs/INTERFACE.md#4-look-an-item-up-get-v1aggregatekind)) |
| `GET`/`HEAD /v1/<provider>/<upstream-path>?<query>` | proxy token | The proxy |
| `/__heartbeat__`, `/__lbheartbeat__`, `/__version__`, `/__exception__`, `/metrics` | public | Operations; nginx denies them on the public edge |
| `/api` | public | Swagger UI, in development or with `SWAGGER_ENABLED=true` |

Every route is behind the token guard unless it is marked public; there is no switch that turns it off. `/__version__` reports the version from `package.json` and the commit from `GIT_COMMIT`; stamp that variable at build or deploy time or it reports `dev`. Default port: `3002`.

## Provider Allowlist (v1)

> MusicBrainz is not on this route. The OHF mirror is the internal provider `musicbrainz` (`/ws/2/` only, 7 days fresh, miss cost 1): only `GET /v1/aggregate/{kind}` reaches it, and `/v1/musicbrainz/...` answers `404` like an unknown provider. The aggregate's misses are capped for the whole deployment (100 a minute, 70 of them for background work, by default).

| Provider key   | Upstream base URL                   | Default TTL | Miss cost | Injected key            |
| -------------- | ----------------------------------- | ----------- | --------- | ----------------------- |
| `theaudiodb`   | https://www.theaudiodb.com          | 30d         | 3         | `X-API-KEY` header      |
| `fanarttv`     | https://webservice.fanart.tv        | 30d         | 1         | `api_key` query         |
| `lrclib`       | https://lrclib.net                  | 14d         | 1         | none                    |
| `tunein`       | https://opml.radiotime.com          | 1h          | 1         | none                    |
| `radioparadise`| https://api.radioparadise.com       | 7d          | 1         | none                    |
| `itunes`       | https://itunes.apple.com            | 30d         | 1         | none                    |
| `archive`      | https://archive.org                 | 7d          | 1         | none                    |
| `phishin`      | https://phish.in                    | 7d          | 1         | none                    |
| `radiobrowser` | https://all.api.radio-browser.info  | 1d          | 1         | none                    |
| `applemusic`   | https://api.music.apple.com         | 24h         | 2         | `Authorization: Bearer` |
| `lastfm`       | https://ws.audioscrobbler.com       | 7d          | 5         | `api_key` query         |
| `acoustid`     | https://api.acoustid.org            | 90d         | 5         | `client` query          |
| `qobuz`        | https://www.qobuz.com               | 30d         | 1         | `X-App-Id` header       |
| `spotify`      | https://api.spotify.com             | 6h          | 2         | minted app token        |
| `tidal`        | https://openapi.tidal.com           | 24h         | 2         | minted app token        |

"Default TTL" is the provider's default policy row; per-path rows (search, code lookups, item details, playlists, Radio Paradise now-playing at 30 seconds) set their own. "Miss cost" is the budget points one upstream fetch costs the client that leads it, before the new-key ramp.

Injected keys are shared **app-level** keys, never per-user credentials. Eight of the fifteen providers are credentialed; the other seven are anonymous. `spotify` and `tidal` carry a bearer token the proxy mints for itself with the OAuth client-credentials grant (`SPOTIFY_CLIENT_ID`/`SPOTIFY_CLIENT_SECRET`, `TIDAL_APP_CLIENT_ID`/`TIDAL_APP_CLIENT_SECRET`), never a user's token. The `theaudiodb` and `radiobrowser` base URLs are pinned to the hosts that answer directly (`www.` and `all.`) so no credentialed request has to survive a redirect.

Each of the eight credentialed providers is limited to part of its host; anything else returns `404`:

- `theaudiodb`: `/api/v2/` only (v1 spells the key in the path and is refused - see the caveat below; the rest of the host is the web site)
- `fanarttv`: `/v3/` only
- `applemusic`: `/v1/catalog/` only (`/v1/me/` needs a per-user token this proxy does not hold)
- `lastfm`: `/2.0/` only, at most 4 upstream requests a second per egress address (`UPSTREAM_EGRESS_ID`)
- `acoustid`: `/v2/lookup` only
- `qobuz`: `/api.json/0.2/` only, minus `user/login`, `user/logout`, the `favorite/*` and `playlist/*` mutations, and `track/getFileUrl`
- `spotify`: `/v1/albums`, `/v1/artists`, `/v1/tracks` and `/v1/search`, plus `/v1/playlists/{id}` and its `/tracks`, `/items` and `/images` only. Nothing under `/v1/me`, `/v1/users` or `/v1/browse`, no player or library. A private playlist answers `404` to the app token (cached for an hour); call Spotify directly with the user's token for it.
- `tidal`: `/v2/albums`, `/v2/artists`, `/v2/tracks`, `/v2/searchResults` and `/v2/searchSuggestions` only; plus `/v2/playlists` (the collection and single playlists) unless `TIDAL_PLAYLISTS_ENABLED=false` (a live check on 2026-11-14 showed that an app token reads public playlists and their items)

The anonymous `radiobrowser` provider is limited too: it serves the directory (`/json/countrycodes`, `/json/languages`, `/json/stations`, `/json/stats` and `/json/tags`) only, never the click counter `/json/url/`, which counts each caller's address once a day.

Two anonymous providers are limited too, because their hosts also serve audio files and the proxy never fetches or stores audio: `archive` serves `/advancedsearch.php` and `/metadata/` only, and `phishin` serves `/api/v2/` only.

The anonymous `tunein` provider serves `/Search.ashx` and `/Describe.ashx` only: searches and station details, never the stream URLs (`/Tune.ashx`) or the browse menus (`/Browse.ashx`), which can name a user.

A provider whose key is not configured is treated as **unknown** and returns `404`. It never falls back to forwarding a key the client supplied.

### Operational caveats

- **`qobuz` does not currently work.** Catalog reads answer `401 "User authentication is required"` upstream: the `X-App-Id` app credential is not enough, and Qobuz wants a per-user token the proxy does not hold. Because upstream `401`s from a credentialed provider are never relayed, every `qobuz` request comes back as a proxy-owned `502`. Do not route traffic to it.
- **Six providers override the upstream's cache directives.** `applemusic`, `phishin`, `archive` and `radioparadise` send `private`, `no-store` or `no-cache` on every response, and `spotify` and `tidal` answer one app token identically for every caller. Their policy rows are `fixed`, so their responses are stored for the row's TTL anyway (Apple Music catalog: 24 hours; search: 6 hours; Radio Paradise now-playing: 30 seconds). Every other provider still honours the upstream's directives. See "TTL Policy" in [docs/DESIGN.md](docs/DESIGN.md).
- **`TTL_FLOOR_<KEY>` sets a provider's default policy row only.** Remove `TTL_FLOOR_APPLEMUSIC` and `TTL_FLOOR_ACOUSTID` from an existing `.env`: the old 30-day values would override Apple Music's 24-hour and AcoustID's 90-day default rows.
- **Expired entries are served on upstream failure.** An entry past its freshness is kept for its row's stale window (7 days, 1 hour for search rows, none for Radio Paradise now-playing) and answered with `X-Cache: STALE` when the upstream fails, rate-limits, or the caller's budget is exhausted. The proxy sends its own `Cache-Control` and `Age`, never the upstream's.
- **The Apple Music token expires and is not renewed.** `APPLE_MUSIC_TOKEN` is a developer JWT valid for at most six months. The proxy warns at boot inside its last 30 days and logs an error once it has expired, `/metrics` reports `credentials.appleMusicTokenDaysToExpiry`, and `__heartbeat__` reports `appleMusicToken`. Mint a new one before it runs out: after that every `applemusic` miss is a `502`.
- **TheAudioDB v1 is not usable through the proxy.** v1 spells the API key as a path segment (`/api/v1/json/<key>/...`), and the proxy refuses any caller-supplied credential, including that one, with a `400`. It has its own TheAudioDB key and sends it as the v2 `X-API-KEY` header, so use `/api/v2/` endpoints. See "TheAudioDB v1 is refused" in [docs/DESIGN.md](docs/DESIGN.md).
- **`Range` requests are never cached.** Anonymous providers forward them straight through, uncached; the eight credentialed providers refuse them with the same `404` as an unknown provider, so the refusal does not reveal which keys this deployment holds. Look for the `bypassRefused` counter in `/metrics` rather than for a distinct status.
- **A Redis fault degrades, it does not fail the request.** A failed cache read is served as a miss; a failed cache write returns the response anyway. Both are logged (read at `warn`, write at `error`) and that log is the only signal - from the outside a broken cache looks like a cache with a poor hit rate.

The proxy is also given seven further Music Assistant secrets (the Deezer decrypt key, MA's two Tidal device-login pairs, and the Last.fm and Qobuz signing secrets) that it validates at startup and redacts from logs, but **never** injects into a request and never returns to a caller. See "Secret Custody" in [docs/DESIGN.md](docs/DESIGN.md).

## Prerequisites

This project uses [mise](https://mise.jdx.dev/) for managing tools and tasks. Install it first:

```bash
# macOS
brew install mise

# Or see https://mise.jdx.dev/getting-started.html for other methods
```

## Quick Start

```bash
# First-time setup: installs Node.js via mise and dependencies via pnpm, creates
# .env and fills in a local AUTH_SIGNING_JWK and IP_HASH_SALT
mise setup

# Edit .env with provider keys if needed

# Start the cache Valkey, the state Valkey and Postgres
docker compose up -d redis state postgres

# Create the schema (builds first)
mise migrate

# Run in development
mise dev
```

The whole stack in containers: `docker compose up -d` starts four services (`redis`, `state`, `postgres`, `app`) plus the one-shot `migrate` job, which must exit 0 before `app` starts. Every port is bound to `127.0.0.1`.

## Docker

```bash
mise docker:up      # Start with docker compose
mise docker:down    # Stop services
mise docker:logs    # View logs
mise docker:build   # Build image manually
```

## Configuration

All configuration is provided via environment variables. [`.env.example`](.env.example) lists every one with a working value for development (the defaults, except where it says otherwise), grouped as:

- **Application:** port, `LISTEN_HOST` (set `127.0.0.1` for a bare-metal worker behind nginx), logging, `SWAGGER_ENABLED`, Sentry.
- **Stores:** `REDIS_URL` (cache), `STATE_REDIS_URL` (state, a separate `noeviction` instance), `DATABASE_URL`, `DATABASE_REPLICA_URL`, `MIGRATE_DATABASE_URL` (read only by `dist/migrate.js`).
- **Authentication:** `AUTH_ISSUER`, `AUTH_SIGNING_JWK` (required), `AUTH_VERIFICATION_JWKS` (rotation), `AUTH_TOKEN_TTL_SECONDS`, `IP_HASH_SALT` (required), `TRUST_PROXY`, and the per-address limits `REGISTER_LIMIT_PER_HOUR`, `REGISTER_LIMIT_PER_DAY`, `REGISTER_BLOCK_SECONDS`, `TOKEN_LIMIT_PER_HOUR`.
- **Budget:** `BUDGET_POINTS_PER_MINUTE`, `BUDGET_BURST_POINTS`, `BUDGET_BURST_WINDOW_SECONDS`, `BUDGET_BLOCK_SECONDS`, and `BUDGET_RAMP_EXEMPT_UNTIL` (keys registered before this date get the full budget at once instead of the new-key ramp; 2027-02-01 when unset).
- **Aggregate and MusicBrainz:** `AGGREGATE_MAX_POINTS` (12), `AGGREGATE_DEADLINE_MS` (5000), `MUSICBRAINZ_BASE_URL` (the OHF mirror when unset), the fleet cap `MUSICBRAINZ_FLEET_MISSES_PER_MINUTE` (100) and `MUSICBRAINZ_FLEET_BACKGROUND_PER_MINUTE` (70); while the state Valkey is down, mirror misses are refused.
- **Outbound:** User-Agent, timeout, download and storage caps, and `UPSTREAM_EGRESS_ID` (workers behind one outgoing address share Last.fm's 4 requests a second; unset, the whole deployment shares them).
- **Provider credentials,** in three groups: six injected into upstream requests, four used only to mint the proxy's own Spotify and Tidal app tokens, and seven held but never sent anywhere. All are optional; leaving an injected or minting one unset takes that provider out of service (`404`). `TIDAL_PLAYLISTS_ENABLED=false` removes Tidal playlists. The Tidal minting pair may be the same client as MA's device-login pair.
- **TTL overrides:** `TTL_FLOOR_<KEY>` sets a provider's default policy row.
- **Build metadata:** `GIT_COMMIT`.

Error reporting is off unless `SENTRY_DSN` is set. It can be set in `.env`.

## Security & Operational Notes

- Every `/v1/**` request needs a proxy token. Per-address limits guard `/register` and `/token`, and a per-client budget guards upstream misses. nginx in front may add its own `limit_req` on those two routes as a second layer, and must hold a per-address ceiling on `/v1/`: a request that leads no upstream fetch costs no budget, so only the edge bounds how fast one address sends them (see [`docs/deploy/nginx.reference.conf`](docs/deploy/nginx.reference.conf)).
- The proxy only ever talks to the allowlisted provider hosts; the client controls the path and query, never the host.
- Routes are case-sensitive and the upstream path is read only from directly after `/v1/<provider>/`, so `/METRICS` or `/V1/...` do not route. Edge rules can match the documented spellings exactly.
- All configured secret values are redacted from logs, exceptions, Sentry events and stored cache metadata, and no credential can reach a cache key. Minted tokens are never stored.
- No application log line and no nginx access log line keeps what a client looked up: a URL there keeps only the endpoint words of its path and the names of known query parameters (`/v1/spotify/v1/albums/<id>?market=<v>`), and no line quotes an upstream's error body. nginx's error log is the exception: it records the full request line of a request that failed at a worker, so it needs restricted access, short retention and filtering before export.
- A request that carries credential material of its own is refused with `400`: a provider or user bearer token, a known key parameter, a known key header, or - for a provider that documents a key at a fixed path position, today only `theaudiodb` v1 - a credential path segment. Matching is case-insensitive and tolerant of spelling tricks. The error names the parameter, header or position; it never echoes the value. The check runs before the provider is resolved, so it answers identically whether or not this deployment holds that provider's key.
- An unknown provider, an unconfigured one and a path outside an allowlist all answer the same `404`, byte for byte.
- For credentialed providers, upstream `401`/`403` become a proxy-owned `502`, upstream error bodies are replaced, and the `Retry-After` of a `429` is rounded up to the next of 5, 15, 30, 60, 120 or 300 seconds (enough to back off by, too coarse to read the shared key's quota from), so callers cannot use the proxy to probe the state of a shared key.
- Upstream downloads are hard-capped by `MAX_FETCH_BYTES` (default 100 MiB) each and by `MAX_DOWNLOADING_BYTES` (default 512 MiB) for all downloads in progress in one worker; `MAX_CACHEABLE_BYTES` separately caps what gets stored.
- Redirects are followed by the proxy itself: injected credentials are not sent past the provider's own origin, and a redirect to an internal address or from `https` to `http` is refused.
- Run the cache Valkey with a memory bound and eviction (`maxmemory` + `allkeys-lfu`, see `docker-compose.yml`), since cache keys derive from client-controlled URLs. Run the state Valkey with `noeviction`: evicting a budget or a replay id would quietly lift a limit.
- Never publish a Valkey, Postgres or app port on a public interface: Docker's published ports bypass host firewalls. The dev compose binds every port to `127.0.0.1`.

Procedures for a Postgres or state Valkey outage, revoking a client, rotating the signing key or the Apple Music token, migrations and database roles are in [docs/RUNBOOK.md](docs/RUNBOOK.md). See the "Security Hardening" section of [docs/DESIGN.md](docs/DESIGN.md) for details, and [SECURITY.md](SECURITY.md) for how to report vulnerabilities.

## Available Tasks

Run `mise run` to see all tasks. The ones used most:

| Task | What it does |
| --- | --- |
| `mise setup` | Install tools and dependencies, create `.env` |
| `mise dev` | Run the app in watch mode |
| `mise migrate` | Build, then apply pending database migrations (`node dist/migrate.js`) |
| `mise test` | Default test suite (no external services) |
| `mise run test:real` | Specs against real Postgres and Valkey (start them with compose first) |
| `mise ci` | Lint, typecheck, test, build. CI runs the same, plus a dependency audit and the real-services suite (`mise run test:real`) |

## Contributing

This project uses [Conventional Commits](https://www.conventionalcommits.org/) and [Release Please](https://github.com/googleapis/release-please) for automated versioning. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full development and release workflow.
