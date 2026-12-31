import { DENIED_QUERY_PARAMS, decodeQueryNameLikeParser } from '../credentials/credential-names.js'
import { REDACTED } from '../credentials/redaction.js'
import { isProviderKey, PROVIDERS } from '../providers/provider-registry.js'
import { canonicalizePath } from './cache-key.service.js'
import { redactPathCredentials } from './credential-guard.js'

/** What a log line shows in place of a path segment that is not an endpoint word. */
export const LOGGED_ID = '<id>'

/** What a log line shows in place of a query value, or of a pair under a name it does not know. */
export const LOGGED_VALUE = '<v>'

/** What ends a URL cut at MAX_LOGGED_URL_LENGTH. */
export const LOGGED_CUT = '<cut>'

/**
 * The longest URL a log line shows. Placeholders make a path of one-letter
 * segments or a query of empty pairs several times longer, and nginx answers a
 * response whose headers outgrow its buffer (4 or 8 kB) with a 502.
 */
export const MAX_LOGGED_URL_LENGTH = 512

/**
 * The path segments a log line keeps, keyed lower-cased to the spelling it
 * shows: the words that name an endpoint of the proxy or of a provider's API.
 * Every other segment is an id, a name or a search term a caller looked up.
 *
 * An allowlist because spelling alone cannot tell the two apart: Music
 * Assistant puts album names and phish.in slugs in the path
 * (`api/v2/json/search/album/folklore`, `api/v2/songs/tweezer`), and they look
 * exactly like `v1/albums` or `api/get`. A word missing here only makes a log
 * line harder to read, so add the words of an endpoint when it is first served.
 */
const ENDPOINT_WORDS: ReadonlyMap<string, string> = spellings(
  [
    // The proxy's own routes.
    'v1 aggregate register token metrics __heartbeat__ __lbheartbeat__ __version__ __exception__',
    // Versions and API roots.
    'api api.json json ws v2 v3 2 2.0 0.2',
    // Shared by several providers.
    'search lookup get list all catalog metadata music album albums artist artists track tracks',
    'song songs playlist playlists genre genres label labels tags items images stations videos',
    'music-videos',
    // MusicBrainz and TheAudioDB.
    'release release-group recording work url isrc discid artist_mb album_mb track_mb mvid mvid_mb',
    // fanart.tv, LRCLIB, Radio Paradise and TuneIn.
    'latest get-cached play now_playing get_block Browse.ashx Search.ashx Describe.ashx Tune.ashx',
    // Spotify, Apple Music, Tidal and Qobuz.
    'top-tracks related-artists view top-songs charts suggestions relationships searchResults',
    'searchSuggestions similarArtists similarAlbums similarTracks artworks providers coverArt',
    'page getFeatured getReleasesList',
    // archive.org and phish.in.
    'advancedsearch.php files shows day_of_year random tours venues years eras',
    // radio-browser.
    'countrycodes countries languages stats states codecs byuuid bytag bytagexact byname bynameexact',
    'bycountry bycountryexact bycountrycodeexact bystate bystateexact bylanguage bylanguageexact',
    'bycodec bycodecexact topclick topvote lastclick lastchange broken',
    // Wikipedia and Wikidata.
    'w api.php',
  ]
    .flatMap((words): string[] => words.split(' '))
    // The provider keys, and the placeholder for a credential masked earlier.
    .concat(Object.keys(PROVIDERS), REDACTED),
)

/**
 * Endpoint words after which the rest of a path is what was searched for or
 * filtered by, whatever its spelling: TheAudioDB's `search/album/<name>`,
 * phish.in's `search/<term>`, radio-browser's `stations/bytag/<tag>`. An album
 * called "Music" is a search term there, though `music` is an endpoint word.
 */
const VALUE_INTRODUCERS: ReadonlySet<string> = new Set(
  [
    'search searchresults searchsuggestions byuuid bytag bytagexact byname bynameexact bycountry',
    'bycountryexact bycountrycodeexact bystate bystateexact bylanguage bylanguageexact bycodec',
    'bycodecexact',
  ].flatMap((words): string[] => words.split(' ')),
)

/** The segment radio-browser's API paths start with. */
const LIST_PARENT = 'json'

/**
 * radio-browser's list endpoints, which take a free-text filter as the rest of
 * the path: `json/tags/<filter>`, `json/states/<country>/<filter>`. Read by
 * position, directly under `json`, since these words name plain collections in
 * other providers' paths.
 */
const FILTERED_LISTS: ReadonlySet<string> = new Set([
  'tags',
  'languages',
  'countrycodes',
  'countries',
  'codecs',
  'states',
])

