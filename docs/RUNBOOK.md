# Music Assistant Proxy — Runbook

Procedures for operating the proxy. Each section says what you will see, what
recovers on its own, and what to do.

## Release and monitor the Nomad workers

The [release workflow](../.github/workflows/release.yml) publishes and attests the
image, then updates `server` and `migrate` together in the existing staging
`ma-proxy` job. Ansible owns the job definition, worker count and configuration.
Nomad handles the canary, rolling replacements and automatic rollback. Check
the deployment result and each worker's `/__version__` against the released
commit. The exporter was merged in `83c13e2`. A release must contain
that commit before collection can work. Do not infer production promotion from
a successful staging workflow.

Use the [OHF monitoring procedure](../observability/nomad/README.md) to compare
the desired slots with running allocations, verify Telegraf ingestion, generate
paused Grafana resources and roll them back. The separate local Prometheus stack
is a test fixture. Keep a single alert evaluator for the deployment.

## Controlled registration rollout

This affects **new identities across the entire fleet**. The default `REGISTER_ROLLOUT_ENFORCE=false` keeps legacy registration and outage behavior. Discovery reports paused until enforcement is active. Never disable enforcement as a way to pause.

1. Point all workers at one persistent noeviction state Valkey with scripting, TIME, GET, SET (including PX), EXISTS and DEL on `auth:rollout:v1` and its `:lease:*` keys. Test with the deployment identity. Apply the exact public discovery location in [the nginx reference](deploy/nginx.reference.conf). Cache only successful anonymous discovery responses for 60 seconds at the CDN. Use a single cache key per origin and path. Exclude errors and auth POSTs. Never forward client credentials to discovery.
2. Keep MA enrollment disabled. Run the operator command inside the built proxy environment with its existing `STATE_REDIS_URL`. There is no public management API. Initialize once. Initialization refuses to overwrite state and creates revision 1, paused, with zero credits.
3. Set `REGISTER_ROLLOUT_ENFORCE=true` on **every** worker. During mixed deployments protect registration at the edge. Verify paused discovery, a new key refused with `rollout_paused`, an existing key replaying successfully and healthy token renewal on each worker. Verify all old binaries are gone before enabling MA discovery.
4. Read the current revision before every edit. The arguments to update are expected revision, mode, threshold, hourly refill and burst. A stale revision fails. Always read back after a timeout. Example sequence for a new installation

```sh
node dist/rollout.js init
node dist/rollout.js read
# After the fleet checks, open the first 1,000 of 1,000,000 buckets.
node dist/rollout.js update 1 on 1000 1000 20
node dist/rollout.js read
# Emergency pause if revision 2 is still current.
node dist/rollout.js update 2 paused 1000 1000 20
```

Threshold accepts 0–1,000,000. Rate and burst accept 1–1,000,000. Each admission costs 3,600,000 credit units. Valkey time adds the hourly rate in units per millisecond. At 1,000/hour the first credit arrives after 3.6 seconds. A full bucket can admit 20 immediately, then up to 1,000 more over an hour. Budget for burst in addition to refill. Updates refill under the previous rate and clamp to the new burst. Pausing freezes credit and stops new admissions immediately. Already admitted writes can finish. Resume with the next revision and `on`.

When enrollment is paused, the key is outside the cohort or the shared bucket is empty, each refusal gets a randomized 6–12 hour `Retry-After`. Allow for that delay plus client jitter after resuming enrollment, expanding a cohort or increasing capacity.

Observe the first cohort for 24 hours. Expand the threshold manually, accounting for late upgrades. Increase refill to 2,000 then 4,000/hour only while registration latency, database pools, state errors, token traffic and provider throttling remain acceptable. At full threshold retain rate protection until the backlog clears. Inspect the Registration admission and Registration policy Grafana panels. Estimate new registrations over the last hour with the query for your collector. Only `new` counts inserts during enforcement. Replays and legacy queue entries do not represent new admissions. An empty result means missing telemetry. Check worker coverage before increasing the rollout rate.

For [Nomad with Telegraf and VictoriaMetrics](../observability/nomad/README.md), replace `staging` with the exact environment tag from the deployed inventory. Confirm the series exists before using the result.

```promql
sum(increase(prometheus_ma_proxy_registrations_total{job="ma-proxy",environment="staging",outcome="new"}[1h]))
```

For the local Prometheus stack scraping workers directly, use the exporter name.

```promql
sum(increase(ma_proxy_registrations_total{job="ma-proxy",outcome="new"}[1h]))
```

Check CDN hit rate separately. Each worker shares one discovery read and retains the result or failure for one second. Registration always checks live policy for new keys. A policy gauge shows the last observation on each worker. Use the operator read for authoritative state. Pause on overload, unexpected 503s or rising provider throttling. During state loss new registrations return 503. Before reverting to legacy binaries disable MA enrollment and protect registration at the edge throughout rollback.

### Recover missing, corrupt or rolled-back registration state

A normal pause preserves credits. To recover with zero credit, use this procedure even if the old policy cannot be read.

