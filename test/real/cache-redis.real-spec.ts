import { ConfigService } from '@nestjs/config'
import { CacheWriter } from '../../src/redis/cache-writer.js'
import { MetricsService } from '../../src/metrics/metrics.service.js'
import { Redis } from 'ioredis'
import type { CachedEntry } from '../../src/proxy/proxy.models.js'
import { RedisCacheService, type WriteOutcome } from '../../src/redis/redis-cache.service.js'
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

  it.each(['absent', 'expiring', 'persistent'])(
    'preserves the %s key state when Valkey rejects the write expiry',
    async (state) => {
      if (state !== 'absent') await service.set(key, entry, 120)
      if (state === 'persistent') await client.persist(key)
      const previous = (await service.get(key)) ?? undefined
      const before = await client.pexpiretime(key)
      // Inject an EXPIREAT error on the server without changing shared ACLs.
      const pipeline = client.pipeline()
      const fault = new RedisCacheService({
        pipeline: () => ({
          evalBuffer: (script: string, count: number, ...args: string[]): void => {
            args[args.length - 1] = 'invalid-expiry'
            pipeline.eval(script, count, ...args)
          },
          exec: (): ReturnType<typeof pipeline.exec> => pipeline.exec(),
        }),
      } as unknown as Redis)
      const expiresAt = Math.floor(Date.now() / 1000) + 60
      const replacement = { ...entry, body: Buffer.from('replacement') }
      expect(await fault.setMany([{ key, entry: replacement, previous, expiresAt }])).toEqual([
        'failed',
      ])
      expect(await service.get(key)).toEqual(previous ?? null)
      expect(await client.pexpiretime(key)).toBe(before)
      if (previous) expect(await service.deleteIfUnchanged(key, previous)).toBe(true)
    },
  )

  it('accepts one concurrent cold writer, keeps binary bytes and uses the absolute expiry', async () => {
    const second = client.duplicate()
    try {
      const other = new RedisCacheService(second)
      await Promise.all([client.ping(), second.ping()])
      const expiresAt = Math.floor(Date.now() / 1000) + 70
      const job = { key, entry, expiresAt }
      const outcomes = await Promise.all([service.setMany([job]), other.setMany([job])])
      expect(outcomes.flat().sort()).toEqual(['conflict', 'stored'])
      const read = (await service.get(key))!
      expect(read.body).toEqual(entry.body)
      expect(read.generation).toBeTruthy()
      expect(await client.expiretime(key)).toBe(expiresAt)
      // A delayed command from the losing worker cannot overwrite or erase
      // another same-second replacement, even after delete and recreate.
      await client.del(key)
      await other.set(key, { ...entry, body: Buffer.from('newer') }, 60)
      expect(await service.setMany([{ ...job, previous: read }])).toEqual(['conflict'])
      expect(await service.deleteIfUnchanged(key, read)).toBe(false)
      expect((await service.get(key))?.body.toString()).toBe('newer')
    } finally {
      second.disconnect()
    }
  })

  it('maps embedded command failures and expired jobs to the correct positions', async () => {
    const bad = key + '-bad'
    const expiresAt = Math.floor(Date.now() / 1000) + 60
    const job = { key, entry, expiresAt }
    await client.set(bad, 'wrong type', 'EX', 60)
    try {
      expect(
        await service.setMany([
          { ...job, key: bad },
          { ...job, expiresAt: expiresAt - 61 },
          job,
          job,
        ]),
      ).toEqual(['failed', 'expired', 'stored', 'conflict'])
      const fresh = (await service.get(key))!
      expect(await service.setMany([{ ...job, previous: fresh }])).toEqual(['stored'])
      expect((await service.get(key))?.generation).not.toBe(fresh.generation)
    } finally {
      await client.del(bad)
    }
  })

  it.each(['body', 'status', 'headers', 'bad-json'])(
    'repairs a malformed hash (%s) via conditional population',
    async (field) => {
      await service.set(key, entry, 60)
      if (field === 'bad-json') await client.hset(key, 'headers', '{')
      else await client.hdel(key, field)
      await client.persist(key)
      expect(await service.get(key)).toBeNull()
      const expiresAt = Math.floor(Date.now() / 1000) + 60
      expect(await service.setMany([{ key, entry, expiresAt }])).toEqual(['stored'])
      expect((await service.get(key))?.body).toEqual(entry.body)
      expect(await client.expiretime(key)).toBe(expiresAt)
    },
  )

  it('cannot delete a same-second replacement while repairing invalid headers', async () => {
    await service.set(key, entry, 60)
    await client.hset(key, 'headers', 'bad')
    const reader = new RedisCacheService(client)
    const remove = reader.deleteIfUnchanged.bind(reader)
    reader.deleteIfUnchanged = async (k, version): Promise<boolean> => {
      await service.set(k, entry, 60)
      return remove(k, version)
    }
    expect(await reader.get(key)).toBeNull()
    expect((await service.get(key))?.body).toEqual(entry.body)
  })

  it('protects a recreated entry after a write commits but its ACK times out', async () => {
    await service.set(key, entry, 60)
    const previous = (await service.get(key))!
    const job = { key, entry, previous, expiresAt: Math.floor(Date.now() / 1000) + 60 }
    const delayed = new RedisCacheService(client)
    const writer = new CacheWriter(delayed, new MetricsService(), new ConfigService())
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let ack!: Promise<WriteOutcome[]>
    let removed: boolean | undefined
    delayed.deleteIfUnchanged = async (k, version): Promise<boolean> => {
      removed = await service.deleteIfUnchanged(k, version)
      return removed
    }
    delayed.setMany = async (writes): Promise<WriteOutcome[]> => {
      const results = await service.setMany(writes)
      ack = gate.then(() => results)
      await client.del(key)
      await service.set(key, { ...entry, body: Buffer.from('winner') }, 60)
      // The command committed, but the client deadline wins the race.
      return Promise.race([ack, Promise.reject(new Error('Command timed out'))])
    }
    const fresh = { ...entry, freshUntil: job.expiresAt }
    expect(writer.tryAdmit(key, fresh, 0, previous)).toBe(true)
    await writer.sealAndDrain()
    expect(removed).toBe(false)
    release()
    await expect(ack).resolves.toEqual(['stored'])
    expect(await service.setMany([job])).toEqual(['conflict'])
    expect((await service.get(key))?.body.toString()).toBe('winner')
  })

  it('upgrades an unchanged legacy entry once', async () => {
    await service.set(key, entry, 60)
    await client.hdel(key, 'generation')
    const previous = (await service.get(key))!
    const job = { key, entry, previous, expiresAt: Math.floor(Date.now() / 1000) + 60 }
    expect(await service.setMany([job])).toEqual(['stored'])
    expect(await service.setMany([job])).toEqual(['conflict'])
    expect(await service.deleteIfUnchanged(key, previous)).toBe(false)
  })
})
