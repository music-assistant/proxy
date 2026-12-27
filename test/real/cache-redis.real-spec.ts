import { MetricsService } from '../../src/metrics/metrics.service.js'
import { Redis } from 'ioredis'
import type { CachedEntry } from '../../src/proxy/proxy.models.js'
import { RedisCacheService } from '../../src/redis/redis-cache.service.js'
import { REAL_STATE_REDIS_URL } from './setup-real-env.js'

/**
 * The cache's Lua compare-and-delete against a real Valkey. ioredis-mock
 * emulates Lua, but not exactly: a missing hash field is `false` in Redis and a
 * null userdata in the mock, so the script's handling of an absent field is
 * only proven here. Uses the real-suite database; keys are unique per run.
 */
describe('RedisCacheService against a real Valkey', (): void => {
  let client: Redis
  let service: RedisCacheService
  const key = `mapx:v4:real-spec-${Date.now()}-${Math.random().toString(36).slice(2)}`

  const entry: CachedEntry = {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from([0x7b, 0x00, 0xff, 0x7d]),
    storedAt: 1_800_000_000,
    freshUntil: 1_800_003_600,
    upstreamUrl: 'https://example.test/x',
    canon: 'GET example /x',
  }

  beforeAll((): void => {
    client = new Redis(REAL_STATE_REDIS_URL, { maxRetriesPerRequest: 0 })
    service = new RedisCacheService(client)
  })

  afterEach(async (): Promise<void> => {
    await client.del(key)
  })

  it('counts a failed read once and recovers without counting misses', async () => {
    const m = new MetricsService()
    const cache = new RedisCacheService(client, m)
    await client.set(key, 'wrong type')
    expect(await cache.get(key)).toBeNull()
    await client.del(key)
    expect(await cache.get(key)).toBeNull()
    const text = await m.prometheus()
    expect(text).toContain('ma_proxy_store_errors_total{store="cache",operation="read"} 1')
    expect(text).toContain('ma_proxy_cache_lookup_duration_seconds_count 2')
  })
  afterAll((): void => {
    client.disconnect()
  })

  it('round-trips a binary body and its freshness in one read', async (): Promise<void> => {
    await service.set(key, entry, 60, 120)

    const read = await service.get(key)

    expect(read?.body.equals(entry.body)).toBe(true)
    expect(read?.freshUntil).toBe(entry.freshUntil)
    const ttl = await client.ttl(key)
    expect(ttl).toBeGreaterThan(170)
    expect(ttl).toBeLessThanOrEqual(180)
  })

  it('deletes an unchanged entry, including one whose freshUntil is missing', async (): Promise<void> => {
    await service.set(key, entry, 60)
    await client.hdel(key, 'freshUntil')
    const read = (await service.get(key))!

    expect(await service.deleteIfUnchanged(key, read)).toBe(true)
    expect(await client.exists(key)).toBe(0)
  })

  it('keeps an entry rewritten since it was read', async (): Promise<void> => {
    await service.set(key, entry, 60)
    const read = (await service.get(key))!
    await service.set(key, { ...entry, storedAt: entry.storedAt + 1 }, 60)

    expect(await service.deleteIfUnchanged(key, read)).toBe(false)
    expect(await client.exists(key)).toBe(1)
  })
})
