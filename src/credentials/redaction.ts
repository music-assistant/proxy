import { SECRETS } from './credential-catalog.js'
import { decodeQueryNameLikeParser, isDeniedQueryParam } from './credential-names.js'

/** Placeholder written wherever credential material is removed. */
export const REDACTED = 'REDACTED'

/**
 * Values shorter than this are never masked. Masking a one- or two-character
 * value would shred unrelated text everywhere it happened to occur, which is
 * both useless and actively misleading in a log.
 */
const MIN_MASKABLE_LENGTH = 4

/**
 * Values shorter than this are not swept out of an upstream's response
 * (CredentialRegistryService.responseSweep). Logs, exceptions, Sentry events
 * and cache audit fields keep the lower MIN_MASKABLE_LENGTH.
 *
 * A response is read by a client, so sweeping it answers a question: a client
 * that gets an upstream to repeat its own text sees `REDACTED` exactly where
 * that text is one of the values. For a long random key that question cannot be
 * put often enough to matter. For a six-digit key it can, thousands of
 * candidates to a request. The same six digits also turn up by chance inside
 * ordinary ids and timestamps, where masking them breaks the body for every
 * client and marks where the key is. A minter accepts no token shorter than
 * this (MIN_TOKEN_LENGTH is defined as this value), so every minted token is
 * swept.
 */
export const MIN_RESPONSE_SWEEP_LENGTH = 16

/**
 * Escapes regular-expression metacharacters so a secret value containing them
 * is matched literally rather than compiled as a pattern.
 * @param value - The raw string to embed in a pattern.
 * @returns The escaped string.
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Reads every catalogued secret's configured value out of an env-like source.
 * Values that are absent, blank or too short to mask safely are skipped.
 * @param env - The environment to read from (process.env or a test double).
 * @returns The configured secret values, deduplicated.
 */
export function collectSecretValues(env: Record<string, string | undefined>): string[] {
  const values = new Set<string>()
  const add = (value: string | undefined): void => {
    if (value !== undefined && value.trim() !== '' && value.length >= MIN_MASKABLE_LENGTH) {
      values.add(value)
    }
  }

  for (const definition of Object.values(SECRETS)) {
    add(env[definition.envVar])
  }
  for (const value of collectProxyOwnSecretValues(env)) {
    add(value)
  }

  return [...values]
}

/**
 * Secret values that only exist at runtime: the proxy's minted upstream app
 * tokens. A value is added before it is first used, and a superseded token
 * stays masked long after it stopped being valid, so a token that turns up in
 * a late log line is still caught. Each minter's current token is pinned and
 * never evicted; the retired ones form a history bounded by
 * MAX_RUNTIME_SECRET_VALUES, oldest dropped first. A redactor scans for every
 * value it covers, so an unbounded set would grow that cost for the life of the
 * process; the oldest of 64 tokens is a day or more past its expiry at normal
 * lifetimes.
 *
 * Every value belongs to the slot (the minter) that sends it. The redactors for
 * text no client reads cover every slot: `scrubText` (logs, exceptions, Sentry)
 * and CredentialRegistryService.redact (logs, cache audit fields). A response
 * sweep (CredentialRegistryService.responseSweep) asks for the slots its
 * upstream is sent and gets those values only. Each rebuilds its matcher when
 * `version` moves, so adding a value is enough to mask it from then on.
 */
export class SecretValueSet {
  /**
   * @param limit - How many values to keep; the oldest is dropped past it.
   */
  constructor(private readonly limit: number = MAX_RUNTIME_SECRET_VALUES) {}

  /** Retired values and the slots that sent each, oldest first; bounded by `limit`. */
  private readonly entries = new Map<string, Set<string>>()
  /** The current value of each slot (one per minter); never evicted. */
  private readonly pinned = new Map<string, string>()
  /**
   * Values in use by an in-flight request: for each, how many requests of each
   * slot hold it.
   */
  private readonly held = new Map<string, Map<string, number>>()
  private changes = 0

