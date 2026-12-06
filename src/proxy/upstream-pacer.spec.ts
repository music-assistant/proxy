import { ConfigService } from '@nestjs/config'
import { RateLimiterMemory } from 'rate-limiter-flexible'
import { MetricsService } from '../metrics/metrics.service.js'
import { PROVIDERS } from '../providers/provider-registry.js'
import { buildMemoryPaceLimiters, type PaceLimiters, UpstreamPacer } from './upstream-pacer.js'

describe('UpstreamPacer', (): void => {
  let limiters: PaceLimiters
  let metrics: MetricsService

  const pacer = (config: Record<string, string> = {}): UpstreamPacer =>
    new UpstreamPacer(limiters, metrics, new ConfigService(config))
  const refused = (provider: string): number =>
    (metrics.snapshot() as { providers: Record<string, { paceRefused: number } | undefined> })
      .providers[provider]?.paceRefused ?? 0

  beforeEach((): void => {
    limiters = buildMemoryPaceLimiters()
    metrics = new MetricsService()
  })

  it('paces Last.fm at 4 requests a second', (): void => {
    expect(PROVIDERS.lastfm.upstreamPerSecond).toBe(4)
    expect(Object.keys(limiters)).toEqual(['lastfm'])
  })

  it('lets a provider without a rate through at once', async (): Promise<void> => {
    const subject = pacer()
    for (let n = 0; n < 20; n += 1) {
      await expect(subject.take('lrclib')).resolves.toBeUndefined()
    }
  })

  it('lets the first four requests in a second through, and holds the fifth for the next', async (): Promise<void> => {
    const subject = pacer()
    for (let n = 0; n < 4; n += 1) {
      await expect(subject.take('lastfm')).resolves.toBeUndefined()
    }
    const started = Date.now()

    await expect(subject.take('lastfm')).resolves.toBeUndefined()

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

    const waitMs = await subject.take('lastfm')

    expect(waitMs).toBeGreaterThan(0)
    expect(waitMs).toBeLessThanOrEqual(1000)
    expect(refused('lastfm')).toBe(1)
  })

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

    await expect(nodeB.take('lastfm')).resolves.toBeUndefined()
    await expect(nodeAWorker2.take('lastfm')).resolves.toBeGreaterThan(0)
  })

  it('lets a request through when the limiter fails', async (): Promise<void> => {
    const failing = new RateLimiterMemory({ points: 1, duration: 1 })
    failing.consume = (): Promise<never> => Promise.reject(new Error('connection lost'))
    limiters = { lastfm: failing }

    await expect(pacer().take('lastfm')).resolves.toBeUndefined()
  })

  it('rethrows a programming error instead of letting the request through', async (): Promise<void> => {
    const broken = new RateLimiterMemory({ points: 1, duration: 1 })
    broken.consume = (): Promise<never> => Promise.reject(new TypeError('bug'))
    limiters = { lastfm: broken }

    await expect(pacer().take('lastfm')).rejects.toThrow(TypeError)
  })
})