1. Block all `POST /register` traffic at every edge and direct ingress. Suspend policy edits and automated deployments. Drain and stop every proxy worker using this state store. Plan for token and proxy downtime while workers are stopped.
2. Confirm all writers have stopped. Wait at least 30 seconds after the last worker exits for outstanding registration leases to expire. Reconcile the state store and verify the authoritative primary and logical database against the workers’ `STATE_REDIS_URL`.
3. From an authenticated Valkey console on that database, run only `DEL auth:rollout:v1`. A zero result is expected if already missing. Never flush the database or delete other authentication keys.
4. In a one-off proxy container pointing to that same database, run `node dist/rollout.js init` then `node dist/rollout.js read`. Verify revision 1, enabled false, credit 0, threshold 1000, rate 1000 and burst 20. Discard any pre-recovery update commands because revision numbers restart.
5. Restart all workers with enforcement enabled. Keep the edge block until private checks confirm paused discovery, refusal of new keys and successful existing-key replays on every worker. Then remove the edge block while still paused. Resume only after checking the current revision and choosing the desired limits again.


## Inspect a worker

Check the private listener for each worker. Only nginx and the node
itself should reach it. Use the image entry point,
`node --import ./dist/instrument.js dist/main.js`: without the preload,
Sentry is off and the alerts below that go to Sentry never arrive. Where to look, on any node (these paths are kept off the
public hostname by nginx; read them from the node, on a worker's loopback
port):

- `GET /__heartbeat__` — always `200`. Reports `redis` (cache Valkey),
  `stateRedis`, `postgres` (`ok` or `down`), `registrations` (`ok` or
  `unreadable`: the database answers but the table cannot be read, see
  "Running migrations"), `revokedSet` (`loaded` or `not-loaded`; until it has
  loaded once, `/token` does not fail open), `minter.spotify` and
  `minter.tidal` (`unused`, `unconfigured`, `ok`, `refreshing` or `no-token`)
  and `appleMusicToken` (`unconfigured`, `ok`, `expiring`, `expired` or
  `unknown`). It never fails on these: a degraded dependency does not take a
  worker out of rotation.
- `GET /metrics` defaults to JSON. See the [Prometheus reference](METRICS.md) and [alert runbooks](../observability/README.md). The snapshot covers **this worker only**.
  - `auth.postgresDownSeconds` and `auth.failOpenTokens`
  - `auth.proxyTokensRejected` (proxy tokens that failed verification:
    expired, or signed with a key this worker does not accept; a jump after a
    key rotation means a worker is missing the old public key)
  - `budget.insurance` (how often the in-memory insurance limiter answered)
  - `budget.unavailable` and `auth.addressLimitUnavailable` (requests let
    through because no limiter gave a verdict at all; both should stay at 0,
    log: `Budget limiter unavailable (<error class>); miss not charged`,
    `Address limiter unavailable (<error class>); request not limited`)
  - `fleet.refused.musicbrainz.background` / `.interactive` (mirror misses the
    fleet cap refused; those a cool-down kept back are
    `providers.musicbrainz.coolDownRefused`) and `fleet.unavailable` (refused
    because the state Valkey gave no verdict); see "MusicBrainz fleet cap"
  - `aggregate.total.<kind>.complete` / `.incomplete` and
    `aggregate.pieces.hit|miss|stale|deferred`
  - `minters.<name>.minterRefreshOk` / `minterRefreshFailed`
  - `credentials.appleMusicTokenDaysToExpiry`
  - `providers.<name>.coolDownStarted` (rests started after that provider
    answered `429`, or for `musicbrainz` also `401`, `403`, a `5xx` or a failed
    fetch; each counted once, by the worker that started it; log:
    `COOL   <provider> rests <n>s on every worker (upstream <status>)` or
    `(failed fetch)`, and `on this worker` while the state Valkey is down)
  - per-provider counters under `providers.<name>`, summed under `totals`
- Logs. Messages quoted below are the exact text the app writes. A production
  worker (`NODE_ENV=production`) writes `error`, `warn` and `log` lines as
  plain text; `debug` and `verbose` are off, and requests are not logged.
  `LOG_LEVEL` changes none of this: it sets the level of the request log,
  which only a development process writes.
  - No application log line holds what a client looked up: a URL keeps only the words
    that name an endpoint, with every other path segment as `<id>` and every
    query value as `<v>` (`/v1/spotify/v1/albums/<id>?market=<v>`). nginx's
    access log shows the same, from the app's `X-Log-Path` header; a request
    nginx answers itself (its own `403`, `404`, `413` and `429`, or a `502`
    or `504`) shows a fixed label instead: `/v1/<id>` under `/v1/`, the
    exact path for `/register`, `/token` and the closed node paths, else
    `/<id>`. A real endpoint word or parameter name that shows as `<id>` or
    `<v>` is missing from the lists in `src/proxy/log-url.ts`.
  - nginx's error log is the exception: an entry (a worker that timed out or
    refused the connection) holds the full request line, ids and query values
    included, and nginx cannot be told otherwise. Keep it readable by the nginx
    and ops groups only, rotate it quickly, and filter it before it leaves the
    host.
  - An upstream that cannot be reached or answers badly logs `Upstream fetch
    failed for <provider> <url>: <failure> (logged at most once a minute per
    provider)`, where `<failure>` is `timeout` or an error class with its
    system code, such as `TypeError (ECONNREFUSED)`; or `Upstream redirect
    refused`, `Upstream body too large` or `Upstream body dropped` in the same
    shape. For `musicbrainz`, `Upstream redirect refused ...: it does not
    carry its answer` is a redirect of the mirror that is not a merged id's:
    something in front of the mirror sends the proxy elsewhere. That piece is
    its stale copy or deferred, and the mirror does not rest. Each is logged
    at most once a minute per provider; `/metrics`
    `providers.<name>.upstreamError` counts every failure.

