import { DENIED_QUERY_PARAMS, decodeQueryNameLikeParser } from '../credentials/credential-names.js'
import { REDACTED } from '../credentials/redaction.js'
import { PROVIDERS } from '../providers/provider-registry.js'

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
 * The path segments a log line keeps, lower-cased: the words that name an
 * endpoint of the proxy or of a provider's API. Every other segment is an id, a
 * name or a search term a caller looked up.
 *
 * An allowlist because spelling alone cannot tell the two apart: Music
 * Assistant puts album names and phish.in slugs in the path
 * (`api/v2/json/search/album/folklore`, `api/v2/songs/tweezer`), and they look
 * exactly like `v1/albums` or `api/get`. A word missing here only makes a log
 * line harder to read, so add the words of an endpoint when it is first served.
 */
const ENDPOINT_WORDS: ReadonlySet<string> = new Set(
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
    'latest get-cached play now_playing get_block browse.ashx search.ashx describe.ashx tune.ashx',
    // Spotify, Apple Music, Tidal and Qobuz.
    'top-tracks related-artists view top-songs charts suggestions relationships searchresults',
    'searchsuggestions similarartists similaralbums similartracks artworks providers coverart',
    'page getfeatured getreleaseslist',
    // archive.org and phish.in.
    'advancedsearch.php files shows day_of_year random tours venues years eras',
    // radio-browser.
    'countrycodes countries languages stats states codecs byuuid bytag bytagexact byname bynameexact',
    'bycountry bycountryexact bycountrycodeexact bystate bystateexact bylanguage bylanguageexact',
    'bycodec bycodecexact topclick topvote lastclick lastchange broken',
  ]
    .flatMap((words): string[] => words.split(' '))
    // The provider keys, and the placeholder for a credential masked earlier.
    .concat(Object.keys(PROVIDERS), REDACTED.toLowerCase()),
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

/**
 * The query parameter names a log line keeps, lower-cased: the names the
 * providers' APIs and the proxy's own routes use. A caller picks a name as
 * freely as a value, so a pair under any other name is `<v>` as a whole.
 */
const PARAMETER_NAMES: ReadonlySet<string> = new Set(
  [
    // Shared by several providers.
    'q query term type types id ids limit offset page per_page rows sort order reverse format fmt',
    'output market country countrycode lang language l locale include extend fields with',
    // MusicBrainz and the aggregate.
    'inc resource mbid isrc barcode url rgid services priority refresh',
    // Last.fm and LRCLIB.
    'method artist album track autocorrect period user tag track_name artist_name album_name',
    'duration',
    // Spotify, Apple Music, Tidal and Qobuz.
    'include_groups additional_types filter[isrc] filter[upc] filter[id] filter[barcodeid]',
    'filter[query] explicitfilter album_id track_id artist_id playlist_id extra',
    // archive.org and phish.in.
    'fl fl[] sort[] audio_status venue_slug tag_slug song_slug tour_slug year year_range',
    // radio-browser, TuneIn, Radio Paradise, iTunes and AcoustID.
    'hidebroken name taglist uuids is_https has_geo_info c render formats chan bitrate info',
    'media entity attribute explicit meta',
  ]
    .flatMap((names): string[] => names.split(' '))
    // A credential a caller must not send: a refused request still shows which one.
    .concat(DENIED_QUERY_PARAMS),
)

/** The scheme and host of an absolute URL. */
const URL_ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i

/**
 * The userinfo (`user:password@`) of a URL's origin, with the scheme before it.
 * It runs to the last `@`, as a URL parser reads it.
 */
const USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i

/**
 * Renders a URL for a log line without anything a caller looked up:
 * `/v1/spotify/v1/albums/<id>/tracks?market=<v>`. A path segment stays only as an
 * endpoint word before any search word, a query pair only as a known name with
 * `<v>`; anything else reads `<id>` or `<v>`. The scheme and host of an absolute
 * URL stay, its userinfo goes, and the result is cut at MAX_LOGGED_URL_LENGTH.
 * @param url - An absolute URL, a request target or a bare path, with or without
 *   its query.
 * @returns The URL as a log line may show it.
 */
export function redactUrlForLog(url: string): string {
  const origin = URL_ORIGIN.exec(url)?.[0] ?? ''
  const [target] = url.slice(origin.length).split('#', 1)
  const queryStart = target.indexOf('?')
  const path = queryStart === -1 ? target : target.slice(0, queryStart)
  let logged = `${origin.replace(USERINFO, '$1')}${loggedPath(path)}`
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
 * Renders a path for a log line.
 * @param path - The path as sent.
 * @returns The path with every segment but an endpoint word as `<id>`, and every
 *   segment after a search word or a filter as `<id>` too.
 */
function loggedPath(path: string): string {
  let searched = false
  return path
    .split('/')
    .map((segment): string => {
      if (segment === '') {
        return segment
      }
      const word = segment.toLowerCase()
      if (searched || !ENDPOINT_WORDS.has(word)) {
        return LOGGED_ID
      }
      searched = VALUE_INTRODUCERS.has(word)
      return segment
    })
    .join('/')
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
  const name = decodeQueryNameLikeParser(equals === -1 ? pair : pair.slice(0, equals))
  if (!PARAMETER_NAMES.has(name.toLowerCase())) {
    return LOGGED_VALUE
  }
  return equals === -1 ? name : `${name}=${LOGGED_VALUE}`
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
