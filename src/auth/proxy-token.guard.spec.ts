import { Controller, Get, Req } from '@nestjs/common'
import type { Request } from 'express'
import { generateKeyPairSync } from 'node:crypto'
import request from 'supertest'
import { createTestApp, type TestApp } from '../../test/app-factory.js'
import { bearer, type MintOptions, mintTestToken } from '../../test/auth-helper.js'
import { TEST_AUTH_SIGNING_JWK } from '../../test/setup-env.js'
import { MetricsService } from '../metrics/metrics.service.js'
import { ProxyService } from '../proxy/proxy.service.js'
import type { FetchFn } from '../proxy/upstream-client.js'

/** A route added without @Public(): the guard must refuse it like any other. */
@Controller('probe')
class UndecoratedProbeController {
  /**
   * Answers with the client the guard put on the request.
   * @param req - The request.
   * @returns A marker and the client.
   */
  @Get()
  reached(@Req() req: Request): { reached: true; client: unknown } {
    return { reached: true, client: req.proxyClient }
  }
}

/** Upstream that answers every request with an empty JSON object. */
const upstream: FetchFn = async (): Promise<Response> =>
  new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })

describe('ProxyTokenGuard', (): void => {
  let testApp: TestApp
  const target = '/v1/lrclib/api/get?artist=guard&track=t'

  beforeAll(async (): Promise<void> => {
    testApp = await createTestApp({
      upstreamFetch: upstream,
      controllers: [UndecoratedProbeController],
    })
  })

  afterAll(async (): Promise<void> => {
    await testApp?.app.close()
  })

  /**
   * GETs the proxied target with an Authorization header, or none.
   * @param authorization - The header value.
   * @returns The response.
   */
  const get = (authorization?: string): request.Test => {
    const req = request(testApp.app.getHttpServer()).get(target)
    return authorization === undefined ? req : req.set('Authorization', authorization)
  }

  it('answers 401 with a Bearer challenge when there is no Authorization header', async (): Promise<void> => {
    const res = await get().expect(401)

    expect(res.headers['www-authenticate']).toBe('Bearer')
  })

  it.each([
    ['a Basic credential', 'Basic dXNlcjpwYXNz'],
    ['a Bearer with no token', 'Bearer '],
    ['a Bearer with a space in the token', 'Bearer abc def'],
  ])('answers 400 naming the header for %s', async (_case, header): Promise<void> => {
    const res = await get(header).expect(400)

    expect(res.body.message).toContain("Remove: header 'authorization'")
    const value = header.slice(7)
    if (value.trim() !== '') {
      expect(res.body.message).not.toContain(value)
    }
  })

  it('answers 400 for an opaque provider token (Spotify style), without echoing it', async (): Promise<void> => {
    const spotify = 'BQDx7f3aY1kZ9mN2pQ4rS6tU8vW0xY2zA4bC6dE8fG0hI2jK4lM6nO8pQ0rS2tU4'

    const res = await get(`Bearer ${spotify}`).expect(400)

    expect(res.body.message).toMatch(/provider token/)
    expect(JSON.stringify(res.body)).not.toContain(spotify)
  })

  it.each([
    ['another issuer', { iss: 'https://login.tidal.example' }],
    ['no issuer at all', { iss: undefined }],
  ])('answers 400 for a JWT with %s, without echoing it', async (_case, claims): Promise<void> => {
    const foreign = mintTestToken({ claims })

    const res = await get(bearer(foreign)).expect(400)

    expect(res.body.message).toMatch(/provider token/)
    expect(JSON.stringify(res.body)).not.toContain(foreign)
  })

  // Functions, so every time is read when the test runs, not at module load.
  const now = (): number => Math.floor(Date.now() / 1000)
  it.each<[string, () => MintOptions]>([
    ['a bad signature', (): MintOptions => ({ key: generateKeyPairSync('ed25519').privateKey })],
    ['an expired token', (): MintOptions => ({ expiresInSec: -120 })],
    ['a token just past the 30 s tolerance', (): MintOptions => ({ expiresInSec: -45 })],
    [
      'an iat beyond the tolerance in the future',
      (): MintOptions => ({ claims: { iat: now() + 45 } }),
    ],
    ['an iat older than a token lifetime', (): MintOptions => ({ claims: { iat: now() - 960 } })],
    ['no exp', (): MintOptions => ({ claims: { exp: undefined } })],
    ['no iat', (): MintOptions => ({ claims: { iat: undefined } })],
    ['no sub', (): MintOptions => ({ claims: { sub: undefined } })],
    [
      'HS256 keyed with the public key (algorithm confusion)',
      (): MintOptions => ({ hmacSecret: Buffer.from(TEST_AUTH_SIGNING_JWK.x, 'base64url') }),
    ],
    ['an unknown kid', (): MintOptions => ({ header: { kid: 'not-a-key' } })],
    ['no kid', (): MintOptions => ({ header: { kid: undefined } })],
    ['alg none', (): MintOptions => ({ unsigned: true })],
    ['the wrong audience', (): MintOptions => ({ claims: { aud: 'https://elsewhere.example' } })],
    ['the wrong typ', (): MintOptions => ({ header: { typ: 'JWT' } })],
    [
      'a client_id that differs from sub',
      (): MintOptions => ({ claims: { client_id: 'someone-else' } }),
    ],
  ])('answers 401 invalid_token for our issuer with %s', async (_case, options): Promise<void> => {
    const res = await get(bearer(mintTestToken(options()))).expect(401)

    expect(res.headers['www-authenticate']).toBe('Bearer error="invalid_token"')
  })

  it('counts a token of ours that fails verification, and nothing else', async (): Promise<void> => {
    const rejected = (): number =>
      (testApp.app.get(MetricsService).snapshot() as { auth: { proxyTokensRejected: number } }).auth
        .proxyTokensRejected
    const before = rejected()

    await get(bearer(mintTestToken({ expiresInSec: -45 }))).expect(401)
    expect(rejected()).toBe(before + 1)

    // No header, a valid token, and another issuer's token are not failed
    // verifications of a proxy token.
    await get().expect(401)
    await get(bearer(mintTestToken())).expect(200)
    await get(bearer(mintTestToken({ claims: { iss: 'https://accounts.example' } }))).expect(400)
    expect(rejected()).toBe(before + 1)
  })

  it('tolerates 30 seconds of clock skew on expiry and on iat', async (): Promise<void> => {
    await get(bearer(mintTestToken({ expiresInSec: -20 }))).expect(200)
    await get(bearer(mintTestToken({ claims: { iat: now() + 20 } }))).expect(200)
  })

  it('accepts the Bearer scheme in any case', async (): Promise<void> => {
    await get(`bearer ${mintTestToken()}`).expect(200)
  })

  it('admits a valid token, and the proxy never sees the Authorization header', async (): Promise<void> => {
    const proxy = testApp.moduleRef.get(ProxyService)
    const original = proxy.handle.bind(proxy)
    const seen: Array<Record<string, unknown>> = []
    proxy.handle = (async (input: Parameters<ProxyService['handle']>[0]) => {
      seen.push({ ...input.headers })
      return original(input)
    }) as ProxyService['handle']
    try {
      await get(bearer()).expect(200)
    } finally {
      proxy.handle = original
    }

    expect(seen).toHaveLength(1)
    expect(Object.keys(seen[0]).map((name) => name.toLowerCase())).not.toContain('authorization')
  })

  it('refuses a route that is not marked @Public()', async (): Promise<void> => {
    await request(testApp.app.getHttpServer()).get('/probe').expect(401)
    const res = await request(testApp.app.getHttpServer())
      .get('/probe')
      .set('Authorization', bearer())
      .expect(200)
    expect(res.body.reached).toBe(true)
  })

  it.each(['/__lbheartbeat__', '/__heartbeat__', '/__version__', '/metrics'])(
    'serves the public route %s without a token',
    async (path): Promise<void> => {
      await request(testApp.app.getHttpServer()).get(path).expect(200)
    },
  )

  it('refuses /v1 without a token before any credential check', async (): Promise<void> => {
    // A caller credential alone is refused for the missing token, not for the
    // credential: no token, no further information.
    const res = await request(testApp.app.getHttpServer())
      .get(target)
      .set('x-api-key', 'callers-own-key')
      .expect(401)

    expect(JSON.stringify(res.body)).not.toContain('x-api-key')
  })

  it.each([
    ['an x-api-key header', (req: request.Test): request.Test => req.set('x-api-key', 'k-123456')],
    [
      'a provider bearer in another denied header',
      (req: request.Test): request.Test => req.set('x-access-token', 'Bearer provider-token-123'),
    ],
  ])('still refuses %s with 400 when the token is valid', async (_case, add): Promise<void> => {
    const res = await add(get(bearer())).expect(400)

    expect(res.body.message).toMatch(/refuses client-supplied/)
  })

  it('still refuses a query-string credential with 400 when the token is valid', async (): Promise<void> => {
    const res = await request(testApp.app.getHttpServer())
      .get('/v1/lrclib/api/get?artist=x&api_key=k-123456')
      .set('Authorization', bearer())
      .expect(400)

    expect(res.body.message).toContain("query parameter 'api_key'")
  })

  it('puts the verified client and its registration time on the request', async (): Promise<void> => {
    const res = await request(testApp.app.getHttpServer())
      .get('/probe')
      .set(
        'Authorization',
        bearer(mintTestToken({ clientId: 'probe-client', createdAt: 1_700_000_000 })),
      )
      .expect(200)

    expect(res.body.client).toEqual({ clientId: 'probe-client', createdAt: 1_700_000_000 })
  })
})
