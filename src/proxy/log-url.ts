import { REDACTED } from '../credentials/redaction.js'
import { PROVIDERS } from '../providers/provider-registry.js'

/** What a log line shows in place of a path segment that is not an endpoint word. */
export const LOGGED_ID = '<id>'

/** What a log line shows in place of a query value. */
export const LOGGED_VALUE = '<v>'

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

/** The scheme and host of an absolute URL. */
const URL_ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i

/**
 * Renders a URL for a log line without anything a caller looked up: each path
 * segment that is not an endpoint word becomes `<id>` and each query value
 * `<v>`. Parameter names stay, and so do the scheme and host of an absolute URL:
 * `/v1/spotify/v1/albums/<id>/tracks?market=<v>`.
 * @param url - An absolute URL, a request target or a bare path, with or without
 *   its query.
 * @returns The URL as a log line may show it.
 */
export function redactUrlForLog(url: string): string {
  const origin = URL_ORIGIN.exec(url)?.[0] ?? ''
  const [target] = url.slice(origin.length).split('#', 1)
  const queryStart = target.indexOf('?')
  const path = queryStart === -1 ? target : target.slice(0, queryStart)
  const loggedPath = path.split('/').map(loggedSegment).join('/')
  if (queryStart === -1) {
    return `${origin}${loggedPath}`
  }
  const loggedQuery = target
    .slice(queryStart + 1)
    .split('&')
    .map(loggedPair)
    .join('&')
  return `${origin}${loggedPath}?${loggedQuery}`
}

/**
 * Renders one path segment for a log line.
 * @param segment - The segment as sent.
 * @returns The segment when it is empty or an endpoint word, else `<id>`.
 */
function loggedSegment(segment: string): string {
  return segment === '' || ENDPOINT_WORDS.has(segment.toLowerCase()) ? segment : LOGGED_ID
}

/**
 * Renders one query pair for a log line.
 * @param pair - The pair as sent, `name=value`.
 * @returns The name with `<v>` as its value. A pair without `=` may be a bare
 *   value, so it is `<v>` as a whole.
 */
function loggedPair(pair: string): string {
  const equals = pair.indexOf('=')
  if (equals === -1) {
    return pair === '' ? pair : LOGGED_VALUE
  }
  return `${pair.slice(0, equals)}=${LOGGED_VALUE}`
}
