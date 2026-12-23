import { BadRequestException } from '@nestjs/common'
import { isDeniedQueryParam } from '../credentials/credential-names.js'

/** The kinds of item an aggregate describes. */
export type AggregateKind = 'artist' | 'album' | 'track'

const ALL_KINDS: readonly AggregateKind[] = ['artist', 'album', 'track']

/**
 * Whether a path segment names an aggregate kind.
 * @param value - The `:kind` segment.
 * @returns True for artist, album or track.
 */
export function isAggregateKind(value: string): value is AggregateKind {
  return (ALL_KINDS as readonly string[]).includes(value)
}

/**
 * Whether a value is shaped like a MusicBrainz id (a UUID, any letter case).
 * @param value - The value.
 * @returns True for a UUID string.
 */
export function isMusicBrainzId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value)
}

/** One item's evidence and options, validated and normalized. */
export interface AggregateQuery {
  kind: AggregateKind
  /** The item's own MusicBrainz id, as sent. */
  mbid?: string
  /** Albums only: the release group id, as sent. */
  rgid?: string
  /** Service URLs, verbatim, in lookup order. */
  urls: string[]
  /** Albums only: barcodes as sent, in lookup order. */
  barcodes: string[]
  /** Tracks only: ISRCs, uppercase, in lookup order. */
  isrcs: string[]
  /** The service domains named in `services`, in order, each once. */
  services: string[]
  /** `priority=low`: background work, for the fleet cap. */
  background: boolean
  /** `refresh=1`: a user's forced refresh. */
  refresh: boolean
  /** Albums only: false for `listing=0`, which leaves the release group listing out. */
  listing: boolean
  /** The normalized evidence: names the item for the refresh limit. */
  itemKey: string
}

