import { Injectable } from '@nestjs/common'
import { createHash } from 'node:crypto'

interface CacheKeyInput {
  provider: string
  method: string
  /**
   * The upstream-relative path. Canonicalized here rather than trusted, so the
   * key can only ever be hashed from the same string the upstream URL is built
   * from.
   */
  path: string
  query: string
  /**
   * The bounded `Accept`, as produced by `normalizeAccept`. It has to be the
   * same value the outbound request carries, or the client steers the
   * representation without steering the key it is stored under.
   */
  accept?: string
  /** The bounded `Accept-Language`, as produced by `normalizeAcceptLanguage`. */
  acceptLanguage?: string
  /**
   * Parameter names excluded from the key, matched case-insensitively.
   *
   * This is the last line of defence, not the first: credential-shaped
   * parameters are deleted from the query before it ever reaches here. Anything
   * that is merely ignored while still being forwarded upstream is a cache
   * poisoning primitive - the client influences the response but not the key.
   */
  ignoreParams?: string[]
  /**
   * A version of the upstream resource the entry is pinned to (a Spotify
   * playlist's `snapshot_id`), appended to the canonical string. It changes
   * the key only, never the upstream URL. Must not contain a newline; the
   * caller validates it.
   */
  variant?: string
}

/**
 * Host used to run a candidate path through the very URL parser `fetch()` will
 * use. Never resolved and never contacted: `.invalid` is reserved by RFC 2606
 * so it cannot be registered by anyone.
 */
const CANONICALIZATION_HOST = 'path.invalid'

/** A `%` that does not begin a complete two-digit escape. */
const MALFORMED_ESCAPE = /%(?![0-9a-fA-F]{2})/

/** An escape that decodes to another `%`, so one decode pass would not settle it. */
const ENCODED_PERCENT = /%25/i

/**
 * Encoded path separators. `%5c` is one of them because the URL parser folds a
 * literal backslash into `/` for http(s) URLs.
 */
const ENCODED_SEPARATOR = /%2f|%5c/gi

/**
 * An RFC 3986 unreserved character. Its escape and the character itself are
 * defined as equivalent, and upstream routers decode it before matching.
 */
const UNRESERVED = /^[A-Za-z0-9\-._~]$/

/** A complete percent escape. */
const PERCENT_ESCAPE = /%([0-9a-fA-F]{2})/g

/** A segment meaning "this directory", in either spelling the URL parser accepts. */
const SINGLE_DOT_SEGMENT = /^(?:\.|%2e)$/i

/** A segment meaning "the parent directory", in any spelling the URL parser accepts. */
const DOUBLE_DOT_SEGMENT = /^(?:\.|%2e){2}$/i

/**
 * Why a path could not be canonicalized.
 *
 * Bounded so it can be logged or counted, and never shown to a client: every
 * refusal answers with the one shared refusal body, exactly like an unknown
 * provider.
 */
export type PathRefusal = 'percent-encoding' | 'traversal' | 'malformed'

/** The outcome of canonicalizing an upstream-relative path. */
export type CanonicalPath = { ok: true; path: string } | { ok: false; reason: PathRefusal }

