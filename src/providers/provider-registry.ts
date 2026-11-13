import { ProviderDefinition, ProviderKey, RegisteredProvider } from './provider.types.js'

const MINUTE = 60
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * Last.fm methods whose answers are time-varying lists (planner's choice for the
 * "recommendations" row): charts, tag and geo top lists, and per-user data.
 */
const LASTFM_LIST_METHOD = /^(?:chart\.|geo\.|tag\.gettop|user\.)/i

/**
 * Static registry of supported upstream providers.
 *
 * Base URLs, default TTL floors (seconds), error TTLs, the secrets injected
 * server-side and the path constraints each provider will serve are defined
 * here. Secret values live in the secret registry, never in this file.
 *
 * Typed as `RegisteredProvider` rather than `ProviderDefinition` so that a
 * credentialed provider without a path allowlist does not compile.
 */
export const PROVIDERS: Record<ProviderKey, RegisteredProvider> = {
  theaudiodb: {
    key: 'theaudiodb',
    // Pinned to the 'www.' host on purpose: the apex 301s to www., and a
    // cross-origin redirect only strips Authorization and Cookie, so the
    // injected X-API-KEY would be re-sent to the redirect target. Pinning
    // avoids both the extra hop and the re-send.
    baseUrl: 'https://www.theaudiodb.com',
    policies: [
      // Name search changes as the catalogue grows; lookups by MBID do not.
      {
        id: 'theaudiodb.search',
        match: { pathPrefix: '/api/v2/json/search/' },
        ttlSec: 24 * HOUR,
        mode: 'floor',
        negativeTtlSec: 24 * HOUR,
        missCost: 3,
        staleWindowSec: HOUR,
      },
      {
        id: 'theaudiodb.default',
        ttlSec: 30 * DAY,
        mode: 'floor',
        negativeTtlSec: 7 * DAY,
        missCost: 3,
      },
    ],
    errorTtlSec: 60,
    credentials: [{ kind: 'header', name: 'X-API-KEY', secret: 'theaudiodb_api_key' }],
    // v2 only: it is the surface the injected header is for. v1 spells the key
    // in the path, so no caller can use it through the proxy (see
    // credentialPathPrefixes), and allowing all of `/api/v1/` admitted shapes
    // like `/api/v1/xml/<key>/...` that the credential-segment check does not
    // cover: the caller's key was forwarded, hashed into the shared cache key and
    // stored in the audit fields. Everything else on www.theaudiodb.com is the
    // web site, which our key has no business being attached to.
    allowedPathPrefixes: ['/api/v2/'],
    // v1's shape is `/api/v1/json/<key>/<endpoint>`, so the segment after this
    // prefix is the caller's API key. The proxy supplies this provider's
    // credential itself (as the X-API-KEY header) and has no path injection, so
    // a caller filling that position is always presenting a key of its own.
    credentialPathPrefixes: ['/api/v1/json/'],
  },
  fanarttv: {
    key: 'fanarttv',
    baseUrl: 'https://webservice.fanart.tv',
    policies: [
      {
        id: 'fanarttv.default',
        ttlSec: 30 * DAY,
        mode: 'floor',
        negativeTtlSec: 24 * HOUR,
        missCost: 1,
      },
    ],
    errorTtlSec: 60,
    credentials: [{ kind: 'query', name: 'api_key', secret: 'fanarttv_api_key' }],
    // v3 is the whole of the fanart.tv webservice API.
    allowedPathPrefixes: ['/v3/'],
  },
  lrclib: {
    key: 'lrclib',
    baseUrl: 'https://lrclib.net',
    policies: [{ id: 'lrclib.default', ttlSec: 1209600, mode: 'floor', missCost: 1 }],
    errorTtlSec: 60,
  },
  tunein: {
    key: 'tunein',
    baseUrl: 'https://opml.radiotime.com',
    policies: [{ id: 'tunein.default', ttlSec: HOUR, mode: 'floor', missCost: 1 }],
    errorTtlSec: 60,
  },
  radioparadise: {
    key: 'radioparadise',
    baseUrl: 'https://api.radioparadise.com',
    policies: [{ id: 'radioparadise.default', ttlSec: 7 * DAY, mode: 'fixed', missCost: 1 }],
    errorTtlSec: 60,
  },
  itunes: {
    key: 'itunes',
    baseUrl: 'https://itunes.apple.com',
    policies: [{ id: 'itunes.default', ttlSec: 30 * DAY, mode: 'floor', missCost: 1 }],
    errorTtlSec: 60,
  },
  archive: {
    key: 'archive',
    baseUrl: 'https://archive.org',
    policies: [{ id: 'archive.default', ttlSec: 7 * DAY, mode: 'fixed', missCost: 1 }],
    errorTtlSec: 60,
  },
  phishin: {
    key: 'phishin',
    baseUrl: 'https://phish.in',
    policies: [{ id: 'phishin.default', ttlSec: 7 * DAY, mode: 'fixed', missCost: 1 }],
    errorTtlSec: 60,
  },
  radiobrowser: {
    key: 'radiobrowser',
    // 'all.' is the round-robin API entry host; plain api.radio-browser.info 404s.
    baseUrl: 'https://all.api.radio-browser.info',
    policies: [{ id: 'radiobrowser.default', ttlSec: DAY, mode: 'floor', missCost: 1 }],
    errorTtlSec: 60,
  },
  applemusic: {
    key: 'applemusic',
    baseUrl: 'https://api.music.apple.com',
    policies: [
      // Apple sends private/no-store on catalog responses that are the same for
      // every caller (one app-level token), so the rows are fixed.
      {
        id: 'applemusic.isrc-upc',
        // Only on the collection endpoints the filters apply to, so a filter
        // added to any other catalog path cannot buy it the week-long TTL.
        match: {
          pathPattern: /^\/v1\/catalog\/[^/]+\/(?:songs|albums|music-videos)\/?$/i,
          query: (q) => q.has('filter[isrc]') || q.has('filter[upc]'),
        },
        ttlSec: 7 * DAY,
        mode: 'fixed',
        negativeTtlSec: 10 * MINUTE,
        missCost: 2,
      },
      {
        id: 'applemusic.search',
        match: { pathPattern: /^\/v1\/catalog\/[^/]+\/search(?:\/|$)/i },
        ttlSec: 6 * HOUR,
        mode: 'fixed',
        negativeTtlSec: 10 * MINUTE,
        missCost: 2,
        staleWindowSec: HOUR,
      },
      {
        id: 'applemusic.default',
        ttlSec: 24 * HOUR,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
      },
    ],
    errorTtlSec: 60,
    credentials: [{ kind: 'bearer', secret: 'apple_music_token' }],
    // Catalog only. Everything under /v1/me/ additionally needs a per-user
    // Music-User-Token this proxy does not hold, and the library endpoints
    // there are writes.
    allowedPathPrefixes: ['/v1/catalog/'],
  },
  lastfm: {
    key: 'lastfm',
    baseUrl: 'https://ws.audioscrobbler.com',
    policies: [
      // Time-varying lists (charts, tag and geo top lists, per-user data) are
      // kept a day; artist/album/track info and similar-items a week.
      {
        id: 'lastfm.lists',
        // The last `method` wins, as it does for Last.fm itself.
        match: {
          query: (q) => LASTFM_LIST_METHOD.test(q.getAll('method').slice(-1)[0] ?? ''),
        },
        ttlSec: 24 * HOUR,
        mode: 'floor',
        negativeTtlSec: 6 * HOUR,
        missCost: 5,
      },
      {
        id: 'lastfm.default',
        ttlSec: 7 * DAY,
        mode: 'floor',
        negativeTtlSec: 24 * HOUR,
        missCost: 5,
      },
    ],
    errorTtlSec: 60,
    credentials: [{ kind: 'query', name: 'api_key', secret: 'lastfm_api_key' }],
    allowedPathPrefixes: ['/2.0/'],
  },
  acoustid: {
    key: 'acoustid',
    baseUrl: 'https://api.acoustid.org',
    policies: [
      {
        id: 'acoustid.default',
        ttlSec: 90 * DAY,
        mode: 'floor',
        negativeTtlSec: 7 * DAY,
        missCost: 5,
      },
    ],
    errorTtlSec: 60,
    // AcoustID names the API key parameter 'client', not 'api_key'.
    credentials: [{ kind: 'query', name: 'client', secret: 'acoustid_api_key' }],
    allowedPathPrefixes: ['/v2/lookup'],
  },
  qobuz: {
    key: 'qobuz',
    baseUrl: 'https://www.qobuz.com',
    policies: [{ id: 'qobuz.default', ttlSec: 30 * DAY, mode: 'floor', missCost: 1 }],
    errorTtlSec: 60,
    credentials: [{ kind: 'header', name: 'X-App-Id', secret: 'qobuz_app_id' }],
    allowedPathPrefixes: ['/api.json/0.2/'],
    // Qobuz delivers mutations over GET, so no method filter can stop them.
    // user/login carries a plaintext password in the query string, which must
    // never reach our logs or cache keys, and track/getFileUrl needs the
    // app_secret signature plus a per-user token and is never cacheable.
    // Every mutation Music Assistant's own Qobuz client issues over GET is listed
    // by name: playlist/deleteTracks used to be refused only because it happens
    // to start with playlist/delete, and playlist/addTracks was not refused at
    // all.
    deniedPathPrefixes: [
      '/api.json/0.2/user/login',
      '/api.json/0.2/user/logout',
      '/api.json/0.2/favorite/create',
      '/api.json/0.2/favorite/delete',
      '/api.json/0.2/favorite/toggle',
      '/api.json/0.2/playlist/create',
      '/api.json/0.2/playlist/delete',
      '/api.json/0.2/playlist/deleteTracks',
      '/api.json/0.2/playlist/addTracks',
      '/api.json/0.2/playlist/update',
      '/api.json/0.2/playlist/subscribe',
      '/api.json/0.2/playlist/unsubscribe',
      '/api.json/0.2/track/getFileUrl',
    ],
  },
}

