# Music Assistant Proxy — Design

> **Status (2026-11-13).** This document describes the proxy as Milestone 1 (M1) built it: ready for one or two users on the Music Assistant dev add-on. Everything M1 describes is built: authentication, the budget, the policy table with stale-if-error, credential custody with minted app tokens, and the `spotify` and `tidal` providers. Anything outside M1 is marked **planned, not yet built**; it is described here so the document does not have to be reopened for each milestone. Six rules of the original design were reversed on 2026-11-10. Each reversal keeps the old reasoning below a line that starts "Reversed on 2026-11-10 because", so the reasons are not lost.

## Problem & Goals

Every Music Assistant (MA) install calls a handful of third-party music-metadata APIs directly, and many of those calls carry app-level credentials bundled in the MA release. With a fleet of thousands of installs, these endpoints receive the same requests independently and rate-limit quickly. Providers then throttle or revoke the shared keys for everyone, and MA throttles itself to stay under the limits, which makes the product slow.

**Goal:** the OHF Music Assistant provider proxy, a shared caching proxy in front of these APIs. The whole fleet shares one cached payload, the proxy holds the app credentials so the installs no longer have to, and each install gets a fair share of the upstream budget.

Specific goals:

- **Shared.** A response fetched once for the fleet is served from cache to every later caller until it expires.
- **Transparent by default.** On a HIT, the proxy replays the exact stored bytes, status code and content headers. On a MISS, it forwards to the real upstream, stores the response and returns it. Composed responses (Spotify multi-get decomposition, enrichment packs, identify) are **planned, not yet built**; they are assembled from the same per-resource cache entries and never rewrite a provider's payload.
- **Policy-managed TTL.** A per-provider, per-resource policy table decides how long a response stays fresh. A row may override an upstream `Cache-Control`, and an expired entry may be served for a bounded stale window while the upstream is failing. See "TTL Policy".
- **Known, budgeted callers.** Each MA install registers its own key pair and calls the proxy with a short-lived proxy token. Each upstream miss is charged against that install's budget. See "Authentication" and "Budget".
- **Credential custody.** App-level provider secrets live in the proxy, never in a caller's hands. See "Secret Custody".
- **Operationally boring.** Standard OHF stack, health endpoints, logs, metrics.

## Non-goals

- **Never per-user credentials (kept, and strengthened).** The only provider secrets in play are shared **app-level** credentials held by the proxy. The rest of the design rests on this rule: a response fetched with an app-level credential is the same for every caller and is therefore safe to share fleet-wide, while a response fetched with a per-user token is not. Where a provider mixes both, the per-user surface is excluded by path rather than left to a runtime check. Since 2026-11-10 the rule is stated as strongly as possible: **a personal access token or personal API key is never proxied.** It is refused, never forwarded, and never used as a fallback when the proxy's own app credential is refused upstream. Every upstream request the proxy makes carries only the proxy's own app credentials. Anything an app credential cannot read stays a direct call from MA. Two roadmap items that would have carried an individual's credential, a Tidal device-code/refresh pass-through and "bring your own key" forwarding for fanart.tv and TheAudioDB, were removed for good on that date.
- **No credential vending (kept, reworded).** The proxy never hands an upstream provider secret, or anything derived from one, back to a caller. No endpoint returns, derives or signs with a provider secret, and none may be added (see "Secret Custody"). The rule says *provider* secret because two things the proxy now does are not vending. First, the proxy issues its own access tokens to registered installs. They are signed with a proxy-own key that is not an upstream credential, and they authorize calls to the proxy only. Second, the proxy obtains its own upstream app tokens server-side from `exchange` secrets. Those tokens are attached to upstream requests and never leave the process.
- **No payload transformation in M1 (reversed in part).** M1 is still a byte-faithful cache. Spotify multi-get decomposition and enrichment packs are **planned, not yet built**. They split and compose responses over the same per-resource cache entries, return each provider's JSON as the provider sent it, and are proven equal to the upstream answer by recorded fixtures.

  Reversed on 2026-11-10 because one upstream call per id makes multi-get endpoints useless as a shared cache, and MA needs several sources per artist or album in one round trip. The original rule read: "No payload transformation. The proxy is a byte-faithful cache, not an aggregator or normalizer."
- **MusicBrainz (reversed; planned, not yet built).** The OHF MusicBrainz mirror will be served through the proxy as a provider (`musicbrainz`, base URL from configuration). Identify endpoints will resolve MA's evidence against it server-side.

  Reversed on 2026-11-10 because identify and packs both need the mirror behind the same auth, budget and cache as every other source. The original rule read: "MusicBrainz is excluded. OHF runs its own dedicated MusicBrainz mirror; it is not proxied here."
- **No write/mutating traffic towards providers (kept for clients, reversed for the proxy's own token exchanges).** Clients may only `GET` and `HEAD` the proxied surface `/v1/<provider>/...`. Some upstreams expose mutations over `GET`, so the method filter is backed by per-provider path denials. The proxy's own routes `POST /register` and `POST /token` are not proxied requests (see "Authentication"). The proxy itself sends one kind of `POST` upstream: the OAuth client-credentials exchange that obtains **its own** app token (M1: Spotify and Tidal; see "Secret Custody"). That request is built entirely by the proxy, carries no client input, and its response never reaches a client or the cache. `POST` identify and batch pack endpoints are **planned, not yet built**.

  Reversed on 2026-11-10 because Spotify's and Tidal's catalog APIs accept only a bearer token, which an app obtains by a client-credentials `POST`. Without it, both providers stay out of reach of the shared cache. The original rule read: "No write/mutating traffic. `GET` (and `HEAD`) only. Some upstreams expose mutations over `GET`, so the method filter is backed by per-provider path denials."

## Architecture

Routing is a path-prefix allowlist:

```
GET /v1/<provider>/<upstream-path>?<query>
```

`<provider>` must be in the allowlist (below). The remainder of the path and the query string are forwarded to the upstream base URL for that provider.

Two routes sit beside it and are not proxied: `POST /register` and `POST /token` (see "Authentication"). Every route except those two and the operational endpoints requires a proxy token.

### Request flow

**Cache HIT**

0. The global guard verifies the proxy token in `Authorization: Bearer` and then consumes the header, so it never reaches the credential refusals or the upstream. See "Authentication".
1. The request is admitted, in a fixed order that is split by what each check is allowed to know. The credential refusals run **first**, decided from the static registry alone: header and query material, then the path reduced to its one canonical form, then credential material sitting in that path. Only then is the provider resolved fail-closed (allow-listed **and** every credential it declares configured), and only after that do the path allowlist and the `Range` rule run. Credential material is removed here, before anything downstream sees the request. See "What the refusals do and do not reveal" for why the split is load-bearing.
2. `CacheKeyService` canonicalizes the request into a key.
3. `RedisCacheService` finds a stored entry that is still fresh (`freshUntil` in the future).
4. The stored status, content-headers, and body bytes are replayed verbatim, with a proxy-generated `Cache-Control` and `Age`. `MetricsService` records a hit. A hit costs no budget.

**Cache MISS**

1. Steps 0 to 3 as above, but no entry is found, or the entry is past `freshUntil`. An expired entry still inside its stale window is kept as a fallback (see "Stale-if-error").
2. **Single-flight:** if another in-flight request for the same key is already fetching, this request waits on (coalesces into) that fetch instead of issuing its own. Waiting is free.
3. **Budget:** otherwise this request starts the flight and is charged the policy row's miss cost inside it, before the fetch starts (requests arriving meanwhile join it, step 2), and a caller over budget gets `429` with the proxy's own `Retry-After`. If the caller is over budget but a stale fallback exists, the caller gets that entry instead (`X-Cache: STALE`), because serving it costs no upstream call. See "Budget".
4. `UpstreamClient` forwards to the real upstream: it strips/normalizes inbound headers, requests standard compression (`gzip, deflate, br`, decoded transparently by fetch, so stored bytes are always uncompressed), and injects the `User-Agent` plus the credentials the provider declares: a static secret from the registry, or the proxy's current minted app token, read at the moment of use.
5. For a credentialed provider, the response is filtered before it is stored or returned: statuses and bodies that would reveal the state of the shared key are replaced with proxy-owned ones, and the body is checked against the live secret values (see "Upstream credential clues are filtered").
6. The policy row decides whether and for how long the response is cacheable. If the upstream failed (`429`, `5xx`, timeout, credential-state `502`) and a stale fallback exists, the fallback is served instead.
7. If cacheable, `RedisCacheService` stores the entry (one Hash, `hset` + `expire` in one `MULTI`/`EXEC` transaction) subject to `MAX_CACHEABLE_BYTES`.
8. The response is returned to the caller. `MetricsService` records a miss.

## Provider Allowlist (v1)

> MusicBrainz is not proxied in M1. It is on the roadmap as a provider in front of the OHF mirror (**planned, not yet built**); see "Non-goals".

| Provider key    | Upstream base URL                  | Default TTL | Injected credential     | Path allowlist              | Notes                                                  |
| --------------- | ---------------------------------- | ----------- | ----------------------- | --------------------------- | ------------------------------------------------------ |
| `theaudiodb`    | https://www.theaudiodb.com         | 30d         | `X-API-KEY` header      | `/api/v2/`                  | The v1 key-in-path is refused; see below                |
| `fanarttv`      | https://webservice.fanart.tv       | 30d         | `api_key` query         | `/v3/`                      | HTTPS; Music Assistant itself calls this host over HTTP |
| `lrclib`        | https://lrclib.net                 | 14d         | none                    | none                        |                                                        |
| `tunein`        | https://opml.radiotime.com         | 1h          | none                    | none                        | OPML directory                                         |
| `radioparadise` | https://api.radioparadise.com      | 7d          | none                    | none                        | Upstream marks responses uncacheable; the row overrides it (`fixed`) |
| `itunes`        | https://itunes.apple.com           | 30d         | none                    | none                        | Anonymous search/lookup; unrelated to `applemusic`     |
| `archive`       | https://archive.org                | 7d          | none                    | none                        | Large binaries; the row overrides the upstream's `no-store` (`fixed`) |
| `phishin`       | https://phish.in                   | 7d          | none                    | none                        | Upstream marks responses uncacheable; the row overrides it (`fixed`) |
| `radiobrowser`  | https://all.api.radio-browser.info | 1d          | none                    | none                        | `all.` is the round-robin entry host                   |
| `applemusic`    | https://api.music.apple.com        | 24h         | `Authorization: Bearer` (static token) | `/v1/catalog/` | Per-path rows override the upstream's `private`; see TTL Policy |
| `lastfm`        | https://ws.audioscrobbler.com      | 7d          | `api_key` query         | `/2.0/`                     |                                                        |
| `acoustid`      | https://api.acoustid.org           | 90d         | `client` query          | `/v2/lookup`                | AcoustID names the key `client`                        |
| `qobuz`         | https://www.qobuz.com              | 30d         | `X-App-Id` header       | `/api.json/0.2/`            | Minus the denied paths below; see "Qobuz needs a per-user token" |
| `spotify`       | https://api.spotify.com            | 6h          | `Authorization: Bearer` (minted app token) | `/v1/albums`, `/v1/artists`, `/v1/tracks`, `/v1/search`, `/v1/playlists/{id}` and its `/tracks`, `/items`, `/images` | Catalog, search and public playlists only; see below |
| `tidal`         | https://openapi.tidal.com          | 24h         | `Authorization: Bearer` (minted app token) | `/v2/albums`, `/v2/artists`, `/v2/tracks`, `/v2/searchResults`, `/v2/searchSuggestions` | Playlists unless `TIDAL_PLAYLISTS_ENABLED=false`; see below |

"Default TTL" is the TTL of the provider's last, catch-all policy row, which `TTL_FLOOR_<KEY>` overrides. Per-path rows (search, lookups by code, item details, playlists) are listed under "TTL Policy".

All injected credentials are shared **app-level** credentials, never per-user ones. Eight of the fifteen providers are credentialed (`theaudiodb`, `fanarttv`, `applemusic`, `lastfm`, `acoustid`, `qobuz`, `spotify`, `tidal`); the other seven are anonymous. Six of them inject a static secret. `spotify` and `tidal` inject a bearer token that the proxy mints for itself through the OAuth client-credentials grant; see "Secret Custody". The set of names the proxy injects is also the set it refuses from clients: both come from the same `credentials` declaration in the registry, so they cannot drift apart. `Authorization` is always refused from clients, whatever the provider. The proxy's own token arrives in that header, but the guard consumes it before the refusals run (see "Authentication").

### Planned providers (not yet built)

These follow M1, in roughly this order. Each will get a registry entry, a path allowlist and policy rows like the providers above:

- **Qobuz proxy-side login**: an OHF-owned account whose session token the proxy injects as `X-User-Auth-Token`. That would make `qobuz` usable; see "Qobuz needs a per-user token".
- **`deezer`**: the public catalog on `api.deezer.com`, anonymous. `deezer_decrypt_key` stays `hold`.
- **`musicbrainz`**: the OHF mirror, base URL from configuration.
- **`wikipedia`**: the language in the path, from a bounded language allowlist, because the upstream host is per language.
- **`coverartarchive`**: JSON endpoints only. Image redirects to archive.org are not followed into the cache.

### Path constraints

Eight providers carry a path allowlist - the same eight that are credentialed - because their host also serves surfaces a shared app-level credential must never be aimed at:

- `theaudiodb` serves `/api/v2/` only. Everything else on `www.theaudiodb.com` is the web site, which the key has no business being attached to. v1 is outside the allowlist: its key-in-path shape is refused with a named `400` first, and every other v1 shape answers the shared `404`; see "TheAudioDB v1 is refused".
- `fanarttv` serves `/v3/` only, which is the whole of the fanart.tv webservice API.
- `applemusic` serves `/v1/catalog/` only. Everything under `/v1/me/` additionally requires a per-user Music-User-Token the proxy does not hold, and the library endpoints there are writes.
- `lastfm` serves `/2.0/` only, `acoustid` serves `/v2/lookup` only: these are the read surfaces the app-level key is scoped to.
- `spotify` serves `/v1/albums`, `/v1/artists`, `/v1/tracks` and `/v1/search`, and of playlists only `/v1/playlists/{id}` and its `/tracks`, `/items` and `/images`; `/followers` under a playlist is per-user and refused. Nothing under `/v1/me`, `/v1/users`, `/v1/browse`, the player or the library is reachable: those surfaces are per-user, and the proxy's app token must never be aimed at them. Shows, episodes and audiobooks are not on the M1 allowlist. A private playlist answers `404` to an app token. The proxy caches that as a negative entry, and MA then calls Spotify directly with the user's own token.
- `tidal` serves `/v2/albums`, `/v2/artists`, `/v2/tracks`, `/v2/searchResults` and `/v2/searchSuggestions`. `/v2/playlists/` is served too unless `TIDAL_PLAYLISTS_ENABLED` is `false`; the switch is on by default. Tidal staff have said playlists need a user token, while Tidal's OpenAPI document says an app token can read them; a live check on 2026-11-14 agreed with the document: an app token read public playlists and their item pages. If a deployment's app token cannot read them, switch them off: they are then not proxied at all, because a user token is never proxied. Search is `/v2/searchResults?filter[query]=...`, whose answer names an opaque result id, and the pages of that result are `/v2/searchResults/{id}/relationships/...`; the older `/v2/searchResults/{query}` shape answers `400` upstream.

> **Spotify regression note.** MA's Spotify app is in Extended Quota Mode. If Spotify ever moves it back to Development Mode, three things break together: public-playlist caching (`/playlists/{id}/items` then works only for playlists the app owner owns or collaborates on), Spotify multi-get decomposition (the batch endpoints are removed in that mode) and 50-result search pages (search `limit` drops to 10).
- `qobuz` serves `/api.json/0.2/`, minus an explicit deny list. Qobuz delivers mutations over `GET`, so the `GET`-only rule does not stop them: `favorite/create`, `favorite/delete`, `favorite/toggle`, `playlist/create`, `playlist/delete`, `playlist/deleteTracks`, `playlist/addTracks`, `playlist/update`, `playlist/subscribe`, `playlist/unsubscribe` and `user/logout` are denied for that reason. Each is listed by name: `playlist/deleteTracks` was once refused only because it happens to start with `playlist/delete`, and `playlist/addTracks`, which Music Assistant's own Qobuz client issues over `GET`, was not refused at all. `user/login` is denied because it carries a plaintext password in the query string, which must never reach a log line or a cache key. `track/getFileUrl` is denied because it is signed with the Qobuz app secret, is bound to a per-user token and a timestamp, and is never cacheable.

Denied prefixes always win over allowed ones. An allowed prefix matches at a segment boundary: one ending in `/` admits anything below it, any other admits itself and what is below it, so Tidal's `/v2/tracks` does not admit `/v2/trackStatistics`. A denied prefix matches as a plain prefix, which only refuses more. Where a sub-resource under an allowed id must stay out, a provider lists whole-path patterns instead (Spotify's playlists). Matching is case-insensitive, and the check runs **before** any credential is attached, so a refused path never causes a shared key to leave the process. A refused path answers `404`, not `403`: a `403` would confirm that the path exists on the upstream and is merely out of bounds here.

