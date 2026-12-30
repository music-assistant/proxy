import type { MinterKey, SecretName } from '../credentials/credential.types.js'
import type { PolicyTable } from './policy.types.js'

export type { MinterKey }

export type ProviderKey =
  | 'theaudiodb'
  | 'fanarttv'
  | 'lrclib'
  | 'tunein'
  | 'radioparadise'
  | 'itunes'
  | 'archive'
  | 'phishin'
  | 'radiobrowser'
  | 'applemusic'
  | 'lastfm'
  | 'acoustid'
  | 'qobuz'
  | 'spotify'
  | 'tidal'
  | 'musicbrainz'
  | 'wikipedia'
  | 'wikidata'

/**
 * How one shared secret is attached to an outbound upstream request.
 *
 * A provider declares a list of these; the strip list applied to the inbound
 * request is derived from the same declarations, so the set of names the proxy
 * injects and the set it refuses from clients can never drift apart.
 */
export type CredentialInjection =
  | { kind: 'query'; name: string; secret: SecretName }
  | { kind: 'header'; name: string; secret: SecretName }
  | { kind: 'bearer'; secret: SecretName }
  /**
   * `Authorization: Bearer` carrying the proxy's own app token, minted by the
   * named minter from its `exchange` secrets. Read at the moment of use; when the
   * minter holds no valid token the request fails with the proxy-owned 502.
   */
  | { kind: 'minted-bearer'; minter: MinterKey }

/** An error an upstream reports in a 2xx body (ProviderDefinition.errorInBody). */
export type BodyError = 'no-data' | 'rate-limited' | 'credential' | 'failed'

/**
 * One query a provider serves (ProviderDefinition.allowedQueries): each
 * parameter name it takes, with the pattern its decoded value must match.
 */
export type QueryShape = Readonly<Record<string, RegExp>>

