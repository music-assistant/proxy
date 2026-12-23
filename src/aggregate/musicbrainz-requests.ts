/**
 * The mirror requests an aggregate plan makes, spelled as Music Assistant's
 * MusicBrainz client spells them, so each answer can be keyed by the request MA
 * would have sent and is stored under the entry MA's own request would use.
 */

/** One request to the MusicBrainz web service. */
export interface MirrorRequest {
  /** Music Assistant's request key: `path?name=value&...`, sorted, without `fmt`. */
  key: string
  /** The path under the mirror's base URL, `ws/2/...`. */
  path: string
  /** The query, as a client would spell it on `/v1/musicbrainz/ws/2/...`. */
  query: string
  /** It carries the caller's own text (a URL to look up), which a failure may be about. */
  callerText?: boolean
}

/** The entities a URL lookup can link, by the relation name its `inc` asks for. */
export type LinkedEntity = 'artist' | 'release' | 'recording'

/** One page of a release group's releases: one capped listing per item. */
export const RELEASE_GROUP_PAGE_SIZE = '100'

/** One page of a barcode search, which lists every release of a product. */
const BARCODE_PAGE_SIZE = '100'

/** The lengths a barcode is zero-padded to, as Music Assistant queries it. */
const GTIN_LENGTHS = [8, 12, 13, 14, 15]

/**
 * Music Assistant's request key for a mirror request: the endpoint's path,
 * then its inline query pairs and the keyword parameters, sorted by name and
 * then value, values verbatim and `fmt` left out.
 * @param endpoint - The endpoint, with any inline query (`artist/<id>?inc=...`).
 * @param params - The keyword parameters.
 * @returns The key.
 */
export function requestKey(endpoint: string, params: Array<[string, string]> = []): string {
  const [path, inline] = splitEndpoint(endpoint)
  const pairs = [...inlinePairs(inline), ...params].filter(([name]) => name !== 'fmt')
  pairs.sort(([nameA, valueA], [nameB, valueB]) =>
    nameA === nameB ? compare(valueA, valueB) : compare(nameA, nameB),
  )
  return `${path}?${pairs.map(([name, value]) => `${name}=${value}`).join('&')}`
}

/**
 * The query Music Assistant sends to look a barcode up: the barcode as sent,
 * and its payload (without leading zeros) zero-padded to each GTIN length that
 * holds it, sorted as text.
 * @param barcode - The barcode as sent, 8 to 15 digits.
 * @returns `barcode:<value> OR barcode:<value>...`.
 */
export function barcodeQuery(barcode: string): string {
  const payload = barcode.replace(/^0+/, '')
  const forms = new Set([barcode])
  for (const length of GTIN_LENGTHS) {
    if (payload.length <= length) {
      forms.add(payload.padStart(length, '0'))
    }
  }
  return [...forms]
    .sort(compare)
    .map((form) => `barcode:${form}`)
    .join(' OR ')
}

/**
 * An artist's details.
 * @param id - The artist id.
 * @returns The request.
 */
export function artistRequest(id: string): MirrorRequest {
  return mirrorRequest(`artist/${id}?inc=aliases+tags+genres+url-rels`)
}

/**
 * A release's details.
 * @param id - The release id.
 * @returns The request.
 */
export function releaseRequest(id: string): MirrorRequest {
  return mirrorRequest(
    `release/${id}?inc=artist-credits+aliases+labels+release-groups+recordings+isrcs+url-rels+genres`,
  )
}

/**
 * A recording's details.
 * @param id - The recording id.
 * @returns The request.
 */
export function recordingRequest(id: string): MirrorRequest {
  return mirrorRequest(`recording/${id}?inc=artists+releases+isrcs+url-rels+genres`)
}

/**
 * What MusicBrainz links to a service URL.
 * @param url - The URL, verbatim.
 * @param entity - The kind of entity looked for.
 * @returns The request.
 */
export function urlRequest(url: string, entity: LinkedEntity): MirrorRequest {
  const request = mirrorRequest('url', [
    ['resource', url],
    ['inc', `${entity}-rels`],
  ])
  return { ...request, callerText: true }
}

/**
 * The releases carrying a barcode.
 * @param barcode - The barcode as sent.
 * @returns The request.
 */
export function barcodeRequest(barcode: string): MirrorRequest {
  return mirrorRequest('release', [
    ['query', barcodeQuery(barcode)],
    ['limit', BARCODE_PAGE_SIZE],
  ])
}

/**
 * The recordings carrying an ISRC.
 * @param isrc - The ISRC, uppercase.
 * @returns The request.
 */
export function isrcRequest(isrc: string): MirrorRequest {
  return mirrorRequest(`isrc/${isrc}?inc=isrcs+artist-credits+url-rels`)
}

/**
 * The first page of a release group's releases, as a complete browse asks for it.
 * @param releaseGroupId - The release group id.
 * @returns The request.
 */
export function releaseGroupRequest(releaseGroupId: string): MirrorRequest {
  return mirrorRequest('release', [
    ['release-group', releaseGroupId],
    ['inc', 'url-rels+media+release-groups'],
    ['limit', RELEASE_GROUP_PAGE_SIZE],
  ])
}

/**
 * Builds a request from an endpoint and keyword parameters. The inline query
 * stays as written, the keyword parameters are percent-encoded and `fmt=json`
 * follows, as Music Assistant's HTTP client sends them.
 * @param endpoint - The endpoint, with any inline query.
 * @param params - The keyword parameters.
 * @returns The request.
 */
function mirrorRequest(endpoint: string, params: Array<[string, string]> = []): MirrorRequest {
  const [path, inline] = splitEndpoint(endpoint)
  const encoded = new URLSearchParams([...params, ['fmt', 'json']]).toString()
  return {
    key: requestKey(endpoint, params),
    path: `ws/2/${path}`,
    query: inline === '' ? encoded : `${inline}&${encoded}`,
  }
}

/**
 * Splits an endpoint at its first `?`.
 * @param endpoint - The endpoint.
 * @returns The path and the inline query (empty when there is none).
 */
function splitEndpoint(endpoint: string): [string, string] {
  const at = endpoint.indexOf('?')
  return at === -1 ? [endpoint, ''] : [endpoint.slice(0, at), endpoint.slice(at + 1)]
}

/**
 * Splits an inline query into pairs: on `&`, then on the first `=`, verbatim.
 * @param inline - The inline query.
 * @returns The pairs.
 */
function inlinePairs(inline: string): Array<[string, string]> {
  return inline
    .split('&')
    .filter((pair) => pair !== '')
    .map((pair): [string, string] => {
      const at = pair.indexOf('=')
      return at === -1 ? [pair, ''] : [pair.slice(0, at), pair.slice(at + 1)]
    })
}

/**
 * Orders two strings as Python's `sorted` orders these ASCII keys and values.
 * @param a - One string.
 * @param b - The other.
 * @returns Negative, zero or positive.
 */
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