  /**
   * Adds a retired value of `slot` to mask. Values too short to mask safely are
   * ignored.
   * @param value - The secret value.
   * @param slot - The owner, e.g. a minter key.
   * @returns True when the value is now masked, false when it was too short.
   */
  add(value: string, slot: string): boolean {
    if (value.length < MIN_MASKABLE_LENGTH) {
      return false
    }
    const owners = this.entries.get(value)
    if (owners !== undefined) {
      if (!owners.has(slot)) {
        owners.add(slot)
        this.changes += 1
      }
      return true
    }
    this.entries.set(value, new Set([slot]))
    if (this.entries.size > this.limit) {
      // A Map iterates in insertion order: the first is the oldest.
      this.entries.delete(this.entries.keys().next().value as string)
    }
    this.changes += 1
    return true
  }

  /**
   * Makes `value` the current value of `slot`, masked until it is replaced, and
   * moves the slot's previous value into the bounded history. A current token
   * must never be evicted by other slots' churn: a short-lived token refreshed
   * every few seconds would otherwise push a long-lived one out of the history
   * while it is still in use.
   * @param slot - The owner, e.g. a minter key.
   * @param value - The new current value.
   * @returns True when the value is now masked, false when it was too short.
   */
  pin(slot: string, value: string): boolean {
    if (value.length < MIN_MASKABLE_LENGTH) {
      return false
    }
    const previous = this.pinned.get(slot)
    if (previous === value) {
      return true
    }
    this.pinned.set(slot, value)
    this.changes += 1
    if (previous !== undefined) {
      this.add(previous, slot)
    }
    return true
  }

  /**
   * The masked values: the retired history, oldest first, then the current
   * value of each slot.
   * @param slots - The owners to answer for; every value when omitted.
   * @returns A snapshot.
   */
  values(slots?: readonly string[]): string[] {
    return [...new Set([...this.retired(slots), ...this.current(slots)])]
  }

  /**
   * The values an upstream can still have been sent: each slot's current value,
   * the few most recently retired (a request may have gone out just before a
   * refresh) and those an in-flight request holds. These are also matched in
   * escaped spellings (see buildEscapedValueMatcher), which is too costly to do
   * for the whole history.
   * @param slots - The owners to answer for; every value when omitted.
   * @returns A snapshot.
   */
  active(slots?: readonly string[]): string[] {
    const held: string[] = []
    for (const [value, holders] of this.held) {
      if (slots === undefined || slots.some((slot): boolean => holders.has(slot))) {
        held.push(value)
      }
    }
    return [
      ...new Set([
        ...this.retired(slots).slice(-ACTIVE_RETIRED_VALUES),
        ...this.current(slots),
        ...held,
      ]),
    ]
  }

  /**
   * Keeps a value in active() while a request that sent it is in flight, until
   * its response has been sanitized: a slow request can outlive any number of
   * rotations, its own minter's or another's. The usual held value is the current
   * one, already active, so holding it changes nothing and costs no rebuild.
   * @param value - The value the request sent.
   * @param slot - The owner whose request sent it, e.g. a minter key.
   * @returns Releases the hold; call it once, when the response is sanitized.
   */
  hold(value: string, slot: string): () => void {
    let holders = this.held.get(value)
    if (holders === undefined) {
      holders = new Map<string, number>()
      this.held.set(value, holders)
    }
    const count = holders.get(slot) ?? 0
    holders.set(slot, count + 1)
    if (count === 0 && this.pinned.get(slot) !== value) {
      this.changes += 1
    }
    let released = false
    return (): void => {
      if (released) {
        return
      }
      released = true
      const live = this.held.get(value)
      const remaining = (live?.get(slot) ?? 1) - 1
      if (remaining > 0) {
        live?.set(slot, remaining)
        return
      }
      live?.delete(slot)
      if (live?.size === 0) {
        this.held.delete(value)
      }
      if (this.pinned.get(slot) !== value) {
        this.changes += 1
      }
    }
  }

  /**
   * Moves every time the values change; redactors compare it to know when to
   * rebuild.
   * @returns The change counter.
   */
  get version(): number {
    return this.changes
  }

