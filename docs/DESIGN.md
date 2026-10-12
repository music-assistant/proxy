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
- **Never per-user credentials.** The only secrets in play are shared **app-level** keys injected server-side (TheAudioDB, Fanart.tv, Apple Music, Last.fm, AcoustID, Qobuz). This is the load-bearing rule the rest of the design rests on: a response fetched with an app-level key is identical for every caller and is therefore safe to share fleet-wide, while a response fetched with a per-user token is not. Where a provider mixes both, the per-user surface is excluded by path rather than left to a runtime check.
- **No credential vending.** The proxy never hands a secret, or anything derived from one, back to a caller. There is no endpoint that returns, mints, derives or signs with a held secret, and none may be added (see "Secret Custody").
- **MusicBrainz is excluded.** OHF runs its own dedicated MusicBrainz mirror; it is not proxied here.
- **No write/mutating traffic.** `GET` (and `HEAD`) only. Some upstreams expose mutations over `GET`, so the method filter is backed by per-provider path denials.

## Architecture

Routing is a path-prefix allowlist:

```
GET /v1/<provider>/<upstream-path>?<query>
```

`<provider>` must be in the allowlist (below). The remainder of the path and the query string are forwarded to the upstream base URL for that provider.

### Request flow

**Cache HIT**

1. The request is admitted, in a fixed order that is split by what each check is allowed to know. The credential refusals run **first**, decided from the static registry alone: header and query material, then the path reduced to its one canonical form, then credential material sitting in that path. Only then is the provider resolved fail-closed (allow-listed **and** every credential it declares configured), and only after that do the path allowlist and the `Range` rule run. Credential material is removed here, before anything downstream sees the request. See "What the refusals do and do not reveal" for why the split is load-bearing.
2. `CacheKeyService` canonicalizes the request into a key.
3. `RedisCacheService` finds a stored entry.
4. The stored status, content-headers, and body bytes are replayed verbatim. `MetricsService` records a hit.

**Cache MISS**

1. Steps 1 to 3 as above, but no entry is found.
2. **Single-flight:** if another in-flight request for the same key is already fetching, this request waits on (coalesces into) that fetch instead of issuing its own.
3. `UpstreamClient` forwards to the real upstream: it strips/normalizes inbound headers, requests standard compression (`gzip, deflate, br`, decoded transparently by fetch, so stored bytes are always uncompressed), and injects the `User-Agent` plus the credentials the provider declares, read from the secret registry at the moment of use.
4. For a credentialed provider, the response is filtered before it is stored or returned: statuses and bodies that would reveal the state of the shared key are replaced with proxy-owned ones, and the body is checked against the live secret values (see "Upstream credential clues are filtered").
5. The TTL policy decides whether and for how long the response is cacheable.
6. If cacheable, `RedisCacheService` stores the entry (one Hash, pipelined `hset` + `expire`) subject to `MAX_CACHEABLE_BYTES`.
7. The response is returned to the caller. `MetricsService` records a miss.

## Provider Allowlist (v1)

> MusicBrainz is intentionally **excluded** - OHF runs its own mirror.

| Provider key    | Upstream base URL                  | TTL floor | Injected credential     | Path allowlist              | Notes                                                  |
| --------------- | ---------------------------------- | --------- | ----------------------- | --------------------------- | ------------------------------------------------------ |
| `theaudiodb`    | https://www.theaudiodb.com         | 30d       | `X-API-KEY` header      | `/api/v2/`                  | The v1 key-in-path is refused; see below                |
| `fanarttv`      | https://webservice.fanart.tv       | 30d       | `api_key` query         | `/v3/`                      | HTTPS; Music Assistant itself calls this host over HTTP |
| `lrclib`        | https://lrclib.net                 | 14d       | none                    | none                        |                                                        |
| `tunein`        | https://opml.radiotime.com         | 1h        | none                    | none                        | OPML directory                                         |
| `radioparadise` | https://api.radioparadise.com      | 7d        | none                    | none                        | Upstream marks responses uncacheable; see TTL Policy   |
| `itunes`        | https://itunes.apple.com           | 30d       | none                    | none                        | Anonymous search/lookup; unrelated to `applemusic`     |
| `archive`       | https://archive.org                | 7d        | none                    | none                        | Large binaries; upstream marks responses uncacheable   |
| `phishin`       | https://phish.in                   | 7d        | none                    | none                        | Upstream marks responses uncacheable; see TTL Policy   |
| `radiobrowser`  | https://all.api.radio-browser.info | 1d        | none                    | none                        | `all.` is the round-robin entry host                   |
| `applemusic`    | https://api.music.apple.com        | 30d       | `Authorization: Bearer` | `/v1/catalog/`              | Upstream marks responses uncacheable; see TTL Policy   |
| `lastfm`        | https://ws.audioscrobbler.com      | 7d        | `api_key` query         | `/2.0/`                     |                                                        |
| `acoustid`      | https://api.acoustid.org           | 30d       | `client` query          | `/v2/lookup`                | AcoustID names the key `client`                        |
| `qobuz`         | https://www.qobuz.com              | 30d       | `X-App-Id` header       | `/api.json/0.2/`            | Minus the denied paths below; see "Qobuz needs a per-user token" |

All injected credentials are shared **app-level** keys, never per-user credentials. Six of the thirteen providers are credentialed (`theaudiodb`, `fanarttv`, `applemusic`, `lastfm`, `acoustid`, `qobuz`); the other seven are anonymous. The set of names the proxy injects is also the set it refuses from clients: both are derived from the same `credentials` declaration in the registry, so they cannot drift apart.

### Path constraints

Six providers carry a path allowlist - the same six that are credentialed - because their host also serves surfaces a shared app-level key must never be aimed at:

- `theaudiodb` serves `/api/v2/` only. Everything else on `www.theaudiodb.com` is the web site, which the key has no business being attached to. v1 is outside the allowlist: its key-in-path shape is refused with a named `400` first, and every other v1 shape answers the shared `404`; see "TheAudioDB v1 is refused".
- `fanarttv` serves `/v3/` only, which is the whole of the fanart.tv webservice API.
- `applemusic` serves `/v1/catalog/` only. Everything under `/v1/me/` additionally requires a per-user Music-User-Token the proxy does not hold, and the library endpoints there are writes.
- `lastfm` serves `/2.0/` only, `acoustid` serves `/v2/lookup` only: these are the read surfaces the app-level key is scoped to.
- `qobuz` serves `/api.json/0.2/`, minus an explicit deny list. Qobuz delivers mutations over `GET`, so the `GET`-only rule does not stop them: `favorite/create`, `favorite/delete`, `favorite/toggle`, `playlist/create`, `playlist/delete`, `playlist/deleteTracks`, `playlist/addTracks`, `playlist/update`, `playlist/subscribe`, `playlist/unsubscribe` and `user/logout` are denied for that reason. Each is listed by name: `playlist/deleteTracks` was once refused only because it happens to start with `playlist/delete`, and `playlist/addTracks`, which Music Assistant's own Qobuz client issues over `GET`, was not refused at all. `user/login` is denied because it carries a plaintext password in the query string, which must never reach a log line or a cache key. `track/getFileUrl` is denied because it is signed with the Qobuz app secret, is bound to a per-user token and a timestamp, and is never cacheable.

Denied prefixes always win over allowed ones, matching is case-insensitive, and the check runs **before** any credential is attached, so a refused path never causes a shared key to leave the process. A refused path answers `404`, not `403`: a `403` would confirm that the path exists on the upstream and is merely out of bounds here.

### TheAudioDB v1 is refused (known limitation)

TheAudioDB's v1 surface spells the API key as a path segment: `/api/v1/json/<key>/<endpoint>`. The proxy holds a TheAudioDB key of its own and attaches it as the v2 `X-API-KEY` header ([`provider-registry.ts:23`](../src/providers/provider-registry.ts)), and it has no path-injection mechanism at all, so a caller filling that segment is always presenting a key of its own. That is refused with the named `400`, like any other client-supplied credential.

The refusal is declared per-provider rather than guessed: `credentialPathPrefixes: ['/api/v1/json/']` ([`provider-registry.ts:32`](../src/providers/provider-registry.ts)) names the one prefix whose following segment is credential material, and `assertNoPathCredential` matches whole segments on the canonical path ([`credential-guard.ts:228`](../src/proxy/credential-guard.ts)). There is deliberately no global entropy heuristic, which would refuse the opaque ids that make up normal traffic. The consequence is that **`/v1/theaudiodb/api/v1/...` is not usable through this proxy**; `/api/v2/` is, and is what the injected header is for.

The segment check covers only the `json` shape, so the allowlist is what closes the rest. It used to admit all of `/api/v1/`, and `/api/v1/xml/<key>/...` passed the segment check, was fetched with the caller's key in the path, hashed into the shared key and written to the audit fields. The allowlist is now `/api/v2/` alone, so any other v1 shape is refused before anything is fetched.

This is the right refusal rather than a gap to patch. v1 only ever worked because the caller supplied the key, which is precisely the shape the proxy exists to remove: a caller's key spent upstream, hashed into a fleet-shared cache key and written to the stored audit fields. If v1 support is ever wanted, `credentialPathPrefixes` is also where a **substitution** would hang - the proxy writing its own key into that segment on the outbound leg, with the cache key built from a placeholder so one stored entry is not bound to whichever key fetched it. That is a strictly larger change than deleting the refusal, and nothing in the current design does it.

### Qobuz needs a per-user token (known limitation)

`qobuz` is configured, allow-listed and reachable, and it does not work. Catalog reads on `/api.json/0.2/` answer `401 "User authentication is required"`: the `X-App-Id` app credential identifies the application but does not authorize the read, and Qobuz additionally wants a per-user auth token that this proxy does not hold and, per the "never per-user credentials" non-goal, will not hold. Because `qobuz` is a credentialed provider, that upstream `401` is mapped to a proxy-owned `502` before it reaches the caller, so **every credentialed `qobuz` endpoint returns `502`** rather than anything useful.

Nothing about the provider entry is wrong, and the fix is not in this proxy: sharing one fleet-wide cached payload only makes sense for a response that does not depend on who asked, and a per-user-authorized Qobuz read is not that response. The entry is kept because the path allowlist, the deny list and the credential custody rules around it are all still the right shape if Qobuz ever exposes an app-authorized read surface. Until then, treat `qobuz` as configured-but-dead and do not route Music Assistant traffic to it.

### Why `theaudiodb` is pinned to `www.`

The apex `theaudiodb.com` issues a 301 to `www.theaudiodb.com`. Per the fetch specification, a cross-origin redirect strips only `Authorization` and `Cookie` from the reissued request: every other header, including the injected `X-API-KEY`, is re-sent to the redirect target. Pinning the base URL to the `www.` host removes both the extra hop and the re-send.

## Secret Custody

The proxy manages 14 shared app-level secrets, split into two custody classes. The class is declared in the secret catalog and enforced at boot: a provider that declares a credential whose secret is not marked `inject` is a startup failure, not a runtime leak.

**`inject` (6).** Attached to an outbound upstream request by the provider that declares them, per the table above:

| Secret               | Environment variable | Used by      | Attached as             |
| -------------------- | -------------------- | ------------ | ----------------------- |
| `theaudiodb_api_key` | `THEAUDIODB_API_KEY` | `theaudiodb` | `X-API-KEY` header      |
| `fanarttv_api_key`   | `FANARTTV_API_KEY`   | `fanarttv`   | `api_key` query         |
| `apple_music_token`  | `APPLE_MUSIC_TOKEN`  | `applemusic` | `Authorization: Bearer` |
| `lastfm_api_key`     | `LASTFM_API_KEY`     | `lastfm`     | `api_key` query         |
| `acoustid_api_key`   | `ACOUSTID_API_KEY`   | `acoustid`   | `client` query          |
| `qobuz_app_id`       | `QOBUZ_APP_ID`       | `qobuz`      | `X-App-Id` header       |

**`hold` (8).** Validated at startup and registered for redaction, but **never injected and never vended**. A `GET`-only proxy that never hands a secret to a caller simply has no injection point for them: each of these is either not an HTTP credential at all, or is used only on a `POST` exchange, or is meaningful only alongside a per-user token the proxy does not and will not hold.

