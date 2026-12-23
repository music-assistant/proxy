import { BadRequestException } from '@nestjs/common'
import { CredentialInjection } from '../providers/provider.types.js'
import {
  isDeniedClientHeader,
  isDeniedQueryParam,
  normalizeQueryParamName,
} from '../credentials/credential-names.js'
import type { MinterKey, SecretName } from '../credentials/credential.types.js'
import { NoUpstreamTokenError } from '../minting/no-upstream-token.error.js'

/**
 * Placeholder written in place of credential material in any text that may be
 * logged, persisted or attached to an exception.
 */
export const REDACTED = 'REDACTED'

/** The header a `bearer` credential is attached to. */
const BEARER_HEADER = 'authorization'

/**
 * The credential parameter and header names a provider injects server-side.
 * Produced by `injectedCredentialNames()` in the provider registry so the set
 * the proxy injects and the set it refuses from clients cannot drift apart.
 */
export interface InjectedNames {
  query: string[]
  header: string[]
}

/** One credential resolved to a concrete outbound name/value pair. */
export interface ResolvedInjection {
  name: string
  value: string
}

/** Injected credentials split by where they are attached to the request. */
export interface ResolvedInjections {
  query: ResolvedInjection[]
  headers: ResolvedInjection[]
}

const NO_INJECTED_NAMES: InjectedNames = { query: [], header: [] }

/**
 * Lower-cases a list of names into a set for case-insensitive membership tests.
 * Client-supplied names are compared case-insensitively everywhere: an upstream
 * that treats `api_key` and `API_KEY` as the same parameter would otherwise let
 * a case variant slip past a case-sensitive check.
 * @param names - The names to fold.
 * @returns A set of lower-cased names.
 */
function lowerSet(names: string[]): Set<string> {
  return new Set(names.map((name): string => name.toLowerCase()))
}

/**
 * Folds a list of query parameter names into the token set the inbound names
 * are compared against.
 *
 * Provider-injected names are matched with the same folding as the global
 * deny-list, so a near miss of a provider's own parameter (`client[]`,
 * `api+key`) cannot ride upstream alongside the value the proxy injects.
 * @param names - The parameter names to fold.
 * @returns A set of normalized name tokens.
 */
function normalizedQuerySet(names: string[]): Set<string> {
  return new Set(names.map(normalizeQueryParamName))
}

/**
 * Renders a client-supplied parameter name for the refusal message.
 *
 * Control characters are stripped so a name like `api_key%0a=` cannot forge a
 * line in whatever log the message ends up in. The matching fold is
 * deliberately NOT applied: the developer needs to see the name they sent.
 * @param name - The decoded parameter name as supplied by the client.
 * @returns The name, lower-cased and free of control characters.
 */
function displayParamName(name: string): string {
  return name
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .toLowerCase()
}

/**
 * Rejects a request that carries client-supplied credential material.
 *
 * Nothing a client sends may ever reach an upstream, override an injected
 * secret, enter a cache key or land in Redis, so a match is refused outright
 * rather than quietly dropped. The offending NAME is reported so a Music
 * Assistant developer can fix the call; the VALUE is never echoed, logged or
 * stored - it belongs to the caller, not to us.
 * @param headers - The inbound request headers, in any casing.
 * @param query - The raw inbound query string (without a leading `?`).
 * @param injected - The names this provider injects itself, refused on top of
 * the global deny-list so a provider-specific parameter cannot be overridden.
 * @throws BadRequestException when any denied header or query parameter is present.
 */
export function assertNoClientCredentials(
  headers: Record<string, string | string[] | undefined>,
  query: string,
  injected: InjectedNames = NO_INJECTED_NAMES,
): void {
  const offenders: string[] = []

  const injectedHeaders = lowerSet(injected.header)
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase()
    if (isDeniedClientHeader(lower) || injectedHeaders.has(lower)) {
      offenders.push(`header '${lower}'`)
    }
  }

  const injectedQuery = normalizedQuerySet(injected.query)
  const seen = new Set<string>()
  for (const [name] of new URLSearchParams(query).entries()) {
    // Deduplicated on the folded token, so `api_key`, `API_KEY` and `api_key `
    // are reported as the one credential they are.
    const token = normalizeQueryParamName(name)
    if (seen.has(token)) {
      continue
    }
    if (isDeniedQueryParam(name) || injectedQuery.has(token)) {
      seen.add(token)
      offenders.push(`query parameter '${displayParamName(name)}'`)
    }
  }

  if (offenders.length > 0) {
    throw new BadRequestException(
      `This proxy supplies its own upstream credentials and refuses client-supplied ones. ` +
        `Remove: ${offenders.join(', ')}`,
    )
  }
}