  /**
   * The retired values, oldest first.
   * @param slots - The owners to answer for; every value when omitted.
   * @returns A snapshot.
   */
  private retired(slots?: readonly string[]): string[] {
    if (slots === undefined) {
      return [...this.entries.keys()]
    }
    const out: string[] = []
    for (const [value, owners] of this.entries) {
      if (slots.some((slot): boolean => owners.has(slot))) {
        out.push(value)
      }
    }
    return out
  }

  /**
   * The current value of each slot.
   * @param slots - The owners to answer for; every slot when omitted.
   * @returns A snapshot.
   */
  private current(slots?: readonly string[]): string[] {
    if (slots === undefined) {
      return [...this.pinned.values()]
    }
    const out: string[] = []
    for (const slot of slots) {
      const value = this.pinned.get(slot)
      if (value !== undefined) {
        out.push(value)
      }
    }
    return out
  }
}

/** How many recently retired values SecretValueSet.active() includes. */
export const ACTIVE_RETIRED_VALUES = 4

/**
 * Hex digit as a case-insensitive character class.
 * @param digit - A hex digit.
 * @returns The class.
 */
function hexDigitClass(digit: string): string {
  const lower = digit.toLowerCase()
  const upper = digit.toUpperCase()
  return lower === upper ? lower : `[${lower}${upper}]`
}

/**
 * Builds one matcher for a set of token values in any spelling an upstream
 * could echo them in: each character literally, as a JSON `\\u00XX` escape, as
 * a percent escape `%XX` (any hex case, which covers both URL and form
 * encoding), and a slash also as JSON's `\\/`, in any mix.
 *
 * Listing spellings one by one does not converge, because an encoder may
 * escape any character; matching per character does. Applied only to the
 * values an upstream may actually have been sent (SecretValueSet.active), so
 * the pattern stays small. The characters are ASCII (tokens are RFC 6750
 * b64token), so the same pattern runs over a body decoded as latin1, which
 * maps every byte to one character and back, leaving every other byte intact.
 * @param values - The values.
 * @returns A global regex, or undefined when there is nothing to match.
 */
export function buildEscapedValueMatcher(values: string[]): RegExp | undefined {
  const maskable = values
    .filter((value) => value.length >= MIN_MASKABLE_LENGTH)
    .sort((a, b) => b.length - a.length)
  if (maskable.length === 0) {
    return undefined
  }
  const charPattern = (char: string): string => {
    const hex = char.charCodeAt(0).toString(16).padStart(2, '0')
    const hexClass = [...hex].map(hexDigitClass).join('')
    const forms = [escapeRegExp(char), `\\\\u00${hexClass}`, `%${hexClass}`]
    if (char === '/') {
      forms.push('\\\\/')
    }
    return `(?:${forms.join('|')})`
  }
  return new RegExp(maskable.map((value) => [...value].map(charPattern).join('')).join('|'), 'g')
}

/** How many minted tokens stay masked; see SecretValueSet. */
export const MAX_RUNTIME_SECRET_VALUES = 64

/** The process-wide runtime secret values (see SecretValueSet). */
export const runtimeSecretValues = new SecretValueSet()

/** Settings whose value is a connection URL that may embed a password. */
const CONNECTION_URL_SETTINGS = [
  'REDIS_URL',
  'STATE_REDIS_URL',
  'DATABASE_URL',
  'DATABASE_REPLICA_URL',
  'MIGRATE_DATABASE_URL',
] as const

/**
 * Every setting `collectProxyOwnSecretValues` reads. Exported so a caller that
 * builds the env-like input from ConfigService, rather than process.env, passes
 * all of them: CredentialRegistryService does, and its `redact` is the one the
 * request path uses on log lines and cache audit fields.
 */
export const PROXY_OWN_SECRET_SETTINGS: readonly string[] = [
  'AUTH_SIGNING_JWK',
  'IP_HASH_SALT',
  ...CONNECTION_URL_SETTINGS,
]

