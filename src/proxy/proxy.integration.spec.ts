import { INestApplication } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import * as request from 'supertest'
import RedisMock from 'ioredis-mock'
import { AppModule } from '../app.module.js'
import { REDIS_CLIENT } from '../redis/redis.constants.js'
import { FetchFn, UPSTREAM_FETCH } from './upstream-client.js'
import { setupTestEnv } from '../../test/setup-env.js'

// Required env must be set BEFORE the module is compiled (ConfigModule validates
// at import time). The setupFiles hook also sets these; this call is belt-and-braces.
setupTestEnv()

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0xfd, 0xfc,
])

interface MockReply {
  status: number
  body?: string | Buffer | null
  headers?: Record<string, string>
  delayMs?: number
}
interface MockCall {
  url: string
  method: string
  headers: Record<string, string>
}

function normalizeHeaders(h: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!h) return out
  if (h instanceof Headers) {
    h.forEach((value, name): void => {
      out[name.toLowerCase()] = value
    })
    return out
  }
  if (Array.isArray(h)) {
    for (const [name, value] of h as [string, string][]) out[name.toLowerCase()] = value
    return out
  }
  for (const [name, value] of Object.entries(h as Record<string, string>)) {
    out[name.toLowerCase()] = String(value)
  }
  return out
}

/**
 * In-process fake of global fetch, injected via UPSTREAM_FETCH so no real network
 * traffic occurs. Records every call (url/method/headers) so tests can assert how
 * many times an upstream was hit and what headers/query the proxy sent.
 */
class MockUpstream {
  readonly calls: MockCall[] = []
  private handlers: {
    match: (url: URL, method: string) => boolean
    reply: (url: URL) => MockReply
  }[] = []

  on(match: (url: URL, method: string) => boolean, reply: (url: URL) => MockReply): void {
    this.handlers.push({ match, reply })
  }

  reset(): void {
    this.calls.length = 0
    this.handlers = []
  }

  countForHost(hostname: string): number {
    return this.calls.filter((c): boolean => new URL(c.url).hostname === hostname).length
  }

  readonly fetch: FetchFn = async (input, init): Promise<Response> => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : (input as { url: string }).url
    const url = new URL(urlStr)
    const method = (init?.method ?? 'GET').toUpperCase()
    this.calls.push({ url: urlStr, method, headers: normalizeHeaders(init?.headers) })

    const handler = this.handlers.find((h): boolean => h.match(url, method))
    if (!handler) throw new Error(`No mock upstream registered for ${method} ${urlStr}`)
    const reply = handler.reply(url)
    if (reply.delayMs) await new Promise((resolve): void => void setTimeout(resolve, reply.delayMs))
    const body = (reply.body ?? null) as BodyInit | null
    return new Response(body, { status: reply.status, headers: reply.headers })
  }
}

