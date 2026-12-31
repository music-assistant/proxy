import { ConfigService } from '@nestjs/config'
import { Redis } from 'ioredis'
import { RateLimiterMemory } from 'rate-limiter-flexible'
import { MetricsService } from '../metrics/metrics.service.js'
import { PROVIDERS } from '../providers/provider-registry.js'
import {
  buildMemoryPaceLimiters,
  buildRedisPaceLimiters,
  PACE_UNAVAILABLE_WAIT_MS,
  type PaceLimiters,
  UpstreamPacer,
} from './upstream-pacer.js'

describe('UpstreamPacer', (): void => {
  let limiters: PaceLimiters
  let metrics: MetricsService

  const pacer = (config: Record<string, string> = {}): UpstreamPacer =>
    new UpstreamPacer(limiters, metrics, new ConfigService(config))
  /** The refusal wait of a take, undefined when it got a slot. */
  const refusal = async (subject: UpstreamPacer, provider: string): Promise<number | undefined> =>
    (await subject.take(provider)).refusedForMs
  const refused = (provider: string): number =>
    (metrics.snapshot() as { providers: Record<string, { paceRefused: number } | undefined> })
      .providers[provider]?.paceRefused ?? 0

  beforeEach((): void => {
    limiters = buildMemoryPaceLimiters()
    metrics = new MetricsService()
  })

  it('paces Last.fm at 4 requests a second, and Wikimedia at 3 for both its providers', (): void => {
    expect(PROVIDERS.lastfm.upstreamPerSecond).toBe(4)
    expect(PROVIDERS.wikipedia.upstreamPerSecond).toBe(3)
    expect(PROVIDERS.wikidata.upstreamPerSecond).toBe(3)
    expect(Object.keys(limiters)).toEqual(['lastfm', 'wikimedia'])
  })

  it('lets a provider without a rate through at once', async (): Promise<void> => {
    const subject = pacer()
    for (let n = 0; n < 20; n += 1) {
      await expect(subject.take('lrclib')).resolves.toMatchObject({ waited: false })
      await expect(refusal(subject, 'lrclib')).resolves.toBeUndefined()
    }
  })

  it('lets the first four requests in a second through, and holds the fifth for the next', async (): Promise<void> => {
    const subject = pacer()
    for (let n = 0; n < 4; n += 1) {
      await expect(subject.take('lastfm')).resolves.toMatchObject({ waited: false })
    }
    const started = Date.now()

    const fifth = await subject.take('lastfm')

    expect(fifth.refusedForMs).toBeUndefined()
    expect(fifth.waited).toBe(true)
    expect(Date.now() - started).toBeGreaterThan(500)
    expect(Date.now() - started).toBeLessThanOrEqual(1100)
    expect(refused('lastfm')).toBe(0)
  })

  it('refuses a request that would wait longer than it may, with the wait', async (): Promise<void> => {
    const subject = pacer()
    subject.maxWaitMs = 0
    for (let n = 0; n < 4; n += 1) {
      await subject.take('lastfm')
    }

    const waitMs = await refusal(subject, 'lastfm')

    expect(waitMs).toBeGreaterThan(0)
    expect(waitMs).toBeLessThanOrEqual(1000)
    expect(refused('lastfm')).toBe(1)
  })

  it('refuses at once when as many requests wait as the wait can serve', async (): Promise<void> => {
    const subject = pacer()
    subject.maxWaitMs = 1500
    for (let n = 0; n < 4; n += 1) {
      await subject.take('lastfm')
    }
    // Two seconds of waiting at 4 a second: eight may queue.
    const queued = Array.from({ length: 8 }, () => subject.take('lastfm'))
    await new Promise((resolve): void => void setTimeout(resolve, 20))
    const started = Date.now()

    const ninth = await subject.take('lastfm')

    expect(ninth.refusedForMs).toBeGreaterThan(0)
    expect(Date.now() - started).toBeLessThan(100)
    expect(refused('lastfm')).toBe(1)
    // The queue drains, and has room again afterwards.
    const outcomes = await Promise.all(queued)
    expect(outcomes.filter((outcome) => outcome.refusedForMs === undefined)).toHaveLength(4)
    await expect(subject.take('lastfm')).resolves.toMatchObject({ waited: true })
  }, 10_000)

  it('keeps one limit per egress address', async (): Promise<void> => {
    const nodeA = pacer({ UPSTREAM_EGRESS_ID: 'node-a' })
    const nodeB = pacer({ UPSTREAM_EGRESS_ID: 'node-b' })
    const nodeAWorker2 = pacer({ UPSTREAM_EGRESS_ID: 'node-a' })
    nodeA.maxWaitMs = 0
    nodeB.maxWaitMs = 0
    nodeAWorker2.maxWaitMs = 0
    for (let n = 0; n < 4; n += 1) {
      await nodeA.take('lastfm')
    }

    await expect(refusal(nodeB, 'lastfm')).resolves.toBeUndefined()
    await expect(refusal(nodeAWorker2, 'lastfm')).resolves.toBeGreaterThan(0)
  })

  it('keeps one limit for Wikipedia and Wikidata together, over every egress address', async (): Promise<void> => {
    const nodeA = pacer({ UPSTREAM_EGRESS_ID: 'node-a' })
    const nodeB = pacer({ UPSTREAM_EGRESS_ID: 'node-b' })
    nodeA.maxWaitMs = 0
    nodeB.maxWaitMs = 0
    await nodeA.take('wikipedia')
    await nodeB.take('wikidata')
    const given = await nodeA.take('wikipedia')
    await given.release()
    await expect(refusal(nodeB, 'wikidata')).resolves.toBeUndefined()

    await expect(refusal(nodeB, 'wikipedia')).resolves.toBeGreaterThan(0)
    await expect(refusal(nodeA, 'wikidata')).resolves.toBeGreaterThan(0)
    expect([refused('wikipedia'), refused('wikidata')]).toEqual([1, 1])
  })

  it('frees a slot that is given back', async (): Promise<void> => {
    const subject = pacer()
    subject.maxWaitMs = 0
    const slots = []
    for (let n = 0; n < 4; n += 1) {
      slots.push(await subject.take('lastfm'))
    }

    await slots[0].release()

    await expect(refusal(subject, 'lastfm')).resolves.toBeUndefined()
    await expect(refusal(subject, 'lastfm')).resolves.toBeGreaterThan(0)
  })

  it('refuses a request when the limiter fails', async (): Promise<void> => {
    const failing = new RateLimiterMemory({ points: 1, duration: 1 })
    failing.consume = (): Promise<never> => Promise.reject(new Error('connection lost'))
    limiters = { lastfm: failing }

    await expect(refusal(pacer(), 'lastfm')).resolves.toBe(PACE_UNAVAILABLE_WAIT_MS)
    expect(refused('lastfm')).toBe(1)
  })

  it('refuses a request while the state store is not connected, with no per-worker fallback', async (): Promise<void> => {
    const redis = new Redis({ lazyConnect: true })
    limiters = buildRedisPaceLimiters(redis)
    try {
      await expect(refusal(pacer(), 'lastfm')).resolves.toBe(PACE_UNAVAILABLE_WAIT_MS)
    } finally {
      redis.disconnect()
    }
  })

  it('rethrows a programming error instead of letting the request through', async (): Promise<void> => {
    const broken = new RateLimiterMemory({ points: 1, duration: 1 })
    broken.consume = (): Promise<never> => Promise.reject(new TypeError('bug'))
    limiters = { lastfm: broken }

    await expect(pacer().take('lastfm')).rejects.toThrow(TypeError)
  })
})