/**
 * Canonicalizes an upstream-relative path into the single form every later
 * decision is made on: the provider path allowlist, the cache key and the
 * fetched upstream URL.
 *
 * This is the only authority on the shape of a path. Everything that used to
 * reshape one separately - the key builder collapsing slashes, the URL builder
 * stripping them, `fetch()` resolving dot segments on the wire - is folded in
 * here, because a guard that reads one form while the upstream serves another
 * is the whole bug class: `api.json/0.2/x/../user/login` was allow-listed as a
 * path under `/api.json/0.2/` and fetched as the Qobuz login endpoint.
 *
 * Percent-encoding is settled in exactly ONE decode pass, which is possible
 * only because ambiguous input is refused first: a path is refused when any `%`
 * does not begin a complete escape, and when any escape is `%25`. `%25` is the
 * only escape that can decode into another escape, so once it is gone a single
 * pass provably reaches a fixed point. Decoding repeatedly instead would be its
 * own vulnerability class - every extra pass invents a spelling no upstream
 * will ever perform, and `%252f` becomes a slash here that is not a slash
 * there. The price is that a proxied path cannot carry a literal `%`; no
 * allow-listed provider needs one.
 *
 * What the one pass decodes is the separators, `%2f` and `%5c`, and the escapes
 * of unreserved characters. The separators because upstreams decode them before
 * routing while the URL parser does not, which is how `user%2flogin` reached a
 * denied endpoint with our credential attached. The unreserved characters
 * because RFC 3986 defines `%65` and `e` as the same character, so `us%65r` is
 * `user` to the upstream router and was `us%65r` to the deny-list. Reserved
 * characters stay encoded: decoding those would change what the path means
 * rather than how it is spelled. A literal backslash is folded into `/` for the
 * mirror-image reason - the URL parser turns it into a separator on the wire,
 * so reading it as an ordinary character here would mean guarding a path that
 * is never fetched.
 *
 * Dot segments are then resolved, in the `%2e` spellings too, and a `..` that
 * would climb above the provider's base path is REFUSED rather than clamped.
 * The URL parser clamps it silently, which again leaves the guard and the wire
 * looking at different paths.
 *
 * The result is finally passed through the URL parser itself, so any rewriting
 * it would do on the wire (percent-encoding unsafe characters, dropping tabs
 * and newlines) happens here instead. That makes the canonical string a fixed
 * point: the fetched path is byte-identical to the string the cache key was
 * hashed from, and two spellings of one resource can no longer occupy two
 * entries.
 *
 * Idempotent: canonicalizing an already-canonical path returns it unchanged.
 * @param rawPath - The raw upstream-relative path, exactly as it arrived.
 * @returns The canonical path, without a leading slash, or the reason it is refused.
 */
export function canonicalizePath(rawPath: string): CanonicalPath {
  if (MALFORMED_ESCAPE.test(rawPath) || ENCODED_PERCENT.test(rawPath)) {
    return { ok: false, reason: 'percent-encoding' }
  }

  const decoded = rawPath
    .replace(ENCODED_SEPARATOR, '/')
    .replace(PERCENT_ESCAPE, (escape: string, hex: string): string => {
      const character = String.fromCharCode(Number.parseInt(hex, 16))
      return UNRESERVED.test(character) ? character : escape
    })
    .replace(/\\/g, '/')

  const parts = decoded.split('/')
  const segments: string[] = []
  for (const segment of parts) {
    // Dropping empty segments collapses runs of slashes and the leading slash
    // in one step. The controller slices after `/v1/<provider>/`, so
    // `/v1/lrclib//api//search` yields `/api//search` while the plain form
    // yields `api/search`: one upstream URL that used to hash to two keys.
    if (segment === '' || SINGLE_DOT_SEGMENT.test(segment)) {
      continue
    }
    if (DOUBLE_DOT_SEGMENT.test(segment)) {
      if (segments.length === 0) {
        return { ok: false, reason: 'traversal' }
      }
      segments.pop()
      continue
    }
    segments.push(segment)
  }

  // A trailing slash belongs to the path: `/2.0/` is the Last.fm endpoint and
  // `/2.0` is a redirect to it, and only the first matches the allowlist. A
  // trailing dot segment implies one, which is how the URL parser reads it too.
  const last = parts[parts.length - 1]
  const trailingSlash =
    segments.length > 0 &&
    (last === '' || SINGLE_DOT_SEGMENT.test(last) || DOUBLE_DOT_SEGMENT.test(last))

  let parsed: URL
  try {
    parsed = new URL(
      `https://${CANONICALIZATION_HOST}/${segments.join('/')}${trailingSlash ? '/' : ''}`,
    )
  } catch {
    return { ok: false, reason: 'malformed' }
  }

  // A path that moves the host, opens a query or opens a fragment is not a
  // path. The fragment case is the one that actually arrives: `a#b` would send
  // the injected credential parameters to the upstream as part of a fragment,
  // which is to say not at all, while the cache key counted them.
  if (parsed.host !== CANONICALIZATION_HOST || parsed.search !== '' || parsed.hash !== '') {
    return { ok: false, reason: 'malformed' }
  }

  return { ok: true, path: parsed.pathname.slice(1) }
}