/**
 * Splits a canonical path into its segments, tolerating a leading slash.
 * @param canonicalPath - The canonical path, with or without a leading slash.
 * @returns The path segments, in order.
 */
function pathSegments(canonicalPath: string): string[] {
  return canonicalPath.replace(/^\/+/, '').split('/')
}

/**
 * Locates the segment a declared prefix marks as credential material.
 *
 * Matching is by whole segment and case-insensitive, on the CANONICAL path, so
 * the separator and dot-segment spellings `canonicalizePath` already settled
 * cannot walk a key past this: `api%2fv1%2fjson/KEY/x` and `api/v1/./json/KEY/x`
 * arrive here as the one form the upstream will be asked for.
 * @param canonicalPath - The canonical path, with or without a leading slash.
 * @param prefix - The declared prefix whose following segment carries the key.
 * @returns The index of the credential segment, or -1 when the prefix does not
 * match or nothing follows it.
 */
function credentialSegmentIndex(canonicalPath: string, prefix: string): number {
  const segments = pathSegments(canonicalPath)
  const prefixSegments = pathSegments(prefix).filter((segment): boolean => segment !== '')

  if (segments.length <= prefixSegments.length) {
    return -1
  }

  const matches = prefixSegments.every(
    (segment: string, index: number): boolean =>
      segments[index].toLowerCase() === segment.toLowerCase(),
  )
  if (!matches || segments[prefixSegments.length] === '') {
    return -1
  }

  return prefixSegments.length
}

/**
 * Lists the declared prefixes whose credential segment the client filled in.
 * @param canonicalPath - The canonical path, with or without a leading slash.
 * @param prefixes - The provider's declared credential path prefixes.
 * @returns The matched prefixes, as declared, in registry order.
 */
export function findPathCredentials(canonicalPath: string, prefixes: string[] = []): string[] {
  return prefixes.filter((prefix): boolean => credentialSegmentIndex(canonicalPath, prefix) !== -1)
}

/**
 * Replaces every client-supplied credential path segment with the placeholder.
 *
 * The refusal below must be loggable, and a path credential is the caller's
 * secret: `safePath` masks only OUR configured values, so without this the one
 * log line written about the refusal would carry the very value the refusal
 * exists to protect.
 * @param canonicalPath - The canonical path, with or without a leading slash.
 * @param prefixes - The provider's declared credential path prefixes.
 * @returns The path with each credential segment replaced by `REDACTED`.
 */
export function redactPathCredentials(canonicalPath: string, prefixes: string[] = []): string {
  const segments = pathSegments(canonicalPath)

  for (const prefix of prefixes) {
    const index = credentialSegmentIndex(canonicalPath, prefix)
    if (index !== -1) {
      segments[index] = REDACTED
    }
  }

  return segments.join('/')
}

/**
 * Rejects a request whose PATH carries client-supplied credential material.
 *
 * The header and query guards never saw this: the path is forwarded verbatim,
 * so a key sitting in it was spent upstream, hashed into the shared cache key
 * and written to the stored audit fields. Only a provider that documents a key
 * at a fixed position can declare one (see `credentialPathPrefixes`); there is
 * deliberately no global entropy heuristic, which would refuse the opaque ids
 * that make up normal traffic.
 *
 * The offending POSITION is reported and the value never is, matching the query
 * guard: the caller needs to know which segment to drop, and the segment is
 * their secret.
 * @param canonicalPath - The canonical path, with or without a leading slash.
 * @param prefixes - The provider's declared credential path prefixes.
 * @throws BadRequestException when a declared credential segment is present.
 */
export function assertNoPathCredential(canonicalPath: string, prefixes: string[] = []): void {
  const matched = findPathCredentials(canonicalPath, prefixes)
  if (matched.length === 0) {
    return
  }

  const offenders = matched.map((prefix): string => `path segment after '${prefix}'`)
  throw new BadRequestException(
    `This proxy supplies its own upstream credentials and refuses client-supplied ones. ` +
      `Remove: ${offenders.join(', ')}`,
  )
}

/**
 * Removes every credential-shaped parameter from a query string.
 *
 * Applied to EVERY provider, injecting or not: a provider that injects nothing
 * would otherwise forward a client's own third-party key verbatim to the
 * upstream, and cache it. Run before canonicalization so nothing
 * credential-shaped can reach the cache key, the stored `canon` field or the
 * stored `upstream` field. Matching folds the name first (case, padding,
 * control characters, array subscripts, separators) and matched parameters are
 * DELETED rather than overwritten, so no variant survives alongside the value
 * the proxy injects.
 *
 * The surviving parameters are re-serialized rather than sliced out of the
 * client's own bytes, so `~`, `'`, `(`, `)` and spaces come back in
 * `URLSearchParams` spelling rather than the client's. That is a deliberate
 * loss of fidelity, not an oversight: the cache key is hashed from the DECODED
 * pairs, so two equivalent spellings of one query already share a key, and
 * forwarding the client's bytes verbatim would let the spelling influence what
 * the upstream returns while leaving the key it is stored under unchanged -
 * the client-influences-response-but-not-key shape this whole module exists to
 * close. One canonical spelling keeps the fetched URL and the key that names it
 * in agreement, which is worth more than byte-exact echoing of a query.
 * @param query - The raw inbound query string (without a leading `?`).
 * @param extraNames - Provider-specific names to strip on top of the deny-list.
 * @returns The cleaned, re-serialized query string (empty when nothing remains).
 */
