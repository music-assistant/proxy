/**
 * Names that identify credential material in a client request.
 *
 * The proxy holds shared app-level secrets on the fleet's behalf; a caller has
 * no legitimate reason to present credentials of its own. Anything matching
 * these lists is refused at the edge rather than quietly dropped, so a
 * misconfigured client fails loudly instead of silently burning the shared key
 * or poisoning the shared cache.
 *
 * All matching is case-insensitive: `?API_KEY=` and `?api_key=` are the same
 * parameter to an upstream, and treating them differently in the URL builder
 * and the cache-key builder is exactly how a cache-poisoning gap opens. Names
 * are additionally folded by `normalizeQueryParamName` before the comparison,
 * so padding, control characters, array subscripts and separator swaps cannot
 * walk a credential past an exact-match set.
 */

/**
 * Query parameter names refused on the inbound leg.
 *
 * `key` is included deliberately. No allow-listed provider uses it as a
 * legitimate parameter, and a loud 400 is a better failure than silently
 * forwarding a caller's credential upstream. If a future provider needs it,
 * add a per-provider exemption rather than removing it from this list.
 */
export const DENIED_QUERY_PARAMS: string[] = [
  'api_key',
  'apikey',
  'api-key',
  'app_id',
  'appid',
  'app_secret',
  'appsecret',
  'client',
  'client_id',
  'client_secret',
  'client_key',
  'clientkey',
  'client-key',
  'secret',
  'key',
  'token',
  'access_token',
  'auth_token',
  'refresh_token',
  'id_token',
  'user_auth_token',
  'developer_token',
  'music_user_token',
  'media_user_token',
  'session_key',
  'sk',
  'api_sig',
  'request_sig',
  'request_ts',
  'sig',
  'signature',
  'hmac',
  'auth',
  'authorization',
  'bearer',
  'password',
  'passwd',
  'pwd',
  'arl',
]

/**
 * Request header names refused on the inbound leg.
 *
 * `buildOutboundHeaders` already forwards a three-name allowlist, so none of
 * these could reach an upstream. Refusing them is defence in depth and, more
 * usefully, a signal: a client sending one is misconfigured in a way that will
 * bite elsewhere.
 *
 * `cookie` is deliberately absent - it is dropped silently, as today, because a
 * stray cookie is common and harmless once the allowlist has excluded it.
 *
 * `x-auth` is listed separately from `x-auth-token` because the fold below
 * collapses punctuation, not words: the two are different tokens and covering
 * one has never covered the other. Nothing a real client sends to a metadata
 * proxy is spelled `x-auth`, so listing it costs nothing and closes a name that
 * was carrying credentials straight into the request log.
 */
export const DENIED_CLIENT_HEADERS: string[] = [
  // Stays refused even though the proxy now has its own bearer token: the
  // guard CONSUMES a valid proxy token (deletes the header) before this list
  // is checked, and answers any other Authorization itself (400, naming it).
  // So a value here is never ours, and no exception is ever added.
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'x-app-id',
  'x-user-auth-token',
  'music-user-token',
  'media-user-token',
  'client-key',
  'client_key',
  'x-auth',
  'x-auth-token',
  'x-access-token',
]

/**
 * How many percent-decode passes a parameter name is put through before it is
 * compared. Bounded so a pathological name cannot spin, and three is already
 * one more than the deepest re-encoding seen (`api_key%2520`).
 */
const MAX_DECODE_PASSES = 3

/**
 * Punctuation folded out of a parameter name before comparison.
 *
 * Whitespace and `_`/`-` because `api_key`, `api-key`, `apikey` and `api key`
 * are one name to an upstream. `.` because PHP's `$_GET` rewrites it to `_`,
 * which makes `api.key` arrive at Last.fm, Qobuz and fanart.tv as `api_key`.
 * The quotes, `;`, `:` and `,` because query parsers disagree about where a
 * name ends, and a name that only differs by one of them is not a different
 * parameter to anyone.
 */
