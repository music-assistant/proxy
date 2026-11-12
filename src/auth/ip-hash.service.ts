import { Injectable } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { createHmac } from 'node:crypto'
import { isIPv4, isIPv6 } from 'node:net'

/** Stands in for a request whose address Express could not determine. */
const UNKNOWN_ADDRESS = 'unknown'

/**
 * Expands an IPv6 address into eight four-digit hextets.
 * @param address - A valid IPv6 address, without a zone id.
 * @returns The hextets, or undefined when the address cannot be expanded.
 */
function expandIpv6(address: string): string[] | undefined {
  let text = address.toLowerCase()

  // An embedded IPv4 tail (`::ffff:1.2.3.4`) becomes two hextets.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)?.[1]
  if (v4 !== undefined) {
    const octets = v4.split('.').map(Number)
    const high = ((octets[0] << 8) | octets[1]).toString(16)
    const low = ((octets[2] << 8) | octets[3]).toString(16)
    text = `${text.slice(0, -v4.length)}${high}:${low}`
  }

  const halves = text.split('::')
  if (halves.length > 2) {
    return undefined
  }
  const head = halves[0] === '' ? [] : halves[0].split(':')
  const tail = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 0) {
    return undefined
  }
  return [...head, ...Array<string>(missing).fill('0'), ...tail].map((part): string =>
    part.padStart(4, '0'),
  )
}

/**
 * Reduces a client address to the unit the limits apply to.
 *
 * - IPv4, and IPv4-mapped IPv6 (`::ffff:a.b.c.d`, how a dual-stack socket
 *   reports an IPv4 peer), is the address itself.
 * - IPv6 is its /64: one allocation is commonly a /64, and an attacker
 *   rotating through it must not get a fresh limit per address.
 * @param ip - The address as Express reports it (`req.ip`).
 * @returns The normalized address, or `unknown`.
 */
export function normalizeClientAddress(ip: string | undefined): string {
  if (ip === undefined || ip === '') {
    return UNKNOWN_ADDRESS
  }
  const address = ip.split('%')[0]
  if (isIPv4(address)) {
    return address
  }
  if (!isIPv6(address)) {
    return UNKNOWN_ADDRESS
  }
  const hextets = expandIpv6(address)
  if (hextets === undefined) {
    return UNKNOWN_ADDRESS
  }
  const mapped =
    hextets.slice(0, 5).every((part): boolean => part === '0000') && hextets[5] === 'ffff'
  if (mapped) {
    const value = (parseInt(hextets[6], 16) << 16) | parseInt(hextets[7], 16)
    return [24, 16, 8, 0].map((shift): number => (value >>> shift) & 0xff).join('.')
  }
  return `${hextets.slice(0, 4).join(':')}::/64`
}

/**
 * The wider unit a second, looser limit applies to: an IPv6 address's /48,
 * the usual size of one site's allocation. A /48 holds 65,536 /64s, so the
 * per-/64 limit alone multiplies 65,536-fold for anyone holding one.
 * @param ip - The address as Express reports it.
 * @returns The /48, or undefined for IPv4 (and anything unparseable), where
 *   the per-address limit already is the narrowest unit.
 */
export function wideClientAddress(ip: string | undefined): string | undefined {
  const narrow = normalizeClientAddress(ip)
  if (!narrow.endsWith('::/64')) {
    return undefined
  }
  return `${narrow.split(':').slice(0, 3).join(':')}::/48`
}

/** The hashes one request is limited by. */
export interface ClientAddressHashes {
  /** The address (IPv4) or /64 (IPv6): the limiter key and the stored `ip_hash`. */
  address: string
  /** The IPv6 /48, for the wider limit; undefined for IPv4. */
  wide: string | undefined
}

/**
 * Turns a client address into the identifiers auth uses for it: the limiter
 * keys and the stored `ip_hash`. HMAC-SHA256 under `IP_HASH_SALT`, so the raw
 * address is never kept, and the hash cannot be reversed by enumerating the
 * IPv4 space without the salt.
 */
@Injectable()
export class IpHashService {
  private readonly salt: string

  constructor(configService: ConfigService) {
    this.salt = configService.getOrThrow<string>('IP_HASH_SALT')
  }

  /**
   * Hashes a client address.
   * @param ip - The address as Express reports it.
   * @returns The hex HMAC of the normalized address.
   */
  hash(ip: string | undefined): string {
    return this.hmac(normalizeClientAddress(ip))
  }

  /**
   * Hashes a client address at both widths.
   * @param ip - The address as Express reports it.
   * @returns The address hash and, for IPv6, the /48 hash.
   */
  hashes(ip: string | undefined): ClientAddressHashes {
    const wide = wideClientAddress(ip)
    return { address: this.hash(ip), wide: wide === undefined ? undefined : this.hmac(wide) }
  }

  /**
   * HMAC-SHA256 under the salt.
   * @param value - The normalized address.
   * @returns Hex.
   */
  private hmac(value: string): string {
    return createHmac('sha256', this.salt).update(value).digest('hex')
  }
}
