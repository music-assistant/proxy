import type { PolicyRow } from './policy.types.js'
import {
  type BodyError,
  ProviderDefinition,
  ProviderKey,
  type QueryShape,
  RegisteredProvider,
} from './provider.types.js'

const MINUTE = 60
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * Last.fm methods whose answers are time-varying lists (planner's choice for the
 * "recommendations" row): charts, tag and geo top lists, and per-user data.
 */
const LASTFM_LIST_METHOD = /^(?:chart\.|geo\.|tag\.gettop|user\.)/i

/** Last.fm's error code for "rate limit exceeded". */
const LASTFM_RATE_LIMITED = 29

/**
 * Last.fm error codes that say the data is missing: invalid parameters (its
 * answer for an unknown artist, album, track or MBID), invalid resource, and
 * not enough content, members, fans or neighbours, or radio not found.
 */
const LASTFM_NO_DATA = new Set([6, 7, 20, 21, 22, 23, 25])

/**
 * Last.fm error codes about the credentials: authentication failed, invalid
 * session key, invalid API key, invalid method signature, unauthorized token,
 * login required and API key suspended.
 */
const LASTFM_CREDENTIAL = new Set([4, 9, 10, 13, 14, 17, 26])

/** The largest body read for a Last.fm error; its error answers are a short object. */
const LASTFM_ERROR_MAX_BYTES = 1024

/**
 * Reads a Last.fm JSON error body (`{"error":6,"message":"…"}`), which Last.fm
 * may send with a `200`.
 * @param body - The response body.
 * @returns `no-data` for an error that says the data is missing,
 * `rate-limited` for error 29, `credential` for a credential error, `failed`
 * for any other error code (a backend failure, the service offline), undefined
 * for an answer without one.
 */