| Secret                   | Environment variable     | Why it is held rather than injected                                                                                                           |
| ------------------------ | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `deezer_decrypt_key`     | `DEEZER_DECRYPT_KEY`     | Not an HTTP credential. It is the Blowfish master secret used client-side to decrypt track chunks, and is never sent to Deezer in any request.   |
| `spotify_client_id`      | `SPOTIFY_CLIENT_ID`      | OAuth token-exchange material, used only on a `POST` to the token endpoint. The Spotify data plane carries a per-user Bearer token.              |
| `tidal_client_id_v2`     | `TIDAL_CLIENT_ID_V2`     | OAuth token-exchange material, `POST` only. The Tidal data plane carries a per-user Bearer token.                                                |
| `tidal_client_secret_v2` | `TIDAL_CLIENT_SECRET_V2` | OAuth token-exchange material, `POST` only, and a client secret: it belongs in a token exchange, never on a read path.                           |
| `tidal_client_id`        | `TIDAL_CLIENT_ID`        | Legacy pair, removed from Music Assistant in the official-API migration. Retained only so the value is recognized and redacted.                  |
| `tidal_client_secret`    | `TIDAL_CLIENT_SECRET`    | Same legacy pair. Even when it was in use it was never transmitted in any HTTP request.                                                          |
| `lastfm_api_secret`      | `LASTFM_API_SECRET`      | Signs Last.fm `POST` write methods, and a signature is useless without a per-user session key. Reads need only `lastfm_api_key`.                 |
| `qobuz_app_secret`       | `QOBUZ_APP_SECRET`       | Signs exactly one endpoint, `track/getFileUrl`, which is per-user, time-bound and never cacheable. That path is on the `qobuz` deny list.        |

Holding a secret without an injection point is deliberate rather than vestigial. These are values the deployment already has to hand, and registering them here is what lets the redaction layer recognize them: if one ever turns up in a URL, a log line, an exception, a Sentry event, a response body or a cache entry, it is caught by the same machinery that protects the injected six instead of passing through unrecognized. Every one of the 14 is optional. Leaving an injected secret unset takes exactly one provider out of service; leaving a held one unset costs nothing but that recognition.

> **Never build a per-track key-derivation endpoint for `deezer_decrypt_key`.** Deriving a per-track key from the master secret is an obvious-looking convenience and is unsafe here in a way rate limiting cannot fix: the derivation is invertible, so a single derived key returned to a caller recovers the master secret in full. There is no "one track" exposure to bound. The master secret stays server-side, unused by the proxy, and the derivation stays on the client that already has it.

## Cache-key Canonicalization

The cache key is a SHA-256 over a canonical representation, prefixed with `mapx:v2:`.

Canonical inputs:

- **provider** (allowlist key)
- **method** - `HEAD` shares the same key as `GET`, so a HEAD **hit** is served from the stored GET entry's headers and status. A HEAD **miss** is a different thing entirely and describes less; see the `HEAD` paragraphs under "TTL Policy".
- **canonical path** - the single form `canonicalizePath` produces, described under "Path canonicalization" below. The same string is what the path allowlist is matched against and what the upstream URL is built from.
- **sorted query parameters** - sorted by key (then value) so parameter order doesn't fragment the cache. The query forwarded upstream is put in the same order, so two spellings that share a key also share one upstream URL. Without that, `limit=100&limit=1` and `limit=1&limit=100` shared an entry while a last-wins upstream answered them differently.
- **`Accept` and `Accept-Language`, in their bounded forms** - these can vary the representation, so they participate in the key, but only after being folded to a closed set; see "Bounded content negotiation" below.

Explicitly **excluded** from the key:

- Credential-shaped query parameters and headers. These are not filtered during canonicalization: they are **stripped from the inbound request before it reaches the canonicalizer** (see "Downstream credentials are refused"). A credential name is constant per provider, so it would only fragment the cache, and a credential *value* must never be able to reach the key input, the stored `canon` field or the stored `upstream` field. Stripping first makes that structural rather than a filter that has to be remembered at each site.
- `Accept-Encoding` - the proxy picks the outbound value itself and stores the decoded (uncompressed) bytes, so encoding never varies the stored representation. The one request shape where the outbound value differs, a `Range` request, never reaches the cache at all.

```
key = "mapx:v2:" + sha256( provider | method(GET/HEAD→GET) | canonicalPath | sortedQuery | boundedAccept | boundedAcceptLanguage )
```

The canonicalizer sees a request from which credential material has already been removed, so `sortedQuery` needs no exception list of its own.

### Bounded content negotiation

`Accept` and `Accept-Language` are client-controlled, effectively unbounded, and they participate in the key. Left raw, one caller mints unlimited distinct keys - `application/json;q=0.9001`, `q=0.9002`, and so on - and every one of them is a fresh upstream fetch on the **shared** credential. Edge rate limiting is keyed on the URL and never sees a request header, so nothing else bounds this.

Both headers are therefore folded to a closed set before the request goes any further:

- `normalizeAccept` ([`cache-key.service.ts:236`](../src/proxy/cache-key.service.ts)) returns the first media range the client asked for that is one of six the allow-listed upstreams actually vary on (`application/json`, `application/xml`, `text/xml`, `text/html`, `text/plain`, `application/octet-stream`). `q` values and other parameters are dropped. Anything unrecognized returns "no preference", and the header is then **omitted** rather than defaulted, because an absent `Accept` and `Accept: */*` mean the same thing to an upstream and must reach the key as the same thing.
- `normalizeAcceptLanguage` ([`cache-key.service.ts:264`](../src/proxy/cache-key.service.ts)) keeps the primary subtag of the first tag and nothing else, so the 676 two-letter tags are the whole of the space a caller can address.

**The bounding is applied to the key and to the outbound request together, from one value.** `withBoundedNegotiation` ([`proxy.service.ts:321`](../src/proxy/proxy.service.ts)) rewrites the two headers on the guarded request, and both the cache key and `buildOutboundHeaders` read from there. Bounding the key alone would be a cache-poisoning primitive: the client would still steer which representation the upstream returns while leaving the key it is stored under unchanged, which is the same client-influences-response-but-not-key shape the query canonicalization exists to close.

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

1. If the upstream response is `Cache-Control: no-store`, `no-cache` or `private`, it is **uncacheable** - pass through, do not store. `no-cache` is uncacheable here for the same reason as `no-store`: the proxy has no revalidation path, so an entry it stored would be served stale for the whole provider floor rather than re-checked. Only the bare directive counts; the qualified form (`no-cache="set-cookie"`, which restricts named fields rather than the response) stays cacheable.
2. Otherwise the candidate TTL is taken in priority order: `s-maxage` > `max-age` > `Expires` (converted to a relative TTL).
3. The result is clamped to the **per-provider floor** (from the table / `TTL_FLOOR_*` overrides) when the upstream value is absent or shorter than the floor.
4. A global **cap of ~60 days** is applied so nothing is stored effectively forever.