Commands below never put a password on the command line, where `ps` and the
shell history would keep it: `valkey-cli --askpass` prompts for it, and
`psql` and `node dist/migrate.js` read it from `~/.pgpass` (`PGPASSFILE`)
when the URL leaves it out. Postgres URLs carry `sslmode=verify-full` in
production.

The reference nginx configuration is
[`docs/deploy/nginx.reference.conf`](deploy/nginx.reference.conf).

---

## Restarting workers

Restart one worker at a time. On `SIGTERM` a worker stops accepting
connections, lets the requests in progress finish, then closes its stores and
exits. That normally takes well under a second; a request waiting on a slow
provider can hold it for up to the upstream timeout.

- Requests still running 30 seconds after the signal are cut off (log:
  `Requests still in progress after 30000 ms of shutdown were cut off`).
- A shutdown that has not finished after 40 seconds exits with status 1 (log:
  `Shutdown did not finish in time; exiting`).
- Give the process manager a stop timeout above 40 seconds (systemd
  `TimeoutStopSec=45`, Docker `stop_grace_period: 45s`), or it kills the
  worker in the middle of the drain.
- nginx sends a worker no new request once its port is closed, but with
  `proxy_next_upstream off` a request that arrives in the instant the port
  closes is answered `502`. Clients retry it.
- A worker that has just started answers `502` for `spotify` and `tidal`
  until its first token exchange finishes (`minter.<name>: refreshing` on the
  heartbeat, usually under a second). Those answers are not charged to the
  client's budget.

---

## A provider credential is ignored at startup

Log, at `error`: `<SETTING> contains a control character (a line break?) and
is ignored; its provider is refused until the value is fixed`. The startup
inventory lists the secret as `unusable`.

The value in the environment holds a line break, tab or other control
character, usually from pasting a wrapped key. The provider answers `404`, as
if the credential were not set. Set the value again on one line and restart
the workers.

---

## Clients are answered `429` "Too many requests from this address"

nginx's ceiling on `/v1/` refused them, not the app: 100 requests a second
with a burst of 400, and 64 requests in flight, per IPv4 address or IPv6 /64,
and 16 times both per IPv6 /48.
The answer has `Retry-After: 1` and no `X-Cache`. The app never saw the
request, so `/metrics` does not count it and no budget was charged.

Count them in nginx's access log: status `429` under the fixed label
`/v1/<id>`, with `limit_req=REJECTED` (the rate) or `limit_conn=REJECTED`
(requests in flight) saying which ceiling it was. A budget `429` from the app
is logged under the request's own path instead (`/v1/spotify/v1/albums/<id>`). They are not in nginx's error
log: the reference logs them at `warn`, below that log's level, because an
entry there holds the full request line.

- A few addresses, each far over the ceiling: a flood, or a client in a loop.
  The ceiling is doing its work.
- Many addresses, each a little over it: the figures are too low for real
  use, for example many installs behind one carrier NAT address. Raise `rate`
  and `burst` on the `mapx_v1` zone, or the `limit_conn` figure, and reload
  nginx (`nginx -s reload`). Many IPv6 addresses in one /48 refused together
  point at the `mapx_v1_site` figures instead.

---

## A secret is listed as too short to sweep from responses

The startup inventory lists an injected secret as `configured, too short to
sweep from responses`. Nothing is wrong with the provider and it is served as
usual.