function lastfmErrorInBody(body: Buffer): BodyError | undefined {
  if (body.length > LASTFM_ERROR_MAX_BYTES) {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch {
    return undefined
  }
  const code = (parsed as { error?: unknown } | null)?.error
  if (typeof code !== 'number') {
    return undefined
  }
  if (LASTFM_NO_DATA.has(code)) {
    return 'no-data'
  }
  if (code === LASTFM_RATE_LIMITED) {
    return 'rate-limited'
  }
  return LASTFM_CREDENTIAL.has(code) ? 'credential' : 'failed'
}

/**
 * The largest MusicBrainz mirror body that is read: the size the cache keeps
 * by default. The mirror's few largest answers are past it (a 3,000-track box
 * set whose artists carry their aliases is 24 MiB) and would hold up a worker
 * each time they are parsed.
 */
export const MUSICBRAINZ_MAX_BODY_BYTES = 10 * 1024 * 1024

/**
 * Reads a MusicBrainz mirror body. Each of its answers is a JSON object, so a
 * `200` with anything else (an HTML page from a proxy in front of it, a JSON
 * array) is the mirror failing, not data to keep for a week. A body past
 * MUSICBRAINZ_MAX_BODY_BYTES is not read: it is one of the mirror's largest
 * answers, which the aggregate leaves out, not a failure.
 * @param body - The response body.
 * @returns `failed` for a body that is not a JSON object, undefined for one
 * that is and for a body too large to read.
 */
function musicbrainzErrorInBody(body: Buffer): BodyError | undefined {
  if (body.length > MUSICBRAINZ_MAX_BODY_BYTES) {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch {
    return 'failed'
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? undefined
    : 'failed'
}

/** A MusicBrainz id. */
const MUSICBRAINZ_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Whether a redirect of the MusicBrainz mirror is its answer to a merged id:
 * the same lookup under the id it was merged into, with that entity as its body.
 * @param from - The URL that was requested.
 * @param target - The URL the redirect names.
 * @param body - The redirect's own body.
 * @returns True for a merged id's redirect; false for any other redirect and
 * for a body too large to read.
 */
function musicbrainzRedirectIsAnswer(from: URL, target: URL, body: Buffer): boolean {
  const idAt = target.pathname.lastIndexOf('/') + 1
  const id = target.pathname.slice(idAt)
  const lookup = from.pathname.slice(0, from.pathname.lastIndexOf('/') + 1)
  if (!MUSICBRAINZ_ID.test(id) || lookup !== target.pathname.slice(0, idAt)) {
    return false
  }
  if (body.length > MUSICBRAINZ_MAX_BODY_BYTES) {
    return false
  }
  try {
    const entity: unknown = JSON.parse(body.toString('utf8'))
    const entityId =
      typeof entity === 'object' && entity !== null && 'id' in entity ? entity.id : ''
    return typeof entityId === 'string' && entityId.toLowerCase() === id.toLowerCase()
  } catch {
    return false
  }
}

/** A Spotify search for a recording or release code, which names one item for good. */
const SPOTIFY_CODE_QUERY = /\b(?:isrc|upc):/i

/** Spotify's search endpoint. */
const SPOTIFY_SEARCH_PATH = /^\/v1\/search\/?$/i

/**
 * A Spotify playlist page: `/v1/playlists/{id}/tracks` or its successor
 * `/items`. Exported for the snapshot-keyed page lookup.
 */
export const SPOTIFY_PLAYLIST_PAGE_PATH = /^\/v1\/playlists\/([^/]+)\/(?:tracks|items)\/?$/i

/**
 * The Spotify playlist shapes the proxy serves: the playlist, its pages and
 * its cover images. Everything else under a playlist id (`/followers`, writes
 * over other methods) is per-user and refused.
 */
const SPOTIFY_PLAYLIST_PATH = /^\/v1\/playlists\/[^/]+(?:\/(?:tracks|items|images))?\/?$/i

/**
 * An Apple Music catalog playlist page, `/v1/catalog/{storefront}/playlists/{id}/tracks`.
 * Exported for the snapshot-keyed page lookup.
 */
export const APPLE_PLAYLIST_PAGE_PATH = /^\/v1\/catalog\/([^/]+)\/playlists\/([^/]+)\/tracks\/?$/i

/**
 * Apple's `views` parameter adds lists to an album or artist (similar artists,
 * other versions), which change; such a request keeps the default row.
 */
const APPLE_WITHOUT_VIEWS = (q: URLSearchParams): boolean => !q.has('views')

/**
 * The playlist path Tidal serves only while `TIDAL_PLAYLISTS_ENABLED` is on:
 * the collection (`/v2/playlists?filter[id]=`) and everything below it, matched
 * at a segment boundary like the other Tidal prefixes.
 */
export const TIDAL_PLAYLIST_PREFIX = '/v2/playlists'

/** The policy row for Tidal playlists, added with the prefix above. */
export const TIDAL_PLAYLIST_ROW: PolicyRow = {
  id: 'tidal.playlist',
  // A pattern rather than the prefix: a row's prefix is a plain prefix and
  // would also match `/v2/playlistsX`.
  match: { pathPattern: /^\/v2\/playlists(?:\/|$)/i },
  ttlSec: HOUR,
  mode: 'fixed',
  negativeTtlSec: 10 * MINUTE,
  missCost: 2,
  staleWindowSec: HOUR,
}

/** The OHF MusicBrainz mirror, unless MUSICBRAINZ_BASE_URL names another. */
export const MUSICBRAINZ_DEFAULT_BASE_URL = 'https://musicbrainz-mirror.music-assistant.io'

/** Stands for the host segment in the base URL of a provider with `hostSegments`. */
export const HOST_SEGMENT = '{segment}'

/**
 * The Wikipedia editions Music Assistant asks for: the languages of its metadata
 * locales (`LOCALES` in the server's metadata controller), with Norwegian
 * Bokmål as `no`, the host of that edition.
 */
const WIKIPEDIA_LANGUAGES = `af ar bg cs da de el en es et fi fr hr hu is it ja ko lt lv nl no
  pl pt ro ru sk sl sr sv tr uk zh`.split(/\s+/)

/**
 * Wikimedia allows 200 requests a minute to a client that identifies only by
 * its User-Agent, over all its hosts; 3 a second is 180.
 */
const WIKIMEDIA_PER_SECOND = 3

/**
 * One MediaWiki title: no `|` and no control character, either of which would
 * make it several (U+001F starts MediaWiki's other multi-value spelling).
 */
const MEDIAWIKI_TITLE = /^[^|\p{Cc}]{1,255}$/u

/**
 * The largest MediaWiki body read for an error or an empty answer; both are a
 * short object, and any larger body is an answer.
 */
const MEDIAWIKI_READ_MAX_BYTES = 8 * 1024

/** MediaWiki error codes that ask the caller to come back later. */
const MEDIAWIKI_RATE_LIMITED = new Set(['ratelimited', 'maxlag'])

/**
 * Whether a parsed JSON value is a non-empty object or array.
 * @param value - The value.
 * @returns True when it holds at least one entry.
 */
function hasEntries(value: unknown): boolean {
  return typeof value === 'object' && value !== null && Object.keys(value).length > 0
}

/**
 * Reads a MediaWiki API answer, which reports an error and "nothing found" in a
 * `200`: `{"error":{"code":…}}`, a page marked `missing` or `invalid`, a
 * Wikidata entity marked `missing` or without the sitelinks asked for. An
 * article whose lead is empty is an answer like any other.
 * @param body - The response body.
 * @returns `rate-limited` for a rate limit or a lagging database, `failed` for
 * any other error and for a body that is not JSON, `no-data` for nothing found,
 * undefined for an answer and for a body too large to be anything else.
 */
function mediawikiErrorInBody(body: Buffer): BodyError | undefined {
  if (body.length > MEDIAWIKI_READ_MAX_BYTES) {
    return undefined
  }
  let parsed: {
    error?: { code?: unknown }
    query?: { pages?: Record<string, Record<string, unknown>> }
    entities?: Record<string, Record<string, unknown>>
  }
  try {
    parsed = JSON.parse(body.toString('utf8')) as typeof parsed
  } catch {
    return 'failed'
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return 'failed'
  }
  if (parsed.error !== undefined) {
    const code = parsed.error?.code
    return typeof code === 'string' && MEDIAWIKI_RATE_LIMITED.has(code) ? 'rate-limited' : 'failed'
  }
  const pages = Object.values(parsed.query?.pages ?? {})
  if (pages.length > 0 && pages.every((page) => 'missing' in page || 'invalid' in page)) {
    return 'no-data'
  }
  const entities = Object.values(parsed.entities ?? {})
  if (
    entities.length > 0 &&
    entities.every((entity) => 'missing' in entity || !hasEntries(entity.sitelinks))
  ) {
    return 'no-data'
  }
  return undefined
}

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
    // Pinned to the 'www.' host on purpose: the apex 301s to www., which is
    // another origin. The upstream client drops the injected X-API-KEY on a
    // hop that leaves the origin, so through the apex every request would
    // arrive without its key. Pinning also saves the extra hop.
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
    // An unknown id answers 200 with this body.
    noDataBodies: ['{"Message":"No data found"}'],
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
    // An unknown artist or album answers 200 with an empty object.
    noDataBodies: ['{}'],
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
    // Search and station details only. The rest is not for the shared cache:
    // `/Tune.ashx` answers stream URLs, and `/Browse.ashx` can name a user and
    // picks local stations by the caller's address.
    allowedPathPrefixes: ['/Search.ashx', '/Describe.ashx'],
    // Each is one script: nothing below it is served.
    deniedPathPrefixes: ['/Search.ashx/', '/Describe.ashx/'],
  },
  radioparadise: {
    key: 'radioparadise',
    baseUrl: 'https://api.radioparadise.com',
    policies: [
      // What is on air now: the song changes every few minutes and the block
      // (`/api/play`) every half hour or so. Music Assistant polls it every 10
      // seconds during playback, so half a minute keeps it current while the
      // fleet shares one fetch per channel. A past answer is wrong rather than
      // old, so it is never served stale.
      {
        id: 'radioparadise.live',
        match: { pathPattern: /^\/api\/(?:play|now_playing)\/?$/i },
        ttlSec: 30,
        mode: 'fixed',
        missCost: 1,
        staleWindowSec: 0,
      },
      { id: 'radioparadise.default', ttlSec: 7 * DAY, mode: 'fixed', missCost: 1 },
    ],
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
    // Search and item metadata only. The rest of the host is the web site and
    // the files themselves (`/download/`, `/serve/`): audio is never fetched or
    // stored through this proxy.
    allowedPathPrefixes: ['/advancedsearch.php', '/metadata/'],
    // The search is one script: nothing below it is served.
    deniedPathPrefixes: ['/advancedsearch.php/'],
  },
  phishin: {
    key: 'phishin',
    baseUrl: 'https://phish.in',
    policies: [
      // The show lists (recent shows, a year's shows) and the per-year counts
      // grow with every show uploaded, often the day after it was played.
      // Music Assistant keeps them a day itself, so an hour adds little to that.
      {
        id: 'phishin.lists',
        match: { pathPattern: /^\/api\/v2\/(?:shows|years)\/?$/i },
        ttlSec: HOUR,
        mode: 'fixed',
        missCost: 1,
      },
      // A different show on every call. A floor row honours phish.in's own
      // `private`, so it is never stored; the floor only counts if that goes.
      {
        id: 'phishin.random',
        match: { pathPattern: /^\/api\/v2\/shows\/random\/?$/i },
        ttlSec: 1,
        mode: 'floor',
        missCost: 1,
      },
      { id: 'phishin.default', ttlSec: 7 * DAY, mode: 'fixed', missCost: 1 },
    ],
    errorTtlSec: 60,
    // The v2 API only. The host also serves the show recordings themselves,
    // and audio is never fetched or stored through this proxy.
    allowedPathPrefixes: ['/api/v2/'],
  },
  radiobrowser: {
    key: 'radiobrowser',
    // 'all.' is the round-robin API entry host; plain api.radio-browser.info 404s.
    baseUrl: 'https://all.api.radio-browser.info',
    policies: [{ id: 'radiobrowser.default', ttlSec: DAY, mode: 'floor', missCost: 1 }],
    errorTtlSec: 60,
    // The directory only. The click counter (`/json/url/{uuid}`) counts each
    // caller's address once a day, so through the proxy every listener would
    // count as the proxy's one address.
    allowedPathPrefixes: [
      '/json/countrycodes',
      '/json/languages',
      '/json/stations',
      '/json/stats',
      '/json/tags',
    ],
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
      // An album's details and track listing, a song and an artist barely change
      // once published; an artist's release list and top songs stay on the default.
      {
        id: 'applemusic.album',
        match: {
          pathPattern: /^\/v1\/catalog\/[^/]+\/albums(?:\/[^/]+(?:\/tracks)?)?\/?$/i,
          query: APPLE_WITHOUT_VIEWS,
        },
        ttlSec: 30 * DAY,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
      },
      {
        id: 'applemusic.song',
        match: { pathPattern: /^\/v1\/catalog\/[^/]+\/songs(?:\/[^/]+)?\/?$/i },
        ttlSec: 30 * DAY,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
      },
      {
        id: 'applemusic.artist',
        match: {
          pathPattern: /^\/v1\/catalog\/[^/]+\/artists(?:\/[^/]+)?\/?$/i,
          query: APPLE_WITHOUT_VIEWS,
        },
        ttlSec: 14 * DAY,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
      },
      {
        // Keyed by the playlist's lastModifiedDate when the lookup yields one, so
        // a page can be kept a day and still change the moment the playlist does.
        id: 'applemusic.playlist.page',
        match: { pathPattern: APPLE_PLAYLIST_PAGE_PATH },
        ttlSec: HOUR,
        snapshotKeyedTtlSec: DAY,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
        staleWindowSec: HOUR,
      },
      {
        id: 'applemusic.playlist',
        match: { pathPattern: /^\/v1\/catalog\/[^/]+\/playlists(?:\/|$)/i },
        ttlSec: HOUR,
        mode: 'fixed',
        negativeTtlSec: HOUR,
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
    errorInBody: lastfmErrorInBody,
    // Last.fm allows 5 requests a second per calling address, averaged over five
    // minutes, and may suspend a key that keeps going over.
    upstreamPerSecond: 4,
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
  spotify: {
    key: 'spotify',
    baseUrl: 'https://api.spotify.com',
    // Spotify answers catalog reads with short or no cache headers, and every
    // caller gets the same answer for the proxy's one app token: fixed rows.
    policies: [
      {
        id: 'spotify.search.code',
        match: {
          pathPattern: SPOTIFY_SEARCH_PATH,
          // The last `q` is the one Spotify reads, as with any repeated parameter.
          query: (q) => SPOTIFY_CODE_QUERY.test(q.getAll('q').slice(-1)[0] ?? ''),
        },
        ttlSec: 7 * DAY,
        mode: 'fixed',
        negativeTtlSec: 10 * MINUTE,
        missCost: 2,
        staleWindowSec: HOUR,
      },
      {
        id: 'spotify.search',
        match: { pathPattern: SPOTIFY_SEARCH_PATH },
        ttlSec: 6 * HOUR,
        mode: 'fixed',
        negativeTtlSec: 10 * MINUTE,
        missCost: 2,
        staleWindowSec: HOUR,
      },
      {
        // A private playlist answers 404 to an app token; it is kept as a
        // negative entry, and Music Assistant then calls Spotify directly with
        // the user's own token.
        id: 'spotify.playlist.head',
        match: { pathPattern: /^\/v1\/playlists\/[^/]+\/?$/i },
        ttlSec: 30 * MINUTE,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
        staleWindowSec: HOUR,
      },
      {
        // Keyed by the playlist's snapshot_id when the lookup yields one, so a
        // page can be kept a day and still change the moment the playlist does.
        id: 'spotify.playlist.page',
        match: { pathPattern: SPOTIFY_PLAYLIST_PAGE_PATH },
        ttlSec: 30 * MINUTE,
        snapshotKeyedTtlSec: DAY,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
        staleWindowSec: HOUR,
      },
      // An album's details and track listing, a track and an artist barely change
      // once published; an artist's release list and top tracks stay on the default.
      {
        id: 'spotify.album',
        match: { pathPattern: /^\/v1\/albums(?:\/[^/]+(?:\/tracks)?)?\/?$/i },
        ttlSec: 30 * DAY,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
      },
      {
        id: 'spotify.track',
        match: { pathPattern: /^\/v1\/tracks(?:\/[^/]+)?\/?$/i },
        ttlSec: 30 * DAY,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
      },
      {
        id: 'spotify.artist',
        match: { pathPattern: /^\/v1\/artists(?:\/[^/]+)?\/?$/i },
        ttlSec: 14 * DAY,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
      },
      {
        id: 'spotify.catalog',
        ttlSec: 6 * HOUR,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
      },
    ],
    errorTtlSec: 60,
    credentials: [{ kind: 'minted-bearer', minter: 'spotify' }],
    // Catalog, search and public playlists. Everything under /v1/me, /v1/users,
    // /v1/browse, the player and the library is per-user, and the proxy's app
    // token must never be aimed at it. Multi-get is cached whole unless
    // decomposition is explicitly enabled for a compatible catalog request.
    allowedPathPrefixes: ['/v1/albums', '/v1/artists', '/v1/tracks', '/v1/search'],
    allowedPathPatterns: [SPOTIFY_PLAYLIST_PATH],
  },
  tidal: {
    key: 'tidal',
    baseUrl: 'https://openapi.tidal.com',
    // JSON:API. `countryCode` and `include` are ordinary query parameters and
    // already part of the key, as is the Accept header.
    policies: [
      {
        id: 'tidal.search',
        // Tidal's search is a collection read, `/v2/searchResults?filter[query]=`,
        // whose answer names an opaque result id; the pages of one result are
        // then `/v2/searchResults/{id}/relationships/...`. Both shapes match.
        match: { pathPattern: /^\/v2\/search(?:Results|Suggestions)(?:\/|$)/i },
        ttlSec: 6 * HOUR,
        mode: 'fixed',
        negativeTtlSec: 10 * MINUTE,
        missCost: 2,
        staleWindowSec: HOUR,
      },
      {
        id: 'tidal.lookup.code',
        // Only on the collections the filters apply to, so a filter added to any
        // other path cannot buy it the week-long TTL.
        match: {
          pathPattern: /^\/v2\/(?:tracks|albums)\/?$/i,
          query: (q) => q.has('filter[isrc]') || q.has('filter[barcodeId]'),
        },
        ttlSec: 7 * DAY,
        mode: 'fixed',
        negativeTtlSec: 10 * MINUTE,
        missCost: 2,
      },
      // An album and its items, a track and an artist barely change once
      // published. Only single resources: an artist's albums and tracks, and the
      // filtered collections, stay on the default.
      {
        id: 'tidal.album',
        match: { pathPattern: /^\/v2\/albums\/[^/]+(?:\/relationships\/items)?\/?$/i },
        ttlSec: 30 * DAY,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
      },
      {
        id: 'tidal.track',
        match: { pathPattern: /^\/v2\/tracks\/[^/]+\/?$/i },
        ttlSec: 30 * DAY,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
      },
      {
        id: 'tidal.artist',
        match: { pathPattern: /^\/v2\/artists\/[^/]+\/?$/i },
        ttlSec: 14 * DAY,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
      },
      {
        id: 'tidal.catalog',
        ttlSec: 24 * HOUR,
        mode: 'fixed',
        negativeTtlSec: HOUR,
        missCost: 2,
      },
    ],
    errorTtlSec: 60,
    credentials: [{ kind: 'minted-bearer', minter: 'tidal' }],
    // Playlists (TIDAL_PLAYLIST_PREFIX) join only behind TIDAL_PLAYLISTS_ENABLED;
    // see withTidalPlaylists.
    allowedPathPrefixes: [
      '/v2/albums',
      '/v2/artists',
      '/v2/tracks',
      '/v2/searchResults',
      '/v2/searchSuggestions',
    ],
  },
  musicbrainz: {
    key: 'musicbrainz',
    // The OHF mirror; MUSICBRAINZ_BASE_URL points a deployment elsewhere.
    baseUrl: MUSICBRAINZ_DEFAULT_BASE_URL,
    // One row: ids are stable, an editor's change should reach the fleet within
    // a week, and an unknown URL, ISRC or id is asked again the next day.
    policies: [
      {
        id: 'musicbrainz.default',
        ttlSec: 7 * DAY,
        mode: 'fixed',
        negativeTtlSec: DAY,
        missCost: 1,
        staleWindowSec: 7 * DAY,
      },
    ],
    errorTtlSec: 60,
    allowedPathPrefixes: ['/ws/2/'],
    // Only the aggregate reaches the mirror: a public route would cache Music
    // Assistant's name searches, whose queries hold library names, fleet-wide.
    internal: true,
    // The mirror's 401 or 403 is the firewall in front of it refusing the proxy.
    coolDownOnFailure: true,
    // A merged id is answered with a 301 that carries the entity it went into.
    redirectIsAnswer: musicbrainzRedirectIsAnswer,
    errorInBody: musicbrainzErrorInBody,
  },
  wikipedia: {
    key: 'wikipedia',
    // One host per edition; the language is the first path segment.
    baseUrl: `https://${HOST_SEGMENT}.wikipedia.org`,
    hostSegments: WIKIPEDIA_LANGUAGES,
    // Fixed: every API answer is `private`. An article's lead changes rarely.
    policies: [
      {
        id: 'wikipedia.default',
        ttlSec: 30 * DAY,
        mode: 'fixed',
        negativeTtlSec: DAY,
        missCost: 1,
      },
    ],
    errorTtlSec: 60,
    errorInBody: mediawikiErrorInBody,
    upstreamPerSecond: WIKIMEDIA_PER_SECOND,
    upstreamPaceGroup: 'wikimedia',
    // `api.php` also edits, logs in and runs expensive queries over GET, so the
    // path and the query are both pinned to the one read Music Assistant makes:
    // the plain-text lead of one article.
    allowedPathPrefixes: ['/w/api.php'],
    deniedPathPrefixes: ['/w/api.php/'],
    allowedQueries: [
      {
        action: /^query$/,
        prop: /^extracts$/,
        exintro: /^true$/,
        explaintext: /^true$/,
        redirects: /^1$/,
        titles: MEDIAWIKI_TITLE,
        format: /^json$/,
      },
    ],
  },
  wikidata: {
    key: 'wikidata',
    baseUrl: 'https://www.wikidata.org',
    policies: [
      {
        id: 'wikidata.default',
        ttlSec: 30 * DAY,
        mode: 'fixed',
        negativeTtlSec: DAY,
        missCost: 1,
      },
    ],
    errorTtlSec: 60,
    errorInBody: mediawikiErrorInBody,
    upstreamPerSecond: WIKIMEDIA_PER_SECOND,
    upstreamPaceGroup: 'wikimedia',
    // The Wikipedia titles of one entity in one or two editions. `sitefilter`
    // only narrows the answer, so it takes any edition's name.
    allowedPathPrefixes: ['/w/api.php'],
    deniedPathPrefixes: ['/w/api.php/'],
    allowedQueries: [
      {
        action: /^wbgetentities$/,
        ids: /^Q[1-9]\d{0,9}$/,
        props: /^sitelinks$/,
        sitefilter: /^[a-z]{2,3}wiki(?:\|[a-z]{2,3}wiki)?$/,
        format: /^json$/,
      },
    ],
  },
}

/**
 * Tidal with its playlist surface: the prefix on the allowlist and the
 * `tidal.playlist` row ahead of the default. Applied only while
 * `TIDAL_PLAYLISTS_ENABLED` is on; without it the path answers the shared 404.
 * @param tidal - The Tidal definition.
 * @returns A new definition; the input is not changed.
 */
export function withTidalPlaylists(tidal: ProviderDefinition): ProviderDefinition {
  const rows = [...tidal.policies]
  const fallback = rows.pop() as PolicyRow
  return {
    ...tidal,
    policies: [...rows, TIDAL_PLAYLIST_ROW, fallback],
    allowedPathPrefixes: [...(tidal.allowedPathPrefixes ?? []), TIDAL_PLAYLIST_PREFIX],
  }
}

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
 * Whether a path falls under an allowed prefix at a segment boundary: a prefix
 * ending in `/` admits anything below it, any other admits itself and what is
 * below it, so `/v2/tracks` does not admit `/v2/trackStatistics`.
 * @param path - The normalized path.
 * @param prefix - The normalized prefix.
 * @returns True when the path is the prefix or below it.
 */
function underPrefix(path: string, prefix: string): boolean {
  return prefix.endsWith('/')
    ? path.startsWith(prefix)
    : path === prefix || path.startsWith(`${prefix}/`)
}

/**
 * True when the canonical path is servable: it falls under an allowed prefix
 * at a segment boundary or matches an allowed pattern (when any are declared),
 * and matches no denied prefix. Denied prefixes always win,
 * and a provider that declares no allowed prefixes serves everything that is
 * not denied - which the type system now permits only for a provider that
 * carries none of our secrets. Matching is case-insensitive and tolerates a
 * missing leading slash on the caller's path. For a provider with
 * `hostSegments`, the first segment must be one of them, exactly, and the
 * constraints apply to the path below it.
 *
 * The path must already have been through `canonicalizePath`. This check is
 * only as good as the agreement between the string it reads and the string that
 * is fetched, and that agreement is that function's job, not this one's.
 * @param def - The provider definition holding the constraints.
 * @param canonicalPath - The canonical request path, with or without a leading slash.
 * @returns True if the provider will serve this path.
 */
export function isPathAllowed(def: ProviderDefinition, canonicalPath: string): boolean {
  const target = upstreamTarget(def, canonicalPath)
  if (target === undefined) {
    return false
  }
  const path = normalizeForMatch(target.path)

  const denied = def.deniedPathPrefixes ?? []
  if (denied.some((prefix: string): boolean => path.startsWith(normalizeForMatch(prefix)))) {
    return false
  }

  const allowed = def.allowedPathPrefixes ?? []
  const patterns = def.allowedPathPatterns ?? []
  if (allowed.length === 0 && patterns.length === 0) {
    return true
  }

  return (
    allowed.some((prefix: string): boolean => underPrefix(path, normalizeForMatch(prefix))) ||
    patterns.some((pattern: RegExp): boolean => pattern.test(path))
  )
}

/**
 * True when the query is one the provider serves: any query for a provider
 * without `allowedQueries`, else one that matches one of its shapes exactly.
 * @param def - The provider definition holding the constraint.
 * @param query - The credential-stripped, canonically ordered query string.
 * @returns True if the provider will serve this query.
 */
export function isQueryAllowed(def: ProviderDefinition, query: string): boolean {
  if (def.allowedQueries === undefined) {
    return true
  }
  const params = [...new URLSearchParams(query)]
  const names = new Set(params.map(([name]): string => name))
  return def.allowedQueries.some(
    (shape: QueryShape): boolean =>
      names.size === params.length &&
      names.size === Object.keys(shape).length &&
      params.every(
        ([name, value]): boolean =>
          Object.prototype.hasOwnProperty.call(shape, name) && shape[name].test(value),
      ),
  )
}

/**
 * The providers an upstream limits as one: those of the provider's pace group,
 * or the provider alone.
 * @param def - The provider definition.
 * @returns Their keys, the provider's own included.
 */
export function limitedTogether(def: ProviderDefinition): ProviderKey[] {
  if (def.upstreamPaceGroup === undefined) {
    return [def.key]
  }
  return Object.values(PROVIDERS)
    .filter((other): boolean => other.upstreamPaceGroup === def.upstreamPaceGroup)
    .map((other): ProviderKey => other.key)
}

/**
 * Where a canonical path is fetched: the provider's base URL and the path below
 * it. For a provider with `hostSegments`, the path's first segment picks the
 * host and is left out of the path.
 * @param def - The provider definition.
 * @param canonicalPath - The canonical path, with or without a leading slash.
 * @returns The base URL and the path; undefined when the first segment is not
 * one of the provider's host segments.
 */
export function upstreamTarget(
  def: ProviderDefinition,
  canonicalPath: string,
): { baseUrl: string; path: string } | undefined {
  if (def.hostSegments === undefined) {
    return { baseUrl: def.baseUrl, path: canonicalPath }
  }
  const path = canonicalPath.startsWith('/') ? canonicalPath.slice(1) : canonicalPath
  const end = path.indexOf('/')
  const segment = end === -1 ? path : path.slice(0, end)
  if (!def.hostSegments.includes(segment)) {
    return undefined
  }
  return {
    baseUrl: def.baseUrl.replace(HOST_SEGMENT, segment),
    path: end === -1 ? '' : path.slice(end + 1),
  }
}
