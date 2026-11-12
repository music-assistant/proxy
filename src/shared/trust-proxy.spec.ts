import { DEFAULT_TRUST_PROXY, isTrustProxyEntry, parseTrustProxy } from './trust-proxy.js'

describe('parseTrustProxy', (): void => {
  it.each([undefined, '', '  '])('defaults %p to loopback', (value): void => {
    expect(parseTrustProxy(value)).toEqual([DEFAULT_TRUST_PROXY])
  })

  it('splits and trims a list', (): void => {
    expect(parseTrustProxy(' loopback , 172.16.0.0/12,::1 ')).toEqual([
      'loopback',
      '172.16.0.0/12',
      '::1',
    ])
  })

  it.each(['true', '1', 'everything', '10.0.0.0/33', 'fe80::/129', '10.0.0.1/8/1', '10.0.0.0/x'])(
    'refuses %p, which would let a client pick its own address',
    (entry): void => {
      expect(isTrustProxyEntry(entry)).toBe(false)
      expect((): unknown => parseTrustProxy(`loopback, ${entry}`)).toThrow(/TRUST_PROXY entry/)
    },
  )
})