The value is shorter than 16 characters, so its upstream's responses are not
searched for it before they are returned and cached (see "Upstream credential
clues are filtered" in [DESIGN.md](DESIGN.md)). Logs, Sentry and cache audit
fields still mask it. If the provider can issue a longer key, use that one;
otherwise there is nothing to do.

---

## Postgres outage

Postgres holds one table, `registrations`. Only `/register` and `/token` use
it. Proxy requests never touch it: the guard checks the token's signature and
claims, with no lookup.

### What happens

Every worker pings the primary once a minute (`select 1`), so the outage clock
starts within a minute even when no client is registering.

With controlled registration enabled, new registrations and requests for tokens with no confirmed registration receive 503. Previously queued keys can replay and drain. Issued tokens and renewals with a verifiable record continue under the usual revocation checks. The table describes default behavior with enforcement off.

| Path | While the primary is unreachable |
|---|---|
| `/v1/...` proxy requests | Unaffected. |
| `/token`, client found on the replica | Unaffected, if the replica is up. |
| `/token`, client not on the replica | **Fails open**: the token is issued as if the key were brand new (`created_at` = now, so the 25% budget of the reputation ramp, or the full budget while `BUDGET_RAMP_EXEMPT_UNTIL` is in the future). Counted in `auth.failOpenTokens`. A client whose registration is queued (below) keeps its real `created_at`. |
| `/register` | **Queued** in the state Valkey (`auth:pending_reg`, at most 10,000 entries, kept 7 days) and acknowledged. |
| Revocation | The last revoked set read is kept in memory and mirrored in the state Valkey (`auth:revoked`). A revoked client stays refused. |
| `last_seen_at` | Counted in the state Valkey (`auth:last_seen`); the hourly flush is deferred. |

Limits on failing open:

- A worker fails open only after it has loaded the revoked set at least once,
  from Postgres or from the mirror. A worker that boots into an outage of
  both Postgres and the state Valkey answers `/token` with `503
  temporarily_unavailable` ("The service is starting; retry shortly") rather
  than admit a revoked key.
- Each worker issues at most 300 fail-open tokens per minute; beyond that,
  `503` ("The service is degraded; retry later").
- A saturated or timing-out database (as opposed to an unreachable one) fails
  **closed** with `503`. Only "cannot connect" fails open.
- `/register` answers `503` when the queue is full (log: `Registration
  refused: the outage queue is full`) or when the state Valkey is down too
  (log: `Registration refused: Postgres and the state store are both down
  (...)`).

### Signals

- Heartbeat: `postgres: down`.
- `/metrics`: `auth.postgresDownSeconds` climbs; `auth.failOpenTokens` climbs.
- After 15 minutes, each worker logs once at `error`, and sends the same
  message to Sentry once per outage. Expect one Sentry event per worker (4 to
  6 per node), grouped as one issue:
  `Postgres has been unreachable for over 15 minutes. Check registration and token availability.`
- On recovery: `Postgres reachable again`.

### What recovers on its own

When the primary answers again, within one minute:

- The queued registrations are written (`insert ... on conflict do nothing`),
  by one worker at a time under the `auth:reconcile:lock` lock. A row
  Postgres refuses outright is moved to `auth:pending_reg:dead` (log: `A
  queued registration was refused by Postgres (moved to the dead-letter
  hash)`), kept 7 days.
- The revoked set is re-read from the replica.
- The next hourly `last_seen_at` flush writes the deferred counts.

Fail-open tokens expire after one token lifetime (`AUTH_TOKEN_TTL_SECONDS`,
default 900 s). A client that never registered then gets `401
invalid_client` and must register.

### What to do

1. Confirm it is the primary: heartbeat `postgres: down` on every worker, and
   the database host itself.
2. If the primary will be back soon, wait. Nothing needs replaying by hand.
3. If it will not, promote the replica (below).
4. After recovery, check `auth:pending_reg` drained and look at the dead-letter
   hash:

   ```sh
   valkey-cli -h <state-host> -p <port> --askpass HLEN auth:pending_reg
   valkey-cli -h <state-host> -p <port> --askpass HLEN auth:pending_reg:dead
   ```

   A dead-letter entry is a registration that was acknowledged but could not
   be stored. That client gets `401 invalid_client` on its next `/token` and
   registers again; no action is needed beyond finding out why Postgres
   refused the row.

### Promoting the replica by hand

The app reads `DATABASE_URL` (primary, writes), `DATABASE_REPLICA_URL` (reads;
defaults to `DATABASE_URL`) and `MIGRATE_DATABASE_URL` only at boot.

1. Make sure the old primary is down and stays down (fence it), so two
   primaries never take writes.
2. **Close `/token` at the edge** on every node, until step 6 is verified.
   Workers read revocations from the replica (`/token` checks the row there
   first, and the revoked set is re-read from it every minute), so a
   revocation the old primary took but never replicated is already missing
   on the workers while the replica serves reads, and stays missing after
   promotion. Closing `/token` stops a revoked client from getting a new
   token in that window; tokens already issued still expire within
   `AUTH_TOKEN_TTL_SECONDS`, and proxy traffic is unaffected. In the nginx
   site, replace the `location = /token` block's body with
   `add_header Retry-After 60 always; return 503;` and reload nginx
   (`nginx -s reload`). Skip this step only if no client was revoked in the
   hours before the outage.
3. Note how far the replica got, for step 6: on the replica,
   `SELECT pg_last_wal_replay_lsn(), pg_last_xact_replay_timestamp();`.
4. Promote the replica: `SELECT pg_promote();` on it, as a superuser or a role
   granted `EXECUTE` on `pg_promote` (or `pg_ctl promote` on its host).
5. Confirm it took: `SELECT pg_is_in_recovery();` answers `false`.
6. Re-apply what the new primary lost. Compare
   against the replica's last replay (step 3), from the old primary's WAL or
   logs if they can be read, otherwise from your record of recent operator
   actions:
   - **Revocations.** A revocation that had not replicated is gone from the
     new primary, and the workers' revoked set (re-read from the replica
     every minute and mirrored to the state Valkey) no longer has it either:
     that client is **un-revoked** until this is done. For every client
     revoked around or after the outage started, run this on the new primary
     (not the plain revocation `UPDATE`):

     ```sql
     INSERT INTO registrations (client_id, public_jwk, revoked_at)
     VALUES ('<client_id>', '{"restored":"revocation"}'::jsonb, now())
     ON CONFLICT (client_id) DO UPDATE SET revoked_at = now();
     ```

     If the client registered after the replica's last replay too, its whole
     row is gone, an `UPDATE` would match nothing, and the client could
     register again with the same key, unrevoked. The insert leaves a revoked
     row in its place; a later `/register` with that key is a replay of it,
     and `/token` refuses it. The placeholder `public_jwk` is never used to
     verify anything (an assertion carries its own key). Check them with
     `SELECT client_id, revoked_at FROM registrations WHERE client_id IN
     (...)`.
   - **Registrations.** Clients that registered but were not revoked get
     `401 invalid_client` and register again with the same key; nothing to
     do.

   This step only works from a record of the revoked `client_id`s kept
   outside the database. Keep every revocation in such a record (the ticket
   or change log the `UPDATE` was run under).

   Within a minute of the `UPDATE`, every worker's revoked set has it
   again. Then reopen `/token` (restore the location block, reload nginx).
