export const HOP_BY_HOP: string[] = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]

export const STORED_RESPONSE_HEADERS: string[] = [
  'content-type',
  'content-language',
  'content-disposition',
  'etag',
  'last-modified',
]

/**
 * The only client headers forwarded upstream. Deliberately tiny: everything
 * else (authorization, x-api-key, cookie, x-forwarded-for, ...) is dropped.
 * Do not grow this list without a matching credential review.
 */
const FORWARDED_CLIENT_HEADERS: string[] = ['accept', 'accept-language', 'range']

/** One credential the proxy attaches to the outbound request itself. */
export interface OutboundHeaderInjection {
  name: string
  value: string
}

/**
 * Collapse a possibly multi-valued header into the single string form used
 * everywhere in the proxy.
 *
 * Shared by the outbound header builder and the cache-key inputs on purpose:
 * two different collapsing rules (first value vs joined values) would let the
 * key a response is stored under disagree with the request that was actually
 * sent upstream.
 * @param value - The raw header value: a string, an array of strings or absent.
 * @returns The single header value, or undefined when the header is absent.
 */
export function normalizeHeaderValue(value: string | string[] | undefined): string | undefined {
  if (value === undefined) {
    return undefined
  }
  if (Array.isArray(value)) {
    return value.join(', ')
  }
  return value
}

/**
 * Build the request headers sent to the upstream provider.
 * Forwards only a safe subset of client headers, requests standard compression
 * (decoded transparently by fetch; content-encoding is never stored), sets the
 * proxy user-agent and injects the provider's own credential headers.
 *
 * Injected headers are applied last and therefore always win over anything a
 * client managed to get forwarded.
 *
 * Note: on the normal path we deliberately do NOT send
 * `Accept-Encoding: identity` - that is an unusual, bot-like signal that some
 * upstream WAFs/CDNs (archive.org, phish.in, opml.radiotime.com) challenge with
 * `426 Upgrade Required`. A normal value avoids the challenge while staying
 * byte-transparent (fetch decodes the body and `filterStoredResponseHeaders`
 * drops `content-encoding`).
 *
 * A forwarded `Range` is the one exception, and correctness wins there: byte
 * offsets are relative to the representation the upstream sends, so asking for
 * a range of a COMPRESSED representation hands fetch a truncated gzip member,
 * which it decodes to nothing - a `206` with an empty body. Range requests are
 * rare enough that the WAF risk is worth taking to return real bytes.
 * @param input - The client headers, proxy user-agent and injected credential headers.
 * @returns The lower-cased outbound header map.
 */
export function buildOutboundHeaders(input: {
  clientHeaders: Record<string, string | string[] | undefined>
  userAgent: string
  injectHeaders?: OutboundHeaderInjection[]
}): Record<string, string> {
  const out: Record<string, string> = {}

  for (const [name, value] of Object.entries(input.clientHeaders)) {
    const lower = name.toLowerCase()
    if (!FORWARDED_CLIENT_HEADERS.includes(lower)) {
      continue
    }
    const flat = normalizeHeaderValue(value)
    if (flat !== undefined) {
      out[lower] = flat
    }
  }

  out['accept-encoding'] = out['range'] === undefined ? 'gzip, deflate, br' : 'identity'
  out['user-agent'] = input.userAgent

  for (const injected of input.injectHeaders ?? []) {
    out[injected.name.toLowerCase()] = injected.value
  }

  return out
}

/**
 * Filter upstream response headers down to the safe stored subset.
 * Never includes set-cookie, content-encoding, caching, rate-limit,
 * www-authenticate or hop-by-hop headers: each of those can reveal the state
 * of the credential the proxy used, or that one was used at all.
 * @param upstream - The raw upstream response headers.
 * @returns The lower-cased, allow-listed header map safe to store and return.
 */
export function filterStoredResponseHeaders(
  upstream: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {}

  for (const [name, value] of Object.entries(upstream)) {
    const lower = name.toLowerCase()
    if (!STORED_RESPONSE_HEADERS.includes(lower)) {
      continue
    }
    const flat = normalizeHeaderValue(value)
    if (flat !== undefined) {
      out[lower] = flat
    }
  }

  return out
}