describe('Proxy integration', (): void => {
  let app: INestApplication
  let redis: InstanceType<typeof RedisMock>
  const upstream = new MockUpstream()

  beforeAll(async (): Promise<void> => {
    redis = new RedisMock()

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(REDIS_CLIENT)
      .useValue(redis)
      .overrideProvider(UPSTREAM_FETCH)
      .useValue(upstream.fetch)
      .compile()

    app = moduleRef.createNestApplication()
    await app.init()
  })

  afterAll(async (): Promise<void> => {
    if (app) await app.close()
  })

  beforeEach(async (): Promise<void> => {
    await redis.flushall()
    upstream.reset()
  })

  const json = (value: unknown): MockReply => ({
    status: 200,
    body: JSON.stringify(value),
    headers: { 'content-type': 'application/json' },
  })

  it('a. serves MISS then HIT with identical JSON bytes', async (): Promise<void> => {
    const body = { lyrics: 'la' }
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json(body),
    )

    const first = await request(app.getHttpServer()).get('/v1/lrclib/api/get?artist=x&track=y')
    expect(first.status).toBe(200)
    expect(first.headers['x-cache']).toBe('MISS')
    expect(first.body).toEqual(body)

    const second = await request(app.getHttpServer()).get('/v1/lrclib/api/get?artist=x&track=y')
    expect(second.status).toBe(200)
    expect(second.headers['x-cache']).toBe('HIT')
    expect(second.body).toEqual(first.body)
    expect(second.headers['content-type']).toBe(first.headers['content-type'])

    expect(upstream.countForHost('lrclib.net')).toBe(1)
  })

  it('b. preserves binary fidelity (PNG) across MISS then HIT', async (): Promise<void> => {
    // Proves the RedisCacheService hset(Buffer)/hgetBuffer round-trip is binary-safe.
    upstream.on(
      (u): boolean => u.hostname === 'itunes.apple.com',
      (): MockReply => ({ status: 200, body: PNG_BYTES, headers: { 'content-type': 'image/png' } }),
    )

    const parseBuffer = (
      res: request.Response,
      cb: (err: Error | null, body: Buffer) => void,
    ): void => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer): void => {
        chunks.push(chunk)
      })
      res.on('end', (): void => cb(null, Buffer.concat(chunks)))
    }

    const first = await request(app.getHttpServer())
      .get('/v1/itunes/artwork/1.png')
      .buffer(true)
      .parse(parseBuffer)
    expect(first.status).toBe(200)
    expect(first.headers['x-cache']).toBe('MISS')
    expect(Buffer.compare(first.body as Buffer, PNG_BYTES)).toBe(0)

    const second = await request(app.getHttpServer())
      .get('/v1/itunes/artwork/1.png')
      .buffer(true)
      .parse(parseBuffer)
    expect(second.status).toBe(200)
    expect(second.headers['x-cache']).toBe('HIT')
    expect(Buffer.compare(second.body as Buffer, PNG_BYTES)).toBe(0)
    expect(second.headers['content-type']).toBe('image/png')
  })

  it('c. coalesces concurrent identical requests (single-flight) into one upstream call', async (): Promise<void> => {
    const body = { ok: true }
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => ({ ...json(body), delayMs: 50 }),
    )

    const responses = await Promise.all(
      Array.from(
        { length: 5 },
        (): request.Test => request(app.getHttpServer()).get('/v1/lrclib/api/get?artist=a&track=b'),
      ),
    )

    for (const res of responses) {
      expect(res.status).toBe(200)
      expect(res.body).toEqual(body)
    }
    // Five racing requests, exactly one upstream call.
    expect(upstream.countForHost('lrclib.net')).toBe(1)
  })

  it('d. rejects a non-allowlisted provider with 404 and no upstream call', async (): Promise<void> => {
    const res = await request(app.getHttpServer()).get('/v1/evilhost/whatever')
    expect(res.status).toBe(404)
    expect(upstream.calls.length).toBe(0)
  })

  it('e. injects api_key query + user-agent for fanarttv and excludes api_key from the cache key', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'webservice.fanart.tv',
      (): MockReply => json({ ok: true }),
    )

    const first = await request(app.getHttpServer()).get(
      '/v1/fanarttv/v3/music/ba853904-ae25-4ebb-89d6-c44cfbd71bd2',
    )
    expect(first.status).toBe(200)
    expect(first.headers['x-cache']).toBe('MISS')

    const call = upstream.calls.find(
      (c): boolean => new URL(c.url).hostname === 'webservice.fanart.tv',
    )
    expect(call).toBeDefined()
    expect(new URL(call!.url).searchParams.get('api_key')).toBe('testfanartkey')
    expect(call!.headers['user-agent']).toBe('MAP-Test/1.0')

    // api_key is excluded from the cache key, so the same logical request is a HIT.
    const second = await request(app.getHttpServer()).get(
      '/v1/fanarttv/v3/music/ba853904-ae25-4ebb-89d6-c44cfbd71bd2',
    )
    expect(second.status).toBe(200)
    expect(second.headers['x-cache']).toBe('HIT')
    expect(upstream.countForHost('webservice.fanart.tv')).toBe(1)

    // The stored audit URL must be redacted: the real key never lands in Redis.
    const keys = await redis.keys('mapx:v1:*')
    expect(keys.length).toBe(1)
    const storedUpstream = await redis.hget(keys[0], 'upstream')
    expect(storedUpstream).toContain('api_key=REDACTED')
    expect(storedUpstream).not.toContain('testfanartkey')
  })

  it('e2. collapses duplicate slashes identically in the cache key and the upstream URL', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ lyrics: 'slash' }),
    )

    const first = await request(app.getHttpServer()).get('/v1/lrclib/api//get?artist=s&track=t')
    expect(first.status).toBe(200)
    expect(first.headers['x-cache']).toBe('MISS')

    // The fetched URL uses the same normalized path the cache key was built from.
    expect(new URL(upstream.calls[0].url).pathname).toBe('/api/get')

    const second = await request(app.getHttpServer()).get('/v1/lrclib/api/get?artist=s&track=t')
    expect(second.status).toBe(200)
    expect(second.headers['x-cache']).toBe('HIT')
    expect(upstream.countForHost('lrclib.net')).toBe(1)
  })

  it('f. honors TTL by serving a HIT on the second request (tunein)', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'opml.radiotime.com',
      (): MockReply => ({
        status: 200,
        body: '<opml/>',
        headers: { 'content-type': 'text/xml', 'cache-control': 'max-age=10000' },
      }),
    )

    const first = await request(app.getHttpServer()).get('/v1/tunein/Search.ashx?query=jazz')
    expect(first.status).toBe(200)
    expect(first.headers['x-cache']).toBe('MISS')

    const second = await request(app.getHttpServer()).get('/v1/tunein/Search.ashx?query=jazz')
    expect(second.status).toBe(200)
    expect(second.headers['x-cache']).toBe('HIT')
  })

  it('g1. negatively caches a 404 (second request served from cache, upstream hit once)', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => ({ status: 404, body: 'not found' }),
    )

    const first = await request(app.getHttpServer()).get('/v1/lrclib/api/get?artist=missing')
    expect(first.status).toBe(404)
    expect(first.headers['x-cache']).toBe('MISS')

    const second = await request(app.getHttpServer()).get('/v1/lrclib/api/get?artist=missing')
    expect(second.status).toBe(404)
    expect(second.headers['x-cache']).toBe('HIT')

    expect(upstream.countForHost('lrclib.net')).toBe(1)
  })

  it('g2. passes through 429 with Retry-After and does NOT cache it (upstream hit twice)', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => ({ status: 429, body: null, headers: { 'retry-after': '30' } }),
    )

    const first = await request(app.getHttpServer()).get('/v1/lrclib/api/get?artist=ratelimited')
    expect(first.status).toBe(429)
    expect(first.headers['retry-after']).toBe('30')
    expect(first.headers['x-cache']).toBe('MISS')

    const second = await request(app.getHttpServer()).get('/v1/lrclib/api/get?artist=ratelimited')
    expect(second.status).toBe(429)
    expect(second.headers['x-cache']).toBe('MISS')

    // 429 is never cached: upstream was hit on both requests.
    expect(upstream.countForHost('lrclib.net')).toBe(2)
  })

  it('h1. HEAD shares the GET cache (GET populates, HEAD hits, empty body, content-length set)', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ lyrics: 'shared' }),
    )

    const get = await request(app.getHttpServer()).get('/v1/lrclib/api/get?artist=head&track=share')
    expect(get.status).toBe(200)
    expect(get.headers['x-cache']).toBe('MISS')

    const head = await request(app.getHttpServer()).head(
      '/v1/lrclib/api/get?artist=head&track=share',
    )
    expect(head.status).toBe(200)
    expect(head.headers['x-cache']).toBe('HIT')
    expect(Number(head.headers['content-length'])).toBeGreaterThan(0)
    expect(head.text === undefined || head.text === '').toBe(true)

    expect(upstream.countForHost('lrclib.net')).toBe(1)
  })

  it('h2. HEAD first then GET both work (HEAD populates, GET hits the same key)', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ lyrics: 'hf' }),
    )

    const head = await request(app.getHttpServer()).head('/v1/lrclib/api/get?artist=hf&track=t')
    expect(head.status).toBe(200)
    expect(head.headers['x-cache']).toBe('MISS')

    const get = await request(app.getHttpServer()).get('/v1/lrclib/api/get?artist=hf&track=t')
    expect(get.status).toBe(200)
    expect(get.headers['x-cache']).toBe('HIT')

    expect(upstream.countForHost('lrclib.net')).toBe(1)
  })
})
