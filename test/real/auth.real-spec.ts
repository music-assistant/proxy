import { REGISTRATIONS_REPOSITORY } from '../../src/db/registrations.repository.js'
import { MetricsService } from '../../src/metrics/metrics.service.js'
import { installHttpMetrics } from '../../src/metrics/http-metrics.js'
import type { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import type { Redis } from 'ioredis'
import RedisMock from 'ioredis-mock'
import { type Kysely, sql } from 'kysely'
import request from 'supertest'
import { AppModule, createHttpAdapter, HTTP_APP_OPTIONS } from '../../src/app.module.js'
import { AuthStateService } from '../../src/auth/auth-state.service.js'
import { KYSELY_PRIMARY } from '../../src/db/db.constants.js'
import type { Database } from '../../src/db/database.types.js'
import { UPSTREAM_FETCH, type FetchFn } from '../../src/proxy/upstream-client.js'
import { REDIS_CLIENT, STATE_REDIS_CLIENT } from '../../src/redis/redis.constants.js'
import { bearer, mintAssertion, newTestClient, type TestClient, tokenForm } from '../auth-helper.js'

/** Upstream that answers every request with an empty JSON object. */
const upstream: FetchFn = async (): Promise<Response> =>
  new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })

/**
 * The full auth flow against real Postgres and the real state Valkey: the
 * repository, the jti store and rate-limiter-flexible on ioredis 6 are all the
 * production ones. Only the cache store and the upstream are faked.
 */
describe('auth against real Postgres and Valkey', (): void => {
  let app: INestApplication
  let db: Kysely<Database>
  let state: Redis
  let addressCounter = 0

  beforeAll(async (): Promise<void> => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REDIS_CLIENT)
      .useValue(new RedisMock())
      .overrideProvider(UPSTREAM_FETCH)
      .useValue(upstream)
      .compile()
    app = moduleRef.createNestApplication(createHttpAdapter(), HTTP_APP_OPTIONS)
    installHttpMetrics(app)
    await app.init()
    db = app.get(KYSELY_PRIMARY)
    state = app.get(STATE_REDIS_CLIENT)
    // Logical database 15 of the test Valkey, and the *_test database: both
    // are the suite's own (setup-real-env.ts), so clearing them is safe.
    await state.flushdb()
    await db.deleteFrom('registrations').execute()
  })

  it('reports empty queues after maintenance', async () => {
    const m = new MetricsService()
    const owner = new AuthStateService(app.get(REGISTRATIONS_REPOSITORY), state, m)
    await owner.syncTick()
    const text = await m.prometheus()
    for (const queue of ['pending', 'dead'])
      expect(text).toContain(`ma_proxy_registration_queue_depth{queue="${queue}"} 0`)
  })
  afterAll(async (): Promise<void> => {
    // Leave nothing behind for the next real spec file.
    await state?.flushdb()
    await db?.deleteFrom('registrations').execute()
    await app?.close()
  })

  const server = (): Parameters<typeof request>[0] =>
    app.getHttpServer() as Parameters<typeof request>[0]

  /**
   * A fresh client address per call, so one test's limits do not spill over.
   * @returns An address.
   */
  const nextAddress = (): string => {
    addressCounter += 1
    return `10.20.${(addressCounter >> 8) & 255}.${addressCounter & 255}`
  }

  /**
   * Registers a client from an address.
   * @param client - The client.
   * @param address - The client address.
   * @returns The request.
   */
  const register = (client: TestClient, address = nextAddress()): request.Test =>
    request(server())
      .post('/register')
      .set('X-Forwarded-For', address)
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          jwks: { keys: [client.publicJwk] },
          token_endpoint_auth_method: 'private_key_jwt',
          software_id: 'music-assistant',
        }),
      )

  /**
   * Requests a token.
   * @param assertion - The client assertion.
   * @returns The request.
   */
  const token = (assertion: string): request.Test =>
    request(server())
      .post('/token')
      .set('X-Forwarded-For', nextAddress())
      .type('form')
      .send(tokenForm(assertion))

  it('registers, issues a token and admits it on a proxied route', async (): Promise<void> => {
    const client = newTestClient()

    await register(client).expect(201)
    const row = await db
      .selectFrom('registrations')
      .selectAll()
      .where('client_id', '=', client.clientId)
      .executeTakeFirst()
    expect(row?.software_id).toBe('music-assistant')
    expect(row?.ip_hash).toMatch(/^[0-9a-f]{64}$/)

    const issued = await token(mintAssertion(client)).expect(200)

    await request(server())
      .get('/v1/lrclib/api/get?artist=real&track=auth')
      .set('Authorization', bearer(issued.body.access_token as string))
      .expect(200)
    expect(await state.hexists('auth:last_seen', client.clientId)).toBe(1)
  })

  it('refuses a replayed assertion', async (): Promise<void> => {
    const client = newTestClient()
    await register(client).expect(201)
    const assertion = mintAssertion(client, { claims: { jti: 'real-replay' } })
    await token(assertion).expect(200)
    // SET NX EX on ioredis 6 against Valkey: the key exists and expires.
    const ttl = await state.ttl(`auth:jti:${client.clientId}:real-replay`)
    expect(ttl).toBeGreaterThan(0)
    expect(ttl).toBeLessThanOrEqual(420)

    const replay = await token(assertion).expect(400)

    expect(replay.body.error).toBe('invalid_grant')
  })

  it('blocks the sixth registration from one address for about the block length', async (): Promise<void> => {
    const address = nextAddress()
    for (let i = 0; i < 5; i += 1) {
      await register(newTestClient(), address).expect(201)
    }

    const blocked = await register(newTestClient(), address).expect(429)

    const retryAfter = Number(blocked.headers['retry-after'])
    expect(retryAfter).toBeGreaterThan(3500)
    expect(retryAfter).toBeLessThanOrEqual(3600)
    expect((await state.keys('auth:rl:register:h:*')).length).toBeGreaterThan(0)
  })

  it('queues a registration atomically with the Lua script on real Valkey', async (): Promise<void> => {
    const authState = app.get(AuthStateService)
    const client = newTestClient()
    const entry = {
      publicJwk: client.publicJwk,
      softwareId: null,
      softwareVersion: null,
      ipHash: null,
      createdAt: 1_700_000_000_000,
    }

    const first = await authState.queueRegistration(client.clientId, entry)
    const again = await authState.queueRegistration(client.clientId, { ...entry, createdAt: 1 })

    expect(first.created).toBe(true)
    expect(again).toEqual({ created: false, registration: entry })
    expect(await state.ttl('auth:pending_reg')).toBeGreaterThan(0)
    await state.del('auth:pending_reg')
  })

  it('refuses a client revoked by SQL once the revoked set syncs, and mirrors it', async (): Promise<void> => {
    const client = newTestClient()
    await register(client).expect(201)
    await sql`update registrations set revoked_at = now() where client_id = ${client.clientId}`.execute(
      db,
    )

    await app.get(AuthStateService).syncRevoked()

    expect(await state.sismember('auth:revoked', client.clientId)).toBe(1)
    const refused = await token(mintAssertion(client)).expect(401)
    expect(refused.body.error).toBe('invalid_client')
  })
})