const FOLDED_PUNCTUATION = /[\s_\-.;:,'"`]+/g

/** A bracket left over from an unbalanced subscript such as `api_key[`. */
const STRAY_BRACKET = /[[\]]/g

/**
 * Removes every array subscript from a name: `[]`, `[0]`, `[a][b][c]`. A
 * subscript runs from a `[` to the next `]`; a bracket with no partner is
 * dropped on its own and the text around it is kept.
 *
 * A scan, not `/\[[^\]]*\]/g`, which this replaces and matches exactly. On a
 * name of `[` with no `]` that regex reads to the end of the name from every
 * bracket in turn, so its cost grew with the square of the length: 8 kB of `[`
 * held the event loop for about 20 ms per fold, on a path that runs before the
 * budget is charged. Here the first `[` without a `]` after it ends the search,
 * because no later bracket can have one either, so the name is read once.
 * @param name - The decoded name.
 * @returns The name without subscripts or brackets.
 */
function stripSubscripts(name: string): string {
  const kept: string[] = []
  let from = 0
  for (;;) {
    const open = name.indexOf('[', from)
    const close = open === -1 ? -1 : name.indexOf(']', open + 1)
    if (close === -1) {
      break
    }
    kept.push(name.slice(from, open))
    from = close + 1
  }
  kept.push(name.slice(from))
  return kept.join('').replace(STRAY_BRACKET, '')
}

/** A complete percent escape. Anything else is left alone rather than dropped. */
const PERCENT_ESCAPE = /%([0-9a-f]{2})/gi

/**
 * Percent-decodes every complete escape in a name exactly once.
 *
 * Deliberately not `decodeURIComponent`: that throws on a malformed escape, and
 * this runs on the refusal path where a throw would be the bypass. Invalid
 * escapes are left as written.
 * @param name - The name to decode one pass of.
 * @returns The name with each complete escape replaced by its character.
 */
function decodePercentOnce(name: string): string {
  return name.replace(PERCENT_ESCAPE, (_match: string, hex: string): string =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  )
}

/**
 * Percent-decodes a name up to `MAX_DECODE_PASSES` times, stopping early at a
 * fixed point. The shared first step of the fold and of the control-character
 * check, so the two can never decode a name differently.
 * @param name - The parameter name as supplied, encoded or not.
 * @returns The decoded name, control characters still in place.
 */
function decodeParamName(name: string): string {
  let decoded = name
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    const next = decodePercentOnce(decoded)
    if (next === decoded) {
      break
    }
    decoded = next
  }
  return decoded
}

/** A C0 control character or DEL. */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/

/**
 * Decodes one query-string name exactly the way `URLSearchParams` does: `+` as a
 * space, percent escapes as UTF-8, a malformed escape left as written.
 *
 * The inbound guard iterates `URLSearchParams`, so it sees every name after this
 * decode and THEN folds it. A matcher that is handed the raw, still-encoded name
 * (the log redactor reads names straight out of a URL) has to take the same
 * first step, or the two disagree: `api_key%C2%A0` is `api_key` + a no-break
 * space to the guard and was `api_key` + two Latin-1 characters to a bytewise
 * decode, so the guard refused it while the redactor logged its value.
 * @param raw - A name as it appears in a raw query string.
 * @returns The name as `URLSearchParams` would yield it.
 */
export function decodeQueryNameLikeParser(raw: string): string {
  const first = new URLSearchParams(`${raw}=`).keys().next()
  return first.done === true ? raw : first.value
}