### TheAudioDB v1 is refused (known limitation)

TheAudioDB's v1 surface spells the API key as a path segment: `/api/v1/json/<key>/<endpoint>`. The proxy holds a TheAudioDB key of its own and attaches it as the v2 `X-API-KEY` header ([`provider-registry.ts`](../src/providers/provider-registry.ts)), and it has no path-injection mechanism at all, so a caller filling that segment is always presenting a key of its own. That is refused with the named `400`, like any other client-supplied credential.

The refusal is declared per-provider rather than guessed: `credentialPathPrefixes: ['/api/v1/json/']` ([`provider-registry.ts`](../src/providers/provider-registry.ts)) names the one prefix whose following segment is credential material, and `assertNoPathCredential` matches whole segments on the canonical path ([`credential-guard.ts`](../src/proxy/credential-guard.ts)). There is deliberately no global entropy heuristic, which would refuse the opaque ids that make up normal traffic. The consequence is that **`/v1/theaudiodb/api/v1/...` is not usable through this proxy**; `/api/v2/` is, and is what the injected header is for.

The segment check covers only the `json` shape, so the allowlist is what closes the rest. It used to admit all of `/api/v1/`, and `/api/v1/xml/<key>/...` passed the segment check, was fetched with the caller's key in the path, hashed into the shared key and written to the audit fields. The allowlist is now `/api/v2/` alone, so any other v1 shape is refused before anything is fetched.

This is the right refusal rather than a gap to patch. v1 only ever worked because the caller supplied the key, which is precisely the shape the proxy exists to remove: a caller's key spent upstream, hashed into a fleet-shared cache key and written to the stored audit fields. If v1 support is ever wanted, `credentialPathPrefixes` is also where a **substitution** would hang - the proxy writing its own key into that segment on the outbound leg, with the cache key built from a placeholder so one stored entry is not bound to whichever key fetched it. That is a strictly larger change than deleting the refusal, and nothing in the current design does it.

### Qobuz needs a per-user token (known limitation)

`qobuz` is configured, allow-listed and reachable, and it does not work. Catalog reads on `/api.json/0.2/` answer `401 "User authentication is required"`: the `X-App-Id` app credential identifies the application but does not authorize the read, and Qobuz additionally wants a per-user auth token that this proxy does not hold and, per the "never per-user credentials" non-goal, will not hold. Because `qobuz` is a credentialed provider, that upstream `401` is mapped to a proxy-owned `502` before it reaches the caller, so **every credentialed `qobuz` endpoint returns `502`** rather than anything useful.

Nothing about the provider entry is wrong, and the fix is not in this proxy: sharing one fleet-wide cached payload only makes sense for a response that does not depend on who asked, and a per-user-authorized Qobuz read is not that response. The entry is kept because the path allowlist, the deny list and the credential custody rules around it are all still the right shape if Qobuz ever exposes an app-authorized read surface. Until then, treat `qobuz` as configured-but-dead and do not route Music Assistant traffic to it.

**Planned, not yet built:** the proxy logs in to an OHF-owned Qobuz account itself and injects that account's session token as `X-User-Auth-Token` alongside `X-App-Id`. That token is the proxy's own and is never a caller's, so the "never per-user credentials" rule still holds. `user/login` stays denied to clients.

### Why `theaudiodb` is pinned to `www.`

The apex `theaudiodb.com` issues a 301 to `www.theaudiodb.com`. Per the fetch specification, a cross-origin redirect strips only `Authorization` and `Cookie` from the reissued request: every other header, including the injected `X-API-KEY`, is re-sent to the redirect target. Pinning the base URL to the `www.` host removes both the extra hop and the re-send.

## Secret Custody

The proxy manages 17 shared app-level provider secrets, split into three custody classes: `inject`, `exchange` and `hold`. The class is declared in the secret catalog and enforced at boot. Each of these is a startup failure, not a runtime leak:

1. a static `query`, `header` or `bearer` injection that references anything other than an `inject` secret;
2. an `exchange` secret referenced by anything other than the minter its catalog entry names, or a minted-bearer injection that names a minter that does not exist;
3. a `hold` secret referenced by anything at all.

**`inject` (6).** Attached to an outbound upstream request by the provider that declares them, per the table above:

| Secret               | Environment variable | Used by      | Attached as             |
| -------------------- | -------------------- | ------------ | ----------------------- |
| `theaudiodb_api_key` | `THEAUDIODB_API_KEY` | `theaudiodb` | `X-API-KEY` header      |
| `fanarttv_api_key`   | `FANARTTV_API_KEY`   | `fanarttv`   | `api_key` query         |
| `apple_music_token`  | `APPLE_MUSIC_TOKEN`  | `applemusic` | `Authorization: Bearer` |
| `lastfm_api_key`     | `LASTFM_API_KEY`     | `lastfm`     | `api_key` query         |
| `acoustid_api_key`   | `ACOUSTID_API_KEY`   | `acoustid`   | `client` query          |
| `qobuz_app_id`       | `QOBUZ_APP_ID`       | `qobuz`      | `X-App-Id` header       |

