import { ConfigService } from '@nestjs/config'
import { Redis } from 'ioredis'
import RedisMock from 'ioredis-mock'
import { MetricsService } from '../metrics/metrics.service.js'
import { type CachedEntry } from '../proxy/proxy.models.js'
import { CacheWriter } from './cache-writer.js'
import { RedisCacheService, type WriteOutcome } from './redis-cache.service.js'

function entry(body = Buffer.from('hello')): CachedEntry {
  const now = Math.floor(Date.now() / 1000)
  return {
    body,
    status: 200,
    headers: {},
    storedAt: now,
    freshUntil: now + 60,
    canon: 'example',
    upstreamUrl: 'https://example.test',
  }
}

function gate(): { wait: Promise<void>; release: () => void } {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

describe('CacheWriter', () => {
  const redis = new RedisMock({ port: 15983 }) as unknown as Redis
  let cache: RedisCacheService
  let writer: CacheWriter
  let metrics: MetricsService
  beforeEach(() => {
    cache = new RedisCacheService(redis)
    metrics = new MetricsService()
    writer = new CacheWriter(cache, metrics, new ConfigService())
  })
  afterEach(async () => {
    await writer.sealAndDrain()
    await redis.flushall()
  })
  afterAll(() => redis.disconnect())

  it('publishes before dispatch, copies the body, drains to storage and seals', async () => {
    const source = entry()
    expect(writer.tryAdmit('k', source, 60)).toBe(true)
    source.body.fill(0)
    expect(writer.peekFresh('k')?.body.toString()).toBe('hello')
    await writer.sealAndDrain()
    expect(writer.tryAdmit('other', entry(), 0)).toBe(false)
    expect(writer.peekFresh('k')).toBeUndefined()
    expect((await cache.get('k'))?.body.toString()).toBe('hello')
    expect(await redis.ttl('k')).toBeGreaterThan(110)
  })

  it('bounds scheduling, active pipelines and admission even while the first batches are stalled', async () => {
    const hold = gate()
    const batches: number[] = []
    cache.setMany = async (writes): Promise<WriteOutcome[]> => {
      batches.push(writes.length)
      await hold.wait
      return writes.map(() => 'stored')
    }
    let admitted = 0
    for (let i = 0; i < 600; i++) if (writer.tryAdmit(String(i), entry(), 0)) admitted++
    expect(admitted).toBe(256)
    await new Promise((resolve) => setImmediate(resolve))
    expect(batches).toEqual([32, 32])
    hold.release()
    await writer.sealAndDrain()
    expect(batches).toEqual(Array(8).fill(32))
    const text = await metrics.prometheus()
    expect(text).toContain('ma_proxy_cache_writer_events_total{event="saturated"} 344')
    expect(text).toContain('ma_proxy_cache_pending_writes 0\n')
    expect(text).toContain('ma_proxy_cache_pending_bytes 0\n')
  })

  it('splits by encoded size, counts retained bytes and refuses an oversized item', async () => {
    writer = new CacheWriter(
      cache,
      metrics,
      new ConfigService({ ASYNC_CACHE_MAX_BYTES: 3 * 1024 * 1024 }),
    )
    const groups: number[] = []
    cache.setMany = async (writes): Promise<WriteOutcome[]> => {
      groups.push(writes.length)
      return writes.map(() => 'stored')
    }
    const big = entry(Buffer.alloc(1024 * 1024))
    expect(writer.tryAdmit('x', entry(Buffer.alloc(2 * 1024 * 1024)), 0)).toBe(false)
    expect(writer.tryAdmit('1', big, 0)).toBe(true)
    expect(writer.tryAdmit('2', big, 0)).toBe(true)
    expect(writer.tryAdmit('3', big, 0)).toBe(false)
    await writer.sealAndDrain()
    expect(groups).toEqual([1, 1])
  })

  it.each(['conflict', 'stored', 'failed', 'expired'] as const)(
    'retires a %s before the next split pipeline finishes',
    async (outcome) => {
      const second = gate(),
        started = gate()
      const big = entry(Buffer.alloc(1024 * 1024))
      cache.setMany = async ([job]): Promise<WriteOutcome[]> => {
        if (job.key === 'first') return [outcome]
        started.release()
        await second.wait
        return ['stored']
      }
      await cache.set('first', entry(), 60)
      const previous = (await cache.get('first'))!
      expect(writer.tryAdmit('first', big, 0, previous)).toBe(true)
      expect(writer.tryAdmit('second', big, 0)).toBe(true)
      try {
        await started.wait
        expect(writer.peekFresh('first')).toBeUndefined()
        expect((await cache.get('first')) === null).toBe(
          outcome === 'failed' || outcome === 'expired',
        )
        expect(writer.peekFresh('second')).toBeDefined()
        expect(await metrics.prometheus()).toContain('ma_proxy_cache_pending_writes 2')
      } finally {
        second.release()
      }
    },
  )

  it('does not serve an expired pending entry or let an older completion delete a replacement', async () => {
    const first = gate(),
      second = gate()
    let calls = 0
    cache.setMany = async (): Promise<WriteOutcome[]> => {
      await (++calls === 1 ? first.wait : second.wait)
      return ['failed']
    }
    const expired = { ...entry(), freshUntil: Math.floor(Date.now() / 1000) - 1 }
    expect(writer.tryAdmit('k', expired, 120)).toBe(true)
    expect(writer.peekFresh('k')).toBeUndefined()
    await new Promise((resolve) => setImmediate(resolve))
    expect(writer.tryAdmit('k', entry(), 120)).toBe(true)
    first.release()
    await new Promise((resolve) => setImmediate(resolve))
    expect(writer.peekFresh('k')?.body.toString()).toBe('hello')
    second.release()
    await new Promise((resolve) => setImmediate(resolve))
    expect(writer.peekFresh('k')).toBeUndefined()
    expect(writer.tryAdmit('k', entry(), 120)).toBe(true)
  })

  it('handles rejected pipelines and removes only the superseded fallback', async () => {
    await cache.set('k', entry(), 60)
    const old = (await cache.get('k'))!
    cache.setMany = async (): Promise<WriteOutcome[]> => {
      throw new Error('lost ack')
    }
    expect(writer.tryAdmit('k', entry(), 60, old)).toBe(true)
    await writer.sealAndDrain()
    expect(await cache.get('k')).toBeNull()
    expect(writer.peekFresh('k')).toBeUndefined()
  })

  it('stops launching queued pipelines once the shutdown deadline expires', async () => {
    const hold = gate()
    let calls = 0
    cache.setMany = async (writes): Promise<WriteOutcome[]> => {
      calls++
      await hold.wait
      return writes.map(() => 'stored')
    }
    for (let i = 0; i < 96; i++) writer.tryAdmit(String(i), entry(), 60)
    await writer.sealAndDrain(10)
    expect(calls).toBe(2)
    hold.release()
    await writer.sealAndDrain()
    expect(calls).toBe(2)
    expect(writer.peekFresh('92')).toBeUndefined()
    expect(await metrics.prometheus()).toContain(
      'ma_proxy_cache_writer_events_total{event="drain_timeout"} 1',
    )
  })

  it('does not append to a stalled socket while an earlier timed-out command is still queued', async () => {
    let opened = false
    const blocked = new RedisCacheService(
      {
        status: 'ready',
        commandQueue: { peekFront: () => ({ command: { isSettled: true } }) },
        eval: () => {
          opened = true
          return 1
        },
        pipeline: () => {
          opened = true
          throw Error('unexpected pipeline')
        },
      } as unknown as Redis,
      metrics,
    )
    const job = { key: 'cache', entry: entry(), expiresAt: Math.floor(Date.now() / 1000) + 60 }
    expect(await blocked.setMany([job])).toEqual(['failed'])
    expect(await blocked.deleteIfUnchanged(job.key, job.entry)).toBe(false)
    expect(opened).toBe(false)
  })
})
