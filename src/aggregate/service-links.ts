import type { AggregateKind } from './aggregate-query.js'

/**
 * The services the aggregate sums up, and how their public URLs name an item,
 * as Music Assistant parses them (`helpers/uri.py`, with `valid_id`).
 */
export type ServiceDomain = 'spotify' | 'tidal' | 'deezer' | 'apple_music' | 'qobuz' | 'ytmusic'

/** An item a service URL names. */
export interface ServiceItem {
  service: ServiceDomain
  kind: AggregateKind
  id: string
}

/** What MusicBrainz links an item to on one service. */
export type ServiceLink =
  | { status: 'evidence'; id: string }
  | {
      status: 'linked'
      id: string
      url: string
      via: 'artist' | 'release' | 'recording' | 'release_group'
      release?: string
    }
  | { status: 'ambiguous'; ids: string[] }
  | { status: 'not_linked' }
  | { status: 'deferred' }

const DOMAINS: readonly string[] = ['spotify', 'tidal', 'deezer', 'apple_music', 'qobuz', 'ytmusic']

const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/
const DIGITS = /^[0-9]+$/
/** Share hosts whose path is `/{kind}/{id}`, after an optional `intl-` segment. */
const OPEN_HOSTS = new Map<string, ServiceDomain>([
  ['open.spotify.com', 'spotify'],
  ['open.qobuz.com', 'qobuz'],
  ['play.qobuz.com', 'qobuz'],
])
/** The kinds a path segment names on Spotify, Qobuz, Tidal and Deezer. */
const PATH_KINDS: Record<string, AggregateKind> = {
  artist: 'artist',
  album: 'album',
  track: 'track',
}
/** Deezer path segments that name an item type; only three of them are kinds. */
const DEEZER_TYPES = new Set(['track', 'album', 'artist', 'playlist', 'show', 'episode'])
const APPLE_HOSTS = new Set(['music.apple.com', 'itunes.apple.com', 'geo.itunes.apple.com'])
const APPLE_KINDS: Record<string, AggregateKind> = {
  album: 'album',
  artist: 'artist',
  song: 'track',
}

/** The entity a kind's links belong to, for `via`. */
const ENTITY_OF_KIND: Record<AggregateKind, 'artist' | 'release' | 'recording'> = {
  artist: 'artist',
  album: 'release',
  track: 'recording',
}

/** One current URL relation that names an item of the kind. */
interface Link {
  item: ServiceItem
  url: string
}

/**
 * Whether the aggregate sums up a service.
 * @param domain - A domain named in `services`.
 * @returns True for the six classified services.
 */
export function isServiceDomain(domain: string): domain is ServiceDomain {
  return DOMAINS.includes(domain)
}

/**
 * The artist, album or track a public service URL names. Hosts are compared in
 * lower case; a URL that does not fit, or whose id is not valid for the
 * service, names nothing.
 * @param url - The URL.
 * @returns The item, or undefined.
 */
export function parseServiceUrl(url: string): ServiceItem | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined
  }
  const host = parsed.hostname.toLowerCase()
  const path = parsed.pathname.split('/').filter((segment) => segment !== '')
  const item = parseByHost(host, path, parsed.searchParams)
  return item !== undefined && validId(item) ? item : undefined
}

/**
 * Sums up, per named service, what MusicBrainz links an item to.
 * @param input - What the plan found.
 * @returns One entry per classified domain, in the order named.
 */