A `HEAD` is never stored, whatever the TTL works out to. It shares the `GET` cache key by design, so storing one would pin `200` with a zero-byte body under that key for the whole TTL and starve every later `GET` of the real body. A `HEAD` miss is fetched, returned and dropped; it is deliberately not upgraded to an upstream `GET`, which would turn a cheap client request into an expensive one. Serving a `HEAD` from an entry a `GET` already stored stays correct and is unaffected.

That split is visible to the client, and it is meant to be. **A `HEAD` carries the GET's validators only on a HIT.** On a hit there is a stored body behind the response, so the proxy sets `Content-Length` from it and applies the ETag Express would have generated for the equivalent `GET` - the HEAD path ends via `res.end()`, which skips the generation `res.send()` performs, so without that a conditional client saw a validator on the `GET` and none on the `HEAD` for the same resource. On a **miss** it sets neither ([`proxy.controller.ts:83`](../src/proxy/proxy.controller.ts)). The body behind a HEAD miss is zero bytes by design, so `Content-Length: 0` and a generated `W/"0-47DEQpj..."` are both claims about a resource this response never saw - a perfectly well-formed validator for something that is neither empty nor that ETag, which a conditional `GET` would then act on. An upstream `ETag` and `Last-Modified` replayed from a stored entry still win, on both paths.

### Providers that never cache

Rule 1 is not hypothetical. Four upstreams were observed answering with `private`, `no-store` or `no-cache` on every response: `applemusic`, `phishin`, `archive` and `radioparadise`. For those providers the proxy is a pass-through that adds a hop and nothing else - every request is a MISS, nothing is ever stored, and their TTL floors in the registry (and the matching `TTL_FLOOR_*` overrides) are dead configuration. This is honest behaviour rather than a bug: honoring the upstream's own directive is the "manage only TTL" rule working as designed. It is called out because the metrics for those providers will show a 0% hit rate permanently, which is the expected steady state and not an incident, and because tuning their TTL floors will never change anything.

Overriding this would mean ignoring an upstream's explicit instruction not to share its response, which is exactly the decision a transparent proxy does not get to make on the fleet's behalf.

## Header Handling

**On the inbound (client → upstream) leg:**

- Forward **only** an allowlist of client headers (`Accept`, `Accept-Language`, `Range`) - everything else (`Cookie`, `Authorization`, `X-Forwarded-*`, hop-by-hop headers, etc.) is structurally excluded.
- **`Accept` and `Accept-Language` are forwarded in their bounded forms, not as the client spelled them.** The fold happens once, before the request is keyed and before it is sent, so the value that went upstream and the value that named the entry are the same string. Normalizing only the key would let a client steer the representation without moving the key it lands under. See "Bounded content negotiation".
- Set `Accept-Encoding` to `gzip, deflate, br` on the normal path. `identity` is deliberately **not** sent there: it is an unusual, bot-like signal that some upstream WAFs/CDNs (archive.org, phish.in, opml.radiotime.com) answer with `426 Upgrade Required`. A normal value avoids the challenge while staying byte-transparent, because fetch decodes the body and `Content-Encoding` is never stored.
- **A forwarded `Range` is the one exception, and sets `Accept-Encoding: identity`.** Correctness wins there: byte offsets are relative to the representation the upstream sends, so asking for a range of a *compressed* representation hands fetch a truncated gzip member, which it decodes to nothing - a `206` with an empty body. Range requests are rare enough that the WAF risk is worth taking to return real bytes, and they never reach the cache (see "Negative / Error Caching").
- Inject the proxy `User-Agent` and the provider's declared credentials: a query parameter, a header, or `Authorization: Bearer`, per the registry. Injected headers are applied last, so they always win over anything a client managed to get forwarded.
- Refuse the request outright if the client supplied credential material of its own. Header allowlisting alone is not enough here, because a credential can arrive as a query parameter; see "Downstream credentials are refused".

**On the outbound (upstream → client) leg:**

- Strip `Set-Cookie` and the upstream cache/age headers (`Cache-Control`, `Expires`, `Age`, `Pragma`) - TTL is managed internally, not leaked.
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

Writes use a pipeline: `hset` of all fields followed by `expire` with the computed TTL. Bodies larger than `MAX_CACHEABLE_BYTES` are **not** stored - the response is still streamed to the client, just not cached.

### The cache is a best-effort dependency

Redis is a performance dependency, not a correctness one: the proxy can always answer a request without it, just more expensively. Every method on `RedisCacheService` therefore degrades instead of throwing ([`redis-cache.service.ts:56`](../src/redis/redis-cache.service.ts)). A failed **read** is treated as a miss and the request refetches upstream. A failed **write** is logged and the response is returned anyway.

This replaces a real outage shape. The write happens *after* the upstream has already answered, and inside the single-flight load, so one propagated cache fault turned a successful fetch into a `500` - not just for the request that triggered it, but for every caller coalesced behind it. Degrading is the safe direction: a miss costs an upstream call, a `500` costs a response the proxy was holding in memory.

The read path deliberately catches decode failures too, not only connection failures: an entry whose `headers` field will not `JSON.parse` is an entry that cannot be served, and treating it as a miss refetches and overwrites it, where throwing would pin a `500` on that key until its TTL ran out.

The cost of degrading is that a broken cache is quiet, so every fault is logged - a read fault at `warn` (indistinguishable from a miss, request still succeeded), a write fault at `error` (nothing downstream notices, and the next identical request pays for another upstream fetch). Keys are `mapx:v2:<sha256>` hashes, so naming one in a log leaks nothing about the request behind it, and the error's own type is logged alongside its message so a `SyntaxError` from a poisoned entry is distinguishable at a glance from a `ReplyError` out of Redis.

> **`pipeline.exec()` does not reject on a per-command error.** It reports each command's failure *inside* its result array and rejects only when the pipeline as a whole could not be run, so an `OOM command not allowed` against a full `maxmemory` instance - the exact failure the eviction policy documented under "Security Hardening" is *designed* to produce - resolved normally with the error tucked inside and was discarded. The cache simply stopped filling, with nothing in the log to say so. The results array is now inspected explicitly ([`redis-cache.service.ts:123`](../src/redis/redis-cache.service.ts)).

### Cache namespace

Keys are prefixed `mapx:v2:`. The namespace moved from v1 with the credential-handling rework, because entries written under v1 predate the stripping of client-supplied credential parameters: a v1 entry may have been fetched using a caller's own key and then served to the whole fleet. Bumping the prefix abandons those entries outright rather than depending on an operator remembering to flush the cache during rollout. Old keys expire on their existing TTLs and are evicted under `allkeys-lru` in the meantime.