/**
 * The query parameter names a log line keeps, keyed lower-cased to the spelling
 * it shows: the names the providers' APIs and the proxy's own routes use. A
 * caller picks a name as freely as a value, so a pair under any other name is
 * `<v>` as a whole.
 */
const PARAMETER_NAMES: ReadonlyMap<string, string> = spellings(
  [
    // Shared by several providers.
    'q query term type types id ids limit offset page per_page rows sort order reverse format fmt',
    'output market country countryCode lang language l locale include extend fields with',
    // MusicBrainz and the aggregate.
    'inc resource mbid isrc barcode url rgid services priority refresh',
    // Last.fm and LRCLIB.
    'method artist album track autocorrect period user tag track_name artist_name album_name',
    'duration',
    // Spotify, Apple Music, Tidal and Qobuz.
    'include_groups additional_types filter[isrc] filter[upc] filter[id] filter[barcodeId]',
    'filter[query] explicitFilter album_id track_id artist_id playlist_id extra',
    // archive.org and phish.in.
    'fl fl[] sort[] audio_status venue_slug tag_slug song_slug tour_slug year year_range',
    // radio-browser, TuneIn, Radio Paradise, iTunes and AcoustID.
    'hidebroken name tagList uuids is_https has_geo_info c render formats chan bitrate info',
    'media entity attribute explicit meta',
    // Wikipedia and Wikidata.
    'action prop exintro explaintext redirects titles props sitefilter',
  ]
    .flatMap((names): string[] => names.split(' '))
    // A credential a caller must not send: a refused request still shows which one.
    .concat(DENIED_QUERY_PARAMS),
)

/** The scheme and host of an absolute URL. */
const URL_ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i

/**
 * A canonical `/v1/<provider>/` path: the provider key, then the provider's own
 * path. In any letter case, as the endpoint words are matched: `/V1/` is no
 * route, but its line would show the key all the same.
 */
const PROVIDER_PATH = /^v1\/([^/]+)\/(.*)$/is

/** Printable ASCII: no Unicode case folding can turn it into a listed word. */
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/

/**
 * The userinfo (`user:password@`) of a URL's origin, with the scheme before it.
 * It runs to the last `@`, as a URL parser reads it.
 */
const USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i

/**
 * Renders a URL for a log line without anything a caller looked up:
 * `/v1/spotify/v1/albums/<id>/tracks?market=<v>`. The path is read the way the
 * proxy reads it; a segment stays only as an endpoint word before any search
 * word, a query pair only under a known name with `<v>`, each in its listed
 * spelling; anything else reads `<id>` or `<v>`. The scheme and host of an
 * absolute URL stay, its userinfo goes, and the result is cut at
 * MAX_LOGGED_URL_LENGTH.
 *
 * For a URL the proxy built, such as an upstream's: its host is a provider's.
 * A caller's request target goes through `redactRequestTargetForLog`.
 * @param url - An absolute URL or a bare path, with or without its query.
 * @returns The URL as a log line may show it.
 */
export function redactUrlForLog(url: string): string {
  return renderForLog(url, true)
}

/**
 * Renders an inbound request target for a log line, as `redactUrlForLog` does
 * but without the scheme and host of an absolute-form target
 * (`GET http://host/path`): the caller writes that host, and nothing checks it
 * against the proxy's own.
 * @param target - The request target as sent: a path, or an absolute URL.
 * @returns The path and query as a log line may show them.
 */
export function redactRequestTargetForLog(target: string): string {
  return renderForLog(target, false)
}

/**
 * Renders a URL for a log line.
 * @param url - An absolute URL, a request target or a bare path, with or without
 *   its query.
 * @param keepOrigin - Whether the scheme and host of an absolute URL stay.
 * @returns The URL as a log line may show it.
 */
function renderForLog(url: string, keepOrigin: boolean): string {
  // A URL parser reads `\` as `/` in an http(s) URL, as the proxy does in a
  // path, so a path spelled with it cannot pass for the host.
  const folded = url.replace(/\\/g, '/')
  const origin = URL_ORIGIN.exec(folded)?.[0] ?? ''
  const [target] = folded.slice(origin.length).split('#', 1)
  const queryStart = target.indexOf('?')
  const path = queryStart === -1 ? target : target.slice(0, queryStart)
  let logged = `${keepOrigin ? origin.replace(USERINFO, '$1') : ''}${loggedPath(path)}`
  if (queryStart !== -1) {
    logged += `?${target
      .slice(queryStart + 1)
      .split('&')
      .map(loggedPair)
      .join('&')}`
  }
  return logged.length <= MAX_LOGGED_URL_LENGTH ? logged : cutForLog(logged)
}