export function summarizeServices(input: {
  kind: AggregateKind
  services: string[]
  urls: string[]
  /** The entity's body, when the evidence named one. */
  entity?: Record<string, unknown>
  /** Albums: the release group listing's body, `deferred`, or undefined when there is none. */
  listing?: Record<string, unknown> | 'deferred'
  complete: boolean
}): Record<string, ServiceLink> {
  const sent = input.urls.map(parseServiceUrl)
  const entityLinks = input.entity === undefined ? [] : currentLinks(input.entity, input.kind)
  const editionBody =
    input.kind === 'album' && input.listing !== undefined && input.listing !== 'deferred'
      ? singleDigitalEdition(input.listing)
      : undefined
  const edition =
    editionBody === undefined
      ? undefined
      : { id: String(editionBody.id), links: currentLinks(editionBody, input.kind) }
  const entityVia = ENTITY_OF_KIND[input.kind]
  // An incomplete plan never says that nothing links a service.
  const unlinked: ServiceLink = { status: input.complete ? 'not_linked' : 'deferred' }

  const summary: Record<string, ServiceLink> = {}
  for (const domain of input.services.filter(isServiceDomain)) {
    const evidence = sent.find((item) => item?.service === domain && item.kind === input.kind)
    if (evidence !== undefined) {
      summary[domain] = { status: 'evidence', id: evidence.id }
      continue
    }
    if (input.entity === undefined) {
      summary[domain] = unlinked
      continue
    }
    const own = linkOf(entityLinks, domain, entityVia)
    if (own !== undefined || input.kind !== 'album') {
      summary[domain] = own ?? unlinked
      continue
    }
    if (input.listing === 'deferred') {
      summary[domain] = { status: 'deferred' }
      continue
    }
    const viaEdition =
      edition === undefined ? undefined : linkOf(edition.links, domain, 'release_group')
    summary[domain] =
      viaEdition?.status === 'linked' && edition !== undefined
        ? { ...viaEdition, release: edition.id }
        : (viaEdition ?? unlinked)
  }
  return summary
}

/**
 * Whether a listed release has a digital medium.
 * @param release - The release as a listing gives it.
 * @returns True when a medium's format is Digital Media.
 */
export function hasDigitalMedium(release: Record<string, unknown>): boolean {
  const media = Array.isArray(release.media) ? release.media : []
  return media.some((medium) => isObject(medium) && medium.format === 'Digital Media')
}

/**
 * Whether a JSON value is an object.
 * @param value - The value.
 * @returns True for a non-null, non-array object.
 */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The status one service gets from a set of links.
 * @param links - The links.
 * @param domain - The service.
 * @param via - Where the links come from.
 * @returns linked for one distinct id, ambiguous for several, undefined for none.
 */
function linkOf(
  links: Link[],
  domain: ServiceDomain,
  via: 'artist' | 'release' | 'recording' | 'release_group',
): ServiceLink | undefined {
  const mine = links.filter((link) => link.item.service === domain)
  const ids = [...new Set(mine.map((link) => link.item.id))].sort()
  if (ids.length === 0) {
    return undefined
  }
  return ids.length === 1
    ? { status: 'linked', id: ids[0], url: mine[0].url, via }
    : { status: 'ambiguous', ids }
}

/**
 * The service items an entity's current URL relations name: `ended` is not
 * true, and the URL names an item of the kind.
 * @param entity - The entity's body.
 * @param kind - The kind of item.
 * @returns The links, in relation order.
 */
function currentLinks(entity: Record<string, unknown>, kind: AggregateKind): Link[] {
  const relations = Array.isArray(entity.relations) ? (entity.relations as unknown[]) : []
  const links: Link[] = []
  for (const relation of relations) {
    if (!isObject(relation) || relation.ended === true || !isObject(relation.url)) {
      continue
    }
    const url = relation.url.resource
    const item = typeof url === 'string' ? parseServiceUrl(url) : undefined
    if (item !== undefined && item.kind === kind && typeof url === 'string') {
      links.push({ item, url })
    }
  }
  return links
}

/**
 * The release group's single official digital edition, from a listing that
 * lists every release of the group.
 * @param listing - The listing's body.
 * @returns The edition, or undefined when the listing is partial or does not
 *   hold exactly one.
 */
function singleDigitalEdition(
  listing: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const releases = Array.isArray(listing.releases) ? listing.releases.filter(isObject) : []
  const count = typeof listing['release-count'] === 'number' ? listing['release-count'] : 0
  if (count > releases.length) {
    return undefined
  }
  const editions = releases.filter(
    (release) =>
      release.status === 'Official' && hasDigitalMedium(release) && typeof release.id === 'string',
  )
  return editions.length === 1 ? editions[0] : undefined
}

/**
 * Reads a URL by its host.
 * @param host - The host, lower case.
 * @param path - The path's non-empty segments.
 * @param query - The query.
 * @returns The item, before its id is checked, or undefined.
 */