## Negative / Error Caching

- `404` / `410`: cached briefly (`ERROR_TTL_SECONDS`) to absorb repeated misses for genuinely-missing resources.
- `5xx`: **never cached** - always re-attempt upstream.
- `429`: **passed through** to the client, **not cached**. For a credentialed provider the upstream `Retry-After` is suppressed rather than relayed: see "Upstream credential clues are filtered".
- `401` / `403` from a credentialed provider: **never relayed and never cached**. The client sees a proxy-owned `502`, for the same reason.
- `3xx`: **never cached.** Redirects are followed, so a `3xx` that reaches the store is one fetch could not follow (no `Location`, a `300`, a `304`), and it would be replayed without its `Location` anyway. For a credentialed provider it was also stored with the upstream's own `private` or `no-store` already discarded by the sanitizer, for the whole provider floor. Only `2xx` responses are stored on the success path.
- Requests carrying a `Range` header are handled differently by provider class, and never cached either way:
  - For the **seven anonymous** providers the request **bypasses** the cache entirely: forwarded and returned, not stored, to avoid storing or serving partial bodies.
  - For the **six credentialed** providers it is **refused with the shared `404`** ([`proxy.service.ts:377`](../src/proxy/proxy.service.ts)). A range read is not a real use case for a metadata API, and allowing one would turn the proxy into an unmetered, uncached credentialed upstream that a client could drive one byte range at a time. It answers `404 Unknown provider` rather than a `400` naming the reason because this check is only reachable *after* the provider resolved, which means its secret is configured: a distinct answer here announced that this deployment holds that key. Unlike the credential refusals, the check cannot be moved ahead of resolution - it depends on whether the provider is credentialed *and* in service - so the diagnostic goes to the debug log and the `bypassRefused` counter instead, where an operator can see it and a caller cannot.

Error bodies from a credentialed provider are replaced with a proxy-owned body rather than proxied through, so an upstream that echoes request parameters back in its error text cannot become a side channel.

## Single-flight

Per-instance request coalescing: concurrent requests for the same cache key share a single in-flight upstream fetch, so a cold key under a thundering herd produces one upstream call, not N.

> Cross-replica note: single-flight is per-instance. With multiple replicas, up to one in-flight fetch per replica is possible for the same cold key. This is an acceptable, bounded amplification at the current fleet/replica ratio; a cross-replica lock (e.g. a short Redis `SET NX` lease) can be added later if needed.

## Music Assistant Integration

Integration is **env-gated** in Music Assistant via `MASS_PUBLIC_PROXY_BASE`:

- When set (e.g. `http://localhost:3002`), MA transparently routes nine allow-listed providers through `<MASS_PUBLIC_PROXY_BASE>/v1/<provider>/...` instead of calling them directly. Eight are matched by exact host and `radiobrowser` by host suffix, because it rotates across mirrors (`PUBLIC_PROXY_PROVIDERS` in `public_proxy.py`).
- When unset, MA calls the upstreams directly - the proxy is a transparent optimization, never a hard dependency.

**Implementation (single chokepoint, not 9 file edits).** Rather than rewriting each provider's hardcoded base URL (fragile, and `radiobrowser`'s URL is library-managed), MA is patched at the one place every provider shares - the `aiohttp` session factory in `music_assistant/helpers/aiohttp_client.py`. A new helper `music_assistant/helpers/public_proxy.py` holds a host→provider allowlist and `maybe_rewrite_public_url()`, and the session factory returns a thin `MassClientSession(aiohttp.ClientSession)` whose `_request()` rewrites matching URLs. This:

- Covers all seven anonymous providers (including the library-driven `radiobrowser`, whose rotating `*.api.radio-browser.info` mirror hosts are matched by suffix) through the shared `mass.http_session`.
- Leaves **per-user-authenticated** traffic untouched: Spotify and Tidal, and the per-user surfaces of the credentialed providers, keep calling their upstreams directly, and **MusicBrainz** continues to go to the OHF mirror. None of that traffic is ever sent to the shared cache.
- Requires **no changes to MA's parsing code** - the proxy is byte-transparent; only the request URL host changes.

**Two of the nine providers in the patch's allowlist do not work yet, and will not until Music Assistant changes.** `theaudiodb.com` and `webservice.fanart.tv` are **not** anonymous: the proxy injects a shared app-level key for both, and MA already sends its own key for each. Routing them through the proxy is therefore not just a host rewrite - as the patch stands today, both are refused with a `400`:

| Host                   | What MA sends today                                               | How the proxy answers                                                                  |
| ---------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `webservice.fanart.tv` | An `api-key` request **header** (plus `client_key`)                | `400`: both names are on the client-header deny list ([`credential-names.ts:85`](../src/credentials/credential-names.ts)) |
| `theaudiodb.com`       | The v1 key-in-**path**, `/api/v1/json/<key>/<endpoint>`            | `400`: the declared credential path segment ([`provider-registry.ts:32`](../src/providers/provider-registry.ts)); see "TheAudioDB v1 is refused" |

Neither refusal is a bug in the proxy - each is the credential-custody rule doing exactly its job, and a caller presenting its own key is the misconfiguration the `400` exists to make visible. But it does mean the MA side has to change first: `fanarttv` must stop sending the `api-key` header when the URL has been rewritten, and `theaudiodb` must move from the v1 key-in-path to the v2 endpoints, which the proxy already serves with its own injected `X-API-KEY`. Until both land, the patch routes those two hosts into a `400` rather than into the cache, and only the seven anonymous providers benefit. Reconciling that is part of what keeps the patch local-only.

`applemusic`, `lastfm`, `acoustid` and `qobuz` are served by the proxy but are **not** in this patch's host allowlist at all. Routing MA's calls to them through the proxy is a separate, later change.

This patch is local-only for integration testing (kept under `.local/ma-server`, never committed/pushed). It is small and self-contained, so it is straightforward to propose upstream later.

## Security Hardening

