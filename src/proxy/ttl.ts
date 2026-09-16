const DEFAULT_MAX_SEC = 5184000 // 60 days

/**
 * Parse an HTTP Cache-Control header value into a directive map.
 * Boolean directives (e.g. `no-store`) map to `true`; valued directives
 * (e.g. `max-age=60`) map to their string value. Directive names lowercased.
 * @param value - The raw Cache-Control header value.
 * @returns A map of directive name to value (`true` for boolean directives).
 */
export function parseCacheControl(value?: string): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {}
  if (!value) {
    return result
  }

  for (const rawPart of value.split(',')) {
    const part = rawPart.trim()
    if (part === '') {
      continue
    }

    const eqIndex = part.indexOf('=')
    if (eqIndex === -1) {
      result[part.toLowerCase()] = true
      continue
    }

    const name = part.slice(0, eqIndex).trim().toLowerCase()
    let directiveValue = part.slice(eqIndex + 1).trim()
    if (directiveValue.startsWith('"') && directiveValue.endsWith('"')) {
      directiveValue = directiveValue.slice(1, -1)
    }
    result[name] = directiveValue
  }

  return result
}

/**
 * Compute the TTL (in integer seconds) to store an upstream response under.
 * Honors s-maxage/max-age/Expires, treats `no-store`, `no-cache` and `private`
 * as uncacheable, and clamps to the provider floor and a hard maximum.
 * @param args - The cache-control/expires headers, TTL floor, current time
 *   and optional maximum TTL.
 * @returns The integer TTL in seconds, or 0 when the response is uncacheable.
 */
export function computeTtl(args: {
  cacheControl?: string
  expires?: string
  floorSec: number
  nowSec: number
  maxSec?: number
}): number {
  const maxSec = args.maxSec ?? DEFAULT_MAX_SEC
  const directives = parseCacheControl(args.cacheControl)

  // `no-cache` is uncacheable here for the same reason as `no-store`: this
  // proxy has no revalidation path, so an entry it stored would be served
  // stale for the whole provider floor rather than re-checked. The `=== true`
  // test is what keeps the qualified form (`no-cache="set-cookie"`, which
  // restricts named fields rather than the response) cacheable.
  if (
    directives['no-store'] === true ||
    directives['no-cache'] === true ||
    directives['private'] === true
  ) {
    return 0
  }

  let upstreamTtl: number | null = null

  const sMaxAge = directives['s-maxage']
  const maxAge = directives['max-age']
  if (typeof sMaxAge === 'string' && sMaxAge !== '' && Number.isFinite(Number(sMaxAge))) {
    upstreamTtl = Number(sMaxAge)
  } else if (typeof maxAge === 'string' && maxAge !== '' && Number.isFinite(Number(maxAge))) {
    upstreamTtl = Number(maxAge)
  } else if (args.expires) {
    const expiresMs = Date.parse(args.expires)
    if (!Number.isNaN(expiresMs)) {
      const deltaSec = Math.floor(expiresMs / 1000) - args.nowSec
      upstreamTtl = Math.max(0, deltaSec)
    }
  }

  let ttl: number
  if (upstreamTtl === null || upstreamTtl < args.floorSec) {
    ttl = args.floorSec
  } else {
    ttl = upstreamTtl
  }

  if (ttl > maxSec) {
    ttl = maxSec
  }

  return Math.floor(ttl)
}
