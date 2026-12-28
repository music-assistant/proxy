import { metricValue } from '../../test/metric-value.js'
import { Controller, Post, Req } from '@nestjs/common'
import type { Request } from 'express'
import { decodeJwt } from 'jose'
import { generateKeyPairSync } from 'node:crypto'
import request from 'supertest'
import { createTestApp, type TestApp } from '../../test/app-factory.js'
import {
  type AssertionOptions,
  bearer,
  mintAssertion,
  newTestClient,
  type TestClient,
  tokenForm,
} from '../../test/auth-helper.js'
import { TEST_AUTH_ISSUER } from '../../test/setup-env.js'
import type { Registration } from '../db/registrations.repository.js'
import { MetricsService } from '../metrics/metrics.service.js'
import type { FetchFn } from '../proxy/upstream-client.js'
import { AuthKeyService } from './auth-key.service.js'
import { AUTH_KEYS, AuthStateService } from './auth-state.service.js'
import { AuthService } from './auth.service.js'

/** Reports whether anything parsed a body on a non-auth route. */
@Controller('probe-body')
class BodyProbeController {
  /**
   * Answers with the type of `req.body`.
   * @param req - The request.
   * @returns The type.
   */
  @Post()
  probe(@Req() req: Request): { body: string } {
    return { body: typeof req.body }
  }
}

/** The base64url alphabet, in value order. */
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/**
 * Re-spells a 32-byte base64url value without changing its bytes: the last of
 * 43 characters carries 2 spare bits, and flipping one is invisible to a
 * decoder but changes the string (and so the thumbprint).
 * @param x - A canonical 43-character value.
 * @returns The same bytes, spelled non-canonically.
 */
function flipSpareBits(x: string): string {
  const last = B64URL.indexOf(x[x.length - 1])
  return x.slice(0, -1) + B64URL[last ^ 1]
}

/** Upstream that answers every request with an empty JSON object. */
const upstream: FetchFn = async (): Promise<Response> =>
  new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })

// The two refusals a client acts on: the description stays as it was, for
// clients that still match it, and `reason` is the code to read.
const NOT_REGISTERED = {
  error: 'invalid_client',
  error_description: 'The client is not registered; register it again',
  reason: 'not_registered',
}
const REVOKED = {
  error: 'invalid_client',
  error_description: 'The client is not allowed',
  reason: 'revoked',
}

