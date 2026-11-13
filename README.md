# Music Assistant Proxy

> [!WARNING]
> **Work in progress.** This project is under active development and not fully tested yet — expect rough edges and breaking changes. It is not yet deployed for the Music Assistant fleet.

A transparent, shared caching reverse-proxy that sits in front of the public/anonymous third-party music-metadata APIs used by [Music Assistant](https://www.music-assistant.io/). Built with NestJS + TypeScript.

## What & Why

Every Music Assistant install currently calls these third-party metadata APIs directly. With thousands of installs in the fleet, the same public endpoints get hammered independently and quickly rate-limited.

This proxy lets the whole fleet share one cached payload. It is **transparent**: it never transforms, merges, or mixes payloads.

- On a cache **HIT**, it replays the exact stored bytes, status, and content-headers.
- On a cache **MISS**, it forwards the request to the real upstream, stores the response in Redis/Valkey, and returns it.

Only the cache TTL is managed: the proxy honors the upstream `Cache-Control`/`Expires`, and applies a per-provider floor when the upstream value is absent or too short.

## Architecture

See the C4 model in [docs/architecture/](docs/architecture/) (LikeC4 sources — render with [`likec4`](https://likec4.dev/)) and the full design document in [docs/DESIGN.md](docs/DESIGN.md) for system architecture documentation.

Routing uses a path-prefix allowlist:

```
GET /v1/<provider>/<upstream-path>?<query>
```

Health endpoints: `/__heartbeat__`, `/__lbheartbeat__`, `/__version__`. Metrics: `GET /metrics`. Default port: `3002`.

`/__version__` reports the version from `package.json` and the commit from `GIT_COMMIT`; stamp that variable at build or deploy time or it reports `dev`. None of these endpoints is authenticated - the app has no guards at all, so the edge in front of it must keep `/metrics`, `/api` and the health endpoints off the public internet.

## Provider Allowlist (v1)

> MusicBrainz is intentionally **excluded** - OHF runs its own dedicated mirror.

| Provider key   | Upstream base URL                   | TTL floor | Injected key            |
| -------------- | ----------------------------------- | --------- | ----------------------- |
| `theaudiodb`   | https://www.theaudiodb.com          | 30d       | `X-API-KEY` header      |
| `fanarttv`     | https://webservice.fanart.tv        | 30d       | `api_key` query         |
| `lrclib`       | https://lrclib.net                  | 14d       | none                    |
| `tunein`       | https://opml.radiotime.com          | 1h        | none                    |
| `radioparadise`| https://api.radioparadise.com       | 7d        | none                    |
| `itunes`       | https://itunes.apple.com            | 30d       | none                    |
| `archive`      | https://archive.org                 | 7d        | none                    |
| `phishin`      | https://phish.in                    | 7d        | none                    |
| `radiobrowser` | https://all.api.radio-browser.info  | 1d        | none                    |
| `applemusic`   | https://api.music.apple.com         | 24h       | `Authorization: Bearer` |
| `lastfm`       | https://ws.audioscrobbler.com       | 7d        | `api_key` query         |
| `acoustid`     | https://api.acoustid.org            | 90d       | `client` query          |
| `qobuz`        | https://www.qobuz.com               | 30d       | `X-App-Id` header       |
| `spotify`      | https://api.spotify.com             | 6h        | minted app token        |
| `tidal`        | https://openapi.tidal.com           | 24h       | minted app token        |

Injected keys are shared **app-level** keys, never per-user credentials. Eight of the fifteen providers are credentialed; the other seven are anonymous. `spotify` and `tidal` carry a bearer token the proxy mints for itself with the OAuth client-credentials grant (`SPOTIFY_CLIENT_ID`/`SPOTIFY_CLIENT_SECRET`, `TIDAL_APP_CLIENT_ID`/`TIDAL_APP_CLIENT_SECRET`), never a user's token. The `theaudiodb` and `radiobrowser` base URLs are pinned to the hosts that answer directly (`www.` and `all.`) so no credentialed request has to survive a redirect.

Each of the eight credentialed providers is limited to part of its host; anything else returns `404`:

- `theaudiodb`: `/api/v2/` only (v1 spells the key in the path and is refused - see the caveat below; the rest of the host is the web site)
- `fanarttv`: `/v3/` only
- `applemusic`: `/v1/catalog/` only (`/v1/me/` needs a per-user token this proxy does not hold)
- `lastfm`: `/2.0/` only
- `acoustid`: `/v2/lookup` only
- `qobuz`: `/api.json/0.2/` only, minus `user/login`, `user/logout`, the `favorite/*` and `playlist/*` mutations, and `track/getFileUrl`
- `spotify`: `/v1/albums`, `/v1/artists`, `/v1/tracks` and `/v1/search`, plus `/v1/playlists/{id}` and its `/tracks`, `/items` and `/images` only. Nothing under `/v1/me`, `/v1/users` or `/v1/browse`, no player or library. A private playlist answers `404` to the app token (cached for an hour); call Spotify directly with the user's token for it.
- `tidal`: `/v2/albums`, `/v2/artists`, `/v2/tracks`, `/v2/searchResults/` and `/v2/searchSuggestions/` only; `/v2/playlists/` joins only with `TIDAL_PLAYLISTS_ENABLED=true`, which stays off until a live check shows an app token can read public playlists

A provider whose key is not configured is treated as **unknown** and returns `404`. It never falls back to forwarding a key the client supplied.

### Operational caveats

- **`qobuz` does not currently work.** Catalog reads answer `401 "User authentication is required"` upstream: the `X-App-Id` app credential is not enough, and Qobuz wants a per-user token the proxy does not hold. Because upstream `401`s from a credentialed provider are never relayed, every `qobuz` request comes back as a proxy-owned `502`. Do not route traffic to it.
- **Six providers override the upstream's cache directives.** `applemusic`, `phishin`, `archive` and `radioparadise` send `private`, `no-store` or `no-cache` on every response, and `spotify` and `tidal` answer one app token identically for every caller. Their policy rows are `fixed`, so their responses are stored for the row's TTL anyway (Apple Music catalog: 24 hours; search: 6 hours). Every other provider still honours the upstream's directives. See "TTL Policy" in [docs/DESIGN.md](docs/DESIGN.md).
- **`TTL_FLOOR_<KEY>` sets a provider's default policy row only.** Remove `TTL_FLOOR_APPLEMUSIC` and `TTL_FLOOR_ACOUSTID` from an existing `.env`: the old 30-day values would override Apple Music's 24-hour and AcoustID's 90-day default rows.
- **Expired entries are served on upstream failure.** An entry past its freshness is kept for its row's stale window (7 days, 1 hour for search rows) and answered with `X-Cache: STALE` when the upstream fails, rate-limits, or the caller's budget is exhausted. The proxy sends its own `Cache-Control` and `Age`, never the upstream's.
- **The Apple Music token expires and is not renewed.** `APPLE_MUSIC_TOKEN` is a developer JWT valid for at most six months. The proxy warns at boot inside its last 30 days and logs an error once it has expired, `/metrics` reports `credentials.appleMusicTokenDaysToExpiry`, and `__heartbeat__` reports `appleMusicToken`. Mint a new one before it runs out: after that every `applemusic` miss is a `502`.
- **TheAudioDB v1 is not usable through the proxy.** v1 spells the API key as a path segment (`/api/v1/json/<key>/...`), and the proxy refuses any caller-supplied credential, including that one, with a `400`. It has its own TheAudioDB key and sends it as the v2 `X-API-KEY` header, so use `/api/v2/` endpoints. See "TheAudioDB v1 is refused" in [docs/DESIGN.md](docs/DESIGN.md).
- **`Range` requests are never cached.** Anonymous providers forward them straight through, uncached; the eight credentialed providers refuse them with the same `404` as an unknown provider, so the refusal does not reveal which keys this deployment holds. Look for the `bypassRefused` counter in `/metrics` rather than for a distinct status.
- **A Redis fault degrades, it does not fail the request.** A failed cache read is served as a miss; a failed cache write returns the response anyway. Both are logged (read at `warn`, write at `error`) and that log is the only signal - from the outside a broken cache looks like a cache with a poor hit rate.

The proxy is also given eight further Music Assistant secrets (Deezer, Spotify, Tidal, and the Last.fm and Qobuz signing secrets) that it validates at startup and redacts from logs, but **never** injects into a request and never returns to a caller. See "Secret Custody" in [docs/DESIGN.md](docs/DESIGN.md).

## Prerequisites

This project uses [mise](https://mise.jdx.dev/) for managing tools and tasks. Install it first:

```bash
# macOS
brew install mise

# Or see https://mise.jdx.dev/getting-started.html for other methods
```

## Quick Start

```bash
# First-time setup (installs Node.js via mise, dependencies via pnpm, creates .env)
mise setup

# Edit .env with your configuration if needed

# Start the cache store
docker compose up -d redis

# Run in development
mise dev
```

## Docker

```bash
mise docker:up      # Start with docker compose
mise docker:down    # Stop services
mise docker:logs    # View logs
mise docker:build   # Build image manually
```

## Configuration

All configuration is provided via environment variables. See [`.env.example`](.env.example) for the full list, including the Redis/Valkey connection, outbound behavior (timeouts, User-Agent, cache size cap), per-provider TTL floor overrides, `SWAGGER_ENABLED` (opt in to the `/api` docs from a production-mode process) and `GIT_COMMIT` (stamped at build or deploy time and reported by `/__version__`).

The 14 provider secrets are grouped there into two blocks: the six injected into upstream requests, and the eight that are only held (validated at startup and redacted from logs, never sent anywhere). All of them are optional; leaving an injected one unset simply takes that provider out of service (`404`).

Error reporting is off unless `SENTRY_DSN` is set. Setting it **in `.env` now works**; it previously did not, because the Sentry preload runs before the config module reads that file, so a DSN configured there was silently ignored and the app ran with error reporting inert. If you set one in `.env` before, check that events are actually arriving.

## Security & Operational Notes

- The proxy only ever talks to the allowlisted provider hosts; the client controls the path and query, never the host.
- Routes are case-sensitive and the upstream path is read only from directly after `/v1/<provider>/`, so `/METRICS` or `/V1/...` do not route. Edge rules can match the documented spellings exactly.
- All 14 configured secret values are redacted from logs, exceptions, Sentry events and stored cache metadata, and no credential can reach a cache key.
- A request that carries credential material of its own is refused with `400`: a known key parameter, a known key header, or - for a provider that documents a key at a fixed path position, today only `theaudiodb` v1 - a credential path segment. Matching is case-insensitive and tolerant of spelling tricks. The error names the parameter, header or position; it never echoes the value. The check runs before the provider is resolved, so it answers identically whether or not this deployment holds that provider's key.
- For credentialed providers, upstream `401`/`403` become a proxy-owned `502`, upstream error bodies are replaced, and `Retry-After` is dropped from `429`, so callers cannot use the proxy to probe the state of a shared key.
- Upstream downloads are hard-capped by `MAX_FETCH_BYTES` (default 100 MiB); `MAX_CACHEABLE_BYTES` separately caps what gets stored.
- The app has **no built-in rate limiting** - run it behind an edge that enforces per-IP limits (in the OHF deployment: Cloudflare rate-limiting rules in front of a `cloudflared` tunnel).
- Run the cache store with a memory bound and eviction (`maxmemory` + `allkeys-lru`, see `docker-compose.yml`) since cache keys derive from client-controlled URLs.
- Never publish the Valkey or app port on a public interface: Docker's published ports bypass host firewalls. The dev compose binds both to `127.0.0.1`.

See the "Security Hardening" section of [docs/DESIGN.md](docs/DESIGN.md) for details, and [SECURITY.md](SECURITY.md) for how to report vulnerabilities.

## Available Tasks

Run `mise run` to see all available tasks.

## Contributing

This project uses [Conventional Commits](https://www.conventionalcommits.org/) and [Release Please](https://github.com/googleapis/release-please) for automated versioning. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full development and release workflow.