7. Point `DATABASE_URL` and `MIGRATE_DATABASE_URL` at the new primary. Point
   `DATABASE_REPLICA_URL` at a new replica, or at the new primary until one
   exists. Check the new primary's `max_connections` covers the fleet: each
   worker opens up to 10 connections per pool, and with the replica URL
   pointing at the primary both pools land there (20 per worker, so 120 for a
   node of six workers, times the nodes).
8. Restart the workers one at a time (rolling). Each worker boots fine even if
   Postgres is still unreachable.
9. Check: heartbeat `postgres: ok`, `auth.postgresDownSeconds` back to `0`,
   `auth:pending_reg` empty.
10. Rebuild the old primary as a replica of the new one (`pg_rewind`, or a
   fresh `pg_basebackup`) before letting it run again. Never restart it as a
   primary.

---

## Revoking a client

A client is identified by `client_id`, the RFC 7638 thumbprint of its public
key. To find one, filter `registrations` on what you know: `software_id`,
`software_version`, `created_at`, or `ip_hash`.

`ip_hash` is the hex HMAC-SHA256 of the registering address under
`IP_HASH_SALT`. The address is written as an IPv4 address, or, for IPv6, as
its /64: the first four groups, each as four lowercase hex digits, followed by
`::/64` (`2001:db8:1:2::5` becomes `2001:0db8:0001:0002::/64`). To compute
one without the salt ever being a process argument (`printf` is a shell
builtin, so the salt only travels through the pipe):

```sh
read -rs IP_HASH_SALT   # paste the salt; not echoed, not in the history
printf '%s\n%s' "$IP_HASH_SALT" '203.0.113.7' | node -e '
  let input = ""
  process.stdin.on("data", (chunk) => (input += chunk)).on("end", () => {
    const [salt, address] = input.split("\n")
    console.log(require("node:crypto").createHmac("sha256", salt).update(address).digest("hex"))
  })'
unset IP_HASH_SALT
```

Run on the **primary**, as an operator role, not the app's role:

```sql
UPDATE registrations
   SET revoked_at = now()
 WHERE client_id = '<client_id>'
   AND revoked_at IS NULL;
```

What happens:

- `/token` for that client answers `401 invalid_client` as soon as the replica
  has the change (usually under a second; check replication lag if it does
  not). Every worker also reloads the revoked set once a minute,
  which is what keeps it refused if Postgres later becomes unreachable.
- Tokens already issued keep working until they expire: the guard does no
  lookup. With the default `AUTH_TOKEN_TTL_SECONDS=900`, the client loses
  access within about 16 minutes (one token lifetime plus one sync).
- Its cached responses are unaffected (they belong to no client).

To lift a revocation, set `revoked_at = NULL`. The client can get a token
again once the replica and the next sync have it.

A client that is revoked can generate a new key and register again, subject to
the per-address `/register` limits (`REGISTER_LIMIT_PER_HOUR`,
`REGISTER_LIMIT_PER_DAY`). The new key starts at the 25% budget, or at the full budget when it registers
before `BUDGET_RAMP_EXEMPT_UNTIL` (2027-02-01 when unset).

---

## Rotating the token signing key

Every worker signs proxy tokens with `AUTH_SIGNING_JWK` (a private Ed25519 JWK
with a `kid`) and verifies with that key plus any public keys listed in
`AUTH_VERIFICATION_JWKS` (a JWKS document, `{"keys": [...]}`). Rotation is an
overlap of one token lifetime. Two deploys are needed because workers are
restarted one at a time and nginx spreads a client's requests across workers.

1. Generate the new key, with a new `kid`, into a file only you can read
   (not to the terminal, where scrollback and session recorders keep it):

   ```sh
   (umask 077; node -e "const {generateKeyPairSync:g,randomUUID:u}=require('crypto');console.log(JSON.stringify({...g('ed25519').privateKey.export({format:'jwk'}),kid:u()}))" > new-signing-key.json)
   ```

   Its public half is the same JSON without the `d` member. Load the file into
   the secret store, then delete it (`shred -u new-signing-key.json`).
2. **Deploy 1:** add the new **public** key to `AUTH_VERIFICATION_JWKS` on every
   worker. Keep signing with the old key. Roll all workers.
3. **Deploy 2:** set `AUTH_SIGNING_JWK` to the new private key, and replace the
   entry in `AUTH_VERIFICATION_JWKS` with the old key's **public** half. Roll
   all workers.
4. Wait one token lifetime (`AUTH_TOKEN_TTL_SECONDS`, default 900 s) after the
   last worker restarted.
5. **Deploy 3:** remove the old public key from `AUTH_VERIFICATION_JWKS`.

A worker refuses to boot (without quoting the key) when a key is malformed,
when the signing key has no private part, when `AUTH_VERIFICATION_JWKS`
contains a private key, or when one `kid` names two different keys.

If the old key leaked, skip the overlap. Whoever holds it can mint a token for
any `client_id`, with any `created_at` (so at the full budget, past the
ramp), and the guard cannot tell those tokens from real ones. So:

1. Set the new signing key and an empty `AUTH_VERIFICATION_JWKS`.
2. Restart **every** worker on every node at once, not one at a time: while
   any worker still runs with the old key, forged tokens work there.
3. Every client then gets `401` once and fetches a new token from `/token`.
   Registrations are not affected: they hold the clients' keys, not the
   proxy's.

---

## Rotating the Apple Music token

`APPLE_MUSIC_TOKEN` is an Apple developer token: an ES256 JWT signed with the
MusicKit private key (`.p8`) outside the proxy, valid for at most six months.
Nothing renews it. When it expires, every `applemusic` cache miss answers
`502`; cached entries keep being served.