export const PROVIDER_KEYS: ProviderKey[] = Object.keys(PROVIDERS) as ProviderKey[]

/**
 * Type guard for known provider keys.
 * @param value - The candidate key to check.
 * @returns True if the value is a registered provider key.
 */
export function isProviderKey(value: string): value is ProviderKey {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, value)
}

/**
 * Shapes a path or path prefix for the prefix match: a leading slash and lower
 * case. Deliberately NOT a canonicalization - `canonicalizePath` has already
 * settled what the path IS, and a second opinion on that here is what let the
 * guard and the wire disagree in the first place.
 * @param value - The canonical path, or a declared prefix.
 * @returns The value with a leading slash, lower-cased.
 */
function normalizeForMatch(value: string): string {
  const withSlash = value.startsWith('/') ? value : `/${value}`
  return withSlash.toLowerCase()
}

/**
 * Query and header names this provider injects, lower-cased. Drives the
 * inbound strip list so injected and refused names cannot drift.
 *
 * A bearer credential contributes no name: it becomes an Authorization header,
 * which is refused from clients wholesale rather than by provider-specific name.
 * @param def - The provider definition to inspect.
 * @returns The lower-cased query and header names the provider injects.
 */
export function injectedCredentialNames(def: ProviderDefinition): {
  query: string[]
  header: string[]
} {
  const query: string[] = []
  const header: string[] = []

  for (const credential of def.credentials ?? []) {
    if (credential.kind === 'query') {
      query.push(credential.name.toLowerCase())
    } else if (credential.kind === 'header') {
      header.push(credential.name.toLowerCase())
    }
  }

  return { query, header }
}

/**
 * True when the canonical path is servable: it matches an allowed prefix
 * (when any are declared) and no denied prefix. Denied prefixes always win,
 * and a provider that declares no allowed prefixes serves everything that is
 * not denied - which the type system now permits only for a provider that
 * carries none of our secrets. Matching is case-insensitive and tolerates a
 * missing leading slash on the caller's path.
 *
 * The path must already have been through `canonicalizePath`. This check is
 * only as good as the agreement between the string it reads and the string that
 * is fetched, and that agreement is that function's job, not this one's.
 * @param def - The provider definition holding the constraints.
 * @param canonicalPath - The canonical request path, with or without a leading slash.
 * @returns True if the provider will serve this path.
 */
export function isPathAllowed(def: ProviderDefinition, canonicalPath: string): boolean {
  const path = normalizeForMatch(canonicalPath)

  const denied = def.deniedPathPrefixes ?? []
  if (denied.some((prefix: string): boolean => path.startsWith(normalizeForMatch(prefix)))) {
    return false
  }

  const allowed = def.allowedPathPrefixes
  if (allowed === undefined || allowed.length === 0) {
    return true
  }

  return allowed.some((prefix: string): boolean => path.startsWith(normalizeForMatch(prefix)))
}