**The Apple Music token expires.** `APPLE_MUSIC_TOKEN` is a developer JWT signed outside the proxy, valid for at most six months, and nothing renews it: once it lapses, every `applemusic` miss is the proxy-owned `502`. At boot the proxy decodes its payload **without verifying it** (it does not hold Apple's key and does not need it) and reads `exp`. It logs a warning with fewer than 30 days left, an error once it has expired, and one warning, without failing, when the value is not a JWT with a numeric `exp`. `/metrics` reports `credentials.appleMusicTokenDaysToExpiry` (whole days, negative once expired, `null` when unknown), recomputed on every read, and `__heartbeat__` reports `appleMusicToken` as `unconfigured`, `ok`, `expiring`, `expired` or `unknown` without failing. No message carries the token or any part of it. The injection itself is unchanged.

**`exchange` (4).** Used server-side, and only by a token minter, to obtain the proxy's own upstream app token through the OAuth client-credentials grant. They are **never attached to a proxied request and never vended**. The minted token is what gets injected (`Authorization: Bearer`). It is held in process memory, refreshed before it expires, and added to the redaction set before first use.

| Secret                    | Environment variable      | Minter    | Token endpoint                                                     |
| ------------------------- | ------------------------- | --------- | ------------------------------------------------------------------ |
| `spotify_client_id`       | `SPOTIFY_CLIENT_ID`       | `spotify` | `POST https://accounts.spotify.com/api/token`, HTTP Basic          |
| `spotify_client_secret`   | `SPOTIFY_CLIENT_SECRET`   | `spotify` | as above                                                           |
| `tidal_app_client_id`     | `TIDAL_APP_CLIENT_ID`     | `tidal`   | `POST https://auth.tidal.com/v1/oauth2/token`, credentials in body |
| `tidal_app_client_secret` | `TIDAL_APP_CLIENT_SECRET` | `tidal`   | as above                                                           |

`spotify_client_id` moved from `hold` to `exchange`: the proxy now uses MA's existing Spotify app, which is in Extended Quota Mode, for its own client-credentials token. `spotify_client_secret` and the `tidal_app_*` pair are new. The Tidal pair may be an OHF developer-portal app or the same client as MA's device-login pair (`tidal_client_id_v2` and its secret): the live check on 2026-11-14 showed Tidal issues that client a client-credentials token that `openapi.tidal.com` accepts. The values are then configured under both names. Only the `tidal_app_*` names are ever sent, and only to Tidal's token endpoint; under the `_v2` names the values stay `hold`. Sharing the client also shares its Tidal quota with every Music Assistant install that logs in with it. A minted provider counts as configured when all of its minter's `exchange` secrets are set, not when it currently holds a live token. Otherwise a failed refresh would flip the provider from `502` to `404` and break the refusal parity described below.

**Minting** (`src/minting/`). Each worker keeps one token per configured minter warm: the first exchange runs at application bootstrap without blocking it, and each token is refreshed at 80% of its `expires_in` (at least a minute before it expires, halfway through for a lifetime too short for that, and never sooner than 10 s after the exchange). A missing or non-positive `expires_in` counts as 300 s, and more than a day counts as a day. The lifetime counts from when the exchange was sent, not when the response arrived, so a slow response cannot stretch a token past its real expiry; a token whose lifetime ran out in transit is refused. A token must be 16 to 4096 characters of RFC 6750 `b64token` (letters, digits, `-._~+/`, trailing `=`): a very short one would be masked wherever its text occurs, and a quote or backslash would be escaped when an upstream echoes the token in JSON, where the byte-matching redactor would miss it. A minter runs only when it is configured and a registered provider injects its token; the heartbeat reports any other as `unused`. A failed exchange is retried with jittered backoff, 1 s doubling to 60 s, while the current token stays in use until its own expiry; after that a miss on that provider is the proxy-owned `502`, and hits are still served. That `502` is byte-for-byte the one a refused token gets (status, body and headers), so a client cannot tell a worker without a token from an upstream that refused one. The exchange is a `POST` through the same `UPSTREAM_FETCH` as every upstream call, with redirects refused (a redirecting token endpoint is misconfigured or hijacked, and following it would re-send the credentials), a 64 KiB response cap and the upstream timeout. The response body is parsed and dropped: it is never logged, cached or put in an exception, and a failure is reported by status only. A forced refresh after an upstream `401` is skipped within five minutes of the last exchange attempt, and while failed exchanges are backing off, so a path that refuses every app token cannot make the proxy call the token endpoint, or grow the redaction set, on demand; at most 288 forced exchanges per worker per day. The retry is made only with a token the request has not tried: one another request already minted, or the result of the forced refresh, never the refused token handed back again. Its extra upstream call is not charged to the client, whose request did not cause it. Minter state is reported on `/__heartbeat__` as `minter.<key>` (`unused`, `unconfigured`, `ok`, `refreshing` or `no-token`, never failing the check), and `/metrics` counts `minterRefreshOk` and `minterRefreshFailed` per minter and `minterForcedRefresh` per provider.

Reversed on 2026-11-10 because the proxy now performs client-credentials exchanges for its own app tokens. The custody model used to say there was deliberately no third class: "A `GET`-only proxy that never hands a secret to a caller simply has no injection point for them." The `exchange` class keeps the half of that rule that matters. These secrets are still never sent anywhere except their provider's token endpoint, and still never reach a caller.

**`hold` (7).** Validated at startup and registered for redaction, but **never injected, never exchanged and never vended**. Each of these is either not an HTTP credential at all, or is meaningful only alongside a per-user token the proxy does not and will not hold.

| Secret                   | Environment variable     | Why it is held rather than injected                                                                                                           |
| ------------------------ | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `deezer_decrypt_key`     | `DEEZER_DECRYPT_KEY`     | Not an HTTP credential. It is the Blowfish master secret used client-side to decrypt track chunks, and is never sent to Deezer in any request.   |
| `tidal_client_id_v2`     | `TIDAL_CLIENT_ID_V2`     | MA's device-login client. It only makes sense for a user's device-code or refresh exchange, and that pass-through was dropped for good on 2026-11-10 because a user token is never proxied. Held for good under this name; the same client may also be configured as `tidal_app_client_id` for the proxy's own token. |
| `tidal_client_secret_v2` | `TIDAL_CLIENT_SECRET_V2` | Same device-login client, and a client secret. Held for good for the same reason.                                                                |
| `tidal_client_id`        | `TIDAL_CLIENT_ID`        | Legacy pair, removed from Music Assistant in the official-API migration. Retained only so the value is recognized and redacted.                  |
| `tidal_client_secret`    | `TIDAL_CLIENT_SECRET`    | Same legacy pair. Even when it was in use it was never transmitted in any HTTP request.                                                          |
| `lastfm_api_secret`      | `LASTFM_API_SECRET`      | Signs Last.fm `POST` write methods, and a signature is useless without a per-user session key. Reads need only `lastfm_api_key`.                 |
| `qobuz_app_secret`       | `QOBUZ_APP_SECRET`       | Signs exactly one endpoint, `track/getFileUrl`, which is per-user, time-bound and never cacheable. That path is on the `qobuz` deny list.        |

Holding a secret without an injection point is deliberate rather than vestigial. These are values the deployment already has to hand, and registering them here is what lets the redaction layer recognize them: if one ever turns up in a URL, a log line, an exception, a Sentry event, a response body or a cache entry, it is caught by the same machinery that protects the injected and exchanged secrets instead of passing through unrecognized. Every one of the 17 is optional. Leaving an injected secret, or one of a minter's exchange secrets, unset takes exactly one provider out of service; leaving a held one unset costs nothing but that recognition.

The redaction set **grows at runtime**. Minted app tokens are added to it before they are first used, and a superseded token stays masked long after it stopped being valid. Each minter's current token is pinned and never evicted; retired tokens form a history of the last 64, oldest dropped first, because every redactor scans for every value on the response path. At normal lifetimes the oldest retired token kept expired a day or more earlier. Every token is masked literally. Each current token, the four most recently retired, and every token an in-flight request sent (held until its response is sanitized, however many rotations happen meanwhile) is also masked in any spelling an upstream could echo it in: every character literally, as a JSON `\\u00XX` escape, as a percent escape in either hex case (URL and form encoding), and a slash also as `\/`, in any mix. Listing whole spellings does not converge, because an encoder may escape any character; matching per character does. Bodies are matched as latin1, which maps each byte to one character and back, so no other byte changes. The literal and escaped matchers both run over the original text, and their matches are merged before anything is replaced: run one after the other, the first could break an overlapping match of the second and let its remainder through. A token is validated before it is pinned, so a refused token never pushes a current one into the history.

**Proxy-own keys.** Two secrets belong to the proxy itself rather than to a provider: the Ed25519 signing key for proxy access tokens (`AUTH_SIGNING_JWK`) and the HMAC salt for hashed client addresses (`IP_HASH_SALT`). They are not upstream credentials, so the custody classes above do not describe them and they are not in the provider catalog. They are registered with the same redaction set, the signing key as both the raw environment string and its private `d` member, so neither can reach a log, an exception, Sentry or a response. The password embedded in each Redis and Postgres connection URL is registered the same way.

> **Never build a per-track key-derivation endpoint for `deezer_decrypt_key`.** Deriving a per-track key from the master secret is an obvious-looking convenience and is unsafe here in a way rate limiting cannot fix: the derivation is invertible, so a single derived key returned to a caller recovers the master secret in full. There is no "one track" exposure to bound. The master secret stays server-side, unused by the proxy, and the derivation stays on the client that already has it.

## Cache-key Canonicalization

The cache key is a SHA-256 over a canonical representation, prefixed with `mapx:v3:`.

Canonical inputs:

- **provider** (allowlist key)
- **method** - `HEAD` shares the same key as `GET`, so a HEAD **hit** is served from the stored GET entry's headers and status. A HEAD **miss** is a different thing entirely and describes less; see the `HEAD` paragraphs under "TTL Policy".
- **canonical path** - the single form `canonicalizePath` produces, described under "Path canonicalization" below. The same string is what the path allowlist is matched against and what the upstream URL is built from.
- **sorted query parameters** - sorted by key (then value) so parameter order doesn't fragment the cache. The query forwarded upstream is put in the same order, so two spellings that share a key also share one upstream URL. Without that, `limit=100&limit=1` and `limit=1&limit=100` shared an entry while a last-wins upstream answered them differently.
- **`Accept` and `Accept-Language`, in their bounded forms** - these can vary the representation, so they participate in the key, but only after being folded to a closed set; see "Bounded content negotiation" below.

Explicitly **excluded** from the key:

- Credential-shaped query parameters and headers. These are not filtered during canonicalization: they are **stripped from the inbound request before it reaches the canonicalizer** (see "Downstream credentials are refused"). A credential name is constant per provider, so it would only fragment the cache, and a credential *value* must never be able to reach the key input, the stored `canon` field or the stored `upstream` field. Stripping first makes that structural rather than a filter that has to be remembered at each site.
- `Accept-Encoding` - the proxy picks the outbound value itself and stores the decoded (uncompressed) bytes, so encoding never varies the stored representation. The one request shape where the outbound value differs, a `Range` request, never reaches the cache at all.
- The caller's identity and the matched policy row. Every registered client shares one entry; the policy row is resolved from the same canonical path and query the key is hashed from, so it cannot select a different entry. The one deliberate addition is a Spotify playlist page, whose key also carries the playlist's current `snapshot_id` (see "TTL Policy"). That value is appended to the canonical string, and the upstream URL is not changed.

```
key = "mapx:v3:" + sha256( provider | method(GET/HEAD→GET) | canonicalPath | sortedQuery | boundedAccept | boundedAcceptLanguage [| snapshotVariant] )
```

The canonicalizer sees a request from which credential material has already been removed, so `sortedQuery` needs no exception list of its own.

### Bounded content negotiation

`Accept` and `Accept-Language` are client-controlled, effectively unbounded, and they participate in the key. Left raw, one caller mints unlimited distinct keys - `application/json;q=0.9001`, `q=0.9002`, and so on - and every one of them is a fresh upstream fetch on the **shared** credential. Edge rate limiting is keyed on the URL and never sees a request header, so nothing else bounds this.

Both headers are therefore folded to a closed set before the request goes any further:

- `normalizeAccept` ([`cache-key.service.ts`](../src/proxy/cache-key.service.ts)) returns the first media range the client asked for that is one of six the allow-listed upstreams actually vary on (`application/json`, `application/xml`, `text/xml`, `text/html`, `text/plain`, `application/octet-stream`). `q` values and other parameters are dropped. Anything unrecognized returns "no preference", and the header is then **omitted** rather than defaulted, because an absent `Accept` and `Accept: */*` mean the same thing to an upstream and must reach the key as the same thing.
- `normalizeAcceptLanguage` ([`cache-key.service.ts`](../src/proxy/cache-key.service.ts)) keeps the primary subtag of the first tag and nothing else, so the 676 two-letter tags are the whole of the space a caller can address.

**The bounding is applied to the key and to the outbound request together, from one value.** `withBoundedNegotiation` ([`proxy.service.ts`](../src/proxy/proxy.service.ts)) rewrites the two headers on the guarded request, and both the cache key and `buildOutboundHeaders` read from there. Bounding the key alone would be a cache-poisoning primitive: the client would still steer which representation the upstream returns while leaving the key it is stored under unchanged, which is the same client-influences-response-but-not-key shape the query canonicalization exists to close.

The consequence is deliberate and worth stating plainly: **`en-GB` and `en-US` now share one cache entry, and the upstream is asked for `en`.** Region is dropped because no allow-listed upstream negotiates a regional variant through this header - the ones that vary by locale take a query parameter (`lang`, `l`) that the cache key already distinguishes. A caller that sends `Accept: application/vnd.something+json` is likewise sent upstream with no `Accept` at all, which is the honest description of what this proxy will ask for on its behalf.

### Path canonicalization

`canonicalizePath` is the only authority on the shape of a path. The path allowlist, the cache key and the fetched URL all read its output, because a guard that reads one form while the upstream serves another is the whole bug class: `api.json/0.2/x/../user/login` was allow-listed as a path under `/api.json/0.2/` and fetched as the Qobuz login endpoint.

It does not normalize everything it is handed. Several shapes are **refused** rather than rewritten, because rewriting them would invent a spelling no upstream will ever perform:

- **Ambiguous percent-encoding is refused**, not decoded until it settles. A path is refused when any `%` does not begin a complete two-digit escape, and when any escape is `%25`. `%25` is the only escape that can decode into another escape, so once it is gone a single decode pass provably reaches a fixed point. Decoding repeatedly instead would be its own vulnerability class: every extra pass invents a spelling no upstream performs, and `%252f` becomes a slash here that is not a slash there. The price is that a proxied path cannot carry a literal `%`; no allow-listed provider needs one.
- **Traversal above the provider base is refused**, not clamped. Dot segments are resolved, in their `%2e` spellings too, but a `..` with nothing left to pop answers the refusal instead of being silently flattened the way the URL parser flattens it on the wire - which is precisely how the guard and the wire came to disagree.
- **A path that is not a path is refused**: one that moves the host, opens a query, or opens a fragment. The fragment case is the one that actually arrives. `a#b` would send the injected credential parameters upstream as part of a fragment, which is to say not at all, while the cache key counted them.

For a path it accepts, what it guarantees is:

- **The separators `%2f` and `%5c`, and the escapes of RFC 3986 unreserved characters, are decoded** - in exactly one pass. The separators because upstreams decode them before routing while the URL parser does not, which is how `user%2flogin` reached a denied endpoint with a credential attached. The unreserved characters because RFC 3986 defines `%65` and `e` as the same character, so `us%65r` is `user` to the upstream router and was `us%65r` to the deny list. Reserved characters stay encoded: decoding those would change what the path means rather than how it is spelled. A literal backslash folds into `/`, mirroring what the URL parser does on the wire.
- **Empty and `.` segments are dropped**, which collapses runs of slashes and the leading slash in one step, so `/api//search` and `api/search` are one entry rather than two.
- **A trailing slash is preserved, not normalized away.** `/2.0/` is the Last.fm endpoint and `/2.0` is a redirect to it, and only the first matches the allowlist. A trailing dot segment implies one, which is how the URL parser reads it too.
- **The result is a fixed point.** It is passed through the URL parser itself, so any rewriting that parser would do on the wire (percent-encoding unsafe characters, dropping tabs and newlines) happens here instead. The fetched path is byte-identical to the string the key was hashed from, and canonicalizing an already-canonical path returns it unchanged.

A refusal answers exactly as an unknown provider does: `404` with the shared refusal body. The reason (`percent-encoding`, `traversal`, `malformed`) is a bounded internal label for logs and counters, never shown to a client. `canonicalize` additionally throws rather than hashing a non-canonical path, so a refused path could not name a cache entry even if the order of the checks were ever rearranged.

## TTL Policy

How long a response stays fresh is decided by a **policy table**: per provider, an ordered list of rows. The first matching row wins, and the last row has no match condition (the provider's default). The row is resolved from the **canonical** path and the credential-stripped query, the same values the cache key is hashed from.

| Column | Meaning |
| --- | --- |
| match | Path prefix, path pattern and/or a query predicate. Absent on the default row |
| TTL | Seconds the entry is fresh |
| mode | `floor`: the original rule, described below. `fixed`: the row's TTL is used whatever the upstream's `Cache-Control` or `Expires` say, including `private`, `no-store` and `no-cache` |
| miss cost | Budget points charged to the caller who leads an upstream fetch (see "Budget") |
| negative TTL | TTL for a stored `404`/`410`; defaults to the provider's error TTL |
| stale window | Seconds past freshness during which the entry may be served on upstream failure. Default 7 days, capped at 7 days, `0` turns it off |

For `floor` rows, the original rule still applies:

1. If the upstream response is `Cache-Control: no-store`, `no-cache` or `private`, it is **uncacheable** - pass through, do not store. `no-cache` is uncacheable here for the same reason as `no-store`: the proxy has no revalidation path, so an entry it stored would be served stale for the whole TTL rather than re-checked. Only the bare directive counts; the qualified form (`no-cache="set-cookie"`, which restricts named fields rather than the response) stays cacheable.
2. Otherwise the candidate TTL is taken in priority order: `s-maxage` > `max-age` > `Expires` (converted to a relative TTL).
3. The result is raised to the row's TTL when the upstream value is absent or shorter.
4. A **cap** is applied so nothing is stored effectively forever: about 60 days, or the row's own TTL when that is longer (the 90-day AcoustID row).

`TTL_FLOOR_<KEY>` overrides the TTL of a provider's **default row only**, so one variable cannot flatten the per-path rows.

### Starting policy rows (M1)

Stale windows follow one rule: 1 hour for search and playlist rows, 7 days for everything else.

| Provider · resource | TTL | Mode | Cost | Negative | Stale |
| --- | --- | --- | --- | --- | --- |
| fanarttv · all | 30 d | floor | 1 | 24 h | 7 d |
| theaudiodb · by MBID | 30 d | floor | 3 | 7 d | 7 d |
| theaudiodb · name search | 24 h | floor | 3 | 24 h | 1 h |
| acoustid · lookup | 90 d | floor | 5 | 7 d | 7 d |
| lastfm · artist info / similar | 7 d | floor | 5 | 24 h | 7 d |
| lastfm · lists (`chart.*`, `geo.*`, `tag.getTop*`, `user.*`; the last `method` decides) | 24 h | floor | 5 | 6 h | 7 d |
| applemusic · album and its tracks, song (`albums[/{id}[/tracks]]`, `songs[/{id}]`, without `views`) | 30 d | **fixed** | 2 | 1 h | 7 d |
| applemusic · artist (`artists[/{id}]`, without `views`) | 14 d | **fixed** | 2 | 1 h | 7 d |
| applemusic · playlist and its tracks | 1 h | **fixed** | 2 | 1 h | 1 h |
| applemusic · catalog (default: an artist's albums and top songs, `views`, stations) | 24 h | **fixed** | 2 | 1 h | 7 d |
| applemusic · search | 6 h | **fixed** | 2 | 10 min | 1 h |
| applemusic · `filter[isrc]` / `filter[upc]` on `songs`, `albums`, `music-videos` | 7 d | **fixed** | 2 | 10 min | 7 d |
| phishin, archive, radioparadise · default | provider default | **fixed** | 1 | provider error TTL | 7 d |
| lrclib, tunein, itunes, radiobrowser, qobuz · default | provider default | floor | 1 | provider error TTL | 7 d |
| spotify · search with `isrc:`/`upc:` | 7 d | fixed | 2 | 10 min | 1 h |
| spotify · search | 6 h | fixed | 2 | 10 min | 1 h |
| spotify · playlist head `/v1/playlists/{id}` | 30 min | fixed | 2 | 1 h | 1 h |
| spotify · playlist page `/v1/playlists/{id}/(tracks\|items)` | 24 h, keyed by `snapshot_id` (30 min without it) | fixed | 2 | 1 h | 1 h |
| spotify · album and its tracks, track (`/v1/albums[/{id}[/tracks]]`, `/v1/tracks[/{id}]`) | 30 d | fixed | 2 | 1 h | 7 d |
| spotify · artist `/v1/artists[/{id}]` | 14 d | fixed | 2 | 1 h | 7 d |
| spotify · catalog (default: an artist's albums and top tracks) | 6 h | fixed | 2 | 1 h | 7 d |
| tidal · search | 6 h | fixed | 2 | 10 min | 1 h |
| tidal · `filter[isrc]` / `filter[barcodeId]` | 7 d | fixed | 2 | 10 min | 7 d |
| tidal · album and its items, track (`/v2/albums/{id}[/relationships/items]`, `/v2/tracks/{id}`) | 30 d | fixed | 2 | 1 h | 7 d |
| tidal · artist `/v2/artists/{id}` | 14 d | fixed | 2 | 1 h | 7 d |
| tidal · playlist (unless `TIDAL_PLAYLISTS_ENABLED=false`) | 1 h | fixed | 2 | 10 min | 1 h |
| tidal · catalog (default: an artist's albums and tracks, similar items, filtered collections) | 24 h | fixed | 2 | 1 h | 7 d |

**Item details.** An album's details and track listing and a track do not change once published, and an artist's profile hardly does, so the streaming catalogs keep them 30 and 14 days; Music Assistant itself keeps these items 30 days. What changes with a new release (an artist's release list and top tracks) and similar-item lists keep the provider's default, and free-text search keeps 6 hours. Public playlists are kept 30 minutes on Spotify, where the head alone decides how soon a changed playlist shows (see below), and an hour on Tidal and Apple Music, where a playlist and its pages share one row.

**Spotify playlist pages.** A page is keyed by the playlist's current `snapshot_id`, so it can be kept for 24 hours and still change the moment the playlist does. The proxy reads the snapshot from an internal lookup, `GET /v1/playlists/{id}?fields=snapshot_id`, served through the cache like any request: its own entry under the playlist-head row (30 minutes, a negative entry for an hour), single-flighted. The snapshot is appended to the page's canonical string; the upstream URL is unchanged. A lookup `404` or `410` (a private or deleted playlist) is the page's answer too, and the page is never fetched.

This is the first place the proxy parses a payload. It reads only `snapshot_id` from a body of at most 1 KiB, requires a JSON object whose `snapshot_id` is 1 to 128 characters of `[A-Za-z0-9+/=_-]` (no separator can reach the canonical string), and falls back to the unkeyed 30-minute page when a `2xx` lookup carries anything else. Any other lookup answer is the page's answer: a failure (`429`, `5xx`, the proxy-owned `502`, a budget refusal) is returned as it is rather than repeated by a second upstream call for the page, which would also ignore a cool-down the lookup may just have started. A stale lookup (its upstream failing or cooling down) still picks the page, so an outage does not turn into page fetches, but a cached page it picks is answered `STALE`.

The client is given the snapshot's lifetime, not the page's: `Cache-Control: private, max-age=1800`, with `Age` counted from when the lookup was fetched, as for a revalidated response. Otherwise Music Assistant would keep a 24-hour page past the next playlist change. A stored negative page keeps its own lifetime.

Two limits are accepted. The page payload carries no snapshot, so a page Spotify serves from a lagging replica just after the lookup saw a newer snapshot is stored under the newer key, and kept until the playlist next changes. And a lookup is a cache operation of its own, counted as a hit, miss or stale like any other, so a playlist page request can count twice in `/metrics`.

A lookup fetched from upstream is charged at the page's miss cost (2) to the caller that leads it, and that caller's page fetch is then not charged again; a cached lookup is free. A cold page therefore costs 2 points, as any miss does, and a page behind an expired lookup costs the lookup. Leaving the lookup unpaid, as first planned, would let a caller drive unmetered upstream calls with the proxy's token, one unknown playlist id at a time, since a `404` lookup ends the request before any charged fetch.

**Planned, not yet built:** background revalidation (stale-while-revalidate). M1 serves stale only on error.

### Response headers for MA

The upstream's `Cache-Control` is no longer the truth once a row can override it, so the proxy generates its own and never copies the upstream's:

- a stored entry served as `HIT` or `STALE`: `Cache-Control: private, max-age=<freshUntil − storedAt>` and `Age: <now − storedAt>`. A stale answer therefore shows `Age` greater than `max-age`, as RFC 9111 requires. `private` because each response goes to one registered client;
- a `MISS` that was stored: the same `max-age`, no `Age`, except a Spotify playlist page behind a cached snapshot, which carries the snapshot's age (see "Spotify playlist pages");
- anything not stored (`BYPASS`, errors, responses too large to store): `Cache-Control: no-store`. It is the default, set by a global middleware before the token guard runs, so a refused token (`400`/`401`) and anything an exception filter answers carry it too; the proxy replaces it only on an answer it stored.

A stored answer also carries `Vary: Accept, Accept-Language`, because the cache key includes both (bounded), so a client cache must not reuse an English JSON answer for a German XML request to the same URL.

`X-Cache` is `HIT`, `MISS`, `STALE` or `BYPASS`. No `Warning` header is emitted, because RFC 9111 made it obsolete.

A `HEAD` is never stored, whatever the TTL works out to. It shares the `GET` cache key by design, so storing one would pin `200` with a zero-byte body under that key for the whole TTL and starve every later `GET` of the real body. A `HEAD` miss is fetched, returned and dropped; it is deliberately not upgraded to an upstream `GET`, which would turn a cheap client request into an expensive one. Serving a `HEAD` from an entry a `GET` already stored stays correct and is unaffected.

That split is visible to the client, and it is meant to be. **A `HEAD` carries the GET's validators only on a HIT.** On a hit there is a stored body behind the response, so the proxy sets `Content-Length` from it and applies the ETag Express would have generated for the equivalent `GET` - the HEAD path ends via `res.end()`, which skips the generation `res.send()` performs, so without that a conditional client saw a validator on the `GET` and none on the `HEAD` for the same resource. On a **miss** it sets neither ([`proxy.controller.ts`](../src/proxy/proxy.controller.ts)). The body behind a HEAD miss is zero bytes by design, so `Content-Length: 0` and a generated `W/"0-47DEQpj..."` are both claims about a resource this response never saw - a perfectly well-formed validator for something that is neither empty nor that ETag, which a conditional `GET` would then act on. An upstream `ETag` and `Last-Modified` replayed from a stored entry still win, on both paths.

### Providers that used to never cache

Four upstreams answer with `private`, `no-store` or `no-cache` on every response: `applemusic`, `phishin`, `archive` and `radioparadise`. Under the original rule the proxy was a pass-through for them: every request was a MISS and nothing was ever stored. Their rows are now `fixed`, so their responses are stored for the row's TTL. For `applemusic` this deliberately overrides an explicit `no-store`. The override is scoped to the rows listed above, and every other provider keeps `floor`.

Reversed on 2026-11-10 because the four providers had a permanent 0% hit rate, while their catalog responses do not depend on who asked: they are fetched with one app-level credential, or none, and are the same for every caller. The original rule read: "Honor the upstream `Cache-Control`/`Expires`; apply a per-provider floor when absent or too short; cap at a sane maximum", and on these four providers: "Overriding this would mean ignoring an upstream's explicit instruction not to share its response, which is exactly the decision a transparent proxy does not get to make on the fleet's behalf."

## Header Handling

**On the inbound (client → upstream) leg:**

- Forward **only** an allowlist of client headers (`Accept`, `Accept-Language`, `Range`) - everything else (`Cookie`, `Authorization`, `X-Forwarded-*`, hop-by-hop headers, etc.) is structurally excluded.
- **`Accept` and `Accept-Language` are forwarded in their bounded forms, not as the client spelled them.** The fold happens once, before the request is keyed and before it is sent, so the value that went upstream and the value that named the entry are the same string. Normalizing only the key would let a client steer the representation without moving the key it lands under. See "Bounded content negotiation".
- Set `Accept-Encoding` to `gzip, deflate, br` on the normal path. `identity` is deliberately **not** sent there: it is an unusual, bot-like signal that some upstream WAFs/CDNs (archive.org, phish.in, opml.radiotime.com) answer with `426 Upgrade Required`. A normal value avoids the challenge while staying byte-transparent, because fetch decodes the body and `Content-Encoding` is never stored.
- **A forwarded `Range` is the one exception, and sets `Accept-Encoding: identity`.** Correctness wins there: byte offsets are relative to the representation the upstream sends, so asking for a range of a *compressed* representation hands fetch a truncated gzip member, which it decodes to nothing - a `206` with an empty body. Range requests are rare enough that the WAF risk is worth taking to return real bytes, and they never reach the cache (see "Negative / Error Caching").
- Inject the proxy `User-Agent` and the provider's declared credentials: a query parameter, a header, or `Authorization: Bearer`, per the registry. Injected headers are applied last, so they always win over anything a client managed to get forwarded.
- Refuse the request outright if the client supplied credential material of its own. Header allowlisting alone is not enough here, because a credential can arrive as a query parameter; see "Downstream credentials are refused".

**On the outbound (upstream → client) leg:**

- Strip `Set-Cookie` and the upstream cache/age headers (`Cache-Control`, `Expires`, `Age`, `Pragma`). TTL is managed internally, and the proxy emits its own `Cache-Control` and `Age` instead (see "Response headers for MA").
- **Store only a whitelist** of content-describing headers: `Content-Type`, `Content-Language`, `ETag`, `Last-Modified`, `Content-Disposition`.

## Redis Value Schema

Each cached entry is **one Redis Hash** keyed by the cache key, with fields:

| Field      | Contents                                                        |
| ---------- | --------------------------------------------------------------- |
| `status`   | HTTP status code of the stored response                         |
| `headers`  | JSON object of the whitelisted content-headers                  |
| `storedAt` | Timestamp the entry was written (epoch seconds)                 |
| `freshUntil` | Epoch seconds when the entry stops being fresh: `storedAt + TTL` |
| `upstream` | Resolved upstream URL, injected secrets redacted (debug/audit)  |
| `canon`    | The canonical key input string (debug/audit)                    |
| `body`     | The raw response body as a Buffer (uncompressed bytes)          |

Reads fetch every field in one `HMGET` (binary for the body only), so a refresh by another worker landing between two reads cannot pair one write's body with another's headers and `freshUntil`. Writes use one `MULTI`/`EXEC` transaction: `hset` of all fields followed by `expire` with the **hard expiry**, which is TTL + the row's stale window, so no entry is ever left without an expiry, and a refused `hset` (OOM) cannot leave the `expire` applied to the previous entry. A write that fails is reported to the proxy, which then answers `no-store` and drops the fallback the answer superseded. A read treats an entry past `freshUntil` as stale, and so does an entry with a missing or unparsable `freshUntil`. Negative entries (`404`/`410`) are written with a stale window of 0. Bodies larger than `MAX_CACHEABLE_BYTES` are **not** stored - the response is still streamed to the client, just not cached.

The cache Valkey runs `allkeys-lfu`, which evicts by access frequency and ignores TTL. A long hard expiry therefore does not protect a stale key: cold stale entries are evicted first under memory pressure. That bounds the memory cost of the stale window, at the price of losing cold entries just when an outage would make them useful.

### The cache is a best-effort dependency

Redis is a performance dependency, not a correctness one: the proxy can always answer a request without it, just more expensively. Every method on `RedisCacheService` therefore degrades instead of throwing ([`redis-cache.service.ts`](../src/redis/redis-cache.service.ts)). A failed **read** is treated as a miss and the request refetches upstream. A failed **write** is logged and the response is returned anyway.

This replaces a real outage shape. The write happens *after* the upstream has already answered, and inside the single-flight load, so one propagated cache fault turned a successful fetch into a `500` - not just for the request that triggered it, but for every caller coalesced behind it. Degrading is the safe direction: a miss costs an upstream call, a `500` costs a response the proxy was holding in memory.

The read path deliberately catches decode failures too, not only connection failures: an entry whose `headers` field will not `JSON.parse` is an entry that cannot be served, and treating it as a miss refetches and overwrites it, where throwing would pin a `500` on that key until its TTL ran out.

The cost of degrading is that a broken cache is quiet, so every fault is logged - a read fault at `warn` (indistinguishable from a miss, request still succeeded), a write fault at `error` (nothing downstream notices, and the next identical request pays for another upstream fetch). Keys are `mapx:v3:<sha256>` hashes, so naming one in a log leaks nothing about the request behind it, and the error's own type is logged alongside its message so a `SyntaxError` from a poisoned entry is distinguishable at a glance from a `ReplyError` out of Redis.

> **`exec()` does not reject on a per-command error.** It reports each command's failure *inside* its result array and rejects only when the transaction as a whole could not be run, so an `OOM command not allowed` against a full `maxmemory` instance - the exact failure the eviction policy documented under "Security Hardening" is *designed* to produce - resolved normally with the error tucked inside and was discarded. The cache simply stopped filling, with nothing in the log to say so. The results array is now inspected explicitly ([`redis-cache.service.ts`](../src/redis/redis-cache.service.ts)).

### Cache namespace

Keys are prefixed `mapx:v3:`. The namespace moved to v3 with the policy table and `freshUntil`: a v2 entry has no `freshUntil` and was stored under the honor-upstream rule. No production deployment existed, so the bump costs nothing.

It moved from v1 to v2 with the credential-handling rework, because entries written under v1 predate the stripping of client-supplied credential parameters: a v1 entry may have been fetched using a caller's own key and then served to the whole fleet. Bumping the prefix abandons old entries outright rather than depending on an operator remembering to flush the cache during rollout. Old keys expire on their existing TTLs and are evicted in the meantime.

## Negative / Error Caching

- `404` / `410`: cached for the policy row's negative TTL (default `ERROR_TTL_SECONDS`) to absorb repeated misses for genuinely-missing resources. A negative entry has no stale window.
- `5xx`: **never cached** - always re-attempt upstream. A stale fallback is served instead when one exists (see "Stale-if-error").
- `429`: **passed through** to the client, **not cached**, unless a stale fallback exists. For a credentialed provider the upstream `Retry-After` is suppressed rather than relayed: see "Upstream credential clues are filtered". This `429` is the upstream's. The proxy's own budget `429` is a different answer with its own `Retry-After` (see "Budget").
- `401` / `403` from a credentialed provider: **never relayed and never cached**. The client sees a proxy-owned `502`, for the same reason. On a minted app token, a `401` first triggers one forced token refresh and one retry; if that still fails, the answer is the same `502`. A `403` is not retried.
- `3xx`: **never cached.** Redirects are followed, so a `3xx` that reaches the store is one fetch could not follow (no `Location`, a `300`, a `304`), and it would be replayed without its `Location` anyway. For a credentialed provider it was also stored with the upstream's own `private` or `no-store` already discarded by the sanitizer, for the whole provider floor. Only `2xx` responses are stored on the success path.
- Requests carrying a `Range` header are handled differently by provider class, and never cached either way:
  - For the **seven anonymous** providers the request **bypasses** the cache entirely: forwarded and returned, not stored, to avoid storing or serving partial bodies.
  - For the **credentialed** providers it is **refused with the shared `404`** ([`proxy.service.ts`](../src/proxy/proxy.service.ts)). A range read is not a real use case for a metadata API, and allowing one would turn the proxy into an unmetered, uncached credentialed upstream that a client could drive one byte range at a time. It answers `404 Unknown provider` rather than a `400` naming the reason because this check is only reachable *after* the provider resolved, which means its secret is configured: a distinct answer here announced that this deployment holds that key. Unlike the credential refusals, the check cannot be moved ahead of resolution - it depends on whether the provider is credentialed *and* in service - so the diagnostic goes to the debug log and the `bypassRefused` counter instead, where an operator can see it and a caller cannot.

Error bodies from a credentialed provider are replaced with a proxy-owned body rather than proxied through, so an upstream that echoes request parameters back in its error text cannot become a side channel.

### Stale-if-error

An entry past `freshUntil` but inside its hard expiry is a **stale fallback**. A request that finds one goes on as a miss (join, charge, lead the fetch) and holds the fallback. The fallback is served with `X-Cache: STALE` when:

- the upstream answers `429` or `5xx`;
- the fetch fails with the proxy-owned `502` (timeout, network error, or no valid minted token);
- the upstream answer was replaced by the credential-state `502`;
- the caller's own budget is exhausted. A stale answer costs no upstream call, so it is better than a `429`;
- every flight the caller joined was led by a refused client (the case that otherwise answers `503`, see "Only the leader pays").

A fresh `2xx` replaces the entry, and a `404`/`410` replaces it with a negative entry. When that answer cannot be stored itself (`no-store`, too large, a zero TTL), the fallback is deleted instead (only if it is still the write that was read: `storedAt` and `freshUntil` are compared and the key deleted in one script, so a fresh entry another worker stored meanwhile survives), so a later upstream failure cannot revive an answer the upstream has since replaced. A `HEAD` leaves it, because it says nothing about the body. Serving stale never rewrites the entry or extends its expiry, and never emits `Warning` (obsolete since RFC 9111). Serving stale on `429` is outside RFC 5861, which defines `stale-if-error` for `500`, `502`, `503` and `504` only. It is a deliberate opt-in, the same one nginx offers as `proxy_cache_use_stale http_429`. `X-Cache: STALE` reveals nothing about the shared key that the upstream status the client would otherwise see does not already reveal.

**Upstream cool-down.** When a provider answers `429` with `Retry-After`, the proxy remembers `coolUntil = now + min(Retry-After, 300 s)` for that provider in process memory. Until then, a request that holds a stale fallback is answered `STALE` with no upstream call and no charge, and a request without one proceeds as usual. The header itself is still never relayed. Tidal is the main case: it sends `Retry-After` and no other rate-limit headers.

Two limits keep the cool-down from being steered. Only a `429` from the provider's own origin starts one: a followed redirect that ends on another host (any URL an upstream points at, such as a radio station's own site) says nothing about the provider. And for a credentialed provider the delay is rounded up to whole minutes, still capped at 300 s, because the moment `STALE` turns back into `MISS` is visible to any caller, and an exact delay would relay the `Retry-After` for our key that the `429` path suppresses. The cool-down is per worker and per provider, so the map holds at most one entry per provider.

## Single-flight

Per-instance request coalescing: concurrent requests for the same cache key share a single in-flight upstream fetch, so a cold key under a thundering herd produces one upstream call, not N.

**Only the leader pays.** The request that starts a flight claims it at once and is charged inside it, so requests for the same key that arrive while the charge is in progress join the flight and pay nothing. A budget refusal belongs to the leader alone: a joiner whose leader was refused is not handed that `429`. It tries again and leads its own flight, and pays, unless a newer flight has started meanwhile. The flight slot is freed before its promise settles, so the retry finds either nothing in flight or a newer flight. After three refused leaders in a row the joiner answers `503` (`{"error":"Not served; retry"}`, `Retry-After: 1`) rather than another client's `429`, which in practice does not happen. One cost is accepted: if another worker stores the entry during the leader's charge, the leader's recheck answers a hit it has already paid for, and it is not refunded.

**A miss that cannot be fetched is not charged.** When a provider's minted token is missing (the token endpoint is down, or a worker has just started and its first exchange has not finished), the miss answers `502` or a stale entry without any upstream call, and the leader pays nothing. The budget is one per client across all providers, so charging for those answers would let one provider's token outage spend a client's allowance for every other provider and end in the ten-minute block. The check is made once, as the flight starts: a token that expires in the instant between that check and the fetch, while refreshes are failing, still costs that one leader a miss. A miss that does reach the upstream is charged whatever the upstream answers, a refused credential included: a `403` can be about one resource, so it is not treated as a reason to stop fetching.

> Cross-replica note: single-flight is per-instance. In the bare-metal deployment nginx sends each request URI to one worker (`hash $request_uri consistent`). It hashes the **raw** URI, though, while the cache key is canonical: `?a=1&b=2` and `?b=2&a=1`, or two percent-encodings of one path, share a cache key but can reach different workers. So the bound is one in-flight fetch per distinct spelling's worker: one per node when every caller spells a request the same way (MA does, since it builds its URLs one way), and at worst one per worker per node (4–6) for a key requested under several spellings. Across nodes that multiplies by the node count. The amplification is bounded and acceptable. A cross-node lock (for example a short Redis `SET NX` lease, which would also cover differently spelled requests) is **planned, not yet built**, if metrics show duplicates.

## Music Assistant Integration

The contract the Music Assistant server is built against is **[`docs/INTERFACE.md`](INTERFACE.md)**: routes, the auth flow with example requests, the required and forbidden headers, status codes, `X-Cache` and `Cache-Control`/`Age`, the budget numbers, and which calls must stay direct.

In short:

1. On first start, an MA install generates an Ed25519 key pair and registers its public key with `POST /register`. Its `client_id` is the key's RFC 7638 thumbprint.
2. It obtains a 15-minute proxy token from `POST /token` with a signed `private_key_jwt` assertion, and repeats that before the token expires.
3. It sends `Authorization: Bearer <proxy token>` on every `/v1/<provider>/...` request, and strips every provider credential (its own API keys, a user's bearer token) from requests it rewrites to the proxy.
4. Anything that needs a user's own token stays a direct call from MA: library and favourites, private playlists, playback and streaming URLs, and the per-user surfaces of every provider.

The proxy remains an optimization, not a hard dependency: MA can always fall back to calling a provider directly.

Reversed on 2026-11-10 because MA now authenticates to the proxy and routes its credentialed providers through it, so a host-rewrite patch with no auth no longer describes the integration. The previous section described an env-gated (`MASS_PUBLIC_PROXY_BASE`) local-only patch to MA's `aiohttp` session factory, which rewrote nine provider hosts to the proxy and sent no credentials of its own. Under that patch, fanart.tv and TheAudioDB answered `400` until MA stopped sending its own keys. That reasoning still holds: MA must strip its keys on every rewritten request.

## Authentication

Module `src/auth/`. All cryptography goes through `jose`.

**Registration (`POST /register`, RFC 7591 open dynamic client registration).** The body carries exactly one public Ed25519 JWK in `jwks.keys`, `token_endpoint_auth_method: private_key_jwt`, and optionally `grant_types: ["client_credentials"]`, `software_id`, `software_version` and `client_name`, each with a bounded length. A key that is not `OKP`/`Ed25519`, whose `x` is not the canonical base64url encoding of 32 bytes (a decoder ignores two spare bits, so one key would otherwise have four spellings and four client ids), or that carries a private `d` is refused with `400 invalid_client_metadata`, and the body is never logged. `client_id` is the key's RFC 7638 thumbprint, so registration is idempotent: `201` on create, `200` with the same body on replay. A replay answers with what the first registration stored (its time and software metadata), whatever the replay says; `client_name` is accepted but not stored, so it is not echoed. The registration time is taken once by the app and written with the row. A replay never clears a revocation. Registrations live in Postgres (`registrations` table). If Postgres is down, the row is queued in the state Valkey and written, with its original registration time, by the once-a-minute sync after the primary returns, because the id can be derived without the database. The queue holds at most 10,000 registrations and expires after 7 days without a write, so an outage cannot fill the `noeviction` state store; past the cap `/register` answers `503`. An entry Postgres refuses for its own reasons is moved to a dead-letter hash rather than blocking the rest; an unreachable or saturated Postgres only pauses the drain, since those registrations were already acknowledged. The capacity check and the insert are one atomic script. Postgres reachable but saturated answers `503`, as on `/token`. If both stores are down, the answer is `503`.

**Token (`POST /token`, RFC 6749 §4.4 client credentials with an RFC 7523 §2.2 assertion).** The assertion must:

- be signed `EdDSA` and carry its public `jwk` in the header, whose thumbprint equals both `iss` and `sub`, which makes it self-certifying;
- verify against that key, with `aud` set to the issuer or its `/token` URL and a 60-second clock tolerance; `iat` and `exp` are required integers, `iat` no later than now and no more than 300 seconds ago, `exp` after `iat` by at most 300 seconds, and `jti` is required;
- not be a replay: its `jti` is remembered in the state Valkey until shortly after `exp` (never more than 7 minutes). The check is skipped only when the state Valkey cannot be reached; a Valkey that answers but refuses the write (out of memory) fails closed with `503`, so it cannot be used to switch the check off. A client on the cached revoked set is refused before its `jti` is stored, and a `503` releases the `jti` so the same assertion can be retried.

The client must not be on the revoked set, and must be registered. Registration is looked up on the replica, then on the primary when the replica has no row (a client asks for a token moments after registering, before replication may have caught up), then in the queue of registrations taken during an outage. An unregistered key gets `401 invalid_client` and registers again. The proxy answers with a **15-minute EdDSA JWT** (header `typ: at+jwt`, RFC 9068) that names the issuer, the audience, `client_id` and the registration's `created_at`, the input to the reputation ramp. Responses carry `Cache-Control: no-store` and OAuth error bodies (`{ error, error_description }`).

**Postgres down: fail open.** The lookup reads the replica, then the primary (also when the replica is unreachable). When the primary cannot be reached either, `/token` still issues a token for a valid self-certifying assertion that is not on the cached revoked set, as if the key were new, so at the 25% budget. This is deliberately unbounded in time, but bounded in rate: at most 300 fail-open tokens per worker per minute, after which `/token` answers `503`. It stays shut until the revoked set has been loaded once from Postgres or from a mirror that carries its initialised marker (every mirror write sets it, even for an empty set, so a fresh or restored Valkey does not pass for "nobody is revoked"), so a worker that boots into an outage of both stores cannot admit a revoked client. A fail-open token does not count towards `last_seen_at`, which would otherwise grow by one field per self-generated key. It applies only when Postgres cannot be reached. A database that is reachable but saturated (a full connection pool, too many connections, a statement timeout) fails closed with `503` instead, because load is something a caller can produce and must not open the door for unregistered keys. The outage clock follows the primary only, probed once a minute (`select 1`); a replica that still answers does not reset it. An outage longer than 15 minutes logs at `error` and sends one Sentry message, the outage length is in `/metrics` (`auth.postgresDownSeconds`) and `__heartbeat__` reports `postgres` as `ok` or `down` without failing, and the runbook ([`docs/RUNBOOK.md`](RUNBOOK.md)) covers manual replica promotion. `last_seen_at` is counted in the state Valkey and flushed hourly by one worker. The revoked set is read from the replica every 60 seconds and mirrored to the state Valkey (each worker writes its snapshot, and a script keeps only the newest, so an older snapshot landing last cannot drop a fresh revocation), so revoking a client takes effect within one token lifetime plus one sync, at most about 16 minutes.

**The guard.** One global guard covers every route and **denies by default**: only routes marked `@Public()` (`/register`, `/token` and the operational endpoints, which nginx keeps off the public surface) skip it. There is no environment switch that turns it off; specs mint real tokens with a test key. The guard uses no Redis and no Postgres. The failure classes are told apart, because an MA build that forgets to strip a user's provider token needs an actionable answer:

| Request | Answer |
| --- | --- |
| No `Authorization` header | `401` + `WWW-Authenticate: Bearer` |
| Not a well-formed `Bearer` token | `400`, naming the offending header (same body shape as the credential refusals) |
| A bearer whose unverified issuer is not this proxy, such as a Spotify, Tidal or Apple token | `400`, naming the offending header: a provider token was sent |
| This proxy's issuer, but a bad signature, expired, unknown `kid` or `alg: none` | `401` + `WWW-Authenticate: Bearer error="invalid_token"` |

The unverified issuer only chooses between `400` and `401`; access is granted only after full signature verification. Verification also requires `typ: at+jwt`, `sub` equal to `client_id`, and a 30-second clock tolerance. A provider token is never forwarded and never used as a fallback. After a successful check the guard **removes** the `Authorization` header, so it never reaches the credential refusals or the outbound request.

**Per-address limits.** `/register` is limited to 5 per hour and 20 per day per client address, and exceeding either blocks new registrations from that address for an hour; keys already registered keep working. `/token` is limited to 120 per hour per address. All four values are configurable. The address is the one nginx forwards: Express trusts `X-Forwarded-For` only from the peers listed in `TRUST_PROXY` (default `loopback`; named ranges, addresses and CIDRs only, never `true`). Behind a published Docker port nginx reaches the container from the bridge gateway, so a container deployment must list the private ranges (`loopback, uniquelocal`, as the dev compose file does) or every client shares one limit. It is used as an HMAC with `IP_HASH_SALT`, after reducing IPv6 to its /64, both as the limiter key and as the stored `ip_hash`. IPv6 is also limited per /48, at 16 times the per-address numbers, because one /48 holds 65,536 /64s. `IP_HASH_SALT` must be at least 32 characters. The raw address is never persisted or logged by auth code. `/register` and `/token` parse an 8 kB body each, JSON and form-encoded respectively; no other route parses a body. The address limits are charged before the body is parsed, so requests the parser refuses count too.

**Signing key.** One fleet-shared Ed25519 key (`AUTH_SIGNING_JWK`, with a `kid`), so any worker verifies any token. Keys listed in `AUTH_VERIFICATION_JWKS` are also accepted, which makes rotation an overlap of one token lifetime. A malformed key, a public-only signing key or a private key in the verification set refuses to boot, with an error that never quotes the key. The public test key checked into the test suite, as the signing key or among the verification keys, refuses to boot unless `NODE_ENV=test` and the issuer is a loopback URL, and one `kid` naming two different keys refuses to boot. DPoP and RFC 7592 client management are **planned, not yet built**.

## Budget

Module `src/budget/`. Each upstream fetch costs the request that leads it points, set by the policy row's miss cost, charged before the fetch whatever its outcome. Hits, coalesced waits and stale answers served without a fetch (budget exhausted, provider cooling down) cost nothing; a stale answer served because the leader's own fetch failed was charged for that fetch.

The budget is **two fixed windows**, not a token bucket (two rate-limiter-flexible limiters on the state Valkey, keyed by `client_id`, spent in the order `BurstyRateLimiter` uses: the burst window only once the sustained one is exhausted):

- **sustained:** 60 points per 60 seconds;
- **burst:** 300 points per 600 seconds, used only once the sustained window is exhausted, with a 600-second block when it runs out.

The block covers **both** windows. rate-limiter-flexible's `blockDuration` only blocks the limiter it is set on, and the sustained window is tried first. On its own the burst block would therefore let the client spend 60 points again as soon as the next sustained minute began. So when the burst window refuses, `BudgetService` also blocks the sustained window for the rest of the burst block. This is the same pattern as the daily address limit blocking the hourly one.

That shape has consequences. A client can spend up to 360 points in its first minute. The burst allowance refills all at once when its 10-minute window ends, not gradually. Fixed windows allow up to about twice the rate across a window boundary. Each limiter has an in-memory insurance limiter, so the budget keeps working per worker while the state Valkey is down (limits then loosen by the worker count).

**Reputation ramp.** A new key gets less, determined only by the token's `created_at` claim, with no lookup: each miss costs 4× for the first 24 hours (25% budget), 2× until day 3 (50%), and 1× after that. A missing or future `created_at` counts as brand new. A key that keeps its identity reaches the full budget after three days; a client that rotates keys stays at 25% and is bounded by the per-address `/register` limit.

**Exhaustion** answers `429` with a body naming the budget, not the provider (`{"statusCode":429,"error":"Too Many Requests","message":"Request budget exhausted"}`), `Cache-Control: no-store` and the proxy's **own** `Retry-After`. That value is the burst limiter's own refusal: during the burst block it is the remaining block time, not the sustained window's shorter lower bound. It is never re-read from the store afterwards, because a full `noeviction` Valkey can refuse writes (so the insurance limiter answered the consume) while still serving reads that would find nothing. If neither the state Valkey nor the insurance limiter answers, the miss goes ahead uncharged and a warning is logged, because the budget is abuse control, not access control.

**Refused clients are remembered per worker.** After a refusal, the worker answers that client from memory until the wait it was given has passed (at most 10,000 clients, oldest dropped first). A flood of refused requests therefore costs no state-store round trips, and a block stays in force on that worker even if the state Valkey stops answering and the insurance limiter, which knows nothing of the block, takes over.

**What is charged.** A miss is charged to the leader of its flight, inside the flight and before the upstream fetch, so callers that join pay nothing (see "Only the leader pays" under "Single-flight"). A Range request always reaches the upstream, so it is charged the same way before the fetch. A miss costs its policy row's miss cost (1, 2, 3 or 5 points; see "Starting policy rows"), times the ramp multiplier. Points charged and refusals are counted per provider, never per client; insurance-limiter use is counted globally (`budget.insurance` in `/metrics`), once per limiter call that the insurance limiter answers.

## Security Hardening

- **No secret in loggable material.** The upstream URL is built in two variants: the real one (used only for the network call) and a redacted one (every injected credential replaced with `REDACTED`) used for all logs, exceptions, and the Redis `upstream` audit field. Redaction is driven by the live secret values registered at startup, which is why the seven `hold` secrets, the `exchange` secrets, the proxy-own keys and every minted app token are registered too: if one ever turns up in loggable material it is caught by the same pass. Error tooling (Sentry etc.) can therefore never capture a live key.
- **Bounded download size.** `MAX_FETCH_BYTES` (default 100 MiB) is a hard cap on how many bytes are read from an upstream response; the fetch is aborted beyond it. This is distinct from `MAX_CACHEABLE_BYTES`, which only decides whether a fully fetched response is *stored*.
- **Bounded download memory.** Single-flight bounds concurrency per key, not across keys, so many large responses at once could still exhaust a worker. `MAX_DOWNLOADING_BYTES` (default 512 MiB, never below `MAX_FETCH_BYTES`) caps the response bytes held by all downloads in progress in one worker; the download that would exceed it is aborted and answers `502`. It counts bytes while they are being read, not the copy that is then sanitized and sent, so size a worker's memory at about twice this figure plus the baseline.
- **Bounded metrics cardinality.** Requests for unknown providers are counted under a constant `unknown` bucket, never under the raw client-supplied string - otherwise the in-memory counter map could be grown without bound.
- **Cache/URL path parity.** `canonicalizePath` runs once, up front, and its single output is what the path allowlist matches, what the cache key is hashed from and what the upstream URL is built from. Nothing downstream reshapes a path a second time. Two requests therefore cannot share a key while fetching different upstream resources, and no path can be allow-listed in one spelling and fetched in another. See "Path canonicalization". The query obeys the same rule: the forwarded query is serialized in the order the key is hashed in.
- **Routing is anchored and case-sensitive.** The upstream path is taken only from directly after a `/v1/<provider>/` that opens the request path, spelled exactly so. It used to be searched for anywhere in the raw URL, query included, so `/V1/archive/x?/v1/archive/download/...` fetched a path that appeared only in the query while every path-keyed rule at the edge and the log's path saw `/V1/archive/x`. Express also matched routes case-insensitively, so `/METRICS` served the metrics endpoint past any edge rule written for `/metrics`. The app now runs on an adapter built with case-sensitive routing (`createHttpAdapter`, [`app.module.ts`](../src/app.module.ts)), shared with the integration spec so the tested routing is the deployed routing.
- **Every proxied request is authenticated.** A global guard denies by default: every route needs a valid proxy token unless it is marked `@Public()`, and no environment switch disables it. See "Authentication". The public routes are `/register`, `/token`, `/metrics` and the `/__heartbeat__`, `/__lbheartbeat__`, `/__version__` and `/__exception__` endpoints. The `/api` Swagger UI is mounted outside the Nest route pipeline, so the guard does not cover it either. nginx keeps `/metrics`, `/api` and the health paths off the public surface ([`docs/deploy/nginx.reference.conf`](deploy/nginx.reference.conf)). That matters more now, because the health and metrics endpoints report minter and credential state.

  Reversed on 2026-11-10 because every install now has an identity, which the budget and the custody of credentialed providers both need. The original rule read: "No authentication of any kind. The app has no guards - no `APP_GUARD`, no `@UseGuards`, nothing. [...] That is a deliberate division of labour, not an oversight: the proxy's whole job is to answer anonymous callers, so there is no credential it could check. It does mean the edge is solely responsible for keeping the operational endpoints private."
- **Rate limiting is in the app.** Each client's upstream misses are charged to its budget (see "Budget"), and `/register` and `/token` are limited per client address (see "Authentication"). nginx `limit_req` on those two routes is an optional second layer. Because cache keys derive from client-controlled URLs, the cache store must still run with a memory bound and eviction (`maxmemory` + `allkeys-lfu`) so unique-URL floods degrade into evictions rather than unbounded growth, and the budget now bounds how fast one client can make them. Limiter and auth state live in a **separate** state Valkey with `noeviction`, so a cache flood cannot evict a budget counter or a `jti`.

  Reversed on 2026-11-10 because per-IP limits at an edge cannot tell one install from another behind CGNAT, and cannot see which requests reach the upstream; a budget charged per upstream miss can. The deployment also moved from a Cloudflare tunnel to nginx (see "Deployment"). The original rule read: "Rate limiting is external. The app itself has no per-IP throttling; production deployments must sit behind an edge that enforces it - in the intended deployment, Cloudflare rate-limiting/WAF rules in front of the `cloudflared` tunnel."
- **Swagger UI is opt-in outside dev.** The `/api` docs endpoint is mounted automatically when `NODE_ENV !== 'production'`, and in a production-mode process only when `SWAGGER_ENABLED=true`. The opt-in exists so a production-mode container can expose docs without being switched to `NODE_ENV=development`, which would also loosen log levels. It documents `/register`, `/token` and the bearer scheme. The contract Music Assistant builds against is [`docs/INTERFACE.md`](INTERFACE.md), so leaving it off is the normal deployment.
- **`X-Powered-By` is removed by middleware, not disabled in `bootstrap()`.** Nothing here needs the header and it only tells a scanner which stack to aim at. It is stripped by `removePoweredByHeader`, registered for every route in `AppModule` ([`app.module.ts`](../src/app.module.ts)), rather than by `app.disable('x-powered-by')` in `bootstrap()`. The reason is testability: no spec runs `bootstrap()`, so that setting had no regression test at all and could have been dropped without a single failure. In the module it sits on the same path every test app and the real app share, and is covered by a test that boots the app the way production does. *Removing* rather than disabling is what makes it assertable - Express's own `init` middleware sets the header before any route middleware runs, so by the time this executes there is always something to remove, on every response the app produces including `404`s.

### Downstream credentials are refused

A client that presents credential material of its own is rejected with a `400`. Three places are checked:

- **Query parameters and request headers**, against a global deny list of names plus the names the requested provider injects itself, so a provider-specific parameter cannot be overridden either ([`credential-guard.ts`](../src/proxy/credential-guard.ts)).
- **The path**, for a provider that declares one. Only a provider that documents a key at a fixed position can declare a `credentialPathPrefixes` entry, and today only `theaudiodb` does. The header and query guards never saw this case: the path is forwarded verbatim, so a key sitting in it was spent upstream, hashed into the shared cache key and written to the stored audit fields. There is deliberately no global entropy heuristic, which would refuse the opaque ids that make up normal traffic.

Comparison is case-insensitive throughout, and names are folded further (padding, array subscripts, separator swaps, repeated percent-encoding) before the match. A name containing any control character is refused outright rather than folded: folding deleted the character and kept what followed, so `api_key%00x` became `apikeyx` and passed, while PHP's `$_GET` truncates a name at NUL and reads it as `api_key`. The fold exists because an upstream that treats `api_key` and `API_KEY` as the same parameter would otherwise let a case variant past a case-sensitive check, and `api.key` arrives at PHP upstreams as the real parameter. The whole pass runs on the inbound request **before** canonicalization, and matched parameters are deleted rather than overwritten, so nothing credential-shaped can reach the cache key, the stored `canon` field, or the stored `upstream` field, and no case variant survives alongside the value the proxy injects.

The rule applies to **every** provider, whether or not the proxy injects anything for it. An anonymous provider has no injected key to protect, but a client-supplied key sent to one would still be forwarded upstream and would still be canonicalized into a fleet-shared cache key. A global rule has no provider-shaped exception to get wrong.

All three checks run **before the provider is resolved**, and decide from the static registry alone ([`proxy.service.ts`](../src/proxy/proxy.service.ts)) - which is public, checked-in source, and says which names a provider would inject and where it spells a key in a path, but nothing about whether this deployment holds that key. That ordering is what lets the refusal stay a named `400` rather than being folded into the shared `404`; see "What the refusals do and do not reveal".

Refusing is deliberate rather than silently stripping. Silently dropping a parameter changes the meaning of the request without telling anyone, and a client sending its own key is a misconfiguration that should be visible while it is still cheap to fix. The `400` names the offending parameter, header or path position so it can be found, and never echoes its value: the error response, the log line and the Sentry event are all places the value must not land. The one log line written about a path refusal masks the offending segment first, because that segment is the *caller's* secret and the registry's redactor only knows the proxy's own configured values. The request log masks it as well (`redactLoggedPathCredentials`), and drops the route params, which repeat the path. Its query redactor also reads each name the way the guard does, after a `URLSearchParams` decode: decoding the raw name byte by byte let `api_key%C2%A0` be refused with a `400` and then logged with its value.

### Upstream credential clues are filtered

Being able to *use* a shared key is different from being able to *learn about* it. For a credentialed provider, the proxy filters the response so a caller cannot turn the upstream into an oracle on the key's state:

- **`401` / `403` are mapped to a proxy-owned `502`.** Relayed verbatim they report on the proxy's own key, not on the caller's request: whether it is valid, expired, revoked, or suspended. A caller polling for the transition from `200` to `403` learns the key's lifecycle for free. `502` says only that the proxy could not complete the upstream call, which is the truthful answer at the proxy's own layer.
- **Error bodies are replaced rather than proxied.** Upstreams routinely echo the request parameters back inside error text, which for a query-parameter credential means echoing the key. The proxy substitutes its own body instead of trusting each upstream's error formatting.
- **`Retry-After` is suppressed on `429`.** The quota it describes belongs to one shared app-level key across the whole fleet, so the header is a direct readout of a shared resource's state, not information about this caller's request.
- **Every body that is passed through is swept for the live secret values first.** Non-2xx bodies are replaced wholesale, so the sweep is really about the case the rules above do not cover: a `200` from an upstream that reflects the key back into a success payload. A hit there is not a warning but an error, because that payload was about to be cached and served to the whole fleet.

### Unconfigured credentials fail closed

A provider that declares a credential whose environment variable is unset does not resolve at all: the request is answered exactly as an unknown provider is, with a `404`.

A value that holds a control character (a key pasted with a line break in it) is treated the same way. It could not be sent as a header, and `fetch` quotes the whole value in the error it throws for one, which is how a secret would reach a log. Such a value is never handed out, is still masked wherever it appears, and is reported at startup by its setting name only.

This replaces a real hole. The previous behaviour was to skip injection when the key was unconfigured, while still excluding that parameter name from the cache key. A client could therefore supply its own key, have it forwarded upstream unchanged, and have the response stored under a cache key that did not record which key fetched it. One caller's quota then paid for a payload the whole fleet was served, and the affected entries were indistinguishable from anonymous ones. Failing closed removes both halves at once: no forwarding, and no cache entry to be confused about.

The distinction between `unknown` and `unconfigured` is recorded internally as a bounded metric label, so an operator can tell a half-configured deployment from a bad client. It is deliberately not visible in the response. Five different refusals share one status, one body and one wording (`404 Unknown provider`, [`proxy.service.ts`](../src/proxy/proxy.service.ts)) - unknown provider, unconfigured credential, a path that cannot be canonicalized, a path outside the provider's allowlist, and a `Range` request to a credentialed provider - so none of them reports on the state of the others. Without that, a distinct message on the path check would have told an outsider that `/v1/applemusic/v1/me/library/albums` had reached a provider holding a working key, while an unconfigured provider answered something else. The last three are each only reachable *after* a provider resolved, which is exactly why they cannot afford to say more; refusals decided before resolution are free to, and do.

Custody is enforced at boot rather than at request time. A provider referencing a `hold` secret, a static injection referencing anything but an `inject` secret, or an `exchange` secret referenced outside its minter throws at module load, so a mistake of that shape is a failed deploy rather than a leak in production.

### What the refusals do and do not reveal

Both of the request shapes that used to answer differently depending on whether a provider resolved are now closed, by two different mechanisms.

- **Credential material of its own** used to answer `400` on a configured provider and `404` on an unconfigured or unknown one, so a single `?api_key=x` told the two apart. The guards were moved **ahead** of provider resolution instead of being folded into the `404` ([`proxy.service.ts`](../src/proxy/proxy.service.ts)). They decide from the checked-in registry alone, so the answer no longer depends on what this deployment holds - and because it no longer depends on that, the `400` can go on **naming the offending parameter**, which is the one refusal a Music Assistant developer can act on and the common misconfiguration. Closing the oracle did not cost the diagnostic.
- **A `Range` header** used to answer `400` on a configured credentialed provider and `404` on an unconfigured one. That check genuinely cannot move ahead of resolution - it depends on whether the provider is credentialed *and* in service - so the refusal was folded into the shared `404` instead ([`proxy.service.ts`](../src/proxy/proxy.service.ts)), and the reason went to the debug log and the `bypassRefused` counter.

The two answers are the shape of the remedy in each case: move the check earlier if it can decide from public data, and make it indistinguishable if it cannot.

**What none of this does is hide the deployment's credential inventory,** and it was never going to. A normal request needs no trick at all: a configured provider returns real upstream responses while an unconfigured one returns `404` to everything, so configuration state is observable to any caller willing to make one ordinary request per provider. Treat "which providers this deployment has keys for" as public, and rely on the `404` parity for what it actually buys - a path refusal that does not confirm the path exists upstream, and a half-configured deployment that does not announce itself in a response *body*, where the difference would otherwise be legible without even counting statuses.

## Risks & Edge Cases

- **Compression truthfulness.** The proxy requests standard compression upstream but fetch decodes bodies transparently, and `Content-Encoding` is never stored - the stored bytes are always the decoded representation. We must never store a `Content-Encoding` header that doesn't match the stored bytes.
- **Large binaries.** `archive.org` (and others) can return large media. `MAX_CACHEABLE_BYTES` caps what we store; oversized responses pass through uncached.
- **Set-Cookie leakage.** Shared cache must never replay a `Set-Cookie` to other clients - it is stripped before storage.
- **`Vary`.** A naive shared cache can serve the wrong representation under `Vary`. We pin the varying dimensions we support into the key (`Accept`, `Accept-Language`) - but in their **bounded** forms, and the same bounded value is what goes upstream, so the key and the request agree. The deliberate cost is a coarser cache: `en-GB` and `en-US` share one entry and the upstream is asked for `en`, and an unrecognized media type is sent as no `Accept` at all. See "Bounded content negotiation" for why an unbounded key was the worse trade. `Accept-Encoding` cannot vary the stored representation, because the proxy chooses the outbound value itself and stores the decoded bytes. Other `Vary` values are a known limitation to watch.
- **fanarttv moved to HTTPS.** Music Assistant calls `webservice.fanart.tv` over plain HTTP with certificate checking disabled, and this proxy originally mirrored that. It no longer does: the host answers on `https://`, and the injected `api_key` is a shared fleet-wide key, so sending it as a cleartext query parameter exposed one key for every install behind the proxy to any on-path observer. The outbound leg is now TLS. This is invisible to callers, who only ever talk to the proxy.
- **TheAudioDB key-in-path.** v1 embeds the key in the path, so it is refused outright rather than canonicalized carefully: a caller filling that segment is presenting a key of its own. The v2 `X-API-KEY` header is injected-and-excluded as normal, and v2 is the only TheAudioDB surface actually usable through the proxy. See "TheAudioDB v1 is refused" for what supporting v1 would require.
- **Redis faults are quiet.** A cache read or write fault degrades rather than failing the request, which is the right trade but means a cache that has stopped working looks from the outside exactly like a cache with a poor hit rate. The logs are the only signal; see "The cache is a best-effort dependency". A cache that holds its connection open but stops answering is a fault like any other: each cache command has a 5-second deadline (the state store's is 1 second), after which the read counts as a miss and the write as failed.
- **Redirect following.** Upstream 3xx redirects are followed by the proxy itself, one hop at a time (at most 20), not by `fetch`. Two rules apply to every hop:
  - **Credentials stay on the provider's origin.** `fetch` drops only `Authorization` and `Cookie` when a redirect changes origin, so a credential injected under another name (`X-API-KEY`, `X-App-Id`) would be sent to whatever host the redirect names. Once a hop leaves the origin the request started on, every injected credential header is dropped for the rest of the chain, including a hop back.
  - **Some targets are refused.** A redirect that is not `http(s)`, that drops from `https` to `http`, or that moves from a public host to an internal address (loopback, private, link-local including the cloud metadata address, `localhost`) is not followed; the request answers the proxy's `502`. Without this, one bad redirect from any upstream could have a metrics page or a metadata document fetched, stored and served to every client.

  What is left: redirect targets are otherwise the upstream's choice and are not checked against the provider allowlist (archive.org, for one, redirects to its storage hosts by design), and the internal-address rule reads the URL as written, so a public name that resolves to an internal address is not caught. An answer from another origin is stored like any other, but its `Retry-After` is ignored.
- **Fail-open `/token` accepts unregistered keys during a Postgres outage.** Key rotation is then limited only by 120 tokens per hour per address, each at the 25% budget. This is accepted (unbounded fail-open), with an alert at 15 minutes and a `failOpenTokens` metric. Tightening it, for example by charging the `/register` limiter for unknown keys, is a follow-up.
- **The guard is stateless.** A revoked client keeps access until its token expires, at most about 16 minutes. That is by design and documented in the runbook.
- **Each worker mints its own provider token.** That is 4–6 token requests per node per refresh. A provider that invalidates older tokens when it issues a new one would cause `401` churn. The forced refresh and single retry absorb it; watch `minterForcedRefresh`, and share the token through the state Valkey if it climbs. Each refresh is scheduled up to 10% early at random, so workers started together do not all call the token endpoint in the same instant.
- **One fleet-shared signing key.** A leak forges tokens fleet-wide. The key and its private member are redacted everywhere, and rotation uses a `kid` overlap.
- **Insurance limiters are per process.** While the state Valkey is down, budgets and address limits loosen by the number of workers. Acceptable for a short outage. If neither the store nor the insurance limiter gives a verdict, the request goes ahead unlimited and is counted (`budget.unavailable`, `auth.addressLimitUnavailable`); a programming error in a limiter is not let through that way but raised, so a bug cannot quietly switch a limit off.
- **Many established keys add up.** The budget is per `client_id`, and the ramp only slows down young keys. A site that registers keys at the per-address `/register` limit and waits three days gets that many full budgets, with nothing capping the total per address or per provider. The upstream credential is then protected only by the upstream's own limits. A second budget keyed by the registration's address hash, or a global per-provider cap on upstream misses, is a follow-up. The fail-open allowance during a Postgres outage (300 tokens a minute) is per worker, so the deployment-wide figure is that times the number of workers.

### Open questions

- **Spotify's and Tidal's terms allow only "temporary caching".** The 30-day album and track rows, the 14-day artist rows and the 7-day stale window on their catalog rows may exceed that. TTL and window are per-row columns, so each change is one line once OHF has read both terms in full.
- **Tidal's quota for one shared app is unknown.** No official number exists. One user report (May 2025, before a July 2025 limiter change) saw throttling at 400–600 requests per hour per API client. If the real limit is near that, Tidal through the proxy depends almost entirely on cache hits. The live check on 2026-11-14 sent 700 requests in about three minutes without a `429` and saw no rate-limit headers, so the limit is still unknown. Raise the `tidal.*` miss cost if throttling shows up.
- **Tidal public playlists may need a user token.** Tidal staff have said so; Tidal's OpenAPI document says an app token can read them, and a live check on 2026-11-14 agreed with the document. `TIDAL_PLAYLISTS_ENABLED` is therefore on by default; if a deployment's app token cannot read them, switch it off and Tidal playlists are not proxied.
- **Tidal's app-token lifetime** is unknown; the minter reads `expires_in` from each response and hard-codes nothing.
- **RFC 9211 `Cache-Status`** next to `X-Cache`: to be decided with the MA side.
- **Last.fm** allows about 5 requests per second per egress address, which means per node. Measure the hit ratio after M1.

## Deployment

The intended OHF deployment. The deploy tooling (Ansible) lives outside this repo and copies from the reference material here.

- **Compute:** Scaleway bare-metal hosts. Each runs **4–6 app workers** on loopback ports (`LISTEN_HOST=127.0.0.1`; without it a worker binds every interface, which a container needs). Workers stop cleanly on `SIGTERM`, so they can be restarted one at a time: a worker stops accepting connections, lets the requests in progress finish (up to 30 seconds, closing idle keep-alive connections as it goes), and only then closes Redis and the Postgres pools. A shutdown that hangs anyway exits after 40 seconds, so the process manager's stop timeout must be longer than that.
- **Ingress: nginx on each host.** nginx terminates TLS and spreads proxy requests over the workers with `hash $request_uri consistent`, so one URI always reaches the same worker and in-process single-flight works node-wide for requests spelled the same way (see "Single-flight" for the bound when spellings differ). `/register` and `/token` go to the same workers by `least_conn` instead: their URI never changes, so hashing would put all auth load, and the per-worker fail-open and insurance limits, on one worker. nginx never retries a request on another worker (`proxy_next_upstream off`): it cannot tell a refused connection from one that failed after the worker had the request, and a retry then could charge a budget twice. It overwrites `X-Forwarded-For` with the client address (`proxy_set_header X-Forwarded-For $remote_addr`), and the app trusts that header only from the peers in `TRUST_PROXY` (loopback by default; add the Docker bridge range when workers run in containers behind published ports). It returns `404` for `/metrics`, `/api`, `/__heartbeat__`, `/__version__` and `/__exception__` (and `/__lbheartbeat__` unless a load balancer needs it), limits request bodies to 8 kB, and optionally adds `limit_req` on `/register` and `/token`. It does not cache: the app is the cache. A fully commented reference is [`docs/deploy/nginx.reference.conf`](deploy/nginx.reference.conf).
- **Cache Valkey:** `maxmemory` + `allkeys-lfu`. Cache entries only.
- **State Valkey:** a separate instance with `noeviction` and append-only persistence, holding budget counters, address limiters, `jti` replay markers, `last_seen` counts, queued registrations and the revoked-set mirror. Never cache entries.
- **Postgres:** a primary for writes and a replica for reads, reached with `sslmode=verify-full`. The app tolerates both being down (see "Authentication"). Promoting the replica is a manual runbook step ([`docs/RUNBOOK.md`](RUNBOOK.md)).
- **Migrations:** `node dist/migrate.js` runs as a deploy step under Kysely's advisory lock, with its own database role that has schema rights. The app role has none, and the app never migrates.
- **No published ports.** No container may publish a port on the host's public interface. Docker inserts its own iptables rules for a published port, ahead of the host firewall, so a plain `6379:6379` exposes an unauthenticated store that anyone reaching the host could use to rewrite fleet-wide responses or reset budgets, and a published worker port bypasses every nginx rule. The dev `docker-compose.yml` binds every port to `127.0.0.1` for the same reason; mirror its memory policies in production, not its port mappings. Give both production Valkeys a password as defence in depth.
- **Image identity.** The release workflow builds from the frozen lockfile and passes the commit as the `GIT_COMMIT` build argument, so `/__version__` names the exact build.
- **Delivery:** the container image is published to GHCR on release; deployment to the host is driven by Ansible, which pulls the released image.

Reversed on 2026-11-10 because the app now enforces its own limits and needs an honest client address and key-affine routing to its workers, which nginx on the host provides. The original deployment read: "the host is not exposed directly — traffic enters exclusively through a Cloudflare Tunnel (`cloudflared`), so no inbound ports are open on the machine. Cloudflare terminates TLS at the edge and is where per-IP rate limiting / WAF rules are enforced."

Local development uses `docker compose up -d` (the app, both Valkeys, Postgres and a one-shot `migrate` job), or the stores alone plus `mise dev`.

## Observability

- **Logs:** Application messages go through Nest's logger as plain text: `error`, `warn` and `log` in production, everything in development. The operational signals in the runbook are `warn` and `log` lines; none is per request. HTTP request logs are structured JSON via pino (`LOG_NAME`, `LOG_LEVEL`) and are written in development only: production logs no requests, and `LOG_LEVEL` has no effect on the application messages. The settings that decide this (`NODE_ENV`, `SWAGGER_ENABLED`, `TRUST_PROXY`) are needed before `ConfigModule` has loaded `.env`, so they are read from the environment first and from `.env` second, the same way the Sentry preload reads its DSN.
- **Metrics:** in-memory per-provider counters (hits, misses, stale, coalesced, upstream errors, rejected, bypass), budget counters (points charged, rejections, insurance-limiter use, `unavailable`), minter counters (refreshes ok and failed, forced refreshes), `failOpenTokens`, `addressLimitUnavailable`, `proxyTokensRejected`, `postgresDownSeconds` and `appleMusicTokenDaysToExpiry`, served as a JSON snapshot at `GET /metrics` in the sections `totals`, `providers`, `auth`, `budget`, `minters` and `credentials`. Labels stay bounded: never a `client_id`. Prometheus exposition per worker is **planned, not yet built**, and is required before the beta step.
- **Health:** `/__heartbeat__`, `/__lbheartbeat__`, `/__version__`, plus `/__exception__` (throws at most once a minute, to prove the error pipeline is wired). The heartbeat always answers `200` and reports each dependency: both Valkeys, Postgres, whether the `registrations` table can be read (a database that answers without its schema would otherwise look healthy while `/register` and `/token` fail), whether the revoked set has loaded, each minter, and the Apple Music token. `/__version__` reports the real `version` read from `package.json` at startup, falling back to `0.0.0` if the manifest cannot be read, and the `commit` from the `GIT_COMMIT` environment variable. Stamp `GIT_COMMIT` at image build or deploy time; left unset it reports `dev`, and a deployed build cannot be identified from the outside. None of these endpoints needs a proxy token. nginx keeps them off the public surface, which matters because `__heartbeat__` also reports the state of the state Valkey, Postgres, each token minter and the Apple Music token expiry, as checks that never fail the heartbeat (see "Security Hardening").
- **Errors:** Sentry via `@sentry/nestjs` (`SENTRY_DSN`; disabled when the DSN is set nowhere). Errors only by default (`SENTRY_TRACES_SAMPLE_RATE=0`).
  - **A `SENTRY_DSN` in `.env` is now honoured, and demonstrably was not before.** `instrument.ts` is preloaded with `node --import` so the OpenTelemetry instrumentation has something left to patch, which means it runs *before* `ConfigModule` copies `.env` into the environment. Reading `process.env` there could not see a DSN configured the way `.env.example` documents it: `Sentry.init` received `undefined`, the SDK stayed disabled, and every scrubber in the file was dead code. Anyone who configured a DSN in `.env` had been running with Sentry silently inert. Each setting is now resolved through `readSetting` ([`instrument.ts`](../src/instrument.ts)), which reads the environment first and falls back to parsing the env file by hand. The precedence deliberately matches `ConfigModule`'s, so the file only ever fills a gap and a real environment variable still wins in both places; a blank value counts as unset, because a compose file rendering `SENTRY_DSN: ${SENTRY_DSN:-}` puts an empty string in the environment and letting that shadow a configured file value would reintroduce the bug. The file is *parsed*, never loaded into `process.env`, so nothing here can seed a value the app never validated. It is skipped entirely under `NODE_ENV=test`, matching the `ignoreEnvFile` the app module passes. Outgoing events and breadcrumbs are scrubbed against the live secret values before sending, matching the app's log-redaction policy. The scrub is a recursive walk over the whole event rather than a fixed list of fields, because the app is not the only thing that assembles these payloads: Sentry's own `requestDataIntegration` populates `request.url`, `request.query_string` and `request.headers` from the raw request, and secrets are equally reachable through exception messages, http breadcrumbs, span descriptions and nested `extra`/`contexts` objects. Matching is on the secret *values*, not on parameter names, so a credential is caught wherever it surfaces and under whatever name. Request cookies are deleted rather than scrubbed: nothing here needs them to debug a proxy error. Each field is scrubbed under its own guard and the event is sent even if a field cannot be walked, since losing the error report is the worse outcome; a *breadcrumb* that cannot be walked is dropped instead, because it carries no error of its own.
  - **Transactions are scrubbed too, and no trace headers leave the process.** The SDK applies `beforeSend` to error events only and routes transactions through `beforeSendTransaction`, so both run `scrubEvent`. Without the second hook, any non-zero `SENTRY_TRACES_SAMPLE_RATE` shipped every outbound fetch span with the real upstream URL in `url.full`; Sentry's own key-name filter masks `api_key` but not AcoustID's `client`. `tracePropagationTargets` is empty, so no `sentry-trace` or `baggage` header, which carries the DSN public key and org id, is added to upstream requests. The options are built by `buildSentryOptions` so the wiring itself is under test.
- **Dashboards:** Grafana per OHF standards.