/**
 * Folds a parameter name to the token the deny-list is compared against.
 *
 * The deny-list is an exact-match set, so every trivial disguise of a name has
 * to be removed before the comparison rather than added to the list one spelling
 * at a time. `api_key%20=`, `%20api_key=`, `api_key%00=`, `api_key[]=`,
 * `api+key=` (which URLSearchParams decodes to `api key`), `api.key=`,
 * `api%2Ekey=`, `api_key[0][1]=`, `api_key;=` and `api_key%2520=` all reached a
 * credentialed upstream, entered the cache key and persisted in Redis before
 * this existed. `api.key` is the one that matters most: PHP turns the dot into
 * an underscore, so it arrives at the upstream as the real parameter.
 *
 * Decoding repeats to a fixed point, which is safe here in a way it would not
 * be for a path: the fold is one-way and is never the string that is forwarded,
 * so an extra pass can only make a name look MORE like a credential.
 *
 * The folding is used ONLY for matching - the deny check and the redactor, which
 * share it so a name cannot be refused by one and missed by the other. The name
 * that is forwarded upstream, hashed into the cache key or stored is always the
 * client's original, so folding too hard can only refuse a request that would
 * have been served - it can never let one through, nor move a cache entry.
 * @param name - The parameter name as supplied by the client, encoded or not.
 * @returns The comparable, lower-cased token.
 */
export function normalizeQueryParamName(name: string): string {
  const unescaped = decodeParamName(name)
    // `+` is a space in a query string, and the raw text the redactor reads
    // has not been through a parser that knows that.
    .replace(/\+/g, ' ')
    // NUL and its neighbours: invisible in a log and ignored outright by
    // several upstream query parsers, so they cannot be trusted to separate
    // one name from another.
    .replace(/[\u0000-\u001f\u007f]/g, '')
  // Array-style parameters: `api_key[]`, `api_key[0]` and `api_key[a][b]`
  // are all the one credential to an upstream that parses them. Every
  // subscript goes, not just the last - `token[0][0]` walked straight past
  // a fold that stripped one.
  return stripSubscripts(unescaped).toLowerCase().replace(FOLDED_PUNCTUATION, '')
}

const deniedQuerySet = new Set(DENIED_QUERY_PARAMS.map(normalizeQueryParamName))

/**
 * The denied header names, folded by the SAME function as the query parameter
 * names so there is one policy rather than two that can drift.
 *
 * Header names used to be compared after nothing but `toLowerCase()`, which is
 * only enough for the spelling the list happens to use: `Api_Key` was neither
 * refused nor - because the log redaction is driven off this same predicate -
 * kept out of the request log line, while `api-key` one line above it was
 * caught. `buildOutboundHeaders` forwards a three-name allowlist regardless, so
 * the refusal was always defence in depth; the LOG leak was real.
 *
 * Over-folding is safe here for the same reason it is safe for a parameter
 * name: the folded token is only ever compared, never forwarded. Nothing a real
 * client sends collides - `accept`, `accept-language`, `range`, `user-agent`,
 * `host`, `connection` and `content-type` all fold to tokens that are not on
 * this list. Note that `client-key` and `client_key` fold together, which is the
 * point: they were two entries describing one header.
 */
const deniedHeaderSet = new Set(DENIED_CLIENT_HEADERS.map(normalizeQueryParamName))

/**
 * Checks whether a query parameter name is credential material.
 * @param name - The raw parameter name as supplied by the client.
 * @returns True if the parameter must be refused.
 */
export function isDeniedQueryParam(name: string): boolean {
  // A control character anywhere in the decoded name is refused outright rather
  // than folded away. Folding deleted it and kept what followed, so `api_key%00x`
  // became `apikeyx` and passed - while PHP's `$_GET` truncates a name at NUL
  // and would read that very parameter as `api_key`. No legitimate client sends
  // a control character in a parameter name, so there is nothing to keep.
  if (CONTROL_CHARACTER.test(decodeParamName(name))) {
    return true
  }
  return deniedQuerySet.has(normalizeQueryParamName(name))
}

/**
 * Checks whether a request header name is credential material.
 *
 * Folded with `normalizeQueryParamName` on purpose: a header name and a query
 * parameter name carry the same credentials under the same spellings, and
 * running them through one function is what stops a name being refused on one
 * leg and missed on the other.
 * @param name - The raw header name as supplied by the client.
 * @returns True if the header must be refused.
 */
export function isDeniedClientHeader(name: string): boolean {
  return deniedHeaderSet.has(normalizeQueryParamName(name))
}