/**
 * The media ranges `Accept` is folded to.
 *
 * A closed set rather than a length cap: the header is client-controlled and
 * participates in the cache key, so anything that preserves arbitrary values
 * still lets one caller mint unlimited distinct keys, each paid for with a
 * fresh upstream fetch on the SHARED credential. Edge rate limiting is keyed on
 * the URL and never sees a header, so nothing else bounds it.
 *
 * These are the ranges an allow-listed upstream actually varies its
 * representation on. Anything else folds to "no preference", which is the
 * honest description of what this proxy will ask for on the caller's behalf.
 */
const ACCEPT_MEDIA_RANGES: string[] = [
  'application/json',
  'application/xml',
  'text/xml',
  'text/html',
  'text/plain',
  'application/octet-stream',
]

/** A primary language subtag, in the two-letter ISO 639-1 shape. */
const LANGUAGE_SUBTAG = /^[a-z]{2}$/

/** Characters of a negotiation header parsed before the rest is discarded. */
const MAX_NEGOTIATION_CHARS = 256

/** Media ranges examined in an `Accept` header before the rest is discarded. */
const MAX_ACCEPT_RANGES = 16

/**
 * Folds an `Accept` header to the bounded value that enters the cache key.
 *
 * The caller must send this same value upstream. A normalization applied to the
 * key alone would be a cache-poisoning primitive: the client would influence
 * the representation the upstream returns while leaving the key it is stored
 * under unchanged.
 *
 * The first recognized media range wins, in the client's own preference order;
 * `q` values and other parameters are dropped, which is what keeps `q=0.9001`
 * from being a distinct key. An unrecognized or absent header returns
 * undefined, meaning "send no Accept at all" - the header's own default.
 * @param value - The raw `Accept` header value, if the client sent one.
 * @returns One of the known media ranges, or undefined for no preference.
 */
export function normalizeAccept(value?: string): string | undefined {
  if (value === undefined) {
    return undefined
  }

  for (const range of value.slice(0, MAX_NEGOTIATION_CHARS).split(',', MAX_ACCEPT_RANGES)) {
    const media = range.split(';')[0].trim().toLowerCase()
    if (ACCEPT_MEDIA_RANGES.includes(media)) {
      return media
    }
  }

  return undefined
}

/**
 * Folds an `Accept-Language` header to the bounded value that enters the cache
 * key, under the same must-match-what-is-sent rule as `normalizeAccept`.
 *
 * The primary subtag of the first tag survives and everything else is dropped,
 * so `en-GB`, `en-US;q=0.9, fr` and `en` are one entry rather than three, and
 * the 676 two-letter tags are the whole of the space a caller can address.
 * Region is dropped deliberately: no allow-listed upstream negotiates a
 * regional variant through this header - the ones that vary by locale take a
 * query parameter (`lang`, `l`) that the cache key already distinguishes.
 * @param value - The raw `Accept-Language` header value, if the client sent one.
 * @returns A two-letter primary subtag, or undefined for no preference.
 */
export function normalizeAcceptLanguage(value?: string): string | undefined {
  if (value === undefined) {
    return undefined
  }

  const first = value.slice(0, MAX_NEGOTIATION_CHARS).split(',', 1)[0] ?? ''
  const primary = first.split(';')[0].trim().toLowerCase().split('-')[0]

  return LANGUAGE_SUBTAG.test(primary) ? primary : undefined
}

/**
 * Orders two decoded query pairs by name, then by value.
 * @param a - The first pair.
 * @param b - The second pair.
 * @returns Negative, zero or positive, as for `Array.prototype.sort`.
 */
function compareQueryPairs(a: [string, string], b: [string, string]): number {
  if (a[0] < b[0]) {
    return -1
  }
  if (a[0] > b[0]) {
    return 1
  }
  if (a[1] < b[1]) {
    return -1
  }
  if (a[1] > b[1]) {
    return 1
  }
  return 0
}