- **No secret in loggable material.** The upstream URL is built in two variants: the real one (used only for the network call) and a redacted one (every injected credential replaced with `REDACTED`) used for all logs, exceptions, and the Redis `upstream` audit field. Redaction is driven by the live secret values registered at startup, which is why the eight `hold` secrets are registered too: they have no injection point, but if one ever turns up in loggable material it is caught by the same pass. Error tooling (Sentry etc.) can therefore never capture a live key.
- **Bounded download size.** `MAX_FETCH_BYTES` (default 100 MiB) is a hard cap on how many bytes are read from an upstream response; the fetch is aborted beyond it. This is distinct from `MAX_CACHEABLE_BYTES`, which only decides whether a fully fetched response is *stored*.
- **Bounded metrics cardinality.** Requests for unknown providers are counted under a constant `unknown` bucket, never under the raw client-supplied string - otherwise the in-memory counter map could be grown without bound.
- **Cache/URL path parity.** `canonicalizePath` runs once, up front, and its single output is what the path allowlist matches, what the cache key is hashed from and what the upstream URL is built from. Nothing downstream reshapes a path a second time. Two requests therefore cannot share a key while fetching different upstream resources, and no path can be allow-listed in one spelling and fetched in another. See "Path canonicalization". The query obeys the same rule: the forwarded query is serialized in the order the key is hashed in.
- **Routing is anchored and case-sensitive.** The upstream path is taken only from directly after a `/v1/<provider>/` that opens the request path, spelled exactly so. It used to be searched for anywhere in the raw URL, query included, so `/V1/archive/x?/v1/archive/download/...` fetched a path that appeared only in the query while every path-keyed rule at the edge and the log's path saw `/V1/archive/x`. Express also matched routes case-insensitively, so `/METRICS` served the metrics endpoint past any edge rule written for `/metrics`. The app now runs on an adapter built with case-sensitive routing (`createHttpAdapter`, [`app.module.ts`](../src/app.module.ts)), shared with the integration spec so the tested routing is the deployed routing.
- **No authentication of any kind.** The app has no guards - no `APP_GUARD`, no `@UseGuards`, nothing. `GET /metrics`, the `/api` Swagger UI and the `/__heartbeat__`, `/__lbheartbeat__`, `/__version__` and `/__exception__` endpoints are all served unauthenticated to anything that can reach the port. That is a deliberate division of labour, not an oversight: the proxy's whole job is to answer anonymous callers, so there is no credential it could check. It does mean the **edge is solely responsible** for keeping the operational endpoints private, alongside the rate limiting below. In the intended deployment that is the Cloudflare Tunnel, which must not route `/metrics`, `/api` or the health paths from the public hostname.
- **Rate limiting is external.** The app itself has no per-IP throttling; production deployments must sit behind an edge that enforces it - in the intended deployment, Cloudflare rate-limiting/WAF rules in front of the `cloudflared` tunnel (set per-IP limits generously to tolerate CGNAT users sharing a carrier IP, and keep `/metrics` and the health endpoints out of public reach). Because cache keys derive from client-controlled URLs, the cache store must run with a memory bound and eviction (e.g. Valkey `maxmemory` + `allkeys-lru`, as in `docker-compose.yml`) so unique-URL floods degrade into evictions rather than unbounded growth.
- **Swagger UI is opt-in outside dev.** The `/api` docs endpoint is mounted automatically when `NODE_ENV !== 'production'`, and in a production-mode process only when `SWAGGER_ENABLED=true`. The opt-in exists so a production-mode container can expose docs without being switched to `NODE_ENV=development`, which would also loosen log levels. The proxy's public surface is documented in the README, so leaving it off is the normal deployment.
- **`X-Powered-By` is removed by middleware, not disabled in `bootstrap()`.** Nothing here needs the header and it only tells a scanner which stack to aim at. It is stripped by `removePoweredByHeader`, registered for every route in `AppModule` ([`app.module.ts:295`](../src/app.module.ts)), rather than by `app.disable('x-powered-by')` in `bootstrap()`. The reason is testability: no spec runs `bootstrap()`, so that setting had no regression test at all and could have been dropped without a single failure. In the module it sits on the same path every test app and the real app share, and is covered by a test that boots the app the way production does. *Removing* rather than disabling is what makes it assertable - Express's own `init` middleware sets the header before any route middleware runs, so by the time this executes there is always something to remove, on every response the app produces including `404`s.

### Downstream credentials are refused

A client that presents credential material of its own is rejected with a `400`. Three places are checked:

- **Query parameters and request headers**, against a global deny list of names plus the names the requested provider injects itself, so a provider-specific parameter cannot be overridden either ([`credential-guard.ts:99`](../src/proxy/credential-guard.ts)).
- **The path**, for a provider that declares one. Only a provider that documents a key at a fixed position can declare a `credentialPathPrefixes` entry, and today only `theaudiodb` does. The header and query guards never saw this case: the path is forwarded verbatim, so a key sitting in it was spent upstream, hashed into the shared cache key and written to the stored audit fields. There is deliberately no global entropy heuristic, which would refuse the opaque ids that make up normal traffic.

Comparison is case-insensitive throughout, and names are folded further (padding, array subscripts, separator swaps, repeated percent-encoding) before the match. A name containing any control character is refused outright rather than folded: folding deleted the character and kept what followed, so `api_key%00x` became `apikeyx` and passed, while PHP's `$_GET` truncates a name at NUL and reads it as `api_key`. The fold exists because an upstream that treats `api_key` and `API_KEY` as the same parameter would otherwise let a case variant past a case-sensitive check, and `api.key` arrives at PHP upstreams as the real parameter. The whole pass runs on the inbound request **before** canonicalization, and matched parameters are deleted rather than overwritten, so nothing credential-shaped can reach the cache key, the stored `canon` field, or the stored `upstream` field, and no case variant survives alongside the value the proxy injects.

The rule applies to **every** provider, whether or not the proxy injects anything for it. An anonymous provider has no injected key to protect, but a client-supplied key sent to one would still be forwarded upstream and would still be canonicalized into a fleet-shared cache key. A global rule has no provider-shaped exception to get wrong.

All three checks run **before the provider is resolved**, and decide from the static registry alone ([`proxy.service.ts:193`](../src/proxy/proxy.service.ts)) - which is public, checked-in source, and says which names a provider would inject and where it spells a key in a path, but nothing about whether this deployment holds that key. That ordering is what lets the refusal stay a named `400` rather than being folded into the shared `404`; see "What the refusals do and do not reveal".

Refusing is deliberate rather than silently stripping. Silently dropping a parameter changes the meaning of the request without telling anyone, and a client sending its own key is a misconfiguration that should be visible while it is still cheap to fix. The `400` names the offending parameter, header or path position so it can be found, and never echoes its value: the error response, the log line and the Sentry event are all places the value must not land. The one log line written about a path refusal masks the offending segment first, because that segment is the *caller's* secret and the registry's redactor only knows the proxy's own configured values. The request log masks it as well (`redactLoggedPathCredentials`), and drops the route params, which repeat the path. Its query redactor also reads each name the way the guard does, after a `URLSearchParams` decode: decoding the raw name byte by byte let `api_key%C2%A0` be refused with a `400` and then logged with its value.

