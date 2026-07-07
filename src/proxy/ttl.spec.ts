import { parseCacheControl, computeTtl } from './ttl.js'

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