/**
 * Reads the proxy's own secrets: values that are not upstream provider
 * credentials, so they are not in the catalog, but must never be logged either.
 *
 * - `AUTH_SIGNING_JWK`, both as the raw string and as its private `d` member,
 *   so the key is caught whether something echoes the setting or the parsed key.
 * - `IP_HASH_SALT`.
 * - The password embedded in each connection URL, raw and percent-decoded.
 *
 * Never throws: a malformed JWK or URL simply contributes what can be read.
 * @param env - The environment to read from.
 * @returns The values, possibly with duplicates and short values.
 */
export function collectProxyOwnSecretValues(env: Record<string, string | undefined>): string[] {
  const values: string[] = []

  const jwk = env.AUTH_SIGNING_JWK
  if (jwk !== undefined && jwk.trim() !== '') {
    values.push(jwk)
    try {
      const d = (JSON.parse(jwk) as { d?: unknown } | null)?.d
      if (typeof d === 'string') {
        values.push(d)
      }
    } catch {
      // Unparsable: the raw string above is still masked, and the auth module
      // refuses to boot on it.
    }
  }

  const salt = env.IP_HASH_SALT
  if (salt !== undefined) {
    values.push(salt)
  }

  for (const setting of CONNECTION_URL_SETTINGS) {
    const url = env[setting]
    if (url === undefined || url.trim() === '') {
      continue
    }
    values.push(...connectionUrlPasswords(url))
  }

  return values
}

/**
 * Builds a replacer that masks each supplied value wherever it appears.
 * Values are matched longest-first so that when one secret contains another,
 * the longer match wins and no fragment of it survives.
 * @param values - The literal values to mask.
 * @returns A function replacing every occurrence with the redaction placeholder.
 */
export function buildRedactor(values: string[]): (text: string) => string {
  const pattern = buildLiteralPattern(values)
  return pattern === undefined
    ? (text: string): string => text
    : (text: string): string => maskMatches(text, [pattern])
}

/**
 * One global regex matching any of the values literally, longest first.
 * @param values - The values.
 * @returns The regex, or undefined when no value is long enough to mask.
 */
export function buildLiteralPattern(values: string[]): RegExp | undefined {
  const maskable = values
    .filter((value) => value.length >= MIN_MASKABLE_LENGTH)
    .sort((a, b) => b.length - a.length)
  return maskable.length === 0 ? undefined : new RegExp(maskable.map(escapeRegExp).join('|'), 'g')
}

/** A matched span, end exclusive. */
type Span = [start: number, end: number]

/**
 * Every span any of the patterns matches in the ORIGINAL text, overlaps merged.
 *
 * Finding all matches before replacing any is what makes several matchers safe
 * together: replacing one match first can break an overlapping one (a literal
 * value inside an escaped token's spelling, say), and the broken remainder would
 * then match nothing and pass through. Merged, the union is masked as one span.
 * @param text - The text, or a buffer decoded as latin1.
 * @param patterns - Global regexes; undefined ones are skipped.
 * @returns Sorted, non-overlapping spans.
 */
export function matchedSpans(text: string, patterns: Array<RegExp | undefined>): Span[] {
  const spans: Span[] = []
  for (const pattern of patterns) {
    if (pattern === undefined) {
      continue
    }
    pattern.lastIndex = 0
    for (const match of text.matchAll(pattern)) {
      if (match[0].length > 0) {
        spans.push([match.index, match.index + match[0].length])
      }
    }
  }
  spans.sort((a, b) => a[0] - b[0])
  const merged: Span[] = []
  for (const span of spans) {
    const last = merged[merged.length - 1]
    if (last !== undefined && span[0] <= last[1]) {
      last[1] = Math.max(last[1], span[1])
    } else {
      merged.push([span[0], span[1]])
    }
  }
  return merged
}

/**
 * Replaces every span any pattern matches with the placeholder, in one pass.
 * @param text - The text.
 * @param patterns - Global regexes; undefined ones are skipped.
 * @returns The masked text, or the same string when nothing matched.
 */