### Upstream credential clues are filtered

Being able to *use* a shared key is different from being able to *learn about* it. For a credentialed provider, the proxy filters the response so a caller cannot turn the upstream into an oracle on the key's state:

- **`401` / `403` are mapped to a proxy-owned `502`.** Relayed verbatim they report on the proxy's own key, not on the caller's request: whether it is valid, expired, revoked, or suspended. A caller polling for the transition from `200` to `403` learns the key's lifecycle for free. `502` says only that the proxy could not complete the upstream call, which is the truthful answer at the proxy's own layer.
- **Error bodies are replaced rather than proxied.** Upstreams routinely echo the request parameters back inside error text, which for a query-parameter credential means echoing the key. The proxy substitutes its own body instead of trusting each upstream's error formatting.
- **`Retry-After` is suppressed on `429`.** The quota it describes belongs to one shared app-level key across the whole fleet, so the header is a direct readout of a shared resource's state, not information about this caller's request.
- **Every body that is passed through is swept for the live secret values first.** Non-2xx bodies are replaced wholesale, so the sweep is really about the case the rules above do not cover: a `200` from an upstream that reflects the key back into a success payload. A hit there is not a warning but an error, because that payload was about to be cached and served to the whole fleet.

### Unconfigured credentials fail closed

A provider that declares a credential whose environment variable is unset does not resolve at all: the request is answered exactly as an unknown provider is, with a `404`.

This replaces a real hole. The previous behaviour was to skip injection when the key was unconfigured, while still excluding that parameter name from the cache key. A client could therefore supply its own key, have it forwarded upstream unchanged, and have the response stored under a cache key that did not record which key fetched it. One caller's quota then paid for a payload the whole fleet was served, and the affected entries were indistinguishable from anonymous ones. Failing closed removes both halves at once: no forwarding, and no cache entry to be confused about.

The distinction between `unknown` and `unconfigured` is recorded internally as a bounded metric label, so an operator can tell a half-configured deployment from a bad client. It is deliberately not visible in the response. Five different refusals share one status, one body and one wording (`404 Unknown provider`, [`proxy.service.ts:88`](../src/proxy/proxy.service.ts)) - unknown provider, unconfigured credential, a path that cannot be canonicalized, a path outside the provider's allowlist, and a `Range` request to a credentialed provider - so none of them reports on the state of the others. Without that, a distinct message on the path check would have told an outsider that `/v1/applemusic/v1/me/library/albums` had reached a provider holding a working key, while an unconfigured provider answered something else. The last three are each only reachable *after* a provider resolved, which is exactly why they cannot afford to say more; refusals decided before resolution are free to, and do.

Custody is enforced at boot rather than at request time. A provider declaring a secret the catalog marks `hold` throws at module load, so a mistake of that shape is a failed deploy rather than a leak in production.

### What the refusals do and do not reveal

Both of the request shapes that used to answer differently depending on whether a provider resolved are now closed, by two different mechanisms.

- **Credential material of its own** used to answer `400` on a configured provider and `404` on an unconfigured or unknown one, so a single `?api_key=x` told the two apart. The guards were moved **ahead** of provider resolution instead of being folded into the `404` ([`proxy.service.ts:193`](../src/proxy/proxy.service.ts)). They decide from the checked-in registry alone, so the answer no longer depends on what this deployment holds - and because it no longer depends on that, the `400` can go on **naming the offending parameter**, which is the one refusal a Music Assistant developer can act on and the common misconfiguration. Closing the oracle did not cost the diagnostic.
- **A `Range` header** used to answer `400` on a configured credentialed provider and `404` on an unconfigured one. That check genuinely cannot move ahead of resolution - it depends on whether the provider is credentialed *and* in service - so the refusal was folded into the shared `404` instead ([`proxy.service.ts:377`](../src/proxy/proxy.service.ts)), and the reason went to the debug log and the `bypassRefused` counter.

The two answers are the shape of the remedy in each case: move the check earlier if it can decide from public data, and make it indistinguishable if it cannot.

**What none of this does is hide the deployment's credential inventory,** and it was never going to. A normal request needs no trick at all: a configured provider returns real upstream responses while an unconfigured one returns `404` to everything, so configuration state is observable to any caller willing to make one ordinary request per provider. Treat "which providers this deployment has keys for" as public, and rely on the `404` parity for what it actually buys - a path refusal that does not confirm the path exists upstream, and a half-configured deployment that does not announce itself in a response *body*, where the difference would otherwise be legible without even counting statuses.

## Risks & Edge Cases

- **Compression truthfulness.** The proxy requests standard compression upstream but fetch decodes bodies transparently, and `Content-Encoding` is never stored - the stored bytes are always the decoded representation. We must never store a `Content-Encoding` header that doesn't match the stored bytes.
- **Large binaries.** `archive.org` (and others) can return large media. `MAX_CACHEABLE_BYTES` caps what we store; oversized responses pass through uncached.
- **Set-Cookie leakage.** Shared cache must never replay a `Set-Cookie` to other clients - it is stripped before storage.
- **`Vary`.** A naive shared cache can serve the wrong representation under `Vary`. We pin the varying dimensions we support into the key (`Accept`, `Accept-Language`) - but in their **bounded** forms, and the same bounded value is what goes upstream, so the key and the request agree. The deliberate cost is a coarser cache: `en-GB` and `en-US` share one entry and the upstream is asked for `en`, and an unrecognized media type is sent as no `Accept` at all. See "Bounded content negotiation" for why an unbounded key was the worse trade. `Accept-Encoding` cannot vary the stored representation, because the proxy chooses the outbound value itself and stores the decoded bytes. Other `Vary` values are a known limitation to watch.
- **fanarttv moved to HTTPS.** Music Assistant calls `webservice.fanart.tv` over plain HTTP with certificate checking disabled, and this proxy originally mirrored that. It no longer does: the host answers on `https://`, and the injected `api_key` is a shared fleet-wide key, so sending it as a cleartext query parameter exposed one key for every install behind the proxy to any on-path observer. The outbound leg is now TLS. This is invisible to callers, who only ever talk to the proxy.
- **TheAudioDB key-in-path.** v1 embeds the key in the path, so it is refused outright rather than canonicalized carefully: a caller filling that segment is presenting a key of its own. The v2 `X-API-KEY` header is injected-and-excluded as normal, and v2 is the only TheAudioDB surface actually usable through the proxy. See "TheAudioDB v1 is refused" for what supporting v1 would require.
- **Redis faults are quiet.** A cache read or write fault degrades rather than failing the request, which is the right trade but means a cache that has stopped working looks from the outside exactly like a cache with a poor hit rate. The logs are the only signal; see "The cache is a best-effort dependency".
- **Redirect following.** Upstream 3xx redirects are followed without re-validating the target host against the allowlist. Redirect targets are controlled by the (trusted, allowlisted) upstreams, so this is not client-exploitable, but a compromised upstream, or a MITM on the plain-HTTP fanarttv leg, could steer a fetch elsewhere. This matters more now that credentials are injected: a cross-origin redirect strips only `Authorization` and `Cookie`, so a header-injected credential such as `X-API-KEY` or `X-App-Id` is re-sent to whatever origin the redirect names. The known instance of this (the `theaudiodb` apex redirecting to `www.`) is handled by pinning the base URL, but that is a fix for one case, not for the class. Validating redirect targets against the provider's own origin remains the candidate hardening step.

