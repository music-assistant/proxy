import { metricValue } from '../../test/metric-value.js'
import { type INestApplication } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type RedisMock from 'ioredis-mock'
import request from 'supertest'
import { clearCoolDowns, createTestApp } from '../../test/app-factory.js'
import { authedRequest, bearer, mintTestToken } from '../../test/auth-helper.js'
import { setupTestEnv } from '../../test/setup-env.js'
import { BudgetExhaustedException } from '../budget/budget-exhausted.exception.js'
import { BUDGET_LIMITERS, type BudgetLimiters } from '../budget/budget-limiters.js'
import { MetricsService } from '../metrics/metrics.service.js'
import { CoolDownService } from './cool-down.service.js'
import type { CachedEntry, ProxyResult } from './proxy.models.js'
import { ProxyService } from './proxy.service.js'
import { RedisCacheService } from '../redis/redis-cache.service.js'
import type { FetchFn } from './upstream-client.js'
import {
  MAX_PACE_WAIT_MS,
  PACE_LIMITERS,
  type PaceLimiters,
  type PaceOutcome,
  UpstreamPacer,
} from './upstream-pacer.js'

setupTestEnv()

const HOUR = 3_600
const DAY = 86_400
/** LRCLIB's default row: fresh for two weeks. */
const LRCLIB_TTL = 14 * DAY
/** What phish.in sends on every answer. */
const PHISHIN_CC = 'max-age=0, private, must-revalidate'

interface Reply {
  status: number
  body?: string
  headers?: Record<string, string>
  /** The fetch rejects, as on a connection failure. */
  fails?: boolean
}

/** An upstream answering from a script, one reply per call, the last repeating. */
class ScriptedUpstream {
  calls = 0
  private script: Reply[] = []

  /**
   * Sets the replies.
   * @param replies - In call order; the last one repeats.
   */
  answer(...replies: Reply[]): void {
    this.script = replies
    this.calls = 0
  }

  readonly fetch: FetchFn = async (): Promise<Response> => {
    const reply = this.script[Math.min(this.calls, this.script.length - 1)] ?? { status: 200 }
    this.calls += 1
    if (reply.fails === true) {
      throw new TypeError('fetch failed')
    }
    // A redirect has no body; anything else answers JSON.
    const redirects = reply.headers?.location !== undefined
    return new Response(redirects ? null : (reply.body ?? '{}'), {
      status: reply.status,
      headers: { 'content-type': 'application/json', ...reply.headers },
    })
  }
}