describe('/register and /token', (): void => {
  let testApp: TestApp
  let auth: AuthService
  let state: AuthStateService
  let addressCounter = 0

  beforeAll(async (): Promise<void> => {
    testApp = await createTestApp({ upstreamFetch: upstream, controllers: [BodyProbeController] })
    auth = testApp.moduleRef.get(AuthService)
    state = testApp.moduleRef.get(AuthStateService)
  })

  afterAll(async (): Promise<void> => {
    await testApp?.app.close()
  })

  afterEach(async (): Promise<void> => {
    testApp.registrations.failure = undefined
    testApp.registrations.replicaLagging = false
    auth.now = Date.now
  })

  /**
   * A fresh client address per call, so the per-address limits of one test
   * never spill into another. Believed because supertest connects over
   * loopback, which is the one peer whose X-Forwarded-For is trusted.
   * @returns An address.
   */
  const nextAddress = (): string => {
    addressCounter += 1
    return `10.${(addressCounter >> 16) & 255}.${(addressCounter >> 8) & 255}.${addressCounter & 255}`
  }

  const server = (): Parameters<typeof request>[0] =>
    testApp.app.getHttpServer() as Parameters<typeof request>[0]

  /**
   * POSTs a registration.
   * @param body - The JSON body.
   * @param address - The client address.
   * @returns The request.
   */
  const register = (body: unknown, address = nextAddress()): request.Test =>
    request(server())
      .post('/register')
      .set('X-Forwarded-For', address)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(body))

  /**
   * The registration body for a client.
   * @param client - The client.
   * @param extra - Members merged over the defaults.
   * @returns The body.
   */
  const registration = (client: TestClient, extra: Record<string, unknown> = {}): unknown => ({
    jwks: { keys: [client.publicJwk] },
    token_endpoint_auth_method: 'private_key_jwt',
    grant_types: ['client_credentials'],
    software_id: 'music-assistant',
    software_version: '2.6.0',
    client_name: 'Music Assistant',
    ...extra,
  })

  /**
   * POSTs a token request.
   * @param form - The form fields.
   * @param address - The client address.
   * @returns The request.
   */
  const token = (form: Record<string, string>, address = nextAddress()): request.Test =>
    request(server()).post('/token').set('X-Forwarded-For', address).type('form').send(form)

  /**
   * Registers a fresh client.
   * @returns The client.
   */
  const registered = async (): Promise<TestClient> => {
    const client = newTestClient()
    await register(registration(client)).expect(201)
    return client
  }

  describe('POST /register', (): void => {
    it('registers a key under its thumbprint, with no-store and no raw address kept', async (): Promise<void> => {
      const client = newTestClient()

      const res = await register(registration(client), '203.0.113.9').expect(201)

      expect(res.headers['cache-control']).toBe('no-store')
      expect(res.body).toEqual({
        client_id: client.clientId,
        client_id_issued_at: expect.any(Number),
        jwks: { keys: [client.publicJwk] },
        token_endpoint_auth_method: 'private_key_jwt',
        grant_types: ['client_credentials'],
        software_id: 'music-assistant',
        software_version: '2.6.0',
      })
      // Accepted, but not stored, so not echoed either.
      expect(res.body.client_name).toBeUndefined()
      const row = await testApp.registrations.findByClientId(client.clientId)
      expect(Math.floor((row?.createdAt.getTime() ?? 0) / 1000)).toBe(res.body.client_id_issued_at)
      expect(row?.softwareId).toBe('music-assistant')
      expect(row?.ipHash).toMatch(/^[0-9a-f]{64}$/)
      expect(JSON.stringify(row)).not.toContain('203.0.113.9')
    })

    it('answers a replay with 200 and the same body', async (): Promise<void> => {
      const client = newTestClient()
      const first = await register(registration(client)).expect(201)

      const count = (): Promise<number> =>
        metricValue(
          testApp.moduleRef.get(MetricsService),
          'registrations_total{outcome="existing"}',
        )
      const initial = await count()
      const second = await register(registration(client)).expect(200)

      expect(second.body).toEqual(first.body)
      expect(await count()).toBe(initial + 1)
    })

    it('answers a replay with what was stored, not with what the replay says', async (): Promise<void> => {
      const client = newTestClient()
      const first = await register(registration(client, { software_version: '2.5.0' })).expect(201)

      const replay = await register(
        registration(client, { software_id: 'other', software_version: '2.6.0' }),
      ).expect(200)

      expect(replay.body).toEqual(first.body)
      expect(replay.body.software_version).toBe('2.5.0')
    })

    it('reports the registration time it wrote, so a replay matches across a second boundary', async (): Promise<void> => {
      const client = newTestClient()
      auth.now = (): number => 1_700_000_000_999
      const first = await register(registration(client)).expect(201)
      auth.now = (): number => 1_700_000_005_000

      const replay = await register(registration(client)).expect(200)

      expect(first.body.client_id_issued_at).toBe(1_700_000_000)
      expect(replay.body.client_id_issued_at).toBe(1_700_000_000)
    })

    it('never clears a revocation on replay', async (): Promise<void> => {
      const client = await registered()
      testApp.registrations.revoke(client.clientId)

      await register(registration(client)).expect(200)

      expect(
        (await testApp.registrations.findByClientId(client.clientId))?.revokedAt,
      ).not.toBeNull()
    })

    it('accepts the minimal body', async (): Promise<void> => {
      const client = newTestClient()

      const res = await register({
        jwks: { keys: [client.publicJwk] },
        token_endpoint_auth_method: 'private_key_jwt',
      }).expect(201)

      expect(res.body.software_id).toBeUndefined()
    })

    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({
      format: 'jwk',
    })
    it.each([
      [
        'two keys',
        (c: TestClient): unknown => registration(c, { jwks: { keys: [c.publicJwk, c.publicJwk] } }),
      ],
      ['no keys', (c: TestClient): unknown => registration(c, { jwks: { keys: [] } })],
      ['an EC key', (c: TestClient): unknown => registration(c, { jwks: { keys: [ec] } })],
      [
        'a short x',
        (c: TestClient): unknown =>
          registration(c, { jwks: { keys: [{ ...c.publicJwk, x: 'AAAA' }] } }),
      ],
      [
        'another auth method',
        (c: TestClient): unknown => registration(c, { token_endpoint_auth_method: 'none' }),
      ],
      [
        'another grant type',
        (c: TestClient): unknown => registration(c, { grant_types: ['authorization_code'] }),
      ],
      [
        'an overlong software_id',
        (c: TestClient): unknown => registration(c, { software_id: 'x'.repeat(129) }),
      ],
      [
        'a control character in client_name',
        (c: TestClient): unknown => registration(c, { client_name: 'a\nb' }),
      ],
      ['a JSON array', (): unknown => [1, 2]],
    ])('refuses %s with 400 invalid_client_metadata', async (_case, body): Promise<void> => {
      const res = await register(body(newTestClient())).expect(400)

      expect(res.body.error).toBe('invalid_client_metadata')
      expect(res.headers['cache-control']).toBe('no-store')
    })

    it('refuses a private key without echoing it', async (): Promise<void> => {
      const client = newTestClient()
      const { d } = client.privateKey.export({ format: 'jwk' }) as { d: string }

      const res = await register(
        registration(client, { jwks: { keys: [{ ...client.publicJwk, d }] } }),
      ).expect(400)

      expect(res.body.error).toBe('invalid_client_metadata')
      expect(JSON.stringify(res.body)).not.toContain(d)
    })

    it('refuses another content type with 400 invalid_request', async (): Promise<void> => {
      const res = await request(server())
        .post('/register')
        .set('X-Forwarded-For', nextAddress())
        .type('form')
        .send({ jwks: 'x' })
        .expect(400)

      expect(res.body.error).toBe('invalid_request')
    })

    it('refuses malformed JSON without quoting it', async (): Promise<void> => {
      const res = await request(server())
        .post('/register')
        .set('X-Forwarded-For', nextAddress())
        .set('Content-Type', 'application/json')
        .send('{"jwks": SECRET-ISH')
        .expect(400)

      expect(res.body.error).toBe('invalid_request')
      expect(JSON.stringify(res.body)).not.toContain('SECRET-ISH')
    })

    it('refuses a body over 8 kB with 413', async (): Promise<void> => {
      const client = newTestClient()

      const res = await register(registration(client, { padding: 'x'.repeat(9000) })).expect(413)

      expect(res.body.error).toBe('invalid_request')
    })

    it('charges the address limit before reading the body', async (): Promise<void> => {
      const address = nextAddress()
      for (let i = 0; i < 5; i += 1) {
        await register({ not: 'a registration' }, address).expect(400)
      }

      await register(registration(newTestClient()), address).expect(429)
    })

    it('refuses a key whose x is not canonical base64url', async (): Promise<void> => {
      const client = newTestClient()
      const aliased = { ...client.publicJwk, x: flipSpareBits(client.publicJwk.x) }

      const res = await register(registration(client, { jwks: { keys: [aliased] } })).expect(400)

      expect(res.body.error).toBe('invalid_client_metadata')
    })

    it('blocks the sixth registration from one address', async (): Promise<void> => {
      const address = nextAddress()
      for (let i = 0; i < 5; i += 1) {
        await register(registration(newTestClient()), address).expect(201)
      }

      const res = await register(registration(newTestClient()), address).expect(429)

      expect(res.body.error).toBe('slow_down')
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(3500)
    })

    it('queues the registration while Postgres is down, and writes it once it is back', async (): Promise<void> => {
      const client = newTestClient()
      const count = (): Promise<number> =>
        metricValue(testApp.moduleRef.get(MetricsService), 'registrations_total{outcome="queued"}')
      const initial = await count()
      testApp.registrations.failure = 'unavailable'

      const res = await register(registration(client)).expect(201)

      expect(res.body.client_id).toBe(client.clientId)
      expect(
        await testApp.stateRedis.hexists(AUTH_KEYS.pendingRegistrations, client.clientId),
      ).toBe(1)

      testApp.registrations.failure = undefined
      // The lock is left to expire, not released, so clear one an earlier test took.
      await testApp.stateRedis.del(AUTH_KEYS.reconcileLock)
      await state.reconcilePending()
      expect(await count()).toBe(initial + 1)

      const row = await testApp.registrations.findByClientId(client.clientId)
      expect(Math.floor((row?.createdAt.getTime() ?? 0) / 1000)).toBe(res.body.client_id_issued_at)
      expect(
        await testApp.stateRedis.hexists(AUTH_KEYS.pendingRegistrations, client.clientId),
      ).toBe(0)
    })

    it('writes the queued registration, not a new one, on a replay after Postgres recovers', async (): Promise<void> => {
      const client = newTestClient()
      testApp.registrations.failure = 'unavailable'
      auth.now = (): number => 1_700_000_000_000
      const queued = await register(registration(client, { software_version: '2.5.0' })).expect(201)
      testApp.registrations.failure = undefined
      auth.now = Date.now

      // Postgres is back, but the queue has not been drained yet.
      const replay = await register(registration(client, { software_version: '2.6.0' })).expect(200)

      expect(replay.body.client_id_issued_at).toBe(queued.body.client_id_issued_at)
      expect(replay.body.software_version).toBe('2.5.0')
      const row = await testApp.registrations.findByClientId(client.clientId)
      expect(row?.createdAt.getTime()).toBe(1_700_000_000_000)
      expect(row?.softwareVersion).toBe('2.5.0')
      expect(
        await testApp.stateRedis.hexists(AUTH_KEYS.pendingRegistrations, client.clientId),
      ).toBe(0)

      const issued = await token(tokenForm(mintAssertion(client))).expect(200)
      expect(decodeJwt(issued.body.access_token as string).created_at).toBe(1_700_000_000)
    })

    it('answers a replay from the queue while Postgres is still down', async (): Promise<void> => {
      const client = newTestClient()
      testApp.registrations.failure = 'unavailable'
      const first = await register(registration(client)).expect(201)

      const replay = await register(registration(client)).expect(200)

      expect(replay.body.client_id_issued_at).toBe(first.body.client_id_issued_at)
      await testApp.stateRedis.hdel(AUTH_KEYS.pendingRegistrations, client.clientId)
    })

    it('answers 503 when Postgres and the state store are both down', async (): Promise<void> => {
      testApp.registrations.failure = 'unavailable'
      const original = state.queueRegistration.bind(state)
      state.queueRegistration = async (): Promise<never> => {
        throw new Error('Connection is closed.')
      }
      try {
        const res = await register(registration(newTestClient())).expect(503)

        expect(res.body.error).toBe('temporarily_unavailable')
        expect(res.headers['retry-after']).toBe('30')
      } finally {
        state.queueRegistration = original
      }
    })

    it('counts requests the body parser refuses against the address limit', async (): Promise<void> => {
      const address = nextAddress()
      const malformed = (): request.Test =>
        request(server())
          .post('/register')
          .set('X-Forwarded-For', address)
          .set('Content-Type', 'application/json')
          .send('{"not json')
      for (let i = 0; i < 3; i += 1) {
        await malformed().expect(400)
      }
      await register(registration(newTestClient(), { padding: 'x'.repeat(9000) }), address).expect(
        413,
      )
      await request(server())
        .post('/register')
        .set('X-Forwarded-For', address)
        .type('form')
        .send({ a: 'b' })
        .expect(400)

      const res = await malformed().expect(429)

      expect(res.body.error).toBe('slow_down')
      expect(res.headers['cache-control']).toBe('no-store')
    })

    it('fails closed with 503 while Postgres is overloaded', async (): Promise<void> => {
      testApp.registrations.failure = 'overloaded'

      const res = await register(registration(newTestClient())).expect(503)

      expect(res.headers['retry-after']).toBe('5')
    })
  })

  describe('POST /token', (): void => {
    it('issues a token that the proxy routes accept', async (): Promise<void> => {
      const client = await registered()
      const row = await testApp.registrations.findByClientId(client.clientId)

      const res = await token(tokenForm(mintAssertion(client))).expect(200)

      expect(res.headers['cache-control']).toBe('no-store')
      expect(res.body).toEqual({
        access_token: expect.any(String),
        token_type: 'Bearer',
        expires_in: 900,
      })
      const claims = decodeJwt(res.body.access_token as string)
      expect(claims).toMatchObject({
        iss: TEST_AUTH_ISSUER,
        aud: TEST_AUTH_ISSUER,
        sub: client.clientId,
        client_id: client.clientId,
        created_at: Math.floor(row!.createdAt.getTime() / 1000),
      })
      expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(900)

      await request(server())
        .get('/v1/lrclib/api/get?artist=token&track=t')
        .set('Authorization', bearer(res.body.access_token as string))
        .expect(200)
    })

    it('accepts the bare issuer as the assertion audience', async (): Promise<void> => {
      const client = await registered()

      await token(tokenForm(mintAssertion(client, { claims: { aud: TEST_AUTH_ISSUER } }))).expect(
        200,
      )
    })

    it('counts the client for the last_seen flush', async (): Promise<void> => {
      const client = await registered()

      await token(tokenForm(mintAssertion(client))).expect(200)

      expect(await testApp.stateRedis.hexists(AUTH_KEYS.lastSeen, client.clientId)).toBe(1)
    })

    it.each([
      ['no grant_type', { grant_type: undefined }, 'invalid_request'],
      ['another grant_type', { grant_type: 'password' }, 'unsupported_grant_type'],
      ['another assertion type', { client_assertion_type: 'urn:example' }, 'invalid_request'],
      ['no assertion', { client_assertion: undefined }, 'invalid_request'],
    ])('refuses %s with 400', async (_case, change, error): Promise<void> => {
      const client = await registered()
      const form = Object.fromEntries(
        Object.entries({ ...tokenForm(mintAssertion(client)), ...change }).filter(
          ([, value]) => value !== undefined,
        ),
      ) as Record<string, string>

      const res = await token(form).expect(400)

      expect(res.body.error).toBe(error)
    })

    it('refuses a JSON body with 400 invalid_request', async (): Promise<void> => {
      const res = await request(server())
        .post('/token')
        .set('X-Forwarded-For', nextAddress())
        .set('Content-Type', 'application/json')
        .send('{}')
        .expect(400)

      expect(res.body.error).toBe('invalid_request')
    })

    const other = generateKeyPairSync('ed25519').privateKey
    const ecJwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({
      format: 'jwk',
    })
    // Functions, so every time is read when the test runs, not at module load.
    const now = (): number => Math.floor(Date.now() / 1000)
    it.each<[string, (client: TestClient) => AssertionOptions]>([
      ['another alg in the header', (): AssertionOptions => ({ header: { alg: 'ES256' } })],
      ['alg none in the header', (): AssertionOptions => ({ header: { alg: 'none' } })],
      [
        'HS256 keyed with the public key (algorithm confusion)',
        (c): AssertionOptions => ({ hmacSecret: Buffer.from(c.publicJwk.x, 'base64url') }),
      ],
      ['no key in the header', (): AssertionOptions => ({ header: { jwk: undefined } })],
      ['an EC key in the header', (): AssertionOptions => ({ header: { jwk: ecJwk } })],
      [
        'a short x in the header',
        (c): AssertionOptions => ({ header: { jwk: { ...c.publicJwk, x: 'AAAA' } } }),
      ],
      [
        'a non-canonical x in the header',
        (c): AssertionOptions => ({
          header: { jwk: { ...c.publicJwk, x: flipSpareBits(c.publicJwk.x) } },
        }),
      ],
      [
        'an iss that is not the key thumbprint',
        (): AssertionOptions => ({ claims: { iss: 'someone-else' } }),
      ],
      [
        'a sub that is not the key thumbprint',
        (): AssertionOptions => ({ claims: { sub: 'someone-else' } }),
      ],
      ['a signature by another key', (): AssertionOptions => ({ signWith: other })],
      [
        'another audience',
        (): AssertionOptions => ({ claims: { aud: 'https://elsewhere.example/token' } }),
      ],
      [
        'an audience with a trailing slash',
        (): AssertionOptions => ({ claims: { aud: `${TEST_AUTH_ISSUER}/token/` } }),
      ],
      ['a lifetime over 300 seconds', (): AssertionOptions => ({ lifetimeSec: 301 })],
      ['no jti', (): AssertionOptions => ({ claims: { jti: undefined } })],
      ['no exp', (): AssertionOptions => ({ claims: { exp: undefined } })],
      ['no iat', (): AssertionOptions => ({ claims: { iat: undefined } })],
      [
        'an iat years in the future',
        (): AssertionOptions => ({ iat: now() + 10 * 365 * 86_400, lifetimeSec: 300 }),
      ],
      ['an iat beyond the tolerance in the future', (): AssertionOptions => ({ iat: now() + 120 })],
      ['an iat after exp', (): AssertionOptions => ({ lifetimeSec: -10 })],
      ['a fractional exp', (): AssertionOptions => ({ claims: { exp: now() + 60.5 } })],
      ['an exp far beyond any lifetime', (): AssertionOptions => ({ claims: { exp: 9e15 } })],
      [
        'an assertion that expired over a minute ago',
        (): AssertionOptions => ({ iat: now() - 200, lifetimeSec: 120 }),
      ],
    ])('refuses %s with 401 invalid_client', async (_case, options): Promise<void> => {
      const client = await registered()

      const res = await token(tokenForm(mintAssertion(client, options(client)))).expect(401)

      expect(res.body.error).toBe('invalid_client')
    })

    it('remembers a jti for no longer than an assertion can live', async (): Promise<void> => {
      const client = await registered()

      await token(tokenForm(mintAssertion(client, { claims: { jti: 'ttl-probe' } }))).expect(200)

      const ttl = await testApp.stateRedis.ttl(`auth:jti:${client.clientId}:ttl-probe`)
      expect(ttl).toBeGreaterThan(0)
      expect(ttl).toBeLessThanOrEqual(420)
    })

    it('lets two clients use the same jti', async (): Promise<void> => {
      const first = await registered()
      const second = await registered()

      await token(tokenForm(mintAssertion(first, { claims: { jti: 'shared' } }))).expect(200)
      await token(tokenForm(mintAssertion(second, { claims: { jti: 'shared' } }))).expect(200)
    })

    it('fails closed with 503 when the state store refuses the jti write', async (): Promise<void> => {
      const client = await registered()
      const redis = testApp.stateRedis as unknown as {
        set: (...args: unknown[]) => Promise<unknown>
      }
      const original = redis.set
      redis.set = async (): Promise<unknown> => {
        throw Object.assign(new Error('OOM command not allowed'), { name: 'ReplyError' })
      }
      try {
        const res = await token(tokenForm(mintAssertion(client))).expect(503)

        expect(res.body.error).toBe('temporarily_unavailable')
      } finally {
        redis.set = original
      }
    })

    it('charges the address limit before reading the form', async (): Promise<void> => {
      const address = nextAddress()
      for (let i = 0; i < 120; i += 1) {
        await token({ grant_type: 'password' }, address).expect(400)
      }

      const res = await token(tokenForm(mintAssertion(await registered())), address).expect(429)

      expect(res.body).toEqual({
        error: 'slow_down',
        error_description: 'Too many requests from this address',
      })
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0)
    })

    it('refuses a form over 8 kB with 413', async (): Promise<void> => {
      const res = await token({
        grant_type: 'client_credentials',
        padding: 'x'.repeat(9000),
      }).expect(413)

      expect(res.body.error).toBe('invalid_request')
    })

    it('refuses a private key in the assertion header', async (): Promise<void> => {
      const client = await registered()
      const { d } = client.privateKey.export({ format: 'jwk' }) as { d: string }

      await token(
        tokenForm(mintAssertion(client, { header: { jwk: { ...client.publicJwk, d } } })),
      ).expect(401)
    })

    it('allows a 300-second assertion and a minute of clock skew on its expiry', async (): Promise<void> => {
      const client = await registered()
      const iat = Math.floor(Date.now() / 1000)
      const exp = iat + 300

      await token(tokenForm(mintAssertion(client, { iat, lifetimeSec: 300 }))).expect(200)

      auth.now = (): number => (exp + 59) * 1000
      await token(tokenForm(mintAssertion(client, { iat, lifetimeSec: 300 }))).expect(200)

      auth.now = (): number => (exp + 61) * 1000
      const res = await token(tokenForm(mintAssertion(client, { iat, lifetimeSec: 300 }))).expect(
        401,
      )
      expect(res.body).toEqual({
        error: 'invalid_client',
        error_description: 'The client assertion is not valid',
      })
    })

    it('refuses a replayed assertion with 400 invalid_grant', async (): Promise<void> => {
      const client = await registered()
      const assertion = mintAssertion(client)
      await token(tokenForm(assertion)).expect(200)

      const res = await token(tokenForm(assertion)).expect(400)

      expect(res.body.error).toBe('invalid_grant')
    })

    it('skips the replay check while the state store is down', async (): Promise<void> => {
      const client = await registered()
      const assertion = mintAssertion(client)
      const redis = testApp.stateRedis as unknown as {
        set: (...args: unknown[]) => Promise<unknown>
      }
      const original = redis.set
      redis.set = async (): Promise<unknown> => {
        throw new Error('Connection is closed.')
      }
      try {
        await token(tokenForm(assertion)).expect(200)
        await token(tokenForm(assertion)).expect(200)
      } finally {
        redis.set = original
      }
    })

    it('refuses a client whose row is revoked, before the next sync', async (): Promise<void> => {
      const client = await registered()
      testApp.registrations.revoke(client.clientId)

      const res = await token(tokenForm(mintAssertion(client))).expect(401)

      expect(res.body).toEqual(REVOKED)
    })

    it('refuses a client on the synced revoked set without spending a jti', async (): Promise<void> => {
      const client = await registered()
      testApp.registrations.revoke(client.clientId)
      await state.syncRevoked()

      const res = await token(
        tokenForm(mintAssertion(client, { claims: { jti: 'revoked-jti' } })),
      ).expect(401)

      expect(res.body).toEqual(REVOKED)

      expect(await testApp.stateRedis.exists(`auth:jti:${client.clientId}:revoked-jti`)).toBe(0)
    })

    it('keeps accepting a revoked client token until it expires, and issues no new one (by design)', async (): Promise<void> => {
      // The guard is stateless: it checks the signature and the lifetime, not
      // the revoked set. Revocation therefore takes effect when the token in
      // hand expires, at most AUTH_TOKEN_TTL_SECONDS later. DESIGN.md records
      // this under "The guard is stateless"; this test is here so that
      // changing it either way is a decision, not an accident.
      const client = await registered()
      const issued = await token(tokenForm(mintAssertion(client))).expect(200)
      testApp.registrations.revoke(client.clientId)
      await state.syncRevoked()

      const proxied = await request(server())
        .get('/v1/lrclib/api/get?track=revoked-but-unexpired')
        .set('Authorization', `Bearer ${issued.body.access_token}`)
      const renewed = await token(tokenForm(mintAssertion(client)))

      expect(proxied.status).toBe(200)
      expect(issued.body.expires_in).toBeLessThanOrEqual(900)
      expect(renewed.status).toBe(401)
      expect(renewed.body.error).toBe('invalid_client')
    })

    it('lets a client retry the same assertion after a 503', async (): Promise<void> => {
      const client = await registered()
      const assertion = mintAssertion(client)
      testApp.registrations.failure = 'overloaded'
      await token(tokenForm(assertion)).expect(503)
      testApp.registrations.failure = undefined

      await token(tokenForm(assertion)).expect(200)
    })

    it('refuses a key that never registered', async (): Promise<void> => {
      const res = await token(tokenForm(mintAssertion(newTestClient()))).expect(401)

      expect(res.body).toEqual(NOT_REGISTERED)
    })

    it('finds a registration the replica has not caught up with on the primary', async (): Promise<void> => {
      const client = await registered()
      testApp.registrations.replicaLagging = true

      await token(tokenForm(mintAssertion(client))).expect(200)
    })

    it('finds a registration still queued from an outage', async (): Promise<void> => {
      const client = newTestClient()
      testApp.registrations.failure = 'unavailable'
      await register(registration(client)).expect(201)
      testApp.registrations.failure = undefined

      await token(tokenForm(mintAssertion(client))).expect(200)

      // Drain it, so the queue does not carry over into later tests.
      // The lock is left to expire, not released, so clear one an earlier test took.
      await testApp.stateRedis.del(AUTH_KEYS.reconcileLock)
      await state.reconcilePending()
      expect(
        await testApp.stateRedis.hexists(AUTH_KEYS.pendingRegistrations, client.clientId),
      ).toBe(0)
    })

    it('fails open on the primary when only the replica is unreachable', async (): Promise<void> => {
      const client = await registered()
      const original = testApp.registrations.findByClientId.bind(testApp.registrations)
      testApp.registrations.findByClientId = async (
        id,
        options,
      ): Promise<Registration | undefined> => {
        if (options?.primary !== true) {
          throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
        }
        return original(id, options)
      }
      try {
        const res = await token(tokenForm(mintAssertion(client))).expect(200)

        const row = await original(client.clientId, { primary: true })
        expect(decodeJwt(res.body.access_token as string).created_at).toBe(
          Math.floor(row!.createdAt.getTime() / 1000),
        )
      } finally {
        testApp.registrations.findByClientId = original
      }
    })

    it('fails open while Postgres is unreachable: the key counts as brand new', async (): Promise<void> => {
      const client = await registered()
      const metrics = testApp.moduleRef.get(MetricsService)
      const failOpen = (): number =>
        (metrics.snapshot() as { auth: { failOpenTokens: number } }).auth.failOpenTokens
      const count = (): Promise<number> =>
        metricValue(metrics, 'tokens_issued_total{mode="fail_open"}')
      const initial = await count()
      const before = failOpen()
      testApp.registrations.failure = 'unavailable'

      const res = await token(tokenForm(mintAssertion(client))).expect(200)

      const createdAt = decodeJwt(res.body.access_token as string).created_at as number
      expect(Math.abs(createdAt - Date.now() / 1000)).toBeLessThan(5)
      expect(failOpen()).toBe(before + 1)
      expect(await count()).toBe(initial + 1)
      // Not known to be registered, so it adds nothing to the last_seen flush.
      expect(await testApp.stateRedis.hexists(AUTH_KEYS.lastSeen, client.clientId)).toBe(0)
    })

    it('records a fail-open decision without issuance if signing fails', async () => {
      const client = await registered()
      const keys = testApp.moduleRef.get(AuthKeyService)
      const metrics = testApp.moduleRef.get(MetricsService)
      const issued = (): Promise<number> =>
        metricValue(metrics, 'tokens_issued_total{mode="fail_open"}')
      const before = await issued()
      const decisions = await metricValue(metrics, 'auth_fail_open_tokens_total')
      const sign = keys.sign
      testApp.registrations.failure = 'unavailable'
      keys.sign = async (): Promise<string> => {
        throw new Error('signing failed')
      }
      try {
        await expect(
          testApp.moduleRef.get(AuthService).issueToken(tokenForm(mintAssertion(client))),
        ).rejects.toThrow('signing failed')
        expect(await issued()).toBe(before)
        expect(await metricValue(metrics, 'auth_fail_open_tokens_total')).toBe(decisions + 1)
      } finally {
        keys.sign = sign
      }
    })

    it('still refuses a revoked client while failing open', async (): Promise<void> => {
      const client = await registered()
      testApp.registrations.revoke(client.clientId)
      await state.syncRevoked()
      testApp.registrations.failure = 'unavailable'

      const res = await token(tokenForm(mintAssertion(client))).expect(401)

      expect(res.body).toEqual(REVOKED)
    })

    it('fails closed with 503 while Postgres is overloaded', async (): Promise<void> => {
      const client = await registered()
      testApp.registrations.failure = 'overloaded'

      const res = await token(tokenForm(mintAssertion(client))).expect(503)

      expect(res.body.error).toBe('temporarily_unavailable')
      expect(res.headers['retry-after']).toBe('5')
    })
  })

  it('parses no body on any other route', async (): Promise<void> => {
    const res = await request(server())
      .post('/probe-body')
      .set('Authorization', bearer())
      .set('Content-Type', 'application/json')
      .send('{"a":1}')
      .expect(201)

    expect(res.body).toEqual({ body: 'undefined' })
  })
})