export function stripCredentialParams(query: string, extraNames: string[] = []): string {
  const extra = normalizedQuerySet(extraNames)
  const kept = new URLSearchParams()

  for (const [name, value] of new URLSearchParams(query).entries()) {
    if (isDeniedQueryParam(name) || extra.has(normalizeQueryParamName(name))) {
      continue
    }
    kept.append(name, value)
  }

  return kept.toString()
}

/**
 * Replaces the value of every credential-shaped parameter with a placeholder.
 *
 * Used to build the loggable/storable variant of an outbound URL after the
 * proxy has attached its own secrets: the injected names are redacted, and so
 * is anything else on the deny-list as a belt-and-braces pass.
 * @param query - The serialized outbound query string.
 * @param extraNames - The injected parameter names to redact on top of the deny-list.
 * @returns The query string with credential values replaced by `REDACTED`.
 */
export function redactCredentialParams(query: string, extraNames: string[] = []): string {
  const extra = normalizedQuerySet(extraNames)
  const out = new URLSearchParams()

  for (const [name, value] of new URLSearchParams(query).entries()) {
    const denied = isDeniedQueryParam(name) || extra.has(normalizeQueryParamName(name))
    out.append(name, denied ? REDACTED : value)
  }

  return out.toString()
}

/**
 * Resolves a provider's credential declarations into concrete outbound values.
 *
 * The secret is read through the supplied reader at the moment of use, so no
 * plaintext is carried around in a long-lived provider object. `bearer` is
 * expanded to an `authorization: Bearer <value>` header here, keeping the
 * scheme out of the provider registry.
 * @param credentials - The provider's credential declarations, if any.
 * @param readSecret - Reader for a configured secret value; expected to throw
 * when the secret is unconfigured (the provider should already have been
 * refused upstream of this call).
 * @param readMinted - Reader for a minter's current app token; undefined when it
 * holds no valid one.
 * @returns The injections split into query parameters and lower-cased headers.
 * @throws Whatever `readSecret` throws when a declared secret is unconfigured.
 * @throws NoUpstreamTokenError when a minted bearer has no valid token.
 */
export function resolveCredentialInjections(
  credentials: CredentialInjection[] | undefined,
  readSecret: (name: SecretName) => string,
  readMinted: (minter: MinterKey) => string | undefined = (): undefined => undefined,
): ResolvedInjections {
  const query: ResolvedInjection[] = []
  const headers: ResolvedInjection[] = []

  for (const credential of credentials ?? []) {
    if (credential.kind === 'minted-bearer') {
      const token = readMinted(credential.minter)
      if (token === undefined) {
        throw new NoUpstreamTokenError(credential.minter)
      }
      headers.push({ name: BEARER_HEADER, value: `Bearer ${token}` })
      continue
    }
    const value = readSecret(credential.secret)
    if (credential.kind === 'query') {
      query.push({ name: credential.name, value })
    } else if (credential.kind === 'header') {
      headers.push({ name: credential.name.toLowerCase(), value })
    } else {
      headers.push({ name: BEARER_HEADER, value: `Bearer ${value}` })
    }
  }

  return { query, headers }
}

/** What a provider's upstream is given of ours. */
export interface UpstreamSecrets {
  /** The static secrets its requests carry. */
  secrets: SecretName[]
  /** The minters whose app token its requests carry. */
  minters: MinterKey[]
}

/**
 * Names what a provider's upstream is given: the static secrets and the minted
 * app tokens its requests carry. Read from the same declarations
 * resolveCredentialInjections attaches, so what is swept from a response is
 * what was sent with the request. Names only: no value is read here.
 * @param credentials - The provider's credential declarations, if any.
 * @returns The secret names and minters; both empty for an anonymous provider.
 */
export function upstreamSecrets(credentials: CredentialInjection[] | undefined): UpstreamSecrets {
  const secrets: SecretName[] = []
  const minters: MinterKey[] = []
  for (const credential of credentials ?? []) {
    if (credential.kind === 'minted-bearer') {
      minters.push(credential.minter)
    } else {
      secrets.push(credential.secret)
    }
  }
  return { secrets, minters }
}
