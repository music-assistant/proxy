# Music Assistant Proxy — Client Interface

This is the contract a Music Assistant (MA) build codes against. It covers how a client gets a token, how it calls a provider through the proxy, and what every answer means. The reasons behind each rule are in [DESIGN.md](DESIGN.md); this document only states the behaviour.

All examples use `https://proxy.example` as the public base URL. In a deployment that URL is `AUTH_ISSUER`.

## Contents

- [Overview](#overview)
- [1. Register a key: `POST /register`](#1-register-a-key-post-register)
- [2. Get a token: `POST /token`](#2-get-a-token-post-token)
- [3. Call a provider: `GET /v1/<provider>/...`](#3-call-a-provider-get-v1provider)
- [4. Look an item up: `GET /v1/aggregate/{kind}`](#4-look-an-item-up-get-v1aggregatekind)
- [Status codes](#status-codes)
- [Cache headers](#cache-headers)
- [Budget](#budget)
- [Providers and paths](#providers-and-paths)
- [What MA keeps calling directly](#what-ma-keeps-calling-directly)
- [Client checklist](#client-checklist)

## Overview

```
MA install                                proxy
──────────                                ─────
generate an Ed25519 key once, keep it
POST /register   {jwks: {keys: [pub]}} ─▶ 201 {client_id, ...}          (once per key)
POST /token      signed assertion       ─▶ 200 {access_token, expires_in: 900}
GET  /v1/spotify/v1/albums/{id}
     Authorization: Bearer <token>      ─▶ 200 + X-Cache: MISS | HIT | STALE
```

- The proxy adds its own provider credentials. The client never sends a provider key, app secret or user token through it.
- Every `/v1/**` request needs a proxy token. There is no anonymous access and no switch that turns the check off.
- Only `GET` and `HEAD` are proxied.

## 1. Register a key: `POST /register`

Each MA install generates one **Ed25519** key pair and stores the private key with its settings. It registers the public half once (RFC 7591).

The private key is the install's identity: whoever holds it can get tokens charged to that install's budget. Keep it with MA's other secrets, readable only by MA, out of logs, diagnostics dumps and support bundles, and out of backups that leave the user's hands where MA has a choice. Never send it anywhere: neither `/register` nor `/token` ever needs it.

```http
POST /register HTTP/1.1
Host: proxy.example
Content-Type: application/json

{
  "jwks": { "keys": [ { "kty": "OKP", "crv": "Ed25519", "x": "<base64url, 32 bytes>" } ] },
  "token_endpoint_auth_method": "private_key_jwt",
  "grant_types": ["client_credentials"],
  "software_id": "music-assistant",
  "software_version": "2.6.0"
}
```

| Field | Rule |
| --- | --- |
| `jwks.keys` | Exactly one key: `kty: OKP`, `crv: Ed25519`, `x` the canonical unpadded base64url of 32 bytes. No `d`. |
| `token_endpoint_auth_method` | Must be `private_key_jwt`. |
| `grant_types` | Optional. If present, exactly `["client_credentials"]`. |
| `software_id` | Optional, printable ASCII, at most 128 characters. |
| `software_version` | Optional, printable ASCII, at most 64 characters. |
| `client_name` | Optional, printable ASCII, at most 128 characters. Accepted but not stored or echoed. |

The body must be `application/json` and at most 8 kB.

**Answer.** `201 Created` the first time, `200 OK` on any later request with the same key. Both carry the same body:

```json
{
  "client_id": "<RFC 7638 thumbprint of the key>",
  "client_id_issued_at": 1763000000,
  "jwks": { "keys": [ { "kty": "OKP", "crv": "Ed25519", "x": "..." } ] },
  "token_endpoint_auth_method": "private_key_jwt",
  "grant_types": ["client_credentials"],
  "software_id": "music-assistant",
  "software_version": "2.6.0"
}
```

- `client_id` is derived from the key, so the client can compute it itself and registering again is harmless.
- A repeat registration returns what was stored the first time (time and software metadata), whatever the repeat says.
- With rollout enforcement off, the proxy queues registrations during database outages. With enforcement on, unconfirmed registrations and token requests receive 503.

**Per-address limit.** 5 registrations per hour and 20 per day from one address (IPv6: one /64, and 16 times those numbers for one /48). Going over either blocks new registrations from that address for an hour. Keys that are already registered keep working. Register once per key, never once per start-up.

### Registration discovery

MA builds participating in controlled enrollment generate and persist the key once, then check `GET /.well-known/ma-proxy-rollout` on the issuer origin before first registration. Send no credentials, cookies, query or ID. Already registered installs skip discovery and renew normally. A client release switch must stay off until every proxy worker supports and enforces this contract.

A successful response is public JSON cacheable for 60 seconds. For example

```json
{"version":1,"enabled":true,"admission_threshold":1000,"check_interval_seconds":3600}
```

Require version 1, boolean enabled, an integer threshold from 0 to 1,000,000 and an integer interval from 300 to 86,400 seconds. Missing, invalid, unknown-version or unavailable responses mean wait. Disabled enforcement publishes a paused response with threshold zero, while legacy registration still works. Under enforcement the proxy rechecks the current policy on every new registration, even after a cached positive decision.

Compute from the exact case-sensitive public key thumbprint (unpadded base64url). Use the first eight SHA-256 bytes as an unsigned big-endian integer.

```python
import hashlib

digest = hashlib.sha256(("ma-proxy-rollout-v1:" + client_id).encode("utf-8")).digest()
cohort = int.from_bytes(digest[:8], "big") % 1_000_000
eligible = policy["enabled"] and cohort < policy["admission_threshold"]
```

For `AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE` the cohort is 510203. Threshold 510203 excludes it and 510204 admits it subject to capacity. Do not rotate keys to change cohorts.

Schedule one background task per identity. Persist retry deadlines and success across restarts. Spread first checks over 0–60 minutes. If discovery reports a pause or excludes the key, check again after 75–125% of the interval. If `POST /register` returns 429, honor its `Retry-After` before rediscovering. Once eligible, wait 0–30 minutes and register with the original key. Reuse it after lost replies. On network failures and 503s use jittered exponential backoff starting at 5–10 minutes and capped at 12 hours. Respect `Retry-After` as a minimum and spread overdue retries. A 401 `not_registered` returns participating clients to discovery. Revocation stops enrollment.


## 2. Get a token: `POST /token`

The client proves it holds the private key by signing a short-lived JWT (RFC 7523 §2.2) and exchanging it for a proxy token (RFC 6749 §4.4, client credentials).

```http
POST /token HTTP/1.1
Host: proxy.example
Content-Type: application/x-www-form-urlencoded

grant_type=client_credentials
&client_assertion_type=urn%3Aietf%3Aparams%3Aoauth%3Aclient-assertion-type%3Ajwt-bearer
&client_assertion=<compact JWS>
```

The body must be `application/x-www-form-urlencoded` and at most 8 kB.

**The assertion:**

| Part | Value |
| --- | --- |
| header `alg` | `EdDSA` |
| header `jwk` | The registered **public** key: `{"kty":"OKP","crv":"Ed25519","x":"..."}` |
| `iss`, `sub` | Both the `client_id` (the key's RFC 7638 thumbprint) |
| `aud` | `AUTH_ISSUER` (`https://proxy.example`) or its token URL (`https://proxy.example/token`) |
| `iat` | Now, as integer epoch seconds. Not in the future and not more than 300 s ago, each with a 60 s clock tolerance. |
| `exp` | Integer, after `iat`, at most `iat + 300` |
| `jti` | A fresh random string for every assertion (at most 256 characters). A reused `jti` is refused. |

The whole `client_assertion` may be at most 4096 characters; an Ed25519 assertion is far shorter.

The assertion carries its own public key, so the proxy needs no lookup to check the signature. The registration lookup only confirms the key is registered and not revoked, and supplies its registration time for the [budget ramp](#budget).

Illustrative Python (PyJWT and `cryptography`). `client_id` is the RFC 7638 thumbprint: SHA-256 over the key's required members, in this exact order with no spaces, base64url-encoded without padding. It equals the `client_id` that `/register` returns.

```python
import time, uuid, jwt
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

key = Ed25519PrivateKey.generate()          # once; persist it
public_jwk = {"kty": "OKP", "crv": "Ed25519", "x": "<base64url of key.public_key() raw bytes>"}
client_id = base64url(sha256(
    f'{{"crv":"Ed25519","kty":"OKP","x":"{public_jwk["x"]}"}}'.encode()
).digest())   # base64url = urlsafe_b64encode(...).rstrip(b"=").decode()

now = int(time.time())
assertion = jwt.encode(
    {"iss": client_id, "sub": client_id, "aud": "https://proxy.example",
     "iat": now, "exp": now + 60, "jti": str(uuid.uuid4())},
    key, algorithm="EdDSA", headers={"jwk": public_jwk},
)
```

**Answer:**

```json
{ "access_token": "<JWT>", "token_type": "Bearer", "expires_in": 900 }
```

The token lives 15 minutes (`AUTH_TOKEN_TTL_SECONDS`). Treat it as opaque. Fetch a new one shortly before `expires_in` runs out; there is no refresh token. Both auth endpoints answer with `Cache-Control: no-store`.

**Per-address limit.** 120 token requests per hour from one address. One install needs about 4 an hour.

**Errors** use the OAuth shape `{"error": "...", "error_description": "..."}`. The two `invalid_client` refusals that need their own action also carry a `reason`:

```json
{
  "error": "invalid_client",
  "error_description": "The client is not registered; register it again",
  "reason": "not_registered"
}
```

| Status | `error` | `reason` | Meaning | What to do |
| --- | --- | --- | --- | --- |
| `400` | `invalid_request` | | Missing or wrong field, wrong content type, malformed body | Fix the request |
| `400` | `unsupported_grant_type` | | `grant_type` is not `client_credentials` | Fix the request |
| `400` | `invalid_grant` | | This assertion's `jti` was already used | Sign a new assertion |
| `400` | `invalid_client_metadata` | | (`/register`) the body or key is not acceptable | Fix the request |
| `413` | `invalid_request` | | The body is over 8 kB | Fix the request |
| `401` | `invalid_client` | | The assertion is not valid: bad signature, claims, clock or audience | Check the clock and the claims |
| `401` | `invalid_client` | `not_registered` | The proxy does not know the key | `POST /register`, then `/token` again |
| `401` | `invalid_client` | `revoked` | The key was revoked | Stop. Generating a new key starts again at the lowest budget. |
| `429` | `slow_down` | `rollout_paused` or `rollout_cohort` | Enrollment paused or key outside cohort | Wait at least `Retry-After` before rediscovery. The proxy draws a fresh uniform delay of 21,600–43,200 seconds (6–12 hours) per refusal. |
| `429` | `slow_down` | `rollout_capacity` | Shared bucket empty | Wait at least `Retry-After` before rediscovery. The proxy draws a fresh uniform delay of 21,600–43,200 seconds (6–12 hours) per refusal. |
| `429` | `slow_down` | | Address limit reached | Wait `Retry-After` seconds |
| `503` | `temporarily_unavailable` | | A store is down or busy | Wait `Retry-After` seconds (5 or 30) and retry with a **new** assertion |

The status, `error` and `reason` are the contract: act on them. `error_description` is text for people, for a log line; it may change, so never match on it. More `reason` values may be added later: treat a refusal with an unknown `reason` as its `error` alone.

## 3. Call a provider: `GET /v1/<provider>/...`

```
GET /v1/<provider>/<upstream path>?<upstream query>
Authorization: Bearer <access_token>
```

`<upstream path>` and the query are the provider's own, exactly as MA would send them to that provider, minus any credential. Example:

```
direct:   GET https://api.spotify.com/v1/albums/4aawyAB9vmqN3uQ7FjRGTy?market=US
          Authorization: Bearer <spotify token>
proxied:  GET https://proxy.example/v1/spotify/v1/albums/4aawyAB9vmqN3uQ7FjRGTy?market=US
          Authorization: Bearer <proxy token>
```

**Required header:** `Authorization: Bearer <proxy access token>`. The proxy removes it after checking it, and never forwards it.

**Forbidden.** The proxy supplies the upstream credential and refuses any the client sends, with `400`:

- any provider token in `Authorization`, including a user's Spotify, Tidal or Apple Music bearer;
- a known key header (`X-API-KEY`, `X-App-Id`, `X-User-Auth-Token`, ...) or key parameter, in any letter case;
- a key spelled into the path (TheAudioDB v1).

The parameter list is the same for **every** provider, anonymous ones included, and holds generic names as well as provider ones: `api_key`, `apikey`, `app_id`, `client`, `client_id`, `client_secret`, `key`, `secret`, `token`, `access_token`, `sk`, `sig`, `signature`, `auth`, `password`, `arl` and similar (the full list is `DENIED_QUERY_PARAMS` in `src/credentials/credential-names.ts`). A provider endpoint that takes such a name as an ordinary parameter cannot be called through the proxy with it.

When MA rewrites a direct URL to the proxy, it must drop the provider's key parameters and headers, not just change the host.

**Forwarded from the client:** `Accept` and `Accept-Language` (both bounded, and part of the cache key), and `Range` (anonymous providers only, never cached). No other client header is forwarded, conditional headers included. The proxy sets its own `User-Agent`.

**Localization.** An answer is cached under exactly what was asked: the path (Apple Music's storefront is in it), every query parameter (`market`, `countryCode`, `l`, `lang`) and the language of `Accept-Language` (its first tag's primary subtag: `de-AT` and `de` share an entry, and the provider is sent `de`). So always send the user's country and language explicitly. A request that leaves the country out is answered by the provider's own default, which is not the user's location (the provider sees the proxy, not MA), and that answer is shared by every client that leaves it out.

**HEAD** is supported. A `HEAD` answered from the cache carries the stored `Content-Length` and validators (the provider's `ETag` and `Last-Modified` when it sent them, otherwise a generated `ETag`). A `HEAD` miss is sent upstream as a `HEAD`; it relays the provider's own `ETag` and `Last-Modified` when present, but carries no `Content-Length` and no generated `ETag`, since the proxy never saw the body.

## 4. Look an item up: `GET /v1/aggregate/{kind}`

The proxy runs Music Assistant's own MusicBrainz lookup order for one item against the OHF mirror, through its cache, and returns the **mirror's answers unchanged, each under the exact request MA would have made**. MA serves those answers in place of its mirror requests, so its resolution runs unchanged; anything the answer lacks, MA asks the mirror for itself. v1 asks no streaming service. The contract both sides build from is note 14 of the integration work; this section states it.

### Request

```
GET /v1/aggregate/{kind}?{query}
Authorization: Bearer <proxy access token>
Accept: application/json
```

- `kind` is `artist`, `album` or `track`. Any other value gets the shared `404`.
- The proxy token is checked as on `/v1/<provider>/...`. No other header is read.
- Query values are percent-encoded as usual. A repeated parameter is repeated (`url=a&url=b`), and **the order of repeated values is the lookup order**.

| Name | Kinds | Count | Value | Validation and normalization |
| --- | --- | --- | --- | --- |
| `mbid` | all | 0–1 | The item's own MusicBrainz id: artist, release or recording | UUID in any letter case, used verbatim |
| `rgid` | album | 0–1 | The album's release group id | UUID in any letter case, used verbatim |
| `url` | all | 0–3 | Public URL of the item on a streaming service | `http`/`https`, at most 512 characters, no userinfo and no credential parameter (`access_token`, `api_key`, ...) in its query or fragment, used **verbatim** as the mirror's `resource` |
| `barcode` | album | 0–3 | Barcode as MA stores it (normally GTIN-14) | 8–15 digits, used verbatim |
| `isrc` | track | 0–3 | ISRC | Uppercased, then `^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$` |
| `services` | all | 0–1 | Comma-separated `domain[:market]` | At most 10 entries. Domain `^[a-z_]{2,32}$`, market `^[A-Za-z]{2}$` (accepted and ignored in v1). A domain the proxy does not classify gets no entry |
| `priority` | all | 0–1 | `low` | Marks background work for the fleet cap |
| `refresh` | all | 0–1 | `1` | A user's forced refresh |
| `listing` | album | 0–1 | `0` | Leaves the release group listing out of the plan. It is an option, not evidence |

- At least one of `mbid`, `rgid`, `url`, `barcode`, `isrc` must be present.
- The proxy answers `400` to an unknown parameter, a parameter its kind does not take, too many values, an empty or invalid value, or no evidence. The body names the parameter, never its value.
- A duplicate value is dropped after its first use.
- For an **artist**, a given `mbid` wins outright: `url` is then not looked up.
- MA sends each value exactly as its own resolution would use it. That is what makes the request keys below match.

**`refresh=1`.** Every piece of the plan is fetched from the mirror again, even a fresh one; the cached entry stays the fallback if the fetch fails. The fetches are charged as misses and the caps still apply. At most once per item per hour per client: the item is the kind and its normalized evidence (ids in lower case). A refresh within the hour, while the proxy's state store does not answer in time, or while the client's budget refuses misses, is answered as a normal request. That is not an error. A refresh that sends nothing to the mirror (the mirror is resting, a cap or the budget refuses it, or the deadline passes first) does not use up the hour. MA sends it on a forced refresh (`BYPASS_CACHE`).

### Answer

`200`, `Content-Type: application/json`, `Cache-Control: no-store`.

```json
{
  "version": 1,
  "kind": "album",
  "complete": true,
  "retry_after": null,
  "musicbrainz": {
    "id": "7a3c5e7f-9b1d-4f3a-8c5e-7f9b1d3f5a04",
    "via": "mbid",
    "responses": {
      "release/7a3c…?inc=artist-credits+aliases+labels+release-groups+recordings+isrcs+url-rels+genres":
        {"status": 200, "body": {"id": "7a3c…", "title": "Synthetic Songs", "…": "the mirror's JSON"}},
      "release?inc=url-rels+media+release-groups&limit=100&release-group=1e5b…":
        {"status": 200, "body": {"release-count": 3, "releases": ["…"]}}
    }
  },
  "services": {
    "spotify": {"status": "linked", "id": "6i6folBtxKV28WX3msQ4FE",
                "url": "https://open.spotify.com/album/6i6folBtxKV28WX3msQ4FE",
                "via": "release_group", "release": "2c4e6a8b-0d2f-4a6c-9e0a-2c4e6a8b0d05"},
    "tidal": {"status": "not_linked"}
  }
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | int | Always `1`. Fields may be added within version 1; both sides ignore fields they do not know |
| `kind` | string | The path's kind |
| `complete` | bool | `true` when every piece the plan needed was answered; `false` when one was deferred |
| `retry_after` | int \| null | Seconds this client's budget asked to wait, when it refused a piece; else `null` |
| `musicbrainz.id` | string \| null | The entity the evidence points at (artist, release or recording id, lowercase); `null` when none |
| `musicbrainz.via` | string \| null | `mbid`, `url`, `barcode` or `isrc`; `null` exactly when `id` is `null`. With `barcode` or `isrc`, the entity still needs MA's own checks: it is the first candidate in MA's own order |
| `musicbrainz.responses` | object | Request key → `{"status": 200 \| 400 \| 404, "body": object \| null}`. `body` is the mirror's JSON exactly when `status` is `200`, else `null` |
| `services` | object | Domain → link summary, one entry per classified domain named in `services` |

- **Evidence that finds nothing** is `complete: true` with `musicbrainz.id: null`. MA's steps that need library data still run: the release group with the library's track count, and the name searches.
- `responses` holds **only** pieces the plan requested and the mirror answered (fresh, from the cache or stale). A deferred piece is absent, and so are a `429`, a `5xx` and a timeout.
- `body` is the mirror's JSON value, not re-shaped: the same keys and values.
- `complete` is `false` when anything was deferred. `musicbrainz.id` is then `null` when the deferral cut off the step that would have named the entity.

**Request keys.** A response is keyed by the request MA's `MusicBrainzAPIClient._request` would send, in one canonical text form: `path + "?" + "&".join(f"{name}={value}" for name, value in sorted(params))`. `path` is the endpoint before any `?`, without `/ws/2/`. `params` are the endpoint's inline query pairs (split on `&`, then on the first `=`) plus the keyword parameters, **without `fmt`**; values are verbatim (no percent-encoding or decoding, `+` stays `+`), sorted by name, then value. A key that does not match costs MA one direct mirror request, never a wrong answer.

| Piece | Key |
| --- | --- |
| Artist | `artist/{id}?inc=aliases+tags+genres+url-rels` |
| Release | `release/{id}?inc=artist-credits+aliases+labels+release-groups+recordings+isrcs+url-rels+genres` |
| Recording | `recording/{id}?inc=artists+releases+isrcs+url-rels+genres` |
| URL lookup | `url?inc={artist\|release\|recording}-rels&resource={url}` |
| Barcode search | `release?limit=100&query={forms}` |
| ISRC lookup | `isrc/{isrc}?inc=isrcs+artist-credits+url-rels` |
| Release group listing | `release?inc=url-rels+media+release-groups&limit=100&release-group={rgid}` |

Barcode forms: for a barcode `B` as sent, with `P` = `B` without leading zeros, the set {`B`} ∪ {`P` zero-padded to `L` digits, for `L` in 8, 12, 13, 14, 15 with `len(P) ≤ L`}, sorted as text and joined as `barcode:{v} OR barcode:{v}…`. `00602547924094` → `barcode:000602547924094 OR barcode:00602547924094 OR barcode:0602547924094 OR barcode:602547924094`.

**The plan.** Steps run in order, and a step that finds nothing falls through to the next. "Exactly one" means the current relations (`ended` is not `true`) of a URL lookup name exactly one entity of the kind. The entity's id is taken from the body, because the mirror answers a merged id with the entity it was merged into.

- **Artist:** `mbid`: the artist, done whatever it answers. Otherwise each `url` in order: the URL lookup; on the first with exactly one artist, the artist. Done.
- **Album:** `mbid`: the release, `200` makes it the entity. Otherwise each `url`: the URL lookup; on the first with exactly one release, the release. Otherwise each `barcode`: the search; the first answer with releases, none beyond the page (`count` ≤ releases listed), supplies the candidates, ranked official first, then a `Digital Media` medium, then country `XW` or `XE`, then the earliest `date` (missing sorts as `9999`), ties in the mirror's order; the release of the first two is fetched, and the first that answers `200` is the entity. A truncated or empty answer moves to the next barcode. Finally, unless `listing=0`, **one page of 100 of the entity's release group** (its `release-group.id`, else `rgid`), never a second page: a group with more than 100 releases shows `release-count` > 100, and MA's edition rule abstains.
- **Track:** `mbid`: the recording. Otherwise each `url`: the URL lookup; on the first with exactly one recording, the recording. Otherwise each `isrc`: the lookup; on the first that names any recording, the details of its first two, in the mirror's order; the first that answers `200` is the entity. A later ISRC, or a recording beyond the first two, is MA's own request.

At most 4 mirror requests for an artist, 11 for an album and 10 for a track (an `mbid` the mirror does not know falls through to the next step). Nothing outside the plan is requested: no search by name, no browse but the one group page, no artist discography.

**`services`.** For each named domain the proxy classifies (`spotify`, `tidal`, `deezer`, `apple_music`, `qobuz`, `ytmusic`):

| Status | When | Fields |
| --- | --- | --- |
| `evidence` | MA sent a `url` of this service for this kind | `id` from that URL |
| `linked` | The entity's current links name exactly one item of this service. For albums, failing that, the release group's single official digital edition does | `id`, `url` (the link as MusicBrainz stores it), `via`: `artist`, `release`, `recording` or `release_group`; with `release_group` also `release` (the edition's id) |
| `ambiguous` | The links name more than one item of this service | `ids`, sorted |
| `not_linked` | The plan is complete and nothing links this service | — |
| `deferred` | The plan is incomplete and nothing fetched links this service | — |

The edition step reads the release group listing only when it lists every release (`release-count` no larger than the releases listed); its editions are the releases with `status` `Official` and a `Digital Media` medium. The proxy does not know the library's track count, which MA's edition rule also checks, so `release_group` links are a summary and MA's own rule decides. With `listing=0` the edition step does not run, so a service that only the edition links is `not_linked`. Without an entity nothing is linked, also when a listing came by `rgid`: every service is `not_linked` when the plan is complete, but for one whose `url` was sent, which is `evidence`. An incomplete plan reports `deferred` wherever a complete one would report `not_linked`. URLs are classified by host and path as MA's `helpers/uri.py` reads them, ids checked as `valid_id` checks them.

### Caps, deadline and cost

- Each piece goes through the proxy's normal path as a request of the caller: the same cache entry, single flight and stale-if-error as any request. A hit, a joined fetch and a stale answer cost nothing; a miss costs 1 point times the [ramp](#budget), charged to the client that leads it. The aggregate itself costs nothing.
- **Per aggregate:** at most 12 points of miss cost before the ramp (`AGGREGATE_MAX_POINTS`). Every v1 plan fits. Past the cap, the rest of the plan is answered from the cache only.
- **Budget refused:** that piece is the stale copy, or deferred. `retry_after` becomes the largest `Retry-After` of the refusals, and the rest of the plan is answered from the cache only. There is no `429` for the budget on this route.
- **Fleet cap:** the deployment sends the mirror at most 100 misses a minute, 70 of them for `priority=low` (both configurable). A refused piece is the stale copy, or deferred; `retry_after` stays `null`.
- **The mirror's `429`, `401`, `403`, `5xx`, a `200` that is not a JSON object, or a failed fetch** (a timeout or a network error): the proxy rests the mirror on every worker and sends it nothing meanwhile; that piece and the pieces asked during the rest are their stale copy, or deferred. A rest lasts the mirror's `Retry-After`, or 10 seconds, doubling up to 5 minutes while the failures continue. A URL lookup carries the caller's own text, so only its `429` rests the mirror; its other failures start no rest, and that piece is the stale copy, or deferred like any other.
- **Size:** one aggregate holds at most 10 MiB of mirror answers; a piece that would pass it is deferred. Only the mirror's few largest answers do (a 3,000-track box set is 24 MiB). The aggregates in progress on one worker hold at most 100 MiB together, and a piece that would pass that is deferred too.
- **Deadline:** 5 seconds from arrival (`AGGREGATE_DEADLINE_MS`). At the deadline the proxy answers with what it has; pieces still in flight are deferred but finish and are stored, so the next caller gets a hit.
- After the first deferral the rest of the plan is answered from the cache only: every hit is still used, every miss is deferred.

### Errors

| Status | When | Body | What MA does |
| --- | --- | --- | --- |
| `200` | An answer, also an incomplete one or one that finds nothing | As above | Use it |
| `400` | The query was refused | Names the parameter | Today's code for that item: usually one item holds a value the proxy does not take. Ten in a row, without a `200` between them, are a bug on one side: aggregates then stop until a restart, with one warning |
| `400` naming `authorization`, or `401` | The token | As on `/v1/**` | New token, one more try. Refused again: today's code, and it counts towards the proxy's breaker |
| `404` shared `Unknown provider` | This deployment does not serve aggregates, or `kind` is unknown | The shared refusal | Today's code. Aggregates stop for an hour |
| `429` | Not sent by the aggregate: budget refusals are per piece (`retry_after`). Only an edge limiter in front sends it | — | Today's code. Wait `Retry-After` as for a budget refusal |
| `5xx`, no connection, timeout | The proxy, or what stands in front of it, fails | — | Today's code. It counts towards the proxy's breaker |

MA always has today's code to fall back on; no status leaves an item unresolved.

## Status codes

On `/v1/<provider>/...` (the aggregate's answers are [listed with it](#errors)):

| Status | When | Body | What MA should do |
| --- | --- | --- | --- |
| `2xx`, `3xx` from upstream | The provider's answer, relayed (stored or not) | The provider's bytes | Handle as if direct |
| `4xx`/`5xx` from upstream | The provider's error status, relayed | The provider's bytes for an anonymous provider; `{"error":"Upstream request failed"}` for a credentialed one, so the shared key's state cannot be read through it | Handle as if direct |
| `400` | A provider credential, or a bearer that is not this proxy's token (a user's token, a malformed header) | Names the offending header, parameter or path position; never the value | Fix the client. Do not retry. |
| `400` `Malformed request URL` | The raw URL does not begin with `/v1/<provider>/` exactly as written (for example a percent-encoded provider key) | | Fix the client |
| `401` + `WWW-Authenticate: Bearer` | No `Authorization` header | | Get a token |
| `401` + `WWW-Authenticate: Bearer error="invalid_token"` | The proxy token is expired, badly signed or unknown | | `POST /token` once and retry. If `/token` answers `invalid_client` with `reason: not_registered`, `POST /register` first. |
| `404` `{"statusCode":404,"message":"Unknown provider",...}` | Unknown provider, provider not configured on this deployment, path not on the provider's allowlist, or `Range` to a credentialed provider | Always the same bytes | Treat as "not available through the proxy". Call the provider directly if MA can. |
| `429` + `Retry-After` | This client's [budget](#budget) is exhausted | `{"statusCode":429,"error":"Too Many Requests","message":"Request budget exhausted"}` | Wait `Retry-After` seconds. Hits are still served while waiting, and a cached stale copy is returned instead of a `429` when there is one. |
| `429` + `Retry-After: 1`, no `X-Cache` | Too many requests at once from this client's address (an IPv4 address or an IPv6 /64): more than 100 a second after a burst of 400, or more than 64 in flight; or 16 times either from one IPv6 /48. Answered by the edge before the proxy sees the request, so hits are refused too and nothing is charged. The figures are the reference deployment's | `{"statusCode":429,"error":"Too Many Requests","message":"Too many requests from this address"}` | Wait `Retry-After` seconds, then send fewer requests at once |
| `429` from upstream | The provider rate-limited the proxy and no stale copy was held, or the provider is still cooling down after such a `429` (then the proxy answers without asking it, and does not charge) | As other upstream errors; `{"error":"Upstream request failed"}` during a cool-down. For a credentialed provider `Retry-After` is the proxy's cool-down: the upstream's wait rounded up to 5, 15, 30, 60, 120 or 300 seconds, or 10 seconds when it named none. A cool-down answer carries the time left | Back off; wait `Retry-After` seconds when it is there |
| `429` + `Retry-After` on Last.fm | The proxy's own Last.fm rate (4 a second per egress address) stayed taken for 2 s, or the proxy cannot count it right now, and no stale copy was held. Not charged | `{"error":"Upstream request failed"}` | Wait `Retry-After` seconds |
| `502` | Timeout, network error, oversized answer, or the proxy's own credential for that provider failed (upstream `401`/`403`, no valid minted token) | Always the same bytes: `{"error":"Upstream request failed"}` | Retry later. Not the client's fault. |
| `503` + `Retry-After: 1` | Rare: every fetch this request waited on was started by a client whose budget was refused | `{"error":"Not served; retry"}` | Retry after `Retry-After` |

A request served from the cache never fails because the provider is down: see `STALE` below.

## Cache headers

### Optional Spotify catalog behavior

For Spotify artist, album and track GETs, a worker may combine compatible requests to the provider. An enabled collection request with a single `ids` parameter uses the same item entries as individual requests. If the worker lacks capacity for all distinct IDs, it uses the whole collection cache instead. Batchable IDs are 22 base-62 characters that decode to an unsigned 128-bit value. The limits are 50 artists, 20 albums or 50 tracks. Albums and tracks accept one optional two-letter market. Other shapes retain ordinary proxy behavior. The array preserves order, duplicates and nulls. A missing bulk slot yields a generic 404 for a single caller and is never negative-cached. A failed batch does not turn into missing items.

One incoming collection pays at most one ordinary catalog charge (two base points before the ramp) even when several of its IDs miss. Hits, pending reads and joins are free. Independent single requests pay separately when they lead distinct misses.

A response delivered before the cache write is confirmed, including one reused from a worker's pending writes, carries `X-Cache: MISS` and `Cache-Control: no-store`. A subsequent confirmed hit has the usual freshness headers. For composed results STALE takes precedence over MISS, then HIT. Any stale or unconfirmed component makes the response no-store. Otherwise the shortest remaining item lifetime bounds reuse. A provider 429 takes precedence over other item errors, followed by the first failed item in request order. The proxy never substitutes partial success for a failed lookup.

### Response headers

| Header | Value |
| --- | --- |
| `X-Cache` | `HIT`: from the cache. `MISS`: fetched now, or a `429` answered without a fetch while the provider cools down (also for a `Range` request). `STALE`: past its freshness, served because the provider failed, rate-limited, or this client's budget is exhausted; served at most the row's stale window past the end of its freshness (7 days by default, 1 hour for search and playlist rows), so its `Age` can reach the TTL plus that window. `BYPASS`: a `Range` request, never cached. |
| `Cache-Control` | Stored answers: `private, max-age=<seconds the entry is fresh in total>`. Everything else: `no-store`. Never the provider's own header. |
| `Age` | On `HIT` and `STALE`: seconds since the entry was stored. On a `STALE` answer it is larger than `max-age`. Also on a Spotify or Apple Music playlist page `MISS` whose freshness is vouched for by an older cached snapshot. |
| `Vary` | `Accept, Accept-Language` on stored answers |

A client cache may reuse a stored answer while `Age` is below `max-age`. Freshness per provider is listed in the [README](../README.md#provider-allowlist-v1) and in "TTL Policy" in [DESIGN.md](DESIGN.md). Not-found answers (`404`/`410`) are cached too, for between a minute and a week depending on the endpoint (an hour for most catalog lookups, 10 minutes for searches). So are the `200` answers fanart.tv (`{}`) and TheAudioDB (`{"Message":"No data found"}`) give when they have nothing: a day on fanart.tv and a week for a TheAudioDB lookup. A Last.fm error in a `200` that says the data is missing (`{"error":6,…}`) is cached the same way, 24 hours (6 for a list). Its other errors in a `200` are not stored: the rate limit (error `29`) is answered as a `429`, any other error as a `502` or `503` with the generic body. Other errors are not stored.

Spotify playlist pages (`/v1/playlists/{id}/tracks` or `/items`) are cached for a day per playlist `snapshot_id`. The proxy checks the snapshot every 30 minutes, so a changed playlist shows up within 30 minutes, and a page whose snapshot has not changed is served from the cache. These answers carry `max-age=1800`.

Apple Music playlist pages (`/v1/catalog/{storefront}/playlists/{id}/tracks`) are cached for a day per playlist `lastModifiedDate`. The proxy reads that date from the playlist itself, the same request (path, `l`, and the page's `Accept` and `Accept-Language`) Music Assistant makes for its own check, so both share one cache entry. It checks the date every hour, so a changed playlist shows up within the hour, and once the proxy has seen a new date it no longer answers a page fetched before it. These answers carry `max-age=3600`. A playlist without `lastModifiedDate` keeps its pages for an hour.

## Budget

Each client has a budget of points. What is charged is **leading a provider fetch**, not the answer the client gets back: the request that starts a fetch pays before it is sent, whatever then happens to it.

| Request | Cost |
| --- | --- |
| Answered from a fresh entry (`HIT`) with no fetch | 0 |
| Joined another request's in-flight fetch | 0 |
| `STALE` served without a fetch: this client's budget is exhausted, or the provider is cooling down after a `429` | 0 |
| No fetch could be made: the proxy holds no token for the provider right now (answered `502`, or `STALE`) | 0 |
| No fetch was made: the provider is cooling down after a `429` and no stale copy is held (answered `429`) | 0 |
| Led a fetch: `MISS`, `BYPASS`, and also a `STALE` served because that fetch failed | The provider's miss cost (see [Providers and paths](#providers-and-paths)) × the ramp multiplier |

Two less obvious cases are charged too: a Spotify or Apple Music playlist page whose snapshot lookup this request led (the lookup is the fetch; the page itself may then be a `HIT`), and, rarely, a request whose entry another worker stored while it was being charged (answered `HIT`, not refunded).

- **Sustained:** 60 points per 60 seconds.
- **Burst:** a further 300 points per 600 seconds, used once the sustained window is spent. Spending it all blocks the client for 600 seconds.
- **Ramp:** a key pays 4× for its first 24 hours after registration, 2× until 72 hours, then 1×. At a miss cost of 2, a new install leads at most 7 misses a minute in the sustained window and an established one 30. Keys registered before the end of the rollout window (`BUDGET_RAMP_EXEMPT_UNTIL`, 2027-02-01 unless the deployment sets another date) pay 1× from the start.
- The answer when the budget runs out is the `429` above, with the proxy's own `Retry-After`.

Keep the key. A new key starts the ramp again.

All numbers are configurable per deployment (`BUDGET_*`); the values above are the defaults.

## Providers and paths

The provider key is the first path segment after `/v1/`. Only the listed paths are served; anything else is the shared `404`.

| Provider key | Upstream | Served paths | Miss cost |
| --- | --- | --- | --- |
| `theaudiodb` | https://www.theaudiodb.com | `/api/v2/` only (v1 puts the key in the path) | 3 |
| `fanarttv` | https://webservice.fanart.tv | `/v3/` | 1 |
| `lrclib` | https://lrclib.net | all | 1 |
| `tunein` | https://opml.radiotime.com | `/Search.ashx`, `/Describe.ashx` (not the streams `/Tune.ashx` or the browse menus `/Browse.ashx`) | 1 |
| `radioparadise` | https://api.radioparadise.com | all | 1 |
| `itunes` | https://itunes.apple.com | all | 1 |
| `archive` | https://archive.org | `/advancedsearch.php`, `/metadata/` (no files: `/download/` and `/serve/` are audio) | 1 |
| `phishin` | https://phish.in | `/api/v2/` (no recordings) | 1 |
| `radiobrowser` | https://all.api.radio-browser.info | `/json/countrycodes`, `/json/languages`, `/json/stations`, `/json/stats`, `/json/tags` (not the click counter `/json/url/`) | 1 |
| `applemusic` | https://api.music.apple.com | `/v1/catalog/` | 2 |
| `lastfm` | https://ws.audioscrobbler.com | `/2.0/` | 5 |
| `acoustid` | https://api.acoustid.org | `/v2/lookup` | 5 |
| `qobuz` | https://www.qobuz.com | `/api.json/0.2/` minus login, logout, `track/getFileUrl` and the favorite/playlist mutations. **Not usable today:** Qobuz requires a user token. | 1 |
| `spotify` | https://api.spotify.com | `/v1/albums`, `/v1/artists`, `/v1/tracks`, `/v1/search`, `/v1/playlists/{id}` and its `/tracks`, `/items`, `/images` | 2 |
| `tidal` | https://openapi.tidal.com | `/v2/albums`, `/v2/artists`, `/v2/tracks`, `/v2/searchResults`, `/v2/searchSuggestions`; `/v2/playlists` unless the deployment switches it off | 2 |
| `wikipedia` | https://{lang}.wikipedia.org | `/{lang}/w/api.php` for the languages of Music Assistant's metadata locales (Norwegian Bokmål as `no`), only with `action=query&prop=extracts&exintro=true&explaintext=true&redirects=1&titles=<one title>&format=json` | 1 |
| `wikidata` | https://www.wikidata.org | `/w/api.php`, only with `action=wbgetentities&ids=<one Q-id>&props=sitelinks&sitefilter=<one or two xxwiki>&format=json` | 1 |

A prefix without a trailing slash matches at a path-segment boundary: `/v1/albums` serves `/v1/albums` and `/v1/albums/...`, not `/v1/albumsX`.

For `wikipedia` and `wikidata` the query must be exactly the one listed, in any order: each parameter once, no other parameter. Anything else is the shared `404`, and so is a `Range` request.

A deployment that has no credential for a provider answers that provider with the shared `404`, the same as an unknown key.

## What MA keeps calling directly

The proxy holds only app-level credentials. Anything that needs a user, or that is not cacheable metadata, goes straight to the provider with the user's own credentials, exactly as today:

- **User libraries and accounts:** Spotify `/v1/me/**` and `/v1/users/**`, Apple Music `/v1/me/**`, Tidal user collections, Qobuz `user/*` and `favorite/*`.
- **Private or user-owned playlists.** A private Spotify playlist answers `404` to the proxy's app token (cached for an hour), so fall back to a direct call with the user's token.
- **Playback and streams:** Spotify player endpoints, stream URLs, Qobuz `track/getFileUrl`, any audio download.
- **Writes of any kind:** follow, favourite, playlist edits, scrobbling.
- **Anything needing a user token or signature,** and any provider or path not in the table above. MusicBrainz is reached only through the [aggregate](#4-look-an-item-up-get-v1aggregatekind): `/v1/musicbrainz/...` answers the shared `404`, and every other MusicBrainz request (name searches, discography, the release group open) stays a direct call to the OHF mirror.

Never send the user's token to the proxy as a fallback. It answers `400`, and the token would have crossed a service that has no use for it.

## Client checklist

1. Generate one Ed25519 key per install and persist it with MA's secrets. Compute `client_id` from it.
2. `POST /register` once. On `401 invalid_client` with `reason: not_registered` from `/token`, register again; on `reason: revoked`, stop using the proxy.
3. Get a token before it is needed; renew it shortly before `expires_in`. On a `/v1` `401 invalid_token`, renew once and retry once.
4. Rewrite provider URLs to `/v1/<provider>/<path>` and **strip every provider credential** (header, query, path) on the rewrite.
5. Send `Authorization: Bearer <proxy token>` and nothing else credential-like.
6. Respect `Retry-After` on `429` and `503`. Do not retry `400`.
7. On the shared `404`, fall back to a direct call if MA can make one; otherwise treat it as "not available".
8. Keep calling the provider directly for anything in [What MA keeps calling directly](#what-ma-keeps-calling-directly).