export interface ProviderDefinition {
  key: ProviderKey
  /** For a provider with `hostSegments`, `{segment}` stands for the host segment. */
  baseUrl: string
  /**
   * For an upstream with one host per language: the first path segment must be
   * one of these, it takes the place of `{segment}` in `baseUrl`, and it is not
   * sent as part of the path. Any other first segment answers the shared refusal,
   * so a caller can only pick a listed host.
   */
  hostSegments?: readonly string[]
  /**
   * The cache policy, first match wins; the last row has no match and is the
   * provider's default. `TTL_FLOOR_<KEY>` overrides the default row's TTL only.
   */
  policies: PolicyTable
  /** TTL of a stored 404/410 for rows that state no negative TTL. */
  errorTtlSec: number
  /**
   * Bodies with which the upstream answers `200` for something it has nothing
   * on, such as fanart.tv's `{}` for an unknown id. Such an answer is stored like
   * a 404: for the row's negative TTL, with no stale window. Compared with the
   * whole body, surrounding whitespace aside.
   */
  noDataBodies?: string[]
  /**
   * Reads an error the upstream reports inside a `200` body, as Last.fm does.
   * `no-data` is stored like a `noDataBodies` answer; `rate-limited` is handled
   * as the upstream's 429, `credential` as its 401 and `failed` as its 503, none
   * of them stored.
   */
  errorInBody?: (body: Buffer) => BodyError | undefined
  /**
   * The most upstream requests a second one egress address may send (the
   * UpstreamPacer); unset for no limit beyond the budget.
   */
  upstreamPerSecond?: number
  /**
   * For an upstream that limits a client rather than an address (Wikimedia
   * counts per User-Agent, over all its hosts): every provider naming the same
   * group shares one `upstreamPerSecond` for the whole deployment, whatever
   * `UPSTREAM_EGRESS_ID` says, and a 429 to one of them rests them all. They
   * declare the same rate.
   */
  upstreamPaceGroup?: string
  /** Secrets injected server-side. Absent for anonymous providers. */
  credentials?: CredentialInjection[]
  /**
   * Path prefixes this provider will serve, matched against the canonical
   * path. When set, anything else is refused before a credential is attached,
   * so a shared key cannot be aimed at an arbitrary endpoint on the host.
   *
   * Mandatory for a credentialed provider - see `RegisteredProvider`, which
   * makes omitting one a compile error rather than a silent oracle.
   */
  allowedPathPrefixes?: string[]
  /**
   * Whole paths this provider will serve besides its prefixes, for a surface
   * whose sub-resources cannot all be admitted: Spotify serves a playlist and
   * its items, but not the per-user `/followers` under the same id. Tested
   * against the lower-cased canonical path with a leading slash, so each must
   * be anchored, case-insensitive, and have no `g` or `y` flag.
   */
  allowedPathPatterns?: RegExp[]
  /**
   * Path prefixes always refused, even when they match an allowed prefix.
   * Covers mutating and credential-bearing endpoints that upstreams expose
   * over GET, which no method filter can catch.
   */
  deniedPathPrefixes?: string[]
  /**
   * The only queries this provider serves, for an upstream whose endpoint also
   * serves what the proxy must not relay over GET (MediaWiki's `api.php` also
   * edits and logs in). A query must match one shape exactly: the same names,
   * each once, each value matching its pattern; anything else answers the
   * shared refusal. Tested against the stripped, canonically ordered query the
   * upstream is sent, so each pattern must be anchored and have no `g` or `y` flag.
   */
  allowedQueries?: readonly QueryShape[]
  /**
   * Path prefixes whose immediately following segment is credential material.
   *
   * Some upstreams spell their API key as a path segment rather than as a
   * parameter or a header: TheAudioDB v1 is `/api/v1/json/<key>/<endpoint>`.
   * A client that fills that position is presenting a credential of its own,
   * exactly as `?api_key=` does, and is refused for the same reasons - it would
   * otherwise be forwarded upstream, spend the caller's quota, and derive the
   * shared cache key from one caller's key.
   *
   * Declared per provider rather than guessed globally. A blanket
   * "high-entropy segment" heuristic would refuse the opaque identifiers that
   * are the normal traffic here: MusicBrainz IDs, Apple catalog ids,
   * archive.org identifiers. Only a provider that documents a key at a known
   * position can tell a credential from an id, so only a provider declares one.
   */
  credentialPathPrefixes?: string[]
  /**
   * Served only to the proxy's own composed endpoints (the aggregate), never on
   * `/v1/<provider>/...`, where it answers the shared 404 like an unknown key.
   */
  internal?: boolean
  /**
   * A 401, a 403, a 5xx or a failed fetch (the proxy's own 502, such as a timeout or a
   * network error) also starts a cool-down, and without a readable Retry-After
   * the rest doubles while the failures continue. For an upstream whose 401 or 403
   * is a firewall refusing the proxy and whose 5xx is an outage. Not for a request
   * that carries a caller's own text (InternalRequest.callerText). Anonymous
   * providers only: a credentialed provider's 401 or 403 is about our key.
   */
  coolDownOnFailure?: boolean
  /**
   * For an upstream that answers a moved item with a redirect that already
   * carries the item it moved to (MusicBrainz for a merged id). No redirect is
   * then followed, whatever origin it names: when this returns true its body
   * is the answer, as a `200`, so the move costs no second request; otherwise
   * the redirect is refused, which starts no cool-down.
   * @param from - The URL that was requested.
   * @param target - The URL the redirect names.
   * @param body - The redirect's own body.
   * @returns True when the redirect is such a move and the body is its item.
   */
  redirectIsAnswer?: (from: URL, target: URL, body: Buffer) => boolean
}

/**
 * A provider whose outbound requests carry one of our secrets.
 *
 * The allowlist is required, and required to be non-empty. Without one, every
 * path on the host is served: `theaudiodb` and `fanarttv` answered a garbage
 * path with the upstream's own 404 while an unknown or unconfigured provider
 * answered the shared refusal, and the difference in those two bodies told an
 * outsider which credentials this deployment holds. A shared app-level key also
 * has no business being aimed at a surface nobody listed.
 */
export type CredentialedProvider = ProviderDefinition & {
  credentials: CredentialInjection[]
  allowedPathPrefixes: [string, ...string[]]
}

/**
 * A provider that carries nothing of ours. It needs no allowlist for a
 * credential's sake: there is none to protect and no credential state to leak.
 * It declares one only where its host also serves what the proxy must not relay.
 */
export type AnonymousProvider = ProviderDefinition & { credentials?: undefined }

/**
 * A registry entry. The union is what enforces "every credentialed provider
 * declares a path allowlist" at compile time.
 */
export type RegisteredProvider = CredentialedProvider | AnonymousProvider

/**
 * A provider definition resolved against runtime configuration: the same shape,
 * with a `TTL_FLOOR_<KEY>` override already applied to the default policy row.
 *
 * Deliberately carries no secret values: the proxy reads them from the secret
 * registry at the moment of use, so plaintext never rides along in a
 * per-request object that gets logged, serialized or attached to an exception.
 */
export type ResolvedProvider = ProviderDefinition