export function maskMatches(text: string, patterns: Array<RegExp | undefined>): string {
  const spans = matchedSpans(text, patterns)
  if (spans.length === 0) {
    return text
  }
  let out = ''
  let copied = 0
  for (const [start, end] of spans) {
    out += text.slice(copied, start) + REDACTED
    copied = end
  }
  return out + text.slice(copied)
}

/**
 * The byte counterpart of maskMatches. The patterns run over the body decoded
 * as latin1, which maps each byte to exactly one character, so span indexes are
 * byte offsets and every byte outside a span is copied untouched.
 * @param body - The body.
 * @param patterns - Global regexes over ASCII values; undefined ones are skipped.
 * @returns The very same buffer when nothing matched, else a masked copy.
 */
export function maskBufferMatches(body: Buffer, patterns: Array<RegExp | undefined>): Buffer {
  if (body.length === 0 || patterns.every((pattern) => pattern === undefined)) {
    return body
  }
  const spans = matchedSpans(body.toString('latin1'), patterns)
  if (spans.length === 0) {
    return body
  }
  const placeholder = Buffer.from(REDACTED, 'utf8')
  const pieces: Buffer[] = []
  let copied = 0
  for (const [start, end] of spans) {
    pieces.push(body.subarray(copied, start), placeholder)
    copied = end
  }
  pieces.push(body.subarray(copied))
  return Buffer.concat(pieces)
}

/**
 * Builds a replacer that masks each supplied value inside a raw byte buffer.
 *
 * Deliberately NOT `buildRedactor` applied to `body.toString('utf8')`. Decoding
 * a binary body - artwork, an `archive` download - replaces every byte sequence
 * that is not valid UTF-8 with U+FFFD, and re-encoding that decoded string is
 * what the proxy would then return to the client AND write to the cache. A body
 * that merely happened to contain the secret's bytes came back corrupted
 * everywhere else. Matching and splicing therefore both run on bytes, so every
 * byte outside a match survives exactly.
 *
 * The placeholder is SPLICED in, not padded to the matched length. Padding has
 * no length to pad to: a value only has to be `MIN_MASKABLE_LENGTH` characters
 * to be maskable, which is shorter than the placeholder, so a same-length
 * rewrite is not always possible. Splicing is safe because nothing downstream
 * asserts the original length - `filterStoredResponseHeaders` keeps neither
 * `content-length` nor `content-range` - and because the spliced body is the
 * one that is both returned and stored, so a later cache hit replays byte for
 * byte what the miss returned. Byte-transparency is a promise about bodies the
 * proxy passes through untouched, and a body containing one of our secrets is
 * by definition not one of those.
 *
 * Values are matched longest-first at the leftmost position, which is the order
 * `buildRedactor`'s alternation already gives them, so when one secret contains
 * another the longer wins and no fragment of it survives.
 * @param values - The literal values to mask.
 * @returns A function returning the original buffer when nothing matched, or a masked copy.
 */
export function buildBufferRedactor(values: string[]): (body: Buffer) => Buffer {
  const needles = values
    .filter((value) => value.length >= MIN_MASKABLE_LENGTH)
    .map((value) => Buffer.from(value, 'utf8'))
    .sort((a, b) => b.length - a.length)

  if (needles.length === 0) {
    return (body: Buffer): Buffer => body
  }

  const placeholder = Buffer.from(REDACTED, 'utf8')

  return (body: Buffer): Buffer => {
    // One native indexOf scan per needle, advanced as the cursor moves, rather
    // than comparing every needle at every offset: a cacheable body can be
    // megabytes and this runs on the response path.
    const nextAt = needles.map((needle): number => body.indexOf(needle))
    const pieces: Buffer[] = []
    let copiedTo = 0

    for (;;) {
      let bestNeedle = -1
      for (let index = 0; index < needles.length; index += 1) {
        if (nextAt[index] >= 0 && nextAt[index] < copiedTo) {
          nextAt[index] = body.indexOf(needles[index], copiedTo)
        }
        if (nextAt[index] < 0) {
          continue
        }
        // Strictly earlier only: needles are sorted longest-first, so on a tie
        // the longer one is already held and keeps the position.
        if (bestNeedle < 0 || nextAt[index] < nextAt[bestNeedle]) {
          bestNeedle = index
        }
      }

      if (bestNeedle < 0) {
        break
      }

      pieces.push(body.subarray(copiedTo, nextAt[bestNeedle]), placeholder)
      copiedTo = nextAt[bestNeedle] + needles[bestNeedle].length
    }

    // Nothing matched, so hand back the very same object: the proxy treats
    // buffer identity as proof that a body was passed through untouched.
    if (copiedTo === 0) {
      return body
    }

    pieces.push(body.subarray(copiedTo))
    return Buffer.concat(pieces)
  }
}

