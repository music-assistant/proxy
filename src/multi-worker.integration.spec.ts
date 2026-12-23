import request from 'supertest'
import { clearCoolDowns, createTestApp, type TestApp } from '../test/app-factory.js'
import {
  bearer,
  mintAssertion,
  mintTestToken,
  newTestClient,
  type TestClient,
  tokenForm,
} from '../test/auth-helper.js'
import { setupTestEnv } from '../test/setup-env.js'
import { MetricsService } from './metrics/metrics.service.js'
import { CoolDownService } from './proxy/cool-down.service.js'
import type { FetchFn } from './proxy/upstream-client.js'

setupTestEnv()

/**
 * Two app instances over the same cache, state store and registrations, as
 * two workers behind nginx are. Everything a worker keeps in its own memory
 * (single-flight, limiters, the revoked set) stays separate, so what must hold
 * across workers has to come from a shared store.
 */
describe('two workers sharing the stores', (): void => {
  let a: TestApp
  let b: TestApp
  let upstreamCalls = 0
  const upstream: FetchFn = async (input): Promise<Response> => {
    upstreamCalls += 1
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.includes('rate-limited')) {
      return new Response('{}', { status: 429, headers: { 'retry-after': '60' } })
    }
    return new Response(JSON.stringify({ served: upstreamCalls }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  let addressCounter = 0
  const nextAddress = (): string => `10.9.${(addressCounter += 1) >> 8}.${addressCounter & 255}`

  beforeAll(async (): Promise<void> => {
    a = await createTestApp({ upstreamFetch: upstream })
    b = await createTestApp({ upstreamFetch: upstream, sharedWith: a })
  })

  afterAll(async (): Promise<void> => {
    await a?.app.close()
    await b?.app.close()
  })

  beforeEach(async (): Promise<void> => {
    // A cool-down outlives a test; start each one without.
    await clearCoolDowns(a.app)
    await clearCoolDowns(b.app)
  })

  const server = (worker: TestApp): Parameters<typeof request>[0] =>
    worker.app.getHttpServer() as Parameters<typeof request>[0]

  const register = (worker: TestApp, client: TestClient): request.Test =>
    request(server(worker))
      .post('/register')
      .set('X-Forwarded-For', nextAddress())
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          jwks: { keys: [client.publicJwk] },
          token_endpoint_auth_method: 'private_key_jwt',
        }),
      )

  const token = (worker: TestApp, assertion: string): request.Test =>
    request(server(worker))
      .post('/token')
      .set('X-Forwarded-For', nextAddress())
      .type('form')
      .send(tokenForm(assertion))

  const get = (worker: TestApp, path: string, accessToken = mintTestToken()): request.Test =>
    request(server(worker)).get(path).set('Authorization', bearer(accessToken))

  it('are separate apps on separate connections to the same keyspaces', async (): Promise<void> => {
    expect(b.app).not.toBe(a.app)
    expect(b.redis).not.toBe(a.redis)
    await a.redis.set('worker-probe', 'cache')
    await a.stateRedis.set('worker-probe', 'state')

    await expect(b.redis.get('worker-probe')).resolves.toBe('cache')
    await expect(b.stateRedis.get('worker-probe')).resolves.toBe('state')
    await a.redis.del('worker-probe')
    await a.stateRedis.del('worker-probe')
  })

  it('issue a token on one worker for a key registered on the other', async (): Promise<void> => {
    const client = newTestClient()
    await register(a, client).expect(201)

    const issued = await token(b, mintAssertion(client)).expect(200)

    // And the token one worker minted is accepted by the other.
    await get(a, '/v1/lrclib/api/get?track=cross-worker-token', issued.body.access_token).expect(
      200,
    )
  })

  it('refuse on one worker an assertion already used on the other', async (): Promise<void> => {
    const client = newTestClient()
    await register(a, client).expect(201)
    const assertion = mintAssertion(client)

    await token(a, assertion).expect(200)
    const replayed = await token(b, assertion)

    expect(replayed.status).toBe(400)
    expect(replayed.body.error).toBe('invalid_grant')
  })

  it('serve from the cache what the other worker fetched', async (): Promise<void> => {
    const path = '/v1/lrclib/api/get?track=cross-worker-cache'
    const before = upstreamCalls

    const first = await get(a, path).expect(200)
    const second = await get(b, path).expect(200)

    expect(first.headers['x-cache']).toBe('MISS')
    expect(second.headers['x-cache']).toBe('HIT')
    expect(second.body).toEqual(first.body)
    expect(upstreamCalls).toBe(before + 1)
  })

  it('rest a provider on both after one was rate-limited, once the other has synced', async (): Promise<void> => {
    const calls = upstreamCalls
    // Worker b's counters for the provider.
    const counters = (): { charged: number; refused: number } => {
      const lrclib = (
        b.app.get(MetricsService).snapshot() as {
          providers: Record<
            string,
            { budgetPointsCharged: number; coolDownRefused: number } | undefined
          >
        }
      ).providers.lrclib
      return { charged: lrclib?.budgetPointsCharged ?? 0, refused: lrclib?.coolDownRefused ?? 0 }
    }
    const coolDown = b.app.get(CoolDownService)

    await get(a, '/v1/lrclib/api/get?track=rate-limited').expect(429)
    const restingBeforeSync = coolDown.until('lrclib')
    const before = counters()
    await coolDown.sync()
    const res = await get(b, '/v1/lrclib/api/get?track=after-sync')

    expect(restingBeforeSync).toBe(0)
    // The cool-down's own 429: nothing asked, nothing charged.
    expect(res.status).toBe(429)
    expect(res.headers['x-cache']).toBe('MISS')
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0)
    expect(upstreamCalls).toBe(calls + 1)
    expect(counters()).toEqual({ charged: before.charged, refused: before.refused + 1 })
  })

  it('answer a replayed registration with what the other worker stored', async (): Promise<void> => {
    const client = newTestClient()
    const first = await register(a, client).expect(201)

    const replay = await register(b, client).expect(200)

    expect(replay.body).toEqual(first.body)
  })

  it('keep serving on one worker after the other has shut down', async (): Promise<void> => {
    const c = await createTestApp({ upstreamFetch: upstream, sharedWith: a })
    await get(c, '/v1/lrclib/api/get?track=before-shutdown').expect(200)

    await c.app.close()

    const res = await get(a, '/v1/lrclib/api/get?track=before-shutdown').expect(200)
    expect(res.headers['x-cache']).toBe('HIT')
  })
})