function parseByHost(
  host: string,
  path: string[],
  query: URLSearchParams,
): ServiceItem | undefined {
  const service = OPEN_HOSTS.get(host)
  if (service !== undefined) {
    const segments = path[0]?.startsWith('intl-') === true ? path.slice(1) : path
    return byPath(service, segments)
  }
  if (host === 'tidal.com' || host === 'listen.tidal.com') {
    return byPath('tidal', path[0] === 'browse' ? path.slice(1) : path)
  }
  if (host === 'deezer.com' || host === 'www.deezer.com') {
    const at = path.slice(0, -1).findIndex((segment) => DEEZER_TYPES.has(segment))
    return at === -1 ? undefined : byPath('deezer', path.slice(at))
  }
  if (APPLE_HOSTS.has(host)) {
    return parseApple(path, query)
  }
  if (host === 'qobuz.com' || host === 'www.qobuz.com') {
    // /{locale}/album/{slug}/{id} and /{locale}/interpreter/{slug}/{id}
    // Some artist links end in a page name, not an id, so an artist id must be digits.
    const kind = path[1] === 'album' ? 'album' : path[1] === 'interpreter' ? 'artist' : undefined
    const id = path[3]
    return kind === undefined || id === undefined || (kind === 'artist' && !DIGITS.test(id))
      ? undefined
      : { service: 'qobuz', kind, id }
  }
  if (host === 'music.youtube.com') {
    return parseYouTubeMusic(path, query)
  }
  return undefined
}

/**
 * Reads `/{kind}/{id}`.
 * @param service - The service.
 * @param path - The segments from the kind on.
 * @returns The item, or undefined.
 */
function byPath(service: ServiceDomain, path: string[]): ServiceItem | undefined {
  const kind = PATH_KINDS[path[0] ?? '']
  return kind === undefined || path[1] === undefined ? undefined : { service, kind, id: path[1] }
}

/**
 * Reads an Apple Music or iTunes URL: `/{storefront}/{type}/.../{id}`, a track
 * as an album URL with `?i={id}`.
 * @param path - The path's segments.
 * @param query - The query.
 * @returns The item, or undefined.
 */
function parseApple(path: string[], query: URLSearchParams): ServiceItem | undefined {
  if (path.length < 3) {
    return undefined
  }
  const type = path[1]
  const trackId = query.get('i')
  if (type === 'album' && trackId !== null && trackId !== '') {
    return { service: 'apple_music', kind: 'track', id: trackId }
  }
  const kind = APPLE_KINDS[type]
  const last = path[path.length - 1]
  const id = last.startsWith('id') && DIGITS.test(last.slice(2)) ? last.slice(2) : last
  return kind === undefined ? undefined : { service: 'apple_music', kind, id }
}

/**
 * Reads a YouTube Music URL: a channel, a `watch?v=`, or an album's browse page.
 * @param path - The path's segments.
 * @param query - The query.
 * @returns The item, or undefined.
 */
function parseYouTubeMusic(path: string[], query: URLSearchParams): ServiceItem | undefined {
  const videoId = query.get('v')
  if (path[0] === 'channel' && path[1] !== undefined) {
    return { service: 'ytmusic', kind: 'artist', id: path[1] }
  }
  if (path[0] === 'watch' && videoId !== null && videoId !== '') {
    return { service: 'ytmusic', kind: 'track', id: videoId }
  }
  if (path[0] === 'browse' && path[1] !== undefined) {
    return { service: 'ytmusic', kind: 'album', id: path[1] }
  }
  return undefined
}

/**
 * Whether an id is valid for its service, as `valid_id` checks it.
 * @param item - The item.
 * @returns True for a 22-character Spotify id, digits on Tidal, Deezer and
 *   Apple Music, any Qobuz id, and an `MPRE` id for a YouTube Music album.
 */
function validId(item: ServiceItem): boolean {
  switch (item.service) {
    case 'spotify':
      return SPOTIFY_ID.test(item.id)
    case 'tidal':
    case 'deezer':
    case 'apple_music':
      return DIGITS.test(item.id)
    case 'qobuz':
      return true
    case 'ytmusic':
      return item.kind !== 'album' || item.id.startsWith('MPRE')
  }
}