/**
 * Re-serializes a query string with its pairs in the one order the cache key
 * is hashed in.
 *
 * The key always sorted its pairs; the forwarded query kept the client's order.
 * For distinct names that is harmless, but for a repeated name it is not:
 * `limit=100&limit=1` and `limit=1&limit=100` hashed to one key and fetched two
 * different URLs, and a last-wins upstream (radio-browser) answers those two
 * differently - so whichever ordering arrived first was served to callers who
 * sent the other. Forwarding this spelling makes one key mean one upstream URL
 * for the query, as it already did for the path.
 * @param query - A query string without a leading `?`.
 * @returns The same pairs, sorted, in `URLSearchParams` spelling.
 */
export function canonicalQueryOrder(query: string): string {
  const pairs = [...new URLSearchParams(query).entries()].sort(compareQueryPairs)
  return new URLSearchParams(pairs).toString()
}

function buildSortedQuery(query: string, ignoreParams: string[]): string {
  const ignore = new Set(ignoreParams.map((name) => name.toLowerCase()))
  const params = new URLSearchParams(query)

  const pairs: Array<[string, string]> = []
  for (const [name, value] of params.entries()) {
    if (ignore.has(name.toLowerCase())) {
      continue
    }
    pairs.push([name, value])
  }

  pairs.sort(compareQueryPairs)

  return pairs
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join('&')
}

/**
 * Pure canonicalization of a proxied request into a stable cache string.
 * HEAD is treated as GET; ignored params are dropped case-insensitively;
 * remaining params are sorted and re-encoded deterministically.
 * @param input - The request fields to canonicalize.
 * @returns The canonical, newline-delimited request string.
 * @throws Error when the path cannot be canonicalized.
 */
export function canonicalize(input: CacheKeyInput): string {
  const method = input.method.toUpperCase()
  const effectiveMethod = method === 'HEAD' ? 'GET' : method
  const canonicalPath = canonicalizePath(input.path)
  if (!canonicalPath.ok) {
    // Unreachable through the proxy, which refuses such a path long before a
    // key is built. Failing loudly rather than hashing the raw string is what
    // keeps a refused path from naming a cache entry if that order is ever
    // rearranged.
    throw new Error(`Refusing to key a path that is not canonical: ${canonicalPath.reason}`)
  }
  const sortedQuery = buildSortedQuery(input.query, input.ignoreParams ?? [])
  const accept = input.accept ?? ''
  const acceptLanguage = input.acceptLanguage ?? ''

  const canon = `${input.provider}\n${effectiveMethod}\n${canonicalPath.path}\n${sortedQuery}\naccept=${accept};accept-language=${acceptLanguage}`
  // Absent, the string is exactly what it was before variants existed, so no
  // unkeyed entry moves.
  return input.variant === undefined ? canon : `${canon}\nvariant=${input.variant}`
}

/**
 * Derive the namespaced Redis key for a canonical request string.
 *
 * The namespace moved from v1 to v2 with the credential-handling rework.
 * Entries written under v1 were built before client-supplied credential
 * parameters were stripped, so a v1 entry may have been fetched with a
 * caller's own key and cached for the whole fleet. Bumping the prefix
 * abandons them rather than relying on an operator remembering to flush.
 *
 * It moved from v3 to v4 when the response sweep was narrowed to the secrets
 * an upstream was given (CredentialRegistryService.responseSweep). A v3 entry
 * was masked under the old rule, every secret from four characters up, so it
 * may read `REDACTED` where another provider's key or a short key matched:
 * broken for every client, and a mark of where that value is. A hit replays an
 * entry as it was stored, so only a new prefix stops those from being served.
 * @param canon - The canonical request string.
 * @returns The `mapx:v4:`-prefixed SHA-256 cache key.
 */
export function cacheKeyFromCanon(canon: string): string {
  const hash = createHash('sha256').update(canon).digest('hex')
  return `mapx:v4:${hash}`
}

@Injectable()
export class CacheKeyService {
  /**
   * Canonicalizes the request and derives its Redis key.
   * @param input - The request fields used to build the canonical string.
   * @returns The namespaced Redis `key` and the underlying `canon` string.
   * @throws Error when the path cannot be canonicalized.
   */
  build(input: CacheKeyInput): { key: string; canon: string } {
    const canon = canonicalize(input)
    const key = cacheKeyFromCanon(canon)
    return { key, canon }
  }
}
