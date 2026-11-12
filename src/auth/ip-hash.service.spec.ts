import { ConfigService } from '@nestjs/config'
import { createHttpAdapter } from '../app.module.js'
import { IpHashService, normalizeClientAddress, wideClientAddress } from './ip-hash.service.js'

/**
 * Builds the service with a salt.
 * @param salt - IP_HASH_SALT.
 * @returns The service.
 */
function service(salt: string): IpHashService {
  return new IpHashService({ getOrThrow: (): string => salt } as unknown as ConfigService)
}

describe('normalizeClientAddress', (): void => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['::ffff:cb00:7107', '203.0.113.7'],
    ['2001:db8:1:2:3:4:5:6', '2001:0db8:0001:0002::/64'],
    ['2001:db8:1:2::9', '2001:0db8:0001:0002::/64'],
    ['2001:DB8:1:2:ffff::1', '2001:0db8:0001:0002::/64'],
    ['fe80::1%eth0', 'fe80:0000:0000:0000::/64'],
    ['::1', '0000:0000:0000:0000::/64'],
    ['', 'unknown'],
    [undefined, 'unknown'],
    ['not-an-address', 'unknown'],
  ])('reduces %s to %s', (input, expected): void => {
    expect(normalizeClientAddress(input)).toBe(expected)
  })
})

describe('wideClientAddress', (): void => {
  it.each([
    ['2001:db8:1:2::9', '2001:0db8:0001::/48'],
    ['2001:db8:1:ffff:1::1', '2001:0db8:0001::/48'],
    ['203.0.113.7', undefined],
    ['::ffff:203.0.113.7', undefined],
    ['garbage', undefined],
  ])('reduces %s to %p', (input, expected): void => {
    expect(wideClientAddress(input)).toBe(expected)
  })
})

describe('IpHashService', (): void => {
  it('gives every address in one IPv6 /64 the same hash', (): void => {
    const hasher = service('salt-one')

    expect(hasher.hash('2001:db8:1:2::1')).toBe(hasher.hash('2001:db8:1:2:aaaa:bbbb:cccc:dddd'))
    expect(hasher.hash('2001:db8:1:2::1')).not.toBe(hasher.hash('2001:db8:1:3::1'))
  })

  it('hashes the /48 separately for IPv6 and not at all for IPv4', (): void => {
    const hasher = service('salt-one')

    const v6 = hasher.hashes('2001:db8:1:2::1')
    expect(v6.address).toBe(hasher.hash('2001:db8:1:2::1'))
    expect(v6.wide).toMatch(/^[0-9a-f]{64}$/)
    expect(v6.wide).toBe(hasher.hashes('2001:db8:1:9::1').wide)
    expect(hasher.hashes('203.0.113.7').wide).toBeUndefined()
  })

  it('is a salted HMAC that never contains the address', (): void => {
    const hash = service('salt-one').hash('203.0.113.7')

    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).not.toContain('203.0.113.7')
    expect(hash).not.toBe(service('salt-two').hash('203.0.113.7'))
  })
})

describe('client address trust', (): void => {
  // Read from Express's compiled setting: supertest always connects over
  // loopback, so a non-loopback peer cannot be exercised end to end here.
  // Express derives req.ip from X-Forwarded-For only for peers this function
  // trusts; nginx runs on the same host, so only loopback is believed.
  const trust = createHttpAdapter(undefined).getInstance().get('trust proxy fn') as (
    address: string,
    hop: number,
  ) => boolean

  it.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])(
    'believes X-Forwarded-For from %s',
    (peer): void => {
      expect(trust(peer, 0)).toBe(true)
    },
  )

  it.each(['10.0.0.5', '203.0.113.7', '2001:db8::1'])(
    'ignores X-Forwarded-For from %s',
    (peer): void => {
      expect(trust(peer, 0)).toBe(false)
    },
  )
})

describe('client address trust with TRUST_PROXY', (): void => {
  it('believes the Docker bridge gateway once the private ranges are trusted', (): void => {
    const trust = createHttpAdapter('loopback, uniquelocal')
      .getInstance()
      .get('trust proxy fn') as (address: string, hop: number) => boolean

    expect(trust('172.17.0.1', 0)).toBe(true)
    expect(trust('203.0.113.7', 0)).toBe(false)
  })

  it('refuses to build an adapter that would believe every peer', (): void => {
    expect((): unknown => createHttpAdapter('true')).toThrow(/TRUST_PROXY entry/)
  })
})