## Deployment

Intended OHF deployment (documented for later; **out of local-dev scope**):

- **Compute:** a Scaleway bare-metal host running the app and Valkey containers.
- **Ingress:** the host is not exposed directly — traffic enters exclusively through a Cloudflare Tunnel (`cloudflared`), so no inbound ports are open on the machine. Cloudflare terminates TLS at the edge and is where per-IP rate limiting / WAF rules are enforced (see Security Hardening). Optional Cloudflare Cache Rules can additionally serve repeat hits from the edge.
- **Cache:** Valkey (Redis-compatible) as the shared cache store, colocated on the host with `maxmemory` + `allkeys-lru` (as in `docker-compose.yml`).
- **No published ports.** Neither container may publish a port on the host's public interface. Docker inserts its own iptables rules for a published port, ahead of the host firewall, so a plain `6379:6379` exposes an unauthenticated cache store that anyone reaching the host could use to rewrite fleet-wide responses, and a published `3002` bypasses every edge rule. `cloudflared` reaches the app over the container network. The dev `docker-compose.yml` binds both to `127.0.0.1` for the same reason; mirror its memory policy in production, not its port mappings. Give the production Valkey a password as defence in depth.
- **Image identity.** The release workflow builds from the frozen lockfile and passes the commit as the `GIT_COMMIT` build argument, so `/__version__` names the exact build.
- **Delivery:** the container image is published to GHCR on release; deployment to the host is driven by Ansible, which pulls the released image.

Local development uses `docker compose up -d redis` plus `mise dev`.

## Observability

- **Logs:** structured JSON via pino (`LOG_NAME`, `LOG_LEVEL`).
- **Metrics:** in-memory per-provider counters (hits, misses, coalesced, upstream errors, rejected, bypass) served as a JSON snapshot at `GET /metrics`. Prometheus-format export is a candidate follow-up.
- **Health:** `/__heartbeat__`, `/__lbheartbeat__`, `/__version__`, plus `/__exception__` (throws at most once a minute, to prove the error pipeline is wired). `/__version__` reports the real `version` read from `package.json` at startup, falling back to `0.0.0` if the manifest cannot be read, and the `commit` from the `GIT_COMMIT` environment variable. Stamp `GIT_COMMIT` at image build or deploy time; left unset it reports `dev`, and a deployed build cannot be identified from the outside. None of these endpoints is authenticated (see "Security Hardening").
- **Errors:** Sentry via `@sentry/nestjs` (`SENTRY_DSN`; disabled when the DSN is set nowhere). Errors only by default (`SENTRY_TRACES_SAMPLE_RATE=0`).
  - **A `SENTRY_DSN` in `.env` is now honoured, and demonstrably was not before.** `instrument.ts` is preloaded with `node --import` so the OpenTelemetry instrumentation has something left to patch, which means it runs *before* `ConfigModule` copies `.env` into the environment. Reading `process.env` there could not see a DSN configured the way `.env.example` documents it: `Sentry.init` received `undefined`, the SDK stayed disabled, and every scrubber in the file was dead code. Anyone who configured a DSN in `.env` had been running with Sentry silently inert. Each setting is now resolved through `readSetting` ([`instrument.ts:80`](../src/instrument.ts)), which reads the environment first and falls back to parsing the env file by hand. The precedence deliberately matches `ConfigModule`'s, so the file only ever fills a gap and a real environment variable still wins in both places; a blank value counts as unset, because a compose file rendering `SENTRY_DSN: ${SENTRY_DSN:-}` puts an empty string in the environment and letting that shadow a configured file value would reintroduce the bug. The file is *parsed*, never loaded into `process.env`, so nothing here can seed a value the app never validated. It is skipped entirely under `NODE_ENV=test`, matching the `ignoreEnvFile` the app module passes. Outgoing events and breadcrumbs are scrubbed against the live secret values before sending, matching the app's log-redaction policy. The scrub is a recursive walk over the whole event rather than a fixed list of fields, because the app is not the only thing that assembles these payloads: Sentry's own `requestDataIntegration` populates `request.url`, `request.query_string` and `request.headers` from the raw request, and secrets are equally reachable through exception messages, http breadcrumbs, span descriptions and nested `extra`/`contexts` objects. Matching is on the secret *values*, not on parameter names, so a credential is caught wherever it surfaces and under whatever name. Request cookies are deleted rather than scrubbed: nothing here needs them to debug a proxy error. Each field is scrubbed under its own guard and the event is sent even if a field cannot be walked, since losing the error report is the worse outcome; a *breadcrumb* that cannot be walked is dropped instead, because it carries no error of its own.
  - **Transactions are scrubbed too, and no trace headers leave the process.** The SDK applies `beforeSend` to error events only and routes transactions through `beforeSendTransaction`, so both run `scrubEvent`. Without the second hook, any non-zero `SENTRY_TRACES_SAMPLE_RATE` shipped every outbound fetch span with the real upstream URL in `url.full`; Sentry's own key-name filter masks `api_key` but not AcoustID's `client`. `tracePropagationTargets` is empty, so no `sentry-trace` or `baggage` header, which carries the DSN public key and org id, is added to upstream requests. The options are built by `buildSentryOptions` so the wiring itself is under test.
- **Dashboards:** Grafana per OHF standards.