Signals:

- At boot, with fewer than 30 days left:
  `APPLE_MUSIC_TOKEN expires in <n> day(s); mint a new one` (warning).
- At boot, once expired:
  `APPLE_MUSIC_TOKEN expired <n> day(s) ago; Apple Music requests will fail until it is replaced`
  (`within the last day` when under a day; error).
- At boot, when the value is not a JWT with a numeric `exp`:
  `APPLE_MUSIC_TOKEN has no readable expiry; it is not a JWT with an exp claim`.
- `/metrics` `credentials.appleMusicTokenDaysToExpiry` (whole days, negative
  once expired, `null` when unknown) is recomputed on every read, so alert on
  it rather than on the boot log: a worker that has been up for weeks logged
  only once.
- Heartbeat `appleMusicToken`: `expiring` under 30 days, `expired` after.

Procedure:

1. Mint a new token with the team's MusicKit key: header `alg: ES256`, `kid`
   = the key ID; claims `iss` = the team ID, `iat` = now, `exp` = at most
   six months later.
2. Put it in the secret store as `APPLE_MUSIC_TOKEN`.
3. Roll the workers. The value is read at boot only.
4. Check: `credentials.appleMusicTokenDaysToExpiry` near 180 on every worker,
   heartbeat `appleMusicToken: ok`, and `applemusic` misses answering `200`.