describe('cache policy through the proxy', (): void => {
  let app: INestApplication
  let redis: InstanceType<typeof RedisMock>
  let stateRedis: InstanceType<typeof RedisMock>
  let proxy: ProxyService
  const upstream = new ScriptedUpstream()
  let clock = Date.now()
  let pathSeq = 0

  beforeAll(async (): Promise<void> => {
    ;({ app, redis, stateRedis } = await createTestApp({ upstreamFetch: upstream.fetch }))
    proxy = app.get(ProxyService)
    proxy.now = (): number => clock
  })

  afterAll(async (): Promise<void> => {
    proxy.now = (): number => Date.now()
    if (app) await app.close()
  })

  beforeEach(async (): Promise<void> => {
    await redis.flushall()
    clock = Date.now()
    // Cool-downs are per provider and outlive a test; start each one without.
    await clearCoolDowns(app)
    upstream.answer({ status: 200, body: '{"v":1}' })
  })

  const api = (): ReturnType<typeof authedRequest> => authedRequest(app)
  const lrclib = (): string => `/v1/lrclib/api/get?track=${(pathSeq += 1)}`
  // An artist's albums: Apple's 24-hour default row.
  const apple = (): string => `/v1/applemusic/v1/catalog/us/artists/${(pathSeq += 1)}/albums`
  const advance = (seconds: number): void => {
    clock += seconds * 1000
  }
  const charged = (provider: string): number =>
    (
      app.get(MetricsService).snapshot() as {
        providers: Record<string, { budgetPointsCharged?: number } | undefined>
      }
    ).providers[provider]?.budgetPointsCharged ?? 0
  const coolDownRefused = (provider: string): number =>
    (
      app.get(MetricsService).snapshot() as {
        providers: Record<string, { coolDownRefused?: number } | undefined>
      }
    ).providers[provider]?.coolDownRefused ?? 0
  const stale = (): number =>
    (app.get(MetricsService).snapshot() as { totals: { cacheStale: number } }).totals.cacheStale

  describe('fixed rows', (): void => {
    it('stores an Apple Music catalog answer for its row TTL despite private, no-store', async (): Promise<void> => {
      upstream.answer({
        status: 200,
        body: '{"album":1}',
        headers: { 'cache-control': 'private, no-store', expires: '0' },
      })
      const path = apple()

      const miss = await api().get(path)
      const hit = await api().get(path)

      expect(miss.headers['x-cache']).toBe('MISS')
      expect(miss.headers['cache-control']).toBe(`private, max-age=${DAY}`)
      expect(miss.headers['age']).toBeUndefined()
      expect(hit.headers['x-cache']).toBe('HIT')
      expect(hit.headers['cache-control']).toBe(`private, max-age=${DAY}`)
      expect(upstream.calls).toBe(1)
      const [key] = await redis.keys('mapx:v4:*')
      const ttl = await redis.ttl(key)
      // Fresh for a day, then kept a week as a stale fallback.
      expect(ttl).toBeGreaterThan(DAY + 7 * DAY - 5)
      expect(ttl).toBeLessThanOrEqual(DAY + 7 * DAY)
    })

    it('still honours no-store on a floor row', async (): Promise<void> => {
      upstream.answer({ status: 200, body: '{}', headers: { 'cache-control': 'no-store' } })

      const res = await api().get(lrclib())

      expect(res.headers['x-cache']).toBe('MISS')
      expect(res.headers['cache-control']).toBe('no-store')
      expect(await redis.keys('mapx:v4:*')).toHaveLength(0)
    })

    it('keeps a phish.in show list an hour despite its private', async (): Promise<void> => {
      upstream.answer({
        status: 200,
        body: '{"shows":[]}',
        headers: { 'cache-control': PHISHIN_CC },
      })

      const miss = await api().get('/v1/phishin/api/v2/shows?per_page=20&sort=date:desc')

      expect(miss.headers['x-cache']).toBe('MISS')
      expect(miss.headers['cache-control']).toBe(`private, max-age=${HOUR}`)
    })

    it('never stores the random show of phish.in', async (): Promise<void> => {
      upstream.answer({ status: 200, body: '{"id":1}', headers: { 'cache-control': PHISHIN_CC } })

      const first = await api().get('/v1/phishin/api/v2/shows/random')
      const second = await api().get('/v1/phishin/api/v2/shows/random')

      expect([first.headers['x-cache'], second.headers['x-cache']]).toEqual(['MISS', 'MISS'])
      expect(second.headers['cache-control']).toBe('no-store')
      expect(upstream.calls).toBe(2)
      expect(await redis.keys('mapx:v4:*')).toHaveLength(0)
    })
  })

  describe('stale-if-error', (): void => {
    it('serves an expired entry as STALE when the upstream fails, with Age past max-age', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      advance(LRCLIB_TTL + HOUR)
      upstream.answer({ status: 503, body: '{"error":"down"}', headers: { 'retry-after': '5' } })
      const before = stale()

      const res = await api().get(path)

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ v: 1 })
      expect(res.headers['x-cache']).toBe('STALE')
      expect(res.headers['cache-control']).toBe(`private, max-age=${LRCLIB_TTL}`)
      expect(Number(res.headers['age'])).toBeGreaterThan(LRCLIB_TTL)
      expect(res.headers['retry-after']).toBeUndefined()
      expect(res.headers['warning']).toBeUndefined()
      expect(stale()).toBe(before + 1)
    })

    it('replaces an expired entry when the upstream answers again', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      advance(LRCLIB_TTL + HOUR)
      upstream.answer({ status: 200, body: '{"v":2}' })
      const before = charged('lrclib')

      const res = await api().get(path)
      const afterRefresh = charged('lrclib')
      const again = await api().get(path)

      // Refreshing an expired entry is a miss like any other: charged exactly
      // once (lrclib costs 1 point, and the test client is past the ramp),
      // and the hit that follows is free.
      expect(afterRefresh).toBe(before + 1)
      expect(charged('lrclib')).toBe(afterRefresh)
      expect(res.headers['x-cache']).toBe('MISS')
      expect(res.body).toEqual({ v: 2 })
      expect(again.headers['x-cache']).toBe('HIT')
      expect(again.body).toEqual({ v: 2 })
    })

    it('replaces an expired entry with a negative one on a 404', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      advance(LRCLIB_TTL + HOUR)
      upstream.answer({ status: 404, body: '{"error":"gone"}' })

      const res = await api().get(path)
      const again = await api().get(path)

      expect(res.status).toBe(404)
      expect(again.status).toBe(404)
      expect(again.headers['x-cache']).toBe('HIT')
      // A negative entry has no stale window: it expires with its TTL.
      const [key] = await redis.keys('mapx:v4:*')
      const ttl = await redis.ttl(key)
      expect(ttl).toBeGreaterThan(0)
      expect(ttl).toBeLessThanOrEqual(60)
    })

    it.each([
      ['an uncacheable 404', { status: 404, body: '{}', headers: { 'cache-control': 'no-store' } }],
      [
        'an uncacheable 200',
        { status: 200, body: '{"v":2}', headers: { 'cache-control': 'no-store' } },
      ],
    ])('drops the fallback when %s supersedes it', async (_label, reply): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      advance(LRCLIB_TTL + HOUR)
      upstream.answer(reply)
      await api().get(path)
      upstream.answer({ status: 503, body: '{}' })

      const res = await api().get(path)

      // Not the old 200, which the upstream has since replaced.
      expect(res.status).toBe(503)
      expect(res.headers['x-cache']).toBe('MISS')
      expect(await redis.keys('mapx:v4:*')).toHaveLength(0)
    })

    it('drops a superseded fallback whose freshUntil was missing', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      const [key] = await redis.keys('mapx:v4:*')
      await redis.hdel(key, 'freshUntil')
      upstream.answer({ status: 404, body: '{}', headers: { 'cache-control': 'no-store' } })
      await api().get(path)
      upstream.answer({ status: 503, body: '{}' })

      const res = await api().get(path)

      expect(res.status).toBe(503)
      expect(await redis.keys('mapx:v4:*')).toHaveLength(0)
    })

    it('answers no-store and drops the fallback when the refresh cannot be written', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      advance(LRCLIB_TTL + HOUR)
      upstream.answer({ status: 200, body: '{"v":2}' })
      const cache = app.get(RedisCacheService)
      const realSet = cache.set.bind(cache)
      cache.set = async (): Promise<boolean> => false
      let refreshed: request.Response
      try {
        refreshed = await api().get(path)
      } finally {
        cache.set = realSet
      }
      upstream.answer({ status: 503, body: '{}' })

      const failed = await api().get(path)

      expect(refreshed.body).toEqual({ v: 2 })
      expect(refreshed.headers['cache-control']).toBe('no-store')
      expect(refreshed.headers['vary']).toBeUndefined()
      // The superseded {"v":1} is not revived.
      expect(failed.status).toBe(503)
    })

    it('keeps the fallback after a HEAD, which says nothing about the body', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      advance(LRCLIB_TTL + HOUR)
      upstream.answer({ status: 200, body: '' })
      await api().head(path)
      upstream.answer({ status: 503, body: '{}' })

      const res = await api().get(path)

      expect(res.headers['x-cache']).toBe('STALE')
      expect(res.body).toEqual({ v: 1 })
    })

    it('answers the upstream error once the entry is gone (past its stale window)', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      // What the hard expiry does in real Redis at TTL + stale window.
      await redis.flushall()
      upstream.answer({ status: 503, body: '{}' })

      const res = await api().get(path)

      expect(res.status).toBe(503)
      expect(res.headers['x-cache']).toBe('MISS')
      expect(res.headers['cache-control']).toBe('no-store')
    })

    it('serves STALE in place of the credential-state 502, with nothing from the upstream', async (): Promise<void> => {
      const path = apple()
      await api().get(path).expect(200)
      advance(DAY + HOUR)
      upstream.answer({
        status: 401,
        body: '{"error":"key revoked for team X"}',
        headers: { 'x-apple-detail': 'revoked' },
      })

      const res = await api().get(path)

      expect(res.status).toBe(200)
      expect(res.headers['x-cache']).toBe('STALE')
      expect(res.text).toBe('{"v":1}')
      expect(res.headers['x-apple-detail']).toBeUndefined()
    })

    it('serves STALE on a 429, and keeps serving it without asking during the cool-down', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      advance(LRCLIB_TTL + HOUR)
      upstream.answer({ status: 429, body: '{}', headers: { 'retry-after': '120' } })

      const first = await api().get(path)
      upstream.answer({ status: 200, body: '{"v":2}' })
      const cooling = await api().get(path)
      advance(121)
      const after = await api().get(path)

      expect(first.headers['x-cache']).toBe('STALE')
      expect(first.headers['retry-after']).toBeUndefined()
      expect(cooling.headers['x-cache']).toBe('STALE')
      // During the cool-down the upstream was not asked at all.
      expect(upstream.calls).toBe(1)
      expect(after.headers['x-cache']).toBe('MISS')
      expect(after.body).toEqual({ v: 2 })
    })

    it('answers 429 without asking or charging during the cool-down when no stale copy is held', async (): Promise<void> => {
      upstream.answer({ status: 429, body: '{"slow":"down"}', headers: { 'retry-after': '120' } })
      const first = await api().get(lrclib())
      upstream.answer({ status: 200, body: '{"v":2}' })
      const before = charged('lrclib')
      const refusedBefore = coolDownRefused('lrclib')

      advance(30)
      const cooling = await api().get(lrclib())
      // answer() restarted the count: nothing was asked during the cool-down.
      const askedWhileCooling = upstream.calls
      advance(91)
      const after = await api().get(lrclib())

      expect(first.status).toBe(429)
      expect(cooling.status).toBe(429)
      expect(cooling.headers['x-cache']).toBe('MISS')
      expect(cooling.headers['cache-control']).toBe('no-store')
      expect(cooling.body).toEqual({ error: 'Upstream request failed' })
      // An anonymous provider's Retry-After is relayed, so the time left is too.
      expect(cooling.headers['retry-after']).toBe('90')
      expect(askedWhileCooling).toBe(0)
      expect(coolDownRefused('lrclib')).toBe(refusedBefore + 1)
      expect(after.status).toBe(200)
      expect(after.headers['x-cache']).toBe('MISS')
      expect(charged('lrclib')).toBe(before + 1)
      expect(await redis.keys('mapx:v4:*')).toHaveLength(1)
    })

    it('answers a credentialed provider cooling down like its upstream 429, with the rounded wait', async (): Promise<void> => {
      upstream.answer({ status: 429, body: '{}', headers: { 'retry-after': '7' } })
      const first = await api().get(apple())
      upstream.answer({ status: 200, body: '{"v":2}' })
      const before = charged('applemusic')

      advance(4)
      const cooling = await api().get(apple())

      // Seven seconds would be the key's exact quota state; fifteen is a step.
      expect(first.headers['retry-after']).toBe('15')
      expect(cooling.status).toBe(429)
      expect(cooling.headers['retry-after']).toBe('11')
      expect(cooling.headers['x-cache']).toBe(first.headers['x-cache'])
      expect(cooling.headers['content-type']).toBe(first.headers['content-type'])
      expect(cooling.text).toBe(first.text)
      expect(upstream.calls).toBe(0)
      expect(charged('applemusic')).toBe(before)
    })

    it('tells the caller of a credentialed 429 the longer rest another worker started', async (): Promise<void> => {
      const coolDown = app.get(CoolDownService)
      const sync = coolDown.sync
      // This worker has not read the other worker's rest yet.
      coolDown.sync = (): Promise<void> => Promise.resolve()
      try {
        await stateRedis.set('cooldown:applemusic', `${clock + 300_000} 300000`)
        upstream.answer({ status: 429, body: '{}', headers: { 'retry-after': '7' } })

        const res = await api().get(apple())

        expect(upstream.calls).toBe(1)
        expect(res.status).toBe(429)
        expect(res.headers['retry-after']).toBe('300')
      } finally {
        coolDown.sync = sync
      }
    })

    it('refuses a Range request without asking during the cool-down', async (): Promise<void> => {
      upstream.answer({ status: 429, body: '{}', headers: { 'retry-after': '120' } })
      await api().get(lrclib())
      upstream.answer({ status: 206, body: '{"v":2}' })

      const res = await api().get(lrclib()).set('Range', 'bytes=0-1')

      expect(res.status).toBe(429)
      expect(res.headers['x-cache']).toBe('MISS')
      expect(upstream.calls).toBe(0)
    })

    it('caps the cool-down at five minutes', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      advance(LRCLIB_TTL + HOUR)
      upstream.answer({ status: 429, body: '{}', headers: { 'retry-after': '86400' } })
      await api().get(path)
      upstream.answer({ status: 200, body: '{"v":3}' })

      advance(299)
      const cooling = await api().get(path)
      advance(2)
      const res = await api().get(path)

      expect(cooling.headers['x-cache']).toBe('STALE')
      expect(res.headers['x-cache']).toBe('MISS')
    })

    it('serves STALE when the upstream cannot be reached at all', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      advance(LRCLIB_TTL + HOUR)
      upstream.answer({ status: 0, fails: true })

      const res = await api().get(path)
      upstream.answer({ status: 0, fails: true })
      const gone = await api().get(lrclib())

      expect(res.status).toBe(200)
      expect(res.headers['x-cache']).toBe('STALE')
      expect(res.body).toEqual({ v: 1 })
      expect(gone.status).toBe(502)
    })

    it('treats an entry without freshUntil (written before v3 fields) as stale', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      const [key] = await redis.keys('mapx:v4:*')
      await redis.hdel(key, 'freshUntil')
      upstream.answer({ status: 503, body: '{}' })

      const fallback = await api().get(path)
      upstream.answer({ status: 200, body: '{"v":2}' })
      const refreshed = await api().get(path)

      expect(fallback.headers['x-cache']).toBe('STALE')
      expect(fallback.body).toEqual({ v: 1 })
      expect(refreshed.headers['x-cache']).toBe('MISS')
      expect(refreshed.body).toEqual({ v: 2 })
    })

    it('takes a cool-down from a Retry-After date', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      advance(LRCLIB_TTL + HOUR)
      const at = new Date(clock + 60_000).toUTCString()
      upstream.answer({ status: 429, body: '{}', headers: { 'retry-after': at } })
      await api().get(path)
      upstream.answer({ status: 200, body: '{"v":2}' })

      advance(50)
      const cooling = await api().get(path)
      advance(11)
      const after = await api().get(path)

      expect(cooling.headers['x-cache']).toBe('STALE')
      expect(after.headers['x-cache']).toBe('MISS')
    })

    it('cools down for ten seconds after a 429 without a Retry-After it can read', async (): Promise<void> => {
      for (const headers of [{} as Record<string, string>, { 'retry-after': 'soon' }]) {
        upstream.answer({ status: 429, body: '{}', headers })
        await api().get(lrclib())
        upstream.answer({ status: 200, body: '{"v":2}' })

        advance(9)
        const cooling = await api().get(lrclib())
        const askedWhileCooling = upstream.calls
        advance(2)
        const after = await api().get(lrclib())

        expect(cooling.status).toBe(429)
        expect(cooling.headers['retry-after']).toBe('1')
        expect(askedWhileCooling).toBe(0)
        expect(after.status).toBe(200)
        expect(upstream.calls).toBe(1)
      }
    })

    it('starts no cool-down when Retry-After asks for no wait', async (): Promise<void> => {
      for (const retryAfter of ['0', new Date(clock - 60_000).toUTCString()]) {
        const path = lrclib()
        await api().get(path).expect(200)
        advance(LRCLIB_TTL + HOUR)
        upstream.answer({ status: 429, body: '{}', headers: { 'retry-after': retryAfter } })
        await api().get(path)
        upstream.answer({ status: 200, body: '{"v":2}' })

        const next = await api().get(path)

        expect(next.headers['x-cache']).toBe('MISS')
      }
    })

    it.each([
      ['a 403', { status: 403, body: '{}' }],
      ['a 503', { status: 503, body: '{}' }],
      ['a failed fetch', { status: 0, fails: true }],
    ] as Array<[string, Reply]>)(
      'starts no cool-down on %s from a provider that does not rest on failures',
      async (_label, failure): Promise<void> => {
        upstream.answer(failure)
        await api().get(lrclib())
        upstream.answer({ status: 200, body: '{"v":2}' })

        const next = await api().get(lrclib())

        expect(next.status).toBe(200)
        expect(next.headers['x-cache']).toBe('MISS')
        expect(upstream.calls).toBe(1)
      },
    )

    it('does not round the default cool-down of a credentialed provider', async (): Promise<void> => {
      const path = apple()
      await api().get(path).expect(200)
      advance(DAY + HOUR)
      upstream.answer({ status: 429, body: '{}' })
      await api().get(path)
      upstream.answer({ status: 200, body: '{"v":2}' })

      // Ten seconds is the proxy's own figure, so it tells nothing about our key.
      advance(9)
      const cooling = await api().get(path)
      advance(2)
      const after = await api().get(path)

      expect(cooling.headers['x-cache']).toBe('STALE')
      expect(after.headers['x-cache']).toBe('MISS')
    })

    it('ignores a Retry-After from a redirect target on another origin', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      advance(LRCLIB_TTL + HOUR)
      upstream.answer(
        { status: 302, headers: { location: 'https://elsewhere.example/limited' } },
        { status: 429, body: '{}', headers: { 'retry-after': '300' } },
      )
      const first = await api().get(path)
      upstream.answer({ status: 200, body: '{"v":2}' })

      const next = await api().get(path)

      expect(first.headers['x-cache']).toBe('STALE')
      expect(next.headers['x-cache']).toBe('MISS')
    })

    it.each([
      ['3', 5],
      ['7', 15],
      ['15', 15],
      ['16', 30],
      ['31', 60],
      ['61', 120],
      ['121', 300],
      ['86400', 300],
    ])(
      "rounds a credentialed provider's Retry-After of %s s up to a %i s cool-down",
      async (retryAfter, stepSec): Promise<void> => {
        const path = apple()
        await api().get(path).expect(200)
        advance(DAY + HOUR)
        upstream.answer({ status: 429, body: '{}', headers: { 'retry-after': retryAfter } })
        await api().get(path)
        upstream.answer({ status: 200, body: '{"v":2}' })

        advance(stepSec - 1)
        const cooling = await api().get(path)
        advance(2)
        const after = await api().get(path)

        expect(cooling.headers['x-cache']).toBe('STALE')
        expect(after.headers['x-cache']).toBe('MISS')
      },
    )

    it('tells the caller of a credentialed 429 without Retry-After the default cool-down', async (): Promise<void> => {
      upstream.answer({ status: 429, body: '{}' })

      const res = await api().get(apple())

      expect(res.status).toBe(429)
      expect(res.headers['retry-after']).toBe('10')
    })

    it('keeps a cool-down to the provider that asked for it', async (): Promise<void> => {
      const lyrics = lrclib()
      const album = apple()
      await api().get(lyrics).expect(200)
      await api().get(album).expect(200)
      advance(LRCLIB_TTL + HOUR)
      upstream.answer({ status: 429, body: '{}', headers: { 'retry-after': '120' } })
      await api().get(lyrics)
      upstream.answer({ status: 200, body: '{"v":2}' })

      const other = await api().get(album)

      expect(other.headers['x-cache']).toBe('MISS')
    })

    it('sets the hard expiry from the row stale window', async (): Promise<void> => {
      await api().get('/v1/theaudiodb/api/v2/json/search/artist/coldplay').expect(200)

      const [key] = await redis.keys('mapx:v4:*')
      const ttl = await redis.ttl(key)

      // Search rows: fresh a day, kept one more hour as a fallback.
      expect(ttl).toBeGreaterThan(DAY + HOUR - 5)
      expect(ttl).toBeLessThanOrEqual(DAY + HOUR)
    })

    it('keeps Radio Paradise now-playing half a minute, with no stale window', async (): Promise<void> => {
      upstream.answer({ status: 200, body: '{"v":1}', headers: { 'cache-control': 'no-cache' } })

      const miss = await api().get('/v1/radioparadise/api/now_playing?chan=0')

      expect(miss.headers['cache-control']).toBe('private, max-age=30')
      const [key] = await redis.keys('mapx:v4:*')
      // The hard expiry is the freshness itself: nothing is kept to serve stale.
      const ttl = await redis.ttl(key)
      expect(ttl).toBeGreaterThan(25)
      expect(ttl).toBeLessThanOrEqual(30)
    })

    it('answers a HEAD from a stale entry like a hit, with its length', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      advance(LRCLIB_TTL + HOUR)
      upstream.answer({ status: 503, body: '{}' })

      const res = await api().head(path)

      expect(res.headers['x-cache']).toBe('STALE')
      expect(res.headers['content-length']).toBe(String('{"v":1}'.length))
    })
  })

  describe('budget', (): void => {
    const client = 'cache-policy-budget-client'
    const asClient = (path: string): request.Test =>
      request(app.getHttpServer() as Parameters<typeof request>[0])
        .get(path)
        .set('Authorization', bearer(mintTestToken({ clientId: client })))

    beforeEach(async (): Promise<void> => {
      const limiters = app.get<BudgetLimiters>(BUDGET_LIMITERS)
      await limiters.burst.block(client, 600)
      await limiters.sustained.block(client, 600)
    })

    it('serves STALE to an exhausted caller when a fallback exists', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      advance(LRCLIB_TTL + HOUR)
      upstream.answer({ status: 200, body: '{"v":9}' })
      const calls = upstream.calls

      const res = await asClient(path)

      expect(res.status).toBe(200)
      expect(res.headers['x-cache']).toBe('STALE')
      expect(res.body).toEqual({ v: 1 })
      expect(upstream.calls).toBe(calls)
    })

    it('serves STALE when every flight it joined was led by a refused client', async (): Promise<void> => {
      const path = lrclib()
      await api().get(path).expect(200)
      const [key] = await redis.keys('mapx:v4:*')
      const entry = (await app.get(RedisCacheService).get(key)) as CachedEntry
      advance(LRCLIB_TTL + HOUR)
      // Every flight this caller joins is someone else's, and is refused.
      const internals = proxy as unknown as {
        singleFlight: { run: (...args: unknown[]) => Promise<ProxyResult> }
        leaderPays: (
          key: string,
          request: unknown,
          load: () => Promise<ProxyResult>,
          stale?: CachedEntry,
        ) => Promise<ProxyResult>
      }
      const original = internals.singleFlight.run
      const joins = (): Promise<number> =>
        metricValue(app.get(MetricsService), 'single_flight_wait_seconds_count{provider="lrclib"}')
      const start = await joins()
      internals.singleFlight.run = async (...args: unknown[]): Promise<ProxyResult> => {
        ;(args[2] as () => void)()
        throw new BudgetExhaustedException(60)
      }
      const request = { provider: 'lrclib', method: 'GET', safePath: 'x', policy: { missCost: 1 } }
      const noLoad = async (): Promise<ProxyResult> => {
        throw new Error('never loads')
      }
      try {
        const served = await internals.leaderPays('k', request, noLoad, entry)
        const refused = await internals.leaderPays('k', request, noLoad)

        expect(served.cache).toBe('STALE')
        expect(await joins()).toBe(start + 6)
        expect(refused.status).toBe(503)
        expect(refused.cache).toBe('MISS')
        expect(refused.headers['retry-after']).toBe('1')
        expect(JSON.parse(refused.body.toString())).toEqual({ error: 'Not served; retry' })
      } finally {
        internals.singleFlight.run = original
      }
    })

    it('answers 429 to an exhausted caller without one', async (): Promise<void> => {
      const res = await asClient(lrclib())

      expect(res.status).toBe(429)
      expect(res.headers['cache-control']).toBe('no-store')
    })
  })

  describe('no-data answers', (): void => {
    const unknownArtist = '/v1/fanarttv/v3/music/00000000-0000-0000-0000-000000000000'

    it("keeps fanart.tv's {} for the row's negative TTL, with no stale window", async (): Promise<void> => {
      upstream.answer({ status: 200, body: '{}\n' })

      const miss = await api().get(unknownArtist)
      const hit = await api().get(unknownArtist)

      expect(miss.status).toBe(200)
      expect(miss.headers['cache-control']).toBe(`private, max-age=${DAY}`)
      expect(hit.headers['x-cache']).toBe('HIT')
      expect(hit.text).toBe('{}\n')
      const [key] = await redis.keys('mapx:v4:*')
      // Fresh for a day, and nothing kept past that to serve stale.
      const ttl = await redis.ttl(key)
      expect(ttl).toBeGreaterThan(DAY - 5)
      expect(ttl).toBeLessThanOrEqual(DAY)
    })

    it("keeps TheAudioDB's No data found a week, not 30 days", async (): Promise<void> => {
      upstream.answer({ status: 200, body: '{"Message":"No data found"}' })

      const res = await api().get('/v1/theaudiodb/api/v2/json/lookup/artist_mb/00000000')

      expect(res.headers['cache-control']).toBe(`private, max-age=${7 * DAY}`)
    })

    it('keeps an answer with data for the row TTL', async (): Promise<void> => {
      upstream.answer({ status: 200, body: '{"name":"Coldplay","artistthumb":[]}' })

      const res = await api().get(unknownArtist)

      expect(res.headers['cache-control']).toBe(`private, max-age=${30 * DAY}`)
    })

    it('leaves {} alone on a provider that declares no such body', async (): Promise<void> => {
      upstream.answer({ status: 200, body: '{}' })

      const res = await api().get(lrclib())

      expect(res.headers['cache-control']).toBe(`private, max-age=${LRCLIB_TTL}`)
    })
  })

  describe('Last.fm', (): void => {
    const lastfm = (): string =>
      `/v1/lastfm/2.0/?method=artist.getSimilar&mbid=${(pathSeq += 1)}&format=json`
    let pacer: UpstreamPacer

    beforeEach(async (): Promise<void> => {
      pacer = app.get(UpstreamPacer)
      pacer.maxWaitMs = 0
      // The rate is a shared limiter that outlives a test; start each one with it unused.
      await app.get<PaceLimiters>(PACE_LIMITERS).lastfm.delete('all')
    })

    afterAll((): void => {
      pacer.maxWaitMs = MAX_PACE_WAIT_MS
    })

    it('keeps an error answered with a 200 for the negative TTL, as it came', async (): Promise<void> => {
      const body = '{"message":"The artist you supplied could not be found","error":6}'
      upstream.answer({ status: 200, body })

      const res = await api().get(lastfm())

      expect(res.status).toBe(200)
      expect(res.text).toBe(body)
      expect(res.headers['cache-control']).toBe(`private, max-age=${DAY}`)
      const [key] = await redis.keys('mapx:v4:*')
      expect(await redis.ttl(key)).toBeLessThanOrEqual(DAY)
    })

    it('answers a rate-limit error in a 200 as a 429 and stores nothing', async (): Promise<void> => {
      upstream.answer({ status: 200, body: '{"message":"Rate Limit Exceeded","error":29}' })

      const res = await api().get(lastfm())

      expect(res.status).toBe(429)
      expect(res.text).toBe('{"error":"Upstream request failed"}')
      expect(await redis.keys('mapx:v4:*')).toHaveLength(0)
    })

    it.each([8, 11, 16])(
      'answers error %i in a 200 as an upstream failure and stores nothing',
      async (code): Promise<void> => {
        upstream.answer({ status: 200, body: `{"message":"Operation failed","error":${code}}` })

        const res = await api().get(lastfm())

        expect(res.status).toBe(503)
        expect(res.text).toBe('{"error":"Upstream request failed"}')
        expect(await redis.keys('mapx:v4:*')).toHaveLength(0)
      },
    )

    it('serves a stale copy for a backend failure in a 200', async (): Promise<void> => {
      const path = lastfm()
      await api().get(path).expect(200)
      advance(7 * DAY + HOUR)
      upstream.answer({ status: 200, body: '{"message":"Operation failed","error":8}' })

      const res = await api().get(path)

      expect(res.headers['x-cache']).toBe('STALE')
      expect(res.body).toEqual({ v: 1 })
    })

    it.each([10, 26])(
      'answers credential error %i in a 200 with the credential-failure 502 and stores nothing',
      async (code): Promise<void> => {
        const authFailures = (): number =>
          (
            app.get(MetricsService).snapshot() as {
              providers: Record<string, { upstreamAuthFailure?: number } | undefined>
            }
          ).providers['lastfm']?.upstreamAuthFailure ?? 0
        const before = authFailures()
        upstream.answer({ status: 200, body: `{"message":"Suspended API key","error":${code}}` })

        const res = await api().get(lastfm())

        expect(res.status).toBe(502)
        expect(res.text).toBe('{"error":"Upstream request failed"}')
        expect(authFailures()).toBe(before + 1)
        expect(await redis.keys('mapx:v4:*')).toHaveLength(0)
      },
    )

    it('reads an error in a 200 whatever the cacheable size is', async (): Promise<void> => {
      // A body over MAX_CACHEABLE_BYTES is not stored, but it is still an error.
      const config = app.get(ConfigService)
      const originalGet = config.get.bind(config)
      config.get = ((name: string): unknown =>
        name === 'MAX_CACHEABLE_BYTES' ? '16' : originalGet(name)) as typeof config.get
      try {
        upstream.answer({ status: 200, body: '{"message":"Suspended API key","error":26}' })
        const refused = await api().get(lastfm())
        upstream.answer({ status: 200, body: '{"message":"Rate Limit Exceeded","error":29}' })
        const limited = await api().get(lastfm())

        expect(refused.status).toBe(502)
        expect(refused.text).toBe('{"error":"Upstream request failed"}')
        expect(limited.status).toBe(429)
        expect(limited.text).toBe('{"error":"Upstream request failed"}')
      } finally {
        config.get = originalGet
      }
    })

    it('sends nothing for a miss whose provider began cooling down while it waited for a slot', async (): Promise<void> => {
      const original = pacer.take
      let released = 0
      pacer.take = async (provider: string): Promise<PaceOutcome> => {
        const outcome = await original.call(pacer, provider)
        pacer.take = original
        // While this request holds its slot, another is told to back off.
        upstream.answer({ status: 200, body: '{"message":"Rate Limit Exceeded","error":29}' })
        await api().get(lastfm()).expect(429)
        upstream.answer({ status: 200, body: '{"v":1}' })
        return {
          ...outcome,
          release: (): Promise<void> => {
            released += 1
            return outcome.release()
          },
        }
      }
      try {
        const res = await api().get(lastfm())

        expect(res.status).toBe(429)
        expect(res.headers['retry-after']).toBeDefined()
        // Counted from the last scripted answer: the waiting miss sent nothing.
        expect(upstream.calls).toBe(0)
        expect(released).toBe(1)
      } finally {
        pacer.take = original
      }
    })

    it('does not follow a redirect, which would be a request without a slot', async (): Promise<void> => {
      upstream.answer({
        status: 301,
        headers: { location: 'https://ws.audioscrobbler.com/2.0/?method=artist.getSimilar' },
      })

      const res = await api().get(lastfm())

      expect(res.status).toBe(502)
      expect(res.text).toBe('{"error":"Upstream request failed"}')
      expect(upstream.calls).toBe(1)
    })

    it('gives the slot back to a client over its budget, and takes none once it is known', async (): Promise<void> => {
      const client = 'cache-policy-lastfm-blocked'
      const limiters = app.get<BudgetLimiters>(BUDGET_LIMITERS)
      await limiters.burst.block(client, 600)
      await limiters.sustained.block(client, 600)
      const asBlocked = (): request.Test =>
        request(app.getHttpServer() as Parameters<typeof request>[0])
          .get(lastfm())
          .set('Authorization', bearer(mintTestToken({ clientId: client })))
      const original = pacer.take
      let takes = 0
      pacer.take = (provider: string): Promise<PaceOutcome> => {
        takes += 1
        return original.call(pacer, provider)
      }
      try {
        await asBlocked().expect(429)
        await asBlocked().expect(429)

        expect(takes).toBe(1)
        for (let n = 0; n < 4; n += 1) {
          await api().get(lastfm()).expect(200)
        }
        expect(upstream.calls).toBe(4)
      } finally {
        pacer.take = original
      }
    })

    it.each([
      ['given', {}],
      ['refused', { refusedForMs: 500 }],
    ])(
      'answers from the cache an entry stored while the miss waited for a slot it was then %s',
      async (_label, verdict): Promise<void> => {
        const path = lastfm()
        await api().get(path).expect(200)
        const [key] = await redis.keys('mapx:v4:*')
        // Another worker stores the entry while this request waits.
        await redis.rename(key, `${key}:held`)
        let released = 0
        const original = pacer.take
        pacer.take = async (): Promise<PaceOutcome> => {
          await redis.rename(`${key}:held`, key)
          return {
            ...verdict,
            waited: true,
            release: (): Promise<void> => {
              released += 1
              return Promise.resolve()
            },
          }
        }
        const before = charged('lastfm')
        try {
          const res = await api().get(path)

          expect(res.status).toBe(200)
          expect(res.headers['x-cache']).toBe('HIT')
          expect(upstream.calls).toBe(1)
          expect(released).toBe(1)
          expect(charged('lastfm')).toBe(before)
        } finally {
          pacer.take = original
        }
      },
    )

    it('refuses a miss over the upstream rate before it is fetched or charged', async (): Promise<void> => {
      for (let n = 0; n < 4; n += 1) {
        await api().get(lastfm()).expect(200)
      }
      const before = charged('lastfm')

      const refused = await api().get(lastfm())

      expect(refused.status).toBe(429)
      expect(refused.headers['retry-after']).toBe('1')
      expect(refused.headers['x-cache']).toBe('MISS')
      expect(upstream.calls).toBe(4)
      expect(charged('lastfm')).toBe(before)
    })

    it('serves a stale copy when the upstream rate is taken', async (): Promise<void> => {
      const path = lastfm()
      await api().get(path).expect(200)
      advance(7 * DAY + HOUR)
      for (let n = 0; n < 3; n += 1) {
        await api().get(lastfm()).expect(200)
      }

      const res = await api().get(path)

      expect(res.headers['x-cache']).toBe('STALE')
      expect(upstream.calls).toBe(4)
    })
  })

  describe('miss cost', (): void => {
    let seq = 0
    const spender = (): string => `cache-policy-cost-${(seq += 1)}`
    const getAs = (client: string, path: string): request.Test =>
      request(app.getHttpServer() as Parameters<typeof request>[0])
        .get(path)
        .set('Authorization', bearer(mintTestToken({ clientId: client })))
    const spent = async (client: string): Promise<number> =>
      (await app.get<BudgetLimiters>(BUDGET_LIMITERS).sustained.get(client))?.consumedPoints ?? 0

    it.each([
      ['lrclib', (): string => lrclib(), 1],
      ['applemusic', (): string => apple(), 2],
      ['lastfm', (): string => `/v1/lastfm/2.0/?method=artist.getInfo&artist=${(pathSeq += 1)}`, 5],
    ] as const)(
      'charges a %s miss its row cost, and a hit nothing',
      async (_name, path, cost): Promise<void> => {
        const client = spender()
        const target = path()

        await getAs(client, target).expect(200)
        const afterMiss = await spent(client)
        await getAs(client, target).expect(200)

        expect(afterMiss).toBe(cost)
        expect(await spent(client)).toBe(cost)
      },
    )
  })

  describe('response headers', (): void => {
    it('marks a bypassed Range answer no-store', async (): Promise<void> => {
      upstream.answer({ status: 206, body: '{}' })

      const res = await api().get('/v1/itunes/preview/1.mp3').set('Range', 'bytes=0-1')

      expect(res.headers['x-cache']).toBe('BYPASS')
      expect(res.headers['cache-control']).toBe('no-store')
    })

    it.each([
      ['no token', undefined, 401],
      ['a malformed token', 'Bearer not-a-jwt', 400],
      ['a foreign scheme', 'Basic dXNlcjpwYXNz', 400],
    ] as const)(
      'marks a token-guard refusal with %s no-store',
      async (_label, authorization, status): Promise<void> => {
        const call = request(app.getHttpServer() as Parameters<typeof request>[0]).get(lrclib())
        const res = await (authorization === undefined
          ? call
          : call.set('Authorization', authorization))

        expect(res.status).toBe(status)
        expect(res.headers['cache-control']).toBe('no-store')
        expect(upstream.calls).toBe(0)
      },
    )

    it('varies a cacheable answer on Accept and Accept-Language, and only that', async (): Promise<void> => {
      const path = lrclib()
      const miss = await api().get(path)
      const hit = await api().get(path)
      upstream.answer({ status: 500, body: '{}' })
      const error = await api().get(lrclib())

      expect(miss.headers['vary']).toBe('Accept, Accept-Language')
      expect(hit.headers['vary']).toBe('Accept, Accept-Language')
      expect(error.headers['vary']).toBeUndefined()
    })

    it('marks a refusal no-store', async (): Promise<void> => {
      const res = await api().get('/v1/nope/x')

      expect(res.status).toBe(404)
      expect(res.headers['cache-control']).toBe('no-store')
    })

    it('marks an upstream error that is not stored no-store', async (): Promise<void> => {
      upstream.answer({ status: 500, body: '{}' })

      const res = await api().get(lrclib())

      expect(res.status).toBe(500)
      expect(res.headers['cache-control']).toBe('no-store')
    })
  })
})
