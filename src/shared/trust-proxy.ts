import { isIP } from 'node:net'

/** Express's named address ranges. */
const NAMED_RANGES = new Set(['loopback', 'linklocal', 'uniquelocal'])

/** What Express trusts when `TRUST_PROXY` is unset: nginx on the same host. */
export const DEFAULT_TRUST_PROXY = 'loopback'

/**
 * Parses `TRUST_PROXY`: the peers whose `X-Forwarded-For` Express believes.
 *
 * A comma-separated list of Express's named ranges (`loopback`, `linklocal`,
 * `uniquelocal`), addresses and CIDR ranges. Deliberately narrower than what
 * Express accepts: no `true` and no hop counts, which would believe the header
 * from any peer and let a client choose its own limiter key. This decides
 * which address the per-address limits key on; it never turns auth off.
 * @param value - The setting; unset or blank means `loopback`.
 * @returns The list to hand to Express's `trust proxy`.
 * @throws Error naming the first entry that is not a range or address.
 */
export function parseTrustProxy(value: string | undefined): string[] {
  const raw = value === undefined || value.trim() === '' ? DEFAULT_TRUST_PROXY : value
  const entries = raw
    .split(',')
    .map((entry): string => entry.trim())
    .filter((entry): boolean => entry !== '')
  for (const entry of entries) {
    if (!isTrustProxyEntry(entry)) {
      throw new Error(
        `TRUST_PROXY entry "${entry}" is not loopback, linklocal, uniquelocal, an address or a CIDR range`,
      )
    }
  }
  return entries
}

/**
 * Checks one `TRUST_PROXY` entry.
 * @param entry - A trimmed entry.
 * @returns True for a named range, an address, or address/prefix.
 */
export function isTrustProxyEntry(entry: string): boolean {
  if (NAMED_RANGES.has(entry)) {
    return true
  }
  const [address, prefix, extra] = entry.split('/')
  const family = isIP(address)
  if (family === 0 || extra !== undefined) {
    return false
  }
  if (prefix === undefined) {
    return true
  }
  if (!/^\d{1,3}$/.test(prefix)) {
    return false
  }
  return Number(prefix) <= (family === 4 ? 32 : 128)
}