The proxy never logs the token or any part of it, and never verifies it (it
does not hold Apple's key). It only reads `exp`.

---

## State Valkey outage

The state Valkey (`STATE_REDIS_URL`, `noeviction`, AOF on) holds the budget
counters, the per-address `/register` and `/token` limits, the Last.fm and
Wikimedia pace windows (`pace:lastfm`, `pace:wikimedia`), the MusicBrainz fleet
cap windows (`fleet:musicbrainz:*`),
the provider cool-downs (`cooldown:<provider>`), the aggregate refresh marks
(`aggrefresh:*`), assertion `jti` replay keys, the revoked-set mirror, the
`last_seen_at` counts and the outage registration queue. It is separate from
the cache Valkey (`REDIS_URL`).

### What happens

- **Budget and address limits** fall back to an in-memory insurance limiter in
  each worker. Every worker counts on its own, so the effective limits loosen
  by the number of workers per node, and again by the number of nodes. Counts
  made during the outage are not carried back. `budget.insurance` in
  `/metrics` climbs.
- If a limiter cannot answer at all (the insurance limiter should make this
  unreachable), the request is let through: `Budget limiter unavailable; miss
  not charged` or `Address limiter unavailable; request not limited`. These
  limits are abuse control, not access control.
- **Last.fm misses** are refused, because its per-address rate (`pace:lastfm`)
  is counted only in the state Valkey and going over it could get the shared
  key suspended. A stale copy is served when held, otherwise an uncharged `429`
  with `Retry-After: 1`. Logged as `Upstream pacing unavailable (...); request
  refused`, counted as `paceRefused` for `lastfm` in `/metrics`. Hits are
  unaffected.
- **Wikipedia and Wikidata misses** are refused the same way, because their
  shared rate (`pace:wikimedia`) is counted only in the state Valkey and
  Wikimedia limits the proxy as one client. Counted as `paceRefused` for
  `wikipedia` and `wikidata`.
- **MusicBrainz mirror misses** are refused, because the fleet cap
  (`fleet:musicbrainz:*`) is counted only in the state Valkey and workers
  counting on their own could together go over what the mirror allows. The
  aggregate answers from the cache (fresh or stale); a piece it holds no copy
  of is left out (`complete: false`, uncharged). Logged as `Fleet cap
  unavailable (<error class>); miss refused`, counted as `fleet.unavailable`.
  Nothing is counted during the outage, so afterwards the cap goes on from what
  the shared windows hold.
- **Provider cool-downs** are kept by each worker on its own, without
  backoff: a `429` (or a failure of the mirror) rests that provider only on
  the worker that got it
  (`COOL   <provider> rests <n>s on this worker (upstream 429)`), and the
  other workers keep asking it until they get one of their own.
- **`refresh=1` aggregates** are answered as normal requests: the
  once-an-hour mark cannot be set.
- **Assertion replay check** is skipped while the store is unreachable
  (`Assertion replay check skipped: state store unavailable (...)`, once per
  worker). An assertion lives at most five minutes, so the exposure is small.
- `last_seen_at` counts are dropped (debug log only).
- `/register` still works while Postgres is up. If Postgres is down too,
  `/register` answers `503`.
- Other proxy requests and the cache are unaffected. Tokens are still issued.

A store that answers but refuses writes (out of memory under `noeviction`) is
not "down": the replay check then fails **closed** and `/token` answers `503`
(`Assertion replay check refused a write (...)`). Give it memory; do not switch
it to an evicting policy, which would silently drop budgets, limits and the
registration queue.

### Signals and recovery

- Heartbeat `stateRedis: down`; `budget.insurance` climbing.
- Nothing to replay when it returns. The limiters resume from what the store
  held; with AOF the store keeps its data across a restart.

---

## MusicBrainz fleet cap

The aggregate (`GET /v1/aggregate/{kind}`) is the only way to the MusicBrainz
mirror, and every one of its misses leaves from the proxy's address, which the
mirror rate-limits like a single client. The fleet cap keeps the whole
deployment below that:

- `MUSICBRAINZ_FLEET_MISSES_PER_MINUTE` (default 100): mirror misses per
  minute, all workers and nodes together (fixed 60-second windows on the state
  Valkey, starting on the minute, `fleet:musicbrainz:<minute>`).
- `MUSICBRAINZ_FLEET_BACKGROUND_PER_MINUTE` (default 70): how many of them
  background lookups (`priority=low`, Music Assistant's link runs) may take
  (`fleet:musicbrainz:background:<minute>`). The rest stays free for a user who is
  waiting.
- `AGGREGATE_MAX_POINTS` (12) and `AGGREGATE_DEADLINE_MS` (5000) bound one
  aggregate; leave them unless the contract with Music Assistant changes.
- `MUSICBRAINZ_BASE_URL`: the mirror, when it is not the OHF one.

The defaults sit below the mirror's 120 requests a minute per address. When
the mirror's allowance for the proxy's address is raised, raise the cap with
it, keeping about a third of headroom (an allowance of 1,800 a minute carries a
cap of 1,200), and keep the background share well below the cap. Restart the
workers one at a time to apply it.

The windows are fixed, so around a minute boundary up to twice the cap can
leave within seconds (the end of one window and the start of the next). The
mirror answers what is over its allowance with `429`, and the proxy cools down.
If that happens often while the mirror still limits the proxy's address, set
the cap to 60 and the background share to 42, so that two windows together
stay within 120.

### What you will see

- A refused miss costs nobody anything: the aggregate answers with the cached
  or stale copy, or leaves the piece out (`complete: false`), and Music
  Assistant asks the mirror itself from its own address. A cap set too low
  costs speed, never correctness.
- `fleet.refused.musicbrainz.background` climbing is expected while many
  installs link new libraries. `.interactive` climbing means users wait on
  the mirror: raise the cap, or lower the background share.
- When the mirror answers `429`, `401`, `403` or a `5xx`, answers `200` with a
  body that is not a JSON object, or does not answer at all
  (a timeout or a network error), every worker rests it and sends it nothing
  meanwhile: aggregates answer from the cache or come back `complete: false`,
  and nobody is charged for the pieces left out
  (`providers.musicbrainz.coolDownRefused`). Each rest is logged once:
  `COOL   musicbrainz rests <n>s on every worker (upstream <status>)`, or
  `(failed fetch)`; a `200` that is not a JSON object is logged as `503`, here
  and in the warning below. A rest lasts the mirror's `Retry-After`, or 10 s, doubling
  up to 5 minutes while the failures continue, and starts again at 10 s after
  a quiet minute. Rests end by themselves; there is no way to end one early.
  A URL lookup (`ws/2/url`) rests the mirror only with a `429`: it carries a
  caller's own text, which the firewall may block on its own, so its other
  failures start no rest: they defer that piece, which leaves the rest of
  that aggregate to the cache as any deferral does, and show only in a
  warning: a status in the `MIRROR` warning below, a timeout or a network error in
  `Upstream fetch failed for musicbrainz <url>: <what failed> (logged at most once a minute per provider)`.
- Repeated `429`s mean the cap is above what the mirror allows: lower it.
- Any other status from the mirror than `200`, `400`, `404` or a `429` (a
  `401` or `403`, a `5xx`; the `301` of a merged id counts as the `200` it is
  taken for) is also logged by each worker, at most once a
  minute per status:
  `MIRROR musicbrainz GET ws/2/<entity> <- <status>: the mirror refused or failed an aggregate's request (logged at most once a minute per status)`
  (warning). A `401` or `403` means the mirror, or the firewall in front of
  it, blocks the proxy: allow the proxy's address or User-Agent
  (`PROXY_USER_AGENT`) there. Meanwhile aggregates answer from the cache or
  come back `complete: false`.
- `fleet.unavailable` climbing: the state Valkey is unreachable, and every
  mirror miss is refused until it is back (see "State Valkey outage").

---

## Running migrations

The app never migrates. Migrations are a deploy step, run once per release
before the new workers start:

```sh
# The password comes from ~/.pgpass (or PGPASSFILE), not from the URL.
MIGRATE_DATABASE_URL='postgres://<schema-role>@<primary>/<db>?sslmode=verify-full' node dist/migrate.js
```

Run it from one place (one node, or the deploy host), once. Concurrent runs are
safe but pointless.

Write migrations as expand, then contract. During a rolling deploy the old
workers run against the new schema for a while, so a migration must not break
them: add columns nullable or with a default, and never drop, rename or make a
column `NOT NULL` in the release that stops using it. Do that in a later
release, once no worker reads it.

- It connects with `MIGRATE_DATABASE_URL`, falling back to `DATABASE_URL`
  (local development only).
- It does not load the app: it needs no provider secrets, Valkey or
  `AUTH_*` settings.
- Concurrent runs are safe: Kysely takes a Postgres advisory lock, and a
  second runner waits, then finds nothing to apply.
- It logs each migration it applied, or `nothing to apply`, and exits `0`.
  On failure it logs `failed: <reason>` and exits `1`; the connection string
  is never printed. Do not start new workers after a failed migration.
- The app does not check the schema itself. A worker started against a
  database without the `registrations` table (migrations never run, or the
  app role lacks `SELECT` on it) serves proxied traffic normally, but
  `/register` and `/token` answer `500`, and nothing fails open because the
  database is reachable. Signals: the heartbeat reports `postgres: ok` with
  `registrations: unreadable`, and the log has, at `error`, `The
  registrations table cannot be read (SQLSTATE 42P01); /register and /token
  fail until this is fixed. Have the migrations been run?` (`42501` is a
  missing privilege, see "Database roles"). Run the migration or fix the
  grant; within a minute the worker logs `The registrations table can be read
  again`.
- Kysely records applied migrations in `kysely_migration` and
  `kysely_migration_lock`, created on the first run.

In `docker compose`, the one-shot `migrate` service runs this before `app`
starts.

---

## Database roles

The deploy tooling creates two roles. Their names are not fixed by the app;
they live in the deploy tooling.

**Schema role** (used only by `dist/migrate.js` through
`MIGRATE_DATABASE_URL`):

- Connect to the database.
- Create tables and indexes in the schema (`CREATE` on it). It owns
  `registrations`, `kysely_migration` and `kysely_migration_lock`.

**App role** (used by every worker through `DATABASE_URL` and
`DATABASE_REPLICA_URL`):

- Connect to the database, and `USAGE` on the schema (`public` grants it to
  everyone by default; a dedicated schema needs it granted). No `CREATE`, no
  ownership, no DDL.
- On `registrations`:
  - `SELECT` (lookups on `/token`, the revoked set),
  - `INSERT` (`/register` and the queue drain, `on conflict do nothing`),
  - `UPDATE` on `last_seen_at` (the hourly flush). A column grant,
    `GRANT UPDATE (last_seen_at) ON registrations TO <app-role>`, is enough.
- Nothing on the `kysely_migration*` tables.

Because the schema role creates the tables, its grants to the app role must
be applied after the migration that creates a table (or set with
`ALTER DEFAULT PRIVILEGES FOR ROLE <schema-role>`, which covers table-level
grants only, not the column grant above).

Revocation (`UPDATE ... SET revoked_at`) is done by an operator with their own
role, not with either of these.

## Spotify batching rollout

**Before upgrading the first worker**, verify the state Valkey supports Lua with `redis.acl_check_cmd` and grant the application EVAL, GET, SET, INCRBY, PTTL, PEXPIRETIME, PEXPIREAT, DEL, HGET, HEXISTS, HVALS, HSET and HDEL on the relevant keys under `bud:s:*`, `bud:b:*` and `bud:holds:*`. Test with the deployment identity. Every provider's ordinary misses use the new budget scripts immediately. Missing permissions can silently split enforcement into per-worker budgets. Watch `budget.insurance` during the upgrade. Disabling Spotify switches leaves this path active. Restore permissions or roll back the binary to restore shared enforcement. Receipts expire with the budget window.

All switches default off. For asynchronous writes the cache Valkey must allow PTTL and EXPIREAT inside scripts. Upgrade every worker before enabling either feature so all explicit blocks invalidate outstanding receipts and every cache writer records a generation. Confirm multi-get access with the deployed Spotify application. Compare single and bulk metadata for each market and resource, including duplicate IDs, unavailable items and track relinking. Leave any incompatible kind disabled.

1. Canary `SPOTIFY_BATCH_KINDS=artists` on one worker. Add `albums` and `tracks` as comma-separated values after verifying response parity. Start with `SPOTIFY_BATCH_WINDOW_MS=5` (1–50), `SPOTIFY_BATCH_MAX_IDS=512` (1–4096 outstanding IDs) and `SPOTIFY_BATCH_CONCURRENCY=4` (1–16 concurrent batches). Allow at least 50 ID slots for a full artist or track collection and 20 for albums. Budget up to 128 MiB per worker for collection assembly, plus up to four concurrent item cache replies (40 MiB of bodies at the default cache entry limit), downloads and pending writes. Under contention, a collection that cannot reserve assembly space or every distinct ID falls back to whole-query caching, so even warm single items may incur one collection miss. A group waits at most two seconds for a free transport slot. Check physical upstream attempts per logical miss and client latency. A longer window costs latency even for a singleton.
2. Enable `ASYNC_CACHE_KINDS=artists` independently. The same three kinds are supported. Initial per-worker limits are `ASYNC_CACHE_MAX_JOBS=256` (1–4096), `ASYNC_CACHE_MAX_BYTES=16777216` (1–134217728) and `ASYNC_CACHE_PIPELINES=2` (1–16). Budget separately for HTTP buffers, JS objects and Valkey socket memory. Check [pending bytes and saturation](METRICS.md#batching) and confirm a pending MISS becomes a HIT after acknowledgement. Persistent saturation warrants checking Valkey latency before raising limits.
3. Set `SPOTIFY_MULTI_GET=true` only with at least one batch kind. This enables decomposition for those kinds. Verify overlapping calls reuse cached IDs and billed points stay stable. The [client contract](INTERFACE.md#optional-spotify-catalog-behavior) covers headers and errors.

For a local synthetic comparison run `SPOTIFY_REPLAY=1 pnpm test --runInBand spotify-batching.integration -t replay`. This uses fake provider responses and delayed or failed cache acknowledgements. Measure real latency separately.

If provider compatibility, memory or error rates regress, turn off multi-get first, then clear the affected kind lists and restart gracefully. Disabling decomposition restores whole-query caching. Previously cached whole answers can reappear until their original TTL expires. Avoid a fleet-wide cache flush. Allow at least the existing 40 s termination grace for HTTP drain (30 s), batch flush (1 s), cache drain (5 s) and Valkey close (2 s). Check pending write counts before rolling back to binaries without generations. Forced shutdown can lose pending cache entries.
