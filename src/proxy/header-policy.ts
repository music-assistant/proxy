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

const FORWARDED_CLIENT_HEADERS: string[] = ['accept', 'accept-language', 'range']

function flatten(value: string | string[] | undefined): string | undefined {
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
 * proxy user-agent and optionally injects an auth header.
 *
 * Note: we deliberately do NOT send `Accept-Encoding: identity` — that is an
 * unusual, bot-like signal that some upstream WAFs/CDNs (archive.org, phish.in,
 * opml.radiotime.com) challenge with `426 Upgrade Required`. A normal value
 * avoids the challenge while staying byte-transparent (fetch decodes the body
 * and `filterStoredResponseHeaders` drops `content-encoding`).
 * @param input - The client headers, proxy user-agent and optional inject header.
 * @returns The lower-cased outbound header map.
 */
export function buildOutboundHeaders(input: {
  clientHeaders: Record<string, string | string[] | undefined>
  userAgent: string
  injectHeader?: { name: string; value: string }
}): Record<string, string> {
  const out: Record<string, string> = {}

  for (const [name, value] of Object.entries(input.clientHeaders)) {
    const lower = name.toLowerCase()
    if (!FORWARDED_CLIENT_HEADERS.includes(lower)) {
      continue
    }
    const flat = flatten(value)
    if (flat !== undefined) {
      out[lower] = flat
    }
  }

  out['accept-encoding'] = 'gzip, deflate, br'
  out['user-agent'] = input.userAgent

  if (input.injectHeader) {
    out[input.injectHeader.name.toLowerCase()] = input.injectHeader.value
  }

  return out
}

/**
 * Filter upstream response headers down to the safe stored subset.
 * Never includes set-cookie, content-encoding, caching or hop-by-hop headers.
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
    const flat = flatten(value)
    if (flat !== undefined) {
      out[lower] = flat
    }
  }

  return out
}
