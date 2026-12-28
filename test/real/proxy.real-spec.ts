import { installHttpMetrics } from '../../src/metrics/http-metrics.js'
import type { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import type { Redis } from 'ioredis'
import RedisMock from 'ioredis-mock'
import type { Kysely } from 'kysely'
import request from 'supertest'
import { AppModule, createHttpAdapter, HTTP_APP_OPTIONS } from '../../src/app.module.js'
import { KYSELY_PRIMARY, KYSELY_REPLICA } from '../../src/db/db.constants.js'
import type { Database } from '../../src/db/database.types.js'
import { MetricsService } from '../../src/metrics/metrics.service.js'
import { UPSTREAM_FETCH, type FetchFn } from '../../src/proxy/upstream-client.js'
import { REDIS_CLIENT, STATE_REDIS_CLIENT } from '../../src/redis/redis.constants.js'
import { bearer, mintTestToken } from '../auth-helper.js'

/**
 * Proxied requests through two workers on the real state Valkey: the budget
 * as production wires it (rate-limiter-flexible on ioredis, with the
 * in-process insurance limiters behind it), reached over HTTP rather than by
 * calling the limiters. Only the cache store and the upstream are faked.
 */
describe('proxied requests through two workers on a real state store', (): void => {
  let a: INestApplication
  let b: INestApplication
  let stateB: Redis
  let upstreamCalls = 0
  let lrclibCalls = 0
  const upstream: FetchFn = async (input): Promise<Response> => {
    // Proxied requests only: the minters' token requests use this fetch too.
    if (String(input).startsWith('https://ws.audioscrobbler.com/')) {
      upstreamCalls += 1
    }
    if (String(input).startsWith('https://lrclib.net/')) {
      lrclibCalls += 1
    }
    return new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  let pathSeq = 0
  /** Last.fm: the dearest miss (5 points), so a budget is spent in few requests. */
  const freshPath = (): string =>
    `/v1/lastfm/2.0/?method=artist.getinfo&artist=real${(pathSeq += 1)}`

  const worker = async (): Promise<INestApplication> => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REDIS_CLIENT)
      // One mock keyspace per host and port: both workers share this cache.
      .useValue(new RedisMock({ port: 16_900 }))
      .overrideProvider(UPSTREAM_FETCH)
      .useValue(upstream)
      .compile()
    const app = moduleRef.createNestApplication(createHttpAdapter(), HTTP_APP_OPTIONS)
    installHttpMetrics(app)
    await app.init()
    return app
  }

  beforeAll(async (): Promise<void> => {
    a = await worker()
    b = await worker()
    stateB = b.get(STATE_REDIS_CLIENT)
    await stateB.flushdb()
  })

  afterAll(async (): Promise<void> => {
    await stateB?.flushdb()
    await a?.close()
    await b?.close()
  })

  /**
   * A GET as one client.
   * @param app - The worker.
   * @param clientId - The client.
   * @param path - The path.
   * @param ageSec - How long ago the key registered; 0 is the smallest budget.
   * @returns The request.
   */
  const getAs = (app: INestApplication, clientId: string, path: string, ageSec = 0): request.Test =>
    request(app.getHttpServer() as Parameters<typeof request>[0])
      .get(path)
      .set(
        'Authorization',
        bearer(mintTestToken({ clientId, createdAt: Math.floor(Date.now() / 1000) - ageSec })),
      )

  it('refuses a client that has spent its budget, on the worker it spent it on and on the other', async (): Promise<void> => {
    const spender = 'real-proxy-spender'
    let served = 0
    let refused: request.Response | undefined
    // Every request is a new miss; a new key pays four times the miss cost.
    for (let i = 0; i < 60 && refused === undefined; i += 1) {
      const res = await getAs(a, spender, freshPath())
      if (res.status === 429) {
        refused = res
      } else {
        expect(res.status).toBe(200)
        expect(res.headers['x-cache']).toBe('MISS')
        served += 1
      }
    }

    expect(refused).toBeDefined()
    expect(served).toBeGreaterThan(0)
    expect(upstreamCalls).toBe(served)
    const retryAfter = Number(refused?.headers['retry-after'])
    expect(Number.isInteger(retryAfter)).toBe(true)
    expect(retryAfter).toBeGreaterThan(0)
    expect(retryAfter).toBeLessThanOrEqual(600)
    expect(refused?.headers['cache-control']).toBe('no-store')

    // The other worker has never seen this client. It refuses it too, because
    // the windows and the block live in the state store, not in a worker.
    const elsewhere = await getAs(b, spender, freshPath())

    expect(elsewhere.status).toBe(429)
    expect(Number(elsewhere.headers['retry-after'])).toBeGreaterThan(0)
    expect(Number(elsewhere.headers['retry-after'])).toBeLessThanOrEqual(retryAfter)
    expect(upstreamCalls).toBe(served)
    // What is already cached still costs nothing.
    const cached = await getAs(b, spender, `/v1/lastfm/2.0/?method=artist.getinfo&artist=real1`)
    expect(cached.status).toBe(200)
    expect(cached.headers['x-cache']).toBe('HIT')
  })

  it('charges one client on either worker against the same budget', async (): Promise<void> => {
    const client = 'real-proxy-shared'
    const DAY = 86_400
    // An established key: 5 points a Last.fm miss.
    await getAs(a, client, freshPath(), 30 * DAY).expect(200)
    await getAs(b, client, freshPath(), 30 * DAY).expect(200)
    await getAs(a, client, freshPath(), 30 * DAY).expect(200)

    // rate-limiter-flexible keeps the points consumed as the key's value.
    expect(Number(await stateB.get(`bud:s:${client}`))).toBe(15)
  })

  it('keeps serving when the state store and Postgres are both gone', async (): Promise<void> => {
    const client = 'real-proxy-outage'
    const hitPath = freshPath()
    await getAs(a, client, hitPath).expect(200)
    const insuranceBefore = (a.get(MetricsService).snapshot() as { budget: { insurance: number } })
      .budget.insurance
    // This worker loses both stores; nothing here reconnects.
    const stateA = a.get<Redis>(STATE_REDIS_CLIENT)
    // Otherwise ioredis holds a 2 s timer on the dead client past the run.
    stateA.options.disconnectTimeout = 1
    stateA.disconnect()
    await a.get<Kysely<Database>>(KYSELY_PRIMARY).destroy()
    await a.get<Kysely<Database>>(KYSELY_REPLICA).destroy()
    const before = upstreamCalls
    const lrclibBefore = lrclibCalls

    const hit = await getAs(a, client, hitPath)
    const miss = await getAs(a, client, '/v1/lrclib/api/get?artist=real&track=outage')
    const paced = await getAs(a, client, freshPath())

    // A proxied request needs neither: the token is verified from its
    // signature, and the budget falls back to the in-process limiter.
    expect(hit.status).toBe(200)
    expect(hit.headers['x-cache']).toBe('HIT')
    expect(miss.status).toBe(200)
    expect(miss.headers['x-cache']).toBe('MISS')
    expect(lrclibCalls).toBe(lrclibBefore + 1)
    // Last.fm's pace is shared through the state store: without it a miss is refused.
    expect(paced.status).toBe(429)
    expect(upstreamCalls).toBe(before)
    const insuranceAfter = (a.get(MetricsService).snapshot() as { budget: { insurance: number } })
      .budget.insurance
    expect(insuranceAfter).toBeGreaterThan(insuranceBefore)
    // The other worker, with its stores, is unaffected.
    await getAs(b, 'real-proxy-bystander', freshPath()).expect(200)
  })
})