/**
 * One `name=value` pair of a query string, wherever one appears in the text.
 *
 * The name stops at `=` and the value at the next separator, so the pair is
 * recognized by shape rather than by a list of spellings - which is what lets
 * the fold below decide whether it is credential material. `?` is excluded from
 * the name so that the first parameter of a URL is matched by the `?` that
 * introduces it rather than swallowed into a name beginning at the start of the
 * text.
 */
const QUERY_PARAM_PAIR = /(^|[?&])([^=&#?\s]+)=(?:[^&#\s]*)/g

/**
 * Masks the value of every credential-shaped query parameter in a URL or a bare
 * query string, preserving the parameter name so the shape of the request
 * stays readable.
 *
 * Matching runs through `isDeniedQueryParam`, the same fold the inbound guard
 * refuses on. Matching literal names instead is how the two drifted apart:
 * `api_key%20=`, `%20api_key=`, `api+key=`, `api_key[]=` and `api_key[0]=` were
 * each correctly refused with a 400 and then written verbatim, value and all,
 * into the request log line for that refusal. A name worth refusing is a name
 * worth redacting, so there is one matcher and both callers use it.
 * @param text - A full URL, a query string, or any text containing one.
 * @returns The text with credential-shaped parameter values replaced.
 */
export function redactQueryParams(text: string): string {
  if (text === '') {
    return text
  }

  // The captured name is still percent-encoded, while the guard only ever sees a
  // name after `URLSearchParams` decoded it. Checking the parser's view as well
  // is what keeps the two matchers in agreement (see decodeQueryNameLikeParser);
  // the raw spelling is still checked, so this can only redact more.
  return text.replace(QUERY_PARAM_PAIR, (match: string, prefix: string, name: string): string =>
    isDeniedQueryParam(name) || isDeniedQueryParam(decodeQueryNameLikeParser(name))
      ? `${prefix}${name}=${REDACTED}`
      : match,
  )
}

/**
 * The redactor `scrubText` last built, and the secret values it was built from.
 *
 * `scrubText` is called once per string per log line, and once per string
 * reachable from a Sentry event, so compiling the alternation on every call was
 * the dominant cost on the error path. Only the compiled pattern is cached;
 * the environment is still read every call, which is a fixed number of property
 * reads and cheap by comparison.
 *
 * Caching on the VALUES rather than caching unconditionally is what keeps this
 * correct, and the distinction is load-bearing: `process.env` is NOT stable
 * across boot. `ConfigModule` copies `.env` into it while the container is
 * initializing, so a redactor cached before that - this module is reachable from
 * the preloaded Sentry instrumentation, which runs first - would miss every
 * secret configured only in the file, for the whole life of the process. It is
 * also what lets the specs vary the `env` argument: a different environment
 * yields different values and rebuilds.
 *
 * The cache holds one entry because there is only ever one environment in a
 * running process; a spec that alternates environments simply rebuilds.
 */
let cachedValues: string[] | undefined
let cachedPattern: RegExp | undefined
let cachedPatternBuilt = false

/**
 * Compares two secret-value lists for equality.
 *
 * `collectSecretValues` walks the catalog in a fixed order, so equal
 * environments always produce element-wise equal lists.
 * @param left - The list just collected.
 * @param right - The list the cached redactor was built from.
 * @returns True when the two lists hold the same values in the same order.
 */
function sameValues(left: string[], right: string[]): boolean {
  if (left.length !== right.length) {
    return false
  }
  return left.every((value, index): boolean => value === right[index])
}

/**
 * Returns the literal pattern for an environment, reusing the last one when the
 * secret values have not changed.
 * @param env - The environment to read secret values from.
 * @returns A pattern matching every configured and runtime secret value.
 */
function literalPatternFor(env: Record<string, string | undefined>): RegExp | undefined {
  // Runtime values (minted tokens) go last, so the list only ever grows at the
  // end and a new token makes it unequal to the cached one.
  const values = [...collectSecretValues(env), ...runtimeSecretValues.values()]
  if (!cachedPatternBuilt || cachedValues === undefined || !sameValues(values, cachedValues)) {
    cachedValues = values
    cachedPattern = buildLiteralPattern(values)
    cachedPatternBuilt = true
  }
  return cachedPattern
}

/** The escaped-spelling matcher scrubText last built, and the runtime version it is for. */
let cachedEscapedVersion = -1
let cachedEscaped: RegExp | undefined

/**
 * The escaped-spelling matcher for the active runtime values, rebuilt when
 * they change.
 * @returns The matcher, or undefined while there are none.
 */
function escapedPattern(): RegExp | undefined {
  if (cachedEscapedVersion !== runtimeSecretValues.version) {
    cachedEscapedVersion = runtimeSecretValues.version
    cachedEscaped = buildEscapedValueMatcher(runtimeSecretValues.active())
  }
  return cachedEscaped
}

/**
 * Removes credential material from arbitrary text: every configured secret
 * value, plus the value of every deny-listed query parameter.
 *
 * Never throws. This runs on the error path (logs, exceptions, Sentry events),
 * where a redactor that can fail is worse than no redactor at all, so any
 * unexpected failure falls back to returning the placeholder rather than the
 * unredacted input.
 * @param text - The text to scrub.
 * @param env - The environment to read secret values from. Defaults to process.env.
 * @returns The scrubbed text.
 */
export function scrubText(
  text: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (typeof text !== 'string' || text === '') {
    return text
  }

  try {
    // Both matchers over the same text, matches merged: see matchedSpans.
    return maskMatches(redactQueryParams(text), [literalPatternFor(env), escapedPattern()])
  } catch {
    return REDACTED
  }
}

/**
 * Every password a connection URL carries, raw and percent-decoded.
 *
 * Two places: the userinfo (`postgres://user:pw@host`) and the query string,
 * which libpq and `pg` both accept (`postgres://user@host/db?password=pw`) and
 * which takes precedence over the userinfo when both are present. Both are
 * collected, so whichever one the driver uses is masked.
 * @param url - The connection string.
 * @returns The passwords found; empty for a URL without one or a value that
 * is not a URL. Never throws.
 */
function connectionUrlPasswords(url: string): string[] {
  const found: string[] = []
  const addBoth = (raw: string): void => {
    if (raw === '') {
      return
    }
    found.push(raw)
    try {
      found.push(decodeURIComponent(raw.replace(/\+/g, ' ')))
      found.push(decodeURIComponent(raw))
    } catch {
      // A malformed escape: the raw spelling above is still masked.
    }
  }

  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return found
  }
  addBoth(parsed.password)
  // Read the raw query rather than URLSearchParams, which only yields the
  // decoded value; the raw spelling is what appears in an echoed URL. The name
  // is compared decoded, as the driver parses it, so `%70assword` counts too.
  for (const pair of parsed.search.replace(/^\?/, '').split('&')) {
    const separator = pair.indexOf('=')
    if (separator !== -1 && decodeQueryName(pair.slice(0, separator)) === 'password') {
      addBoth(pair.slice(separator + 1))
    }
  }
  return found
}

/**
 * Decodes a raw query parameter name the way a URL query parser does
 * (`+` as space, percent escapes), lower-cased for comparison.
 * @param raw - The name as it appears in the query string.
 * @returns The decoded name, or the raw one lower-cased if it cannot be decoded.
 */
function decodeQueryName(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' ')).toLowerCase()
  } catch {
    return raw.toLowerCase()
  }
}
