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

## Provider Allowlist (v1)

> MusicBrainz is intentionally **excluded** — OHF runs its own dedicated mirror.

| Provider key   | Upstream base URL                   | TTL floor |
| -------------- | ----------------------------------- | --------- |
| `theaudiodb`   | https://theaudiodb.com              | 30d       |
| `fanarttv`     | http://webservice.fanart.tv         | 30d       |
| `lrclib`       | https://lrclib.net                  | 14d       |
| `tunein`       | https://opml.radiotime.com          | 1h        |
| `radioparadise`| https://api.radioparadise.com       | 7d        |
| `itunes`       | https://itunes.apple.com            | 30d       |
| `archive`      | https://archive.org                 | 7d        |
| `phishin`      | https://phish.in                    | 7d        |
| `radiobrowser` | https://api.radio-browser.info      | 1d        |

Shared app-level API keys are injected server-side (these are **not** user secrets):

- `theaudiodb`: `X-API-KEY` header on v2 (v1 embeds the key in the path already)
- `fanarttv`: `api_key` query parameter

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

All configuration is provided via environment variables. See [`.env.example`](.env.example) for the full list of variables, including the Redis/Valkey connection, outbound behavior (timeouts, User-Agent, cache size cap), the shared app-level API keys, and per-provider TTL floor overrides.

## Security & Operational Notes

- The proxy only ever talks to the allowlisted provider hosts; the client controls the path and query, never the host.
- Injected provider keys are excluded from cache keys and redacted in logs, exceptions, and stored cache metadata.
- Upstream downloads are hard-capped by `MAX_FETCH_BYTES` (default 100 MiB); `MAX_CACHEABLE_BYTES` separately caps what gets stored.
- The app has **no built-in rate limiting** — run it behind an edge that enforces per-IP limits (in the OHF deployment: Cloudflare rate-limiting rules in front of a `cloudflared` tunnel).
- Run the cache store with a memory bound and eviction (`maxmemory` + `allkeys-lru`, see `docker-compose.yml`) since cache keys derive from client-controlled URLs.

See the "Security Hardening" section of [docs/DESIGN.md](docs/DESIGN.md) for details, and [SECURITY.md](SECURITY.md) for how to report vulnerabilities.

## Available Tasks

Run `mise run` to see all available tasks.

## Contributing

This project uses [Conventional Commits](https://www.conventionalcommits.org/) and [Release Please](https://github.com/googleapis/release-please) for automated versioning. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full development and release workflow.
