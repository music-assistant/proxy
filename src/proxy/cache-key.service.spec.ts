import { CacheKeyService, canonicalize, cacheKeyFromCanon } from './cache-key.service.js'

describe('cache-key canonicalization', (): void => {
  const service = new CacheKeyService()

  it('is independent of query param order', (): void => {
    const a = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'a=1&b=2',
    })
    const b = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'b=2&a=1',
    })
    expect(a.key).toBe(b.key)
    expect(a.canon).toBe(b.canon)
  })

  it('preserves duplicate params (different from single)', (): void => {
    const single = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'tag=a',
    })
    const dup = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'tag=a&tag=b',
    })
    expect(dup.key).not.toBe(single.key)

    // Duplicate ordering should still be stable / order-independent.
    const dupReordered = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'tag=b&tag=a',
    })
    expect(dup.key).toBe(dupReordered.key)
  })

  it('excludes params listed in ignoreParams so the key matches without them', (): void => {
    const withKey = service.build({
      provider: 'fanarttv',
      method: 'GET',
      path: '/v3/music/mbid',
      query: 'foo=bar&api_key=secret',
      ignoreParams: ['api_key'],
    })
    const withoutKey = service.build({
      provider: 'fanarttv',
      method: 'GET',
      path: '/v3/music/mbid',
      query: 'foo=bar',
      ignoreParams: ['api_key'],
    })
    expect(withKey.key).toBe(withoutKey.key)
  })

  it('produces different keys for different accept headers', (): void => {
    const json = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
      accept: 'application/json',
    })
    const xml = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
      accept: 'application/xml',
    })
    expect(json.key).not.toBe(xml.key)
  })

  it('ignores accept-encoding (not part of canon)', (): void => {
    // canonicalize has no accept-encoding input; identical inputs => identical key.
    const first = canonicalize({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
      accept: 'application/json',
    })
    const second = canonicalize({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
      accept: 'application/json',
    })
    expect(first).toBe(second)
    expect(first).not.toContain('accept-encoding')
  })

  it('treats HEAD and GET as the same key', (): void => {
    const get = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
    })
    const head = service.build({
      provider: 'lrclib',
      method: 'HEAD',
      path: '/api/get',
      query: 'q=1',
    })
    expect(head.key).toBe(get.key)
  })

  it('produces different keys for different providers', (): void => {
    const lrclib = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
    })
    const itunes = service.build({
      provider: 'itunes',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
    })
    expect(lrclib.key).not.toBe(itunes.key)
  })

  it('namespaces the key with the mapx:v1: prefix', (): void => {
    const { key } = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
    })
    expect(key.startsWith('mapx:v1:')).toBe(true)
  })

  it('cacheKeyFromCanon is a stable sha256 over the canon string', (): void => {
    const canon = 'lrclib\nGET\n/api/get\nq=1\naccept=;accept-language='
    const key = cacheKeyFromCanon(canon)
    expect(key).toBe(cacheKeyFromCanon(canon))
    expect(key).toMatch(/^mapx:v1:[0-9a-f]{64}$/)
  })
})