/** How one query parameter is checked. */
interface ParamRule {
  kinds: readonly AggregateKind[]
  max: number
  /** The normalized value, or undefined when the value is invalid. */
  normalize: (value: string) => string | undefined
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ISRC = /^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$/
const BARCODE = /^[0-9]{8,15}$/
const SERVICE_ENTRY = /^[a-z_]{2,32}(?::[A-Za-z]{2})?$/
const MAX_URL_LENGTH = 512
const MAX_SERVICES = 10
/** The longest unknown parameter name a refusal repeats. */
const MAX_NAMED_LENGTH = 64

const RULES: Record<string, ParamRule> = {
  mbid: { kinds: ALL_KINDS, max: 1, normalize: checkUuid },
  rgid: { kinds: ['album'], max: 1, normalize: checkUuid },
  url: { kinds: ALL_KINDS, max: 3, normalize: normalizeUrl },
  barcode: {
    kinds: ['album'],
    max: 3,
    normalize: (value) => (BARCODE.test(value) ? value : undefined),
  },
  isrc: {
    kinds: ['track'],
    max: 3,
    normalize: (value) => (ISRC.test(value.toUpperCase()) ? value.toUpperCase() : undefined),
  },
  services: { kinds: ALL_KINDS, max: 1, normalize: normalizeServices },
  priority: {
    kinds: ALL_KINDS,
    max: 1,
    normalize: (value) => (value === 'low' ? value : undefined),
  },
  refresh: { kinds: ALL_KINDS, max: 1, normalize: (value) => (value === '1' ? value : undefined) },
  listing: { kinds: ['album'], max: 1, normalize: (value) => (value === '0' ? value : undefined) },
}

/** The parameters that count as evidence, in the order the item key lists them. */
const EVIDENCE = ['mbid', 'rgid', 'url', 'barcode', 'isrc'] as const

/** The evidence whose letter case does not tell two items apart. */
const CASE_INSENSITIVE_EVIDENCE: ReadonlySet<string> = new Set(['mbid', 'rgid'])

/**
 * Validates and normalizes an aggregate query.
 * @param kind - The path's kind.
 * @param rawQuery - The query string as received, without the `?`.
 * @returns The evidence and options.
 * @throws BadRequestException naming the parameter (never its value) for an
 *   unknown parameter, one the kind does not take, too many values, an empty
 *   or invalid value, or a query without evidence.
 */
export function parseAggregateQuery(kind: AggregateKind, rawQuery: string): AggregateQuery {
  const values = new Map<string, string[]>()
  for (const [name, value] of new URLSearchParams(rawQuery)) {
    const rule = Object.prototype.hasOwnProperty.call(RULES, name) ? RULES[name] : undefined
    if (rule === undefined) {
      throw new BadRequestException(`Unknown query parameter '${name.slice(0, MAX_NAMED_LENGTH)}'`)
    }
    if (!rule.kinds.includes(kind)) {
      throw new BadRequestException(`Query parameter '${name}' is not taken by kind '${kind}'`)
    }
    const list = values.get(name) ?? []
    if (list.length === rule.max) {
      throw new BadRequestException(`Too many values for query parameter '${name}'`)
    }
    const normalized = value === '' ? undefined : rule.normalize(value)
    if (normalized === undefined) {
      throw new BadRequestException(`Query parameter '${name}' has an empty or invalid value`)
    }
    list.push(normalized)
    values.set(name, list)
  }

  // A repeated value is used once, where it first appears.
  const all = (name: string): string[] => [...new Set(values.get(name) ?? [])]
  const one = (name: string): string | undefined => values.get(name)?.[0]
  if (EVIDENCE.every((name) => !values.has(name))) {
    throw new BadRequestException(
      'No evidence: send at least one of mbid, rgid, url, barcode or isrc',
    )
  }

  const itemKey = new URLSearchParams()
  for (const name of EVIDENCE) {
    for (const value of all(name)) {
      itemKey.append(name, CASE_INSENSITIVE_EVIDENCE.has(name) ? value.toLowerCase() : value)
    }
  }
  return {
    kind,
    mbid: one('mbid'),
    rgid: one('rgid'),
    urls: all('url'),
    barcodes: all('barcode'),
    isrcs: all('isrc'),
    // Markets are accepted and not used in v1.
    services: [...new Set((one('services')?.split(',') ?? []).map((entry) => entry.split(':')[0]))],
    background: one('priority') === 'low',
    refresh: one('refresh') === '1',
    listing: one('listing') !== '0',
    itemKey: itemKey.toString(),
  }
}

/**
 * Checks a MusicBrainz id, which is used verbatim: its letter case is part of
 * the request key Music Assistant looks the answer up under.
 * @param value - The value sent.
 * @returns The value, or undefined when it is not a UUID.
 */
function checkUuid(value: string): string | undefined {
  return UUID.test(value) ? value : undefined
}

/**
 * Checks a service URL, which is used verbatim.
 * @param value - The value sent.
 * @returns The value, or undefined unless it is an http(s) URL of at most 512
 *   characters without credentials.
 */
function normalizeUrl(value: string): string | undefined {
  if (value.length > MAX_URL_LENGTH) {
    return undefined
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return undefined
  }
  return carriesCredentials(url) ? undefined : value
}

/**
 * Whether a URL carries credentials: userinfo, or a parameter the credential
 * guard refuses, in its query or its fragment (where OAuth puts a token).
 * @param url - The parsed URL.
 * @returns True when it does.
 */
function carriesCredentials(url: URL): boolean {
  if (url.username !== '' || url.password !== '') {
    return true
  }
  // A fragment carries its parameters bare (`#access_token=`) or after a
  // route (`#/callback?access_token=`).
  const fragment = url.hash.slice(1)
  const names = [
    ...url.searchParams.keys(),
    ...new URLSearchParams(fragment).keys(),
    ...new URLSearchParams(fragment.slice(fragment.indexOf('?') + 1)).keys(),
  ]
  return names.some((name) => isDeniedQueryParam(name))
}

/**
 * Checks a `services` list: at most 10 `domain[:market]` entries.
 * @param value - The value sent.
 * @returns The value, or undefined when an entry is empty or malformed.
 */
function normalizeServices(value: string): string | undefined {
  const entries = value.split(',')
  if (entries.length > MAX_SERVICES || !entries.every((entry) => SERVICE_ENTRY.test(entry))) {
    return undefined
  }
  return value
}
