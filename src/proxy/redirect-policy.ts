import { BlockList, isIP } from 'node:net'

/** Redirect statuses fetch would follow for a GET or HEAD. */
const FOLLOWED_STATUSES = new Set([301, 302, 303, 307, 308])

/** The most redirects followed for one request, as fetch itself allows. */
export const MAX_REDIRECTS = 20

/**
 * Addresses no public upstream lives at: loopback, private, link-local
 * (which holds the cloud metadata address), carrier-grade NAT, unspecified,
 * and IPv4 written as IPv6.
 */
const INTERNAL_ADDRESSES = new BlockList()
INTERNAL_ADDRESSES.addSubnet('0.0.0.0', 8, 'ipv4')
INTERNAL_ADDRESSES.addSubnet('10.0.0.0', 8, 'ipv4')
INTERNAL_ADDRESSES.addSubnet('100.64.0.0', 10, 'ipv4')
INTERNAL_ADDRESSES.addSubnet('127.0.0.0', 8, 'ipv4')
INTERNAL_ADDRESSES.addSubnet('169.254.0.0', 16, 'ipv4')
INTERNAL_ADDRESSES.addSubnet('172.16.0.0', 12, 'ipv4')
INTERNAL_ADDRESSES.addSubnet('192.168.0.0', 16, 'ipv4')
INTERNAL_ADDRESSES.addAddress('::', 'ipv6')
INTERNAL_ADDRESSES.addAddress('::1', 'ipv6')
INTERNAL_ADDRESSES.addSubnet('64:ff9b::', 96, 'ipv6')
INTERNAL_ADDRESSES.addSubnet('fc00::', 7, 'ipv6')
INTERNAL_ADDRESSES.addSubnet('fe80::', 10, 'ipv6')

/**
 * Whether a URL's host is written as an internal address or as `localhost`.
 * Only what the URL spells out: a public name that resolves to an internal
 * address is not caught here.
 * @param url - The URL to inspect.
 * @returns True for an internal IP literal or a localhost name.
 */
export function isInternalHost(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true
  }
  const family = isIP(host)
  if (family === 0) {
    return false
  }
  // IPv4 written as IPv6. Not a subnet rule: BlockList reads every IPv4
  // address as its mapped form, so the rule would match all of IPv4.
  if (family === 6 && host.startsWith('::ffff:')) {
    return true
  }
  return INTERNAL_ADDRESSES.check(host, family === 6 ? 'ipv6' : 'ipv4')
}

/**
 * The URL a redirect response points at.
 * @param status - The response status.
 * @param location - The `Location` header, if any.
 * @param from - The URL that was requested, which a relative Location resolves against.
 * @returns The target, or undefined when the response is not a redirect fetch
 * would follow (another status, no Location, or one that does not parse).
 */
export function redirectTarget(
  status: number,
  location: string | null,
  from: string,
): URL | undefined {
  if (!FOLLOWED_STATUSES.has(status) || location === null || location === '') {
    return undefined
  }
  try {
    return new URL(location, from)
  } catch {
    return undefined
  }
}

/**
 * Why a redirect must not be followed, if it must not.
 *
 * An upstream's redirect is followed on its word, so the word is checked: the
 * target must be http(s), must not drop from https to http, and must not move
 * from a public host to an internal one, where the answer (a metrics page, a
 * cloud metadata document) would be stored and served to every client.
 * A deployment whose configured upstream is itself internal (a test, a local
 * mirror) may be redirected between internal hosts.
 * @param original - The URL the request started at.
 * @param target - The redirect target.
 * @returns A fixed reason, or undefined when the redirect may be followed.
 */
export function redirectRefusal(original: URL, target: URL): string | undefined {
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    return 'the target is not http(s)'
  }
  if (original.protocol === 'https:' && target.protocol === 'http:') {
    return 'the target drops from https to http'
  }
  if (isInternalHost(target) && !isInternalHost(original)) {
    return 'the target is an internal address'
  }
  return undefined
}

/**
 * The headers to send after a redirect left the original origin: everything
 * but the credentials. fetch itself drops only `Authorization` and `Cookie`,
 * so a key injected under another name (`X-API-KEY`) would go to whatever
 * host the redirect names.
 * @param headers - The headers sent so far.
 * @param credentialHeaders - The names the proxy injected a credential under.
 * @returns A copy without credential headers.
 */
export function withoutCredentials(
  headers: Record<string, string>,
  credentialHeaders: readonly string[],
): Record<string, string> {
  const dropped = new Set(['authorization', 'cookie', 'proxy-authorization'])
  for (const name of credentialHeaders) {
    dropped.add(name.toLowerCase())
  }
  const kept: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (!dropped.has(name.toLowerCase())) {
      kept[name] = value
    }
  }
  return kept
}
