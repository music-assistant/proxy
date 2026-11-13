import { computeTtl, DEFAULT_MAX_SEC, parseCacheControl } from './ttl.js'

describe('parseCacheControl', (): void => {
  it('parses valued and boolean directives', (): void => {
    const parsed = parseCacheControl('max-age=60, public')
    expect(parsed['max-age']).toBe('60')
    expect(parsed['public']).toBe(true)
  })

  it('flags no-store', (): void => {
    const parsed = parseCacheControl('no-store')
    expect(parsed['no-store']).toBe(true)
  })

  it('flags private', (): void => {
    const parsed = parseCacheControl('private, max-age=10')
    expect(parsed['private']).toBe(true)
    expect(parsed['max-age']).toBe('10')
  })

  it('returns an empty map for undefined', (): void => {
    expect(parseCacheControl(undefined)).toEqual({})
  })

  it('strips quotes from quoted values', (): void => {
    const parsed = parseCacheControl('no-cache="set-cookie"')
    expect(parsed['no-cache']).toBe('set-cookie')
  })
})

describe('computeTtl', (): void => {
  const nowSec = 1_000_000

  it('prefers s-maxage over max-age', (): void => {
    const ttl = computeTtl({
      cacheControl: 's-maxage=500, max-age=100',
      floorSec: 10,
      nowSec,
    })
    expect(ttl).toBe(500)
  })

  it('uses max-age when present', (): void => {
    const ttl = computeTtl({
      cacheControl: 'max-age=120',
      floorSec: 10,
      nowSec,
    })
    expect(ttl).toBe(120)
  })

  it('computes ttl from the Expires header relative to nowSec', (): void => {
    const expiresMs = (nowSec + 300) * 1000
    const ttl = computeTtl({
      expires: new Date(expiresMs).toUTCString(),
      floorSec: 10,
      nowSec,
    })
    expect(ttl).toBe(300)
  })

  it('applies the floor when upstream ttl is missing', (): void => {
    const ttl = computeTtl({
      floorSec: 3600,
      nowSec,
    })
    expect(ttl).toBe(3600)
  })

  it('applies the floor when upstream ttl is below the floor', (): void => {
    const ttl = computeTtl({
      cacheControl: 'max-age=5',
      floorSec: 3600,
      nowSec,
    })
    expect(ttl).toBe(3600)
  })

  it('returns 0 for no-store', (): void => {
    const ttl = computeTtl({
      cacheControl: 'no-store, max-age=100',
      floorSec: 3600,
      nowSec,
    })
    expect(ttl).toBe(0)
  })

  it('D7: returns 0 for no-cache', (): void => {
    // No revalidation path exists here, so a stored no-cache response would be
    // served stale for the whole provider floor instead of being re-checked.
    const ttl = computeTtl({
      cacheControl: 'no-cache, max-age=100',
      floorSec: 3600,
      nowSec,
    })
    expect(ttl).toBe(0)
  })

  it('D7: returns 0 for a bare no-cache with no other directive', (): void => {
    expect(computeTtl({ cacheControl: 'no-cache', floorSec: 3600, nowSec })).toBe(0)
  })

  it('D7: matches no-cache case-insensitively', (): void => {
    expect(computeTtl({ cacheControl: 'No-Cache', floorSec: 3600, nowSec })).toBe(0)
  })

  it('D7: still caches the qualified no-cache="<field>" form', (): void => {
    // The qualified form restricts the named response fields, not the response,
    // so it stays cacheable; only the bare directive means "do not reuse".
    const ttl = computeTtl({
      cacheControl: 'no-cache="set-cookie", max-age=100',
      floorSec: 10,
      nowSec,
    })
    expect(ttl).toBe(100)
  })

  it('returns 0 for private', (): void => {
    const ttl = computeTtl({
      cacheControl: 'private, max-age=100',
      floorSec: 3600,
      nowSec,
    })
    expect(ttl).toBe(0)
  })

  it('caps the ttl at maxSec', (): void => {
    const ttl = computeTtl({
      cacheControl: 'max-age=99999999',
      floorSec: 10,
      nowSec,
      maxSec: 1000,
    })
    expect(ttl).toBe(1000)
  })

  it('floors fractional ttl values to integers', (): void => {
    const ttl = computeTtl({
      cacheControl: 'max-age=120.9',
      floorSec: 10,
      nowSec,
    })
    expect(Number.isInteger(ttl)).toBe(true)
    expect(ttl).toBe(120)
  })
})

describe('computeTtl in fixed mode', (): void => {
  const nowSec = 1_000_000

  it.each([
    ['private, no-store', undefined],
    ['no-cache', undefined],
    ['max-age=5', undefined],
    ['s-maxage=999999', undefined],
    [undefined, 'Thu, 01 Jan 1970 00:00:00 GMT'],
  ])('returns the row TTL whatever the upstream says (%s %s)', (cacheControl, expires): void => {
    expect(computeTtl({ cacheControl, expires, floorSec: 86_400, nowSec, mode: 'fixed' })).toBe(
      86_400,
    )
  })

  it('still clamps to the maximum', (): void => {
    expect(computeTtl({ floorSec: 100, maxSec: 50, nowSec, mode: 'fixed' })).toBe(50)
  })

  it('lets a row TTL beyond the default cap through when the cap is raised to it', (): void => {
    const ninetyDays = 90 * 86_400
    expect(
      computeTtl({
        floorSec: ninetyDays,
        maxSec: Math.max(DEFAULT_MAX_SEC, ninetyDays),
        nowSec,
      }),
    ).toBe(ninetyDays)
  })
})
