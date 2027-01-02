# Music Assistant Proxy

A shared caching proxy in front of the public music-metadata and catalog APIs that [Music Assistant](https://www.music-assistant.io/) uses. The Open Home Foundation hosts it at `https://proxy.music-assistant.io`. It is built with NestJS and TypeScript.

## Why it exists

- Every Music Assistant install asks the same services the same questions. Thousands of installs doing that on their own run into the services' rate limits.
- Some services need an app-level API key. That key cannot be handed to every install.

The proxy answers each request once for everyone and keeps the app keys on the server.

## How Music Assistant uses it

Music Assistant sends shared, public lookups through the proxy: catalog searches, artist and album details, artwork, lyrics and radio directories. Each answer is cached once and shared by every install. A user's own library, playlists and playback stay between the install and the service, and the app-level API keys live on the proxy, so an install never sends a provider key or a user's token to it.

The contract an install codes against is [docs/INTERFACE.md](docs/INTERFACE.md). Its section [What MA keeps calling directly](docs/INTERFACE.md#what-ma-keeps-calling-directly) lists what never goes through the proxy.

## How it works

- **Known clients.** Each install registers its own Ed25519 key and exchanges a signed assertion for a short-lived proxy token. Every `/v1/` request needs that token.
- **One cache for everyone.** A hit replays the stored answer. A miss goes to the service, is stored, and is shared with the requests for the same answer that arrive meanwhile.
- **Spotify catalog.** Workers can [batch compatible requests and populate Valkey asynchronously](docs/RUNBOOK.md#spotify-batching-rollout). Both options default off. Individual item bytes are preserved when composing collections.
- **A budget per client.** Each fetch a client starts costs it points; hits and shared fetches are free. Outside a rollout window, a new key starts with a smaller budget.
- **Policy per endpoint.** A table per provider sets how long an answer stays fresh, and how long an expired copy may be served while the service fails.
- **The aggregate.** `GET /v1/aggregate/{kind}` answers one artist, album or track lookup from the Open Home Foundation's MusicBrainz mirror, in one request.

```
MA install ──TLS──▶ nginx ──▶ app workers ──▶ provider APIs
                                   │
                cache Valkey · state Valkey · Postgres
```

- **nginx** terminates TLS, spreads requests over the workers (one proxied URL always reaches the same worker) and keeps the operational endpoints off the public internet.
- **Cache Valkey** holds cached answers only. Losing it costs hit rate, not correctness.
- **State Valkey** holds budgets, rate limits and other state the workers share.
- **Postgres** holds the client registrations.

The full design is in [docs/DESIGN.md](docs/DESIGN.md), and the C4 model in [docs/architecture/](docs/architecture/) (LikeC4 sources, render with [`likec4`](https://likec4.dev/)).

## Routes

| Route                                                                              | Purpose                                                   |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `POST /register`                                                                   | Register a client key                                     |
| `POST /token`                                                                      | Exchange a signed assertion for a proxy token             |
| `GET /v1/aggregate/{artist\|album\|track}`                                         | One item's MusicBrainz lookups in one answer              |
| `GET` / `HEAD /v1/<provider>/<upstream-path>`                                      | A request to one provider, through the cache              |
| `/__heartbeat__`, `/__lbheartbeat__`, `/__version__`, `/__exception__`, `/metrics` | Operations; nginx keeps them off the public internet      |
| `/api`                                                                             | Swagger UI, in development or with `SWAGGER_ENABLED=true` |

## Providers

| Provider key    | Service          | Credential the proxy adds |
| --------------- | ---------------- | ------------------------- |
| `theaudiodb`    | TheAudioDB       | App API key               |
| `fanarttv`      | fanart.tv        | App API key               |
| `lrclib`        | LRCLIB           | None                      |
| `tunein`        | TuneIn           | None                      |
| `radioparadise` | Radio Paradise   | None                      |
| `itunes`        | iTunes Search    | None                      |
| `archive`       | Internet Archive | None                      |
| `phishin`       | Phish.in         | None                      |
| `radiobrowser`  | Radio Browser    | None                      |
| `applemusic`    | Apple Music      | App developer token       |
| `lastfm`        | Last.fm          | App API key               |
| `acoustid`      | AcoustID         | App API key               |
| `qobuz`         | Qobuz            | App ID                    |
| `spotify`       | Spotify          | App token it mints itself |
| `tidal`         | Tidal            | App token it mints itself |
| `wikipedia`     | Wikipedia        | None                      |
| `wikidata`      | Wikidata         | None                      |

- The proxy only ever adds app-level credentials. It never holds or forwards a user's token.
- Most providers are limited to the paths a shared, metadata-only cache may serve. Any other path answers `404`.
- A provider whose credential is not configured answers the same `404` as an unknown one.
- `qobuz` does not work: Qobuz wants a user token for its catalog, which the proxy does not hold.
- MusicBrainz has no `/v1/` route. The proxy reads the mirror only for the aggregate.

Paths, cache times and miss costs per provider: [Providers and paths](docs/INTERFACE.md#providers-and-paths) in the interface, and [Provider Allowlist](docs/DESIGN.md#provider-allowlist-v1) and [TTL Policy](docs/DESIGN.md#ttl-policy) in the design.

## Running it locally

This project uses [mise](https://mise.jdx.dev/) for tools and tasks. Install it first (`brew install mise` on macOS, or see the [mise docs](https://mise.jdx.dev/getting-started.html)).

```bash
# Install Node.js and the dependencies, create .env with a local signing key and salt
mise setup

# Start the cache Valkey, the state Valkey and Postgres
docker compose up -d redis state postgres

# Build, then apply the database migrations
mise migrate

# Run the app in watch mode
mise dev
```

The app listens on port `3002`. `docker compose up -d` runs the whole stack in containers instead, with every port bound to `127.0.0.1`.

| Task                 | What it does                                                           |
| -------------------- | ---------------------------------------------------------------------- |
| `mise setup`         | Install tools and dependencies, create `.env`                          |
| `mise update`        | Refresh dependencies after a pull                                      |
| `mise dev`           | Run the app in watch mode                                              |
| `mise migrate`       | Build, then apply pending database migrations                          |
| `mise test`          | The default test suite, without external services                      |
| `mise run test:real` | Specs against real Postgres and Valkey (start them with compose first) |
| `mise ci`            | Lint, format check, typecheck, test, build and dependency audit        |

`mise run` lists every task.

## Configuration

All settings are environment variables. [`.env.example`](.env.example) lists every one with a short explanation, in these groups:

- Application
- Error reporting (Sentry)
- Cache and state stores
- Postgres
- Authentication
- Budget
- Aggregate and MusicBrainz
- Outbound requests
- Provider credentials: injected, used to mint app tokens, and held but never sent
- Per-provider TTL overrides
- Build metadata

`AUTH_SIGNING_JWK` and `IP_HASH_SALT` are required; `mise setup` fills in local values. Provider credentials are optional: a provider whose credential is missing answers `404`.

## Deployment and operations

- See the [worker metrics reference](docs/METRICS.md) for private Prometheus scraping and JSON compatibility.
- Releases are made with [Release Please](https://github.com/googleapis/release-please). The release workflow publishes the container image to GHCR and rolls it out to the Nomad job, running the migrations first.
- The production layout (nginx, workers, both Valkeys, Postgres) is in [Deployment](docs/DESIGN.md#deployment) in the design, with a reference nginx configuration in [docs/deploy/nginx.reference.conf](docs/deploy/nginx.reference.conf).
- Procedures for outages, revoking a client, rotating keys and tokens, and migrations are in [docs/RUNBOOK.md](docs/RUNBOOK.md).

## Security

- The proxy refuses any request that carries a credential of its own, such as an API key or a user's token.
- Secret values are redacted from logs, errors and stored cache metadata.
- Application logs do not keep what a client looked up.
- The operational endpoints need no token, so nginx keeps them off the public internet.

Details are in [Security Hardening](docs/DESIGN.md#security-hardening) in the design. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Documentation

- [docs/INTERFACE.md](docs/INTERFACE.md): the client contract (routes, authentication, status codes, headers, budget).
- [Registration rollout proposal](docs/REGISTRATION-ROLLOUT.md) for MA and proxy contributors, including cohort test vectors, retry behavior and deployment gates.
- [docs/DESIGN.md](docs/DESIGN.md): the design and the reasons behind it.
- [docs/RUNBOOK.md](docs/RUNBOOK.md): operating the proxy.
- [CONTRIBUTING.md](CONTRIBUTING.md): development setup, commit convention and releases.

## Contributing

This project uses [Conventional Commits](https://www.conventionalcommits.org/). See [CONTRIBUTING.md](CONTRIBUTING.md).