/**
 * Renders a path for a log line, read the way the proxy reads it
 * (`canonicalizePath`: escapes and separators decoded, dot segments resolved).
 * @param path - The path as sent.
 * @returns Each endpoint word in its listed spelling and a key a provider
 *   spells into its path as `REDACTED`; any other segment, and every segment
 *   after a search word or a filter, as `<id>`. A path the proxy refuses to read
 *   is `<id>` throughout.
 */
function loggedPath(path: string): string {
  const canonical = canonicalizePath(path)
  if (!canonical.ok) {
    return path
      .split('/')
      .map((segment): string => (segment === '' ? segment : LOGGED_ID))
      .join('/')
  }
  let searched = false
  let parent = ''
  const segments = maskPathCredentials(canonical.path)
    .split('/')
    .map((segment): string => {
      // Only the trailing slash leaves an empty segment.
      if (segment === '') {
        return segment
      }
      const word = searched ? undefined : listedSpelling(ENDPOINT_WORDS, segment)
      if (word === undefined) {
        return LOGGED_ID
      }
      const lower = word.toLowerCase()
      searched =
        VALUE_INTRODUCERS.has(lower) || (parent === LIST_PARENT && FILTERED_LISTS.has(lower))
      parent = lower
      return word
    })
  return `${path.startsWith('/') ? '/' : ''}${segments.join('/')}`
}

/**
 * Masks a key a provider spells into its path (its `credentialPathPrefixes`,
 * such as TheAudioDB v1's `api/v1/json/<key>/`) by position, with the
 * credential guard's own matching: a key can be spelled like any endpoint word,
 * and TheAudioDB's public test key is `2`.
 * @param canonical - A canonical path.
 * @returns The path with such a key as `REDACTED`.
 */
function maskPathCredentials(canonical: string): string {
  const match = PROVIDER_PATH.exec(canonical)
  if (match === null) {
    return canonical
  }
  const [, provider, rest] = match
  const key = provider.toLowerCase()
  const prefixes = isProviderKey(key) ? (PROVIDERS[key].credentialPathPrefixes ?? []) : []
  return prefixes.length === 0
    ? canonical
    : `v1/${provider}/${redactPathCredentials(rest, prefixes)}`
}

/**
 * Renders one query pair for a log line.
 * @param pair - The pair as sent, `name=value`, or a bare name.
 * @returns The decoded name with `<v>` as its value, or `<v>` as a whole when the
 *   name is not a known parameter.
 */
function loggedPair(pair: string): string {
  if (pair === '') {
    return pair
  }
  const equals = pair.indexOf('=')
  const name = listedSpelling(
    PARAMETER_NAMES,
    decodeQueryNameLikeParser(equals === -1 ? pair : pair.slice(0, equals)),
  )
  if (name === undefined) {
    return LOGGED_VALUE
  }
  return equals === -1 ? name : `${name}=${LOGGED_VALUE}`
}

/**
 * Looks a word up in a list, in any letter case but ASCII only.
 * @param list - The list, keyed lower-cased to the spelling it shows.
 * @param word - The word as sent.
 * @returns The listed spelling, never the caller's, or undefined when the word
 *   is not listed.
 */
function listedSpelling(list: ReadonlyMap<string, string>, word: string): string | undefined {
  return PRINTABLE_ASCII.test(word) ? list.get(word.toLowerCase()) : undefined
}

/**
 * Keys each word to itself, lower-cased.
 * @param words - The words in the spelling a log line shows.
 * @returns The lookup for listedSpelling.
 */
function spellings(words: string[]): ReadonlyMap<string, string> {
  return new Map(words.map((word): [string, string] => [word.toLowerCase(), word]))
}

/**
 * Cuts a URL to MAX_LOGGED_URL_LENGTH at a separator, so no word or placeholder
 * is split, and marks the cut.
 * @param logged - The URL as a log line would show it.
 * @returns At most MAX_LOGGED_URL_LENGTH characters, ending in `<cut>`.
 */
function cutForLog(logged: string): string {
  const head = logged.slice(0, MAX_LOGGED_URL_LENGTH - LOGGED_CUT.length)
  const end = Math.max(head.lastIndexOf('/'), head.lastIndexOf('?'), head.lastIndexOf('&'))
  return `${head.slice(0, end + 1)}${LOGGED_CUT}`
}
