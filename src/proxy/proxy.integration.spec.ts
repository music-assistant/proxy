import { metricValue } from '../../test/metric-value.js'
import http from 'node:http'
import { AddressInfo } from 'node:net'
import { INestApplication, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import request from 'supertest'
import RedisMock from 'ioredis-mock'
import { clearCoolDowns, createTestApp } from '../../test/app-factory.js'
import { authedRequest, bearer, mintTestToken } from '../../test/auth-helper.js'
import { MetricsService } from '../metrics/metrics.service.js'
import { RedisCacheService } from '../redis/redis-cache.service.js'
import { CachedEntry } from './proxy.models.js'
import { FetchFn } from './upstream-client.js'
import { setupTestEnv } from '../../test/setup-env.js'

// Required env must be set BEFORE the module is compiled (ConfigModule validates
// at import time). The setupFiles hook also sets these; this call is belt-and-braces.
setupTestEnv()

// The distinctive credential values this spec asserts on, and the deliberately
// unconfigured QOBUZ_APP_ID, are set in test/setup-env.ts. They cannot be set
// here: ConfigModule.forRoot() snapshots the environment when app.module.js is
// imported, and that import is hoisted above this statement.

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0xfd, 0xfc,
])

interface MockReply {
  status: number
  body?: string | Buffer | null
  headers?: Record<string, string>
  delayMs?: number
  release?: Promise<void>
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
    if (reply.release) await reply.release
    if (reply.delayMs) await new Promise((resolve): void => void setTimeout(resolve, reply.delayMs))
    const body = (reply.body ?? null) as BodyInit | null
    return new Response(body, { status: reply.status, headers: reply.headers })
  }
}

/** A response read back from a raw, un-normalized request. */
interface RawResponse {
  status: number
  text: string
  headers: Record<string, string>
}

/**
 * Issues a GET whose request target is sent exactly as written.
 *
 * supertest resolves dot segments in the client, so `/v1/x/a/../b` never
 * leaves as written and the bypass under test is normalized away by the test
 * harness rather than by the code. This is the `curl --path-as-is` equivalent.
 * @param target - The application under test.
 * @param path - The raw request target, sent byte for byte.
 * @returns The response status, body text and headers.
 */
async function rawGet(target: INestApplication, path: string): Promise<RawResponse> {
  const server = target.getHttpServer() as http.Server
  await new Promise<void>((resolve): void => {
    server.listen(0, resolve)
  })
  const { port } = server.address() as AddressInfo

  try {
    return await new Promise<RawResponse>((resolve, reject): void => {
      const req = http.request(
        { host: '127.0.0.1', port, path, method: 'GET', headers: { authorization: bearer() } },
        (res): void => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer): void => {
            chunks.push(chunk)
          })
          res.on('end', (): void => {
            const headers: Record<string, string> = {}
            for (const [name, value] of Object.entries(res.headers)) {
              headers[name] = Array.isArray(value) ? value.join(', ') : (value ?? '')
            }
            resolve({
              status: res.statusCode ?? 0,
              text: Buffer.concat(chunks).toString('utf8'),
              headers,
            })
          })
        },
      )
      req.on('error', reject)
      req.end()
    })
  } finally {
    await new Promise<void>((resolve): void => {
      server.close((): void => resolve())
    })
  }
}

describe('Proxy integration', (): void => {
  let app: INestApplication
  // Every /v1 request carries a valid proxy token: the guard refuses anything else.
  const api = (): ReturnType<typeof authedRequest> => authedRequest(app)
  let redis: InstanceType<typeof RedisMock>
  const upstream = new MockUpstream()

  beforeAll(async (): Promise<void> => {
    // Every external dependency is faked in one place: test/app-factory.ts.
    ;({ app, redis } = await createTestApp({ upstreamFetch: upstream.fetch }))
  })

  afterAll(async (): Promise<void> => {
    if (app) await app.close()
  })

  beforeEach(async (): Promise<void> => {
    await redis.flushall()
    upstream.reset()
    // Cool-downs are per provider and outlive a test; start each one without.
    await clearCoolDowns(app)
  })

  const json = (value: unknown): MockReply => ({
    status: 200,
    body: JSON.stringify(value),
    headers: { 'content-type': 'application/json' },
  })

  it('a. serves MISS then HIT with identical JSON bytes', async (): Promise<void> => {
    const count = (): Promise<number> =>
      metricValue(
        app.get(MetricsService),
        'upstream_requests_total{provider="lrclib",outcome="2xx"}',
      )
    const initial = await count()
    const body = { lyrics: 'la' }
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json(body),
    )

    const first = await api().get('/v1/lrclib/api/get?artist=x&track=y')
    expect(first.status).toBe(200)
    expect(first.headers['x-cache']).toBe('MISS')
    expect(first.body).toEqual(body)

    const second = await api().get('/v1/lrclib/api/get?artist=x&track=y')
    expect(second.status).toBe(200)
    expect(second.headers['x-cache']).toBe('HIT')
    expect(second.body).toEqual(first.body)
    expect(second.headers['content-type']).toBe(first.headers['content-type'])

    expect(upstream.countForHost('lrclib.net')).toBe(1)
    expect(await count()).toBe(initial + 1)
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

    const first = await api().get('/v1/itunes/artwork/1.png').buffer(true).parse(parseBuffer)
    expect(first.status).toBe(200)
    expect(first.headers['x-cache']).toBe('MISS')
    expect(Buffer.compare(first.body as Buffer, PNG_BYTES)).toBe(0)

    const second = await api().get('/v1/itunes/artwork/1.png').buffer(true).parse(parseBuffer)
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
      Array.from({ length: 5 }, (): request.Test =>
        api().get('/v1/lrclib/api/get?artist=a&track=b'),
      ),
    )

    for (const res of responses) {
      expect(res.status).toBe(200)
      expect(res.body).toEqual(body)
    }
    // Five racing requests, exactly one upstream call.
    expect(upstream.countForHost('lrclib.net')).toBe(1)
  })

  it('c2. D6: counts every request that joined the in-flight load as coalesced', async (): Promise<void> => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const body = { ok: true }
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => ({ ...json(body), release: gate }),
    )

    const metrics = app.get(MetricsService)
    const coalescedForLrclib = (): number => {
      const snapshot = metrics.snapshot() as {
        providers: Record<string, { coalesced: number } | undefined>
      }
      return snapshot.providers['lrclib']?.coalesced ?? 0
    }

    const joined = (): Promise<number> =>
      metricValue(metrics, 'single_flight_wait_seconds_count{provider="lrclib"}')
    const start = await joined()
    const before = coalescedForLrclib()
    const pending = Promise.all(
      Array.from({ length: 8 }, (): request.Test =>
        api().get('/v1/lrclib/api/get?artist=coalesce&track=metric'),
      ),
    )

    try {
      for (let i = 0; i < 200 && coalescedForLrclib() - before < 7; i++)
        await new Promise<void>((resolve) => setTimeout(resolve, 5))
      expect(coalescedForLrclib() - before).toBe(7)
      const active = await metrics.prometheus()
      expect(active).toContain('ma_proxy_single_flight_in_flight 1\n')
      expect(active).toContain('ma_proxy_http_requests_in_flight{route="provider"} 8\n')
    } finally {
      release()
    }
    const responses = await pending
    expect(await metrics.prometheus()).toContain(
      'ma_proxy_http_requests_in_flight{route="provider"} 0\n',
    )
    for (const res of responses) {
      expect(res.status).toBe(200)
      expect(res.body).toEqual(body)
    }

    expect(upstream.countForHost('lrclib.net')).toBe(1)
    // Seven of the eight were invisible to metrics: the increment lived in the
    // loader's post-queue re-check, which a joiner never runs - it awaits the
    // winner's shared promise instead.
    expect(coalescedForLrclib() - before).toBe(7)
    expect(await joined()).toBe(start + 7)
    expect(await metrics.prometheus()).toContain('ma_proxy_single_flight_in_flight 0')
  })

  it('d. rejects a non-allowlisted provider with 404 and no upstream call', async (): Promise<void> => {
    const res = await api().get('/v1/evilhost/whatever')
    expect(res.status).toBe(404)
    expect(upstream.calls.length).toBe(0)
  })

  it('e. injects api_key query + user-agent for fanarttv and excludes api_key from the cache key', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'webservice.fanart.tv',
      (): MockReply => json({ ok: true }),
    )

    const first = await api().get('/v1/fanarttv/v3/music/ba853904-ae25-4ebb-89d6-c44cfbd71bd2')
    expect(first.status).toBe(200)
    expect(first.headers['x-cache']).toBe('MISS')

    const call = upstream.calls.find(
      (c): boolean => new URL(c.url).hostname === 'webservice.fanart.tv',
    )
    expect(call).toBeDefined()
    expect(new URL(call!.url).searchParams.get('api_key')).toBe('testfanartkey')
    expect(call!.headers['user-agent']).toBe('MAP-Test/1.0')

    // api_key is excluded from the cache key, so the same logical request is a HIT.
    const second = await api().get('/v1/fanarttv/v3/music/ba853904-ae25-4ebb-89d6-c44cfbd71bd2')
    expect(second.status).toBe(200)
    expect(second.headers['x-cache']).toBe('HIT')
    expect(upstream.countForHost('webservice.fanart.tv')).toBe(1)

    // The stored audit URL must be redacted: the real key never lands in Redis.
    const keys = await redis.keys('mapx:v4:*')
    expect(keys.length).toBe(1)
    const storedUpstream = await redis.hget(keys[0], 'upstream')
    expect(storedUpstream).toContain('api_key=REDACTED')
    expect(storedUpstream).not.toContain('testfanartkey')

    // C1/C3: a case variant of the injected parameter used to ride upstream
    // alongside the real key while being dropped from the cache key, so the
    // attacker-influenced response was cached and replayed fleet-wide. It is
    // now refused outright, and nothing of the client's reaches Redis.
    const variant = await api().get(
      '/v1/fanarttv/v3/music/ba853904-ae25-4ebb-89d6-c44cfbd71bd2?API_KEY=ATTACKER',
    )
    expect(variant.status).toBe(400)
    expect(variant.text).not.toContain('ATTACKER')
    expect(upstream.countForHost('webservice.fanart.tv')).toBe(1)

    const keysAfter = await redis.keys('mapx:v4:*')
    expect(keysAfter.length).toBe(1)
    const storedCanon = await redis.hget(keysAfter[0], 'canon')
    expect(storedCanon).not.toContain('ATTACKER')
    expect(await redis.hget(keysAfter[0], 'upstream')).not.toContain('ATTACKER')
  })

  it('e2. collapses duplicate slashes identically in the cache key and the upstream URL', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ lyrics: 'slash' }),
    )

    const first = await api().get('/v1/lrclib/api//get?artist=s&track=t')
    expect(first.status).toBe(200)
    expect(first.headers['x-cache']).toBe('MISS')

    // The fetched URL uses the same normalized path the cache key was built from.
    expect(new URL(upstream.calls[0].url).pathname).toBe('/api/get')

    const second = await api().get('/v1/lrclib/api/get?artist=s&track=t')
    expect(second.status).toBe(200)
    expect(second.headers['x-cache']).toBe('HIT')
    expect(upstream.countForHost('lrclib.net')).toBe(1)
  })

  it('e3. D2: hashes a leading-slash path to the same entry as its plain form', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ lyrics: 'lead' }),
    )

    // `//api//search` reaches the service as `/api//search` and `api/search`
    // reaches it as `api/search`. Both fetch the identical upstream URL, so a
    // key builder that kept the leading slash split one resource across two
    // entries and doubled the upstream traffic.
    const doubled = await api().get('/v1/lrclib//api//search?track_name=x')
    expect(doubled.status).toBe(200)
    expect(doubled.headers['x-cache']).toBe('MISS')
    expect(new URL(upstream.calls[0].url).pathname).toBe('/api/search')

    const plain = await api().get('/v1/lrclib/api/search?track_name=x')
    expect(plain.status).toBe(200)
    expect(plain.headers['x-cache']).toBe('HIT')

    expect((await redis.keys('mapx:v4:*')).length).toBe(1)
    expect(upstream.countForHost('lrclib.net')).toBe(1)
  })

  it('e2. sweeps a 2xx body for the key its own upstream was given, and for no other secret', async (): Promise<void> => {
    const metrics = app.get(MetricsService)
    const echoes = (provider: string): number => {
      const snapshot = metrics.snapshot() as {
        providers: Record<string, { secretEcho: number } | undefined>
      }
      return snapshot.providers[provider]?.secretEcho ?? 0
    }
    // An upstream that repeats text in a 200. Artist 1 repeats TheAudioDB's own
    // key. Artist 2 repeats Last.fm's key, which TheAudioDB was never given:
    // swept for it too, the answer told a client that the text it had the
    // upstream repeat is a secret this deployment holds.
    upstream.on(
      (u): boolean => u.hostname === 'www.theaudiodb.com',
      (u): MockReply =>
        json({ echo: u.pathname.endsWith('/1') ? 'theaudiodbsecretvalue' : 'lastfmsecretvalue' }),
    )
    const before = echoes('theaudiodb')

    const own = await api().get('/v1/theaudiodb/api/v2/json/artist/1')
    expect(own.status).toBe(200)
    expect(own.text).toBe('{"echo":"REDACTED"}')
    expect(echoes('theaudiodb')).toBe(before + 1)
    // The masked copy is the one that was stored.
    const replayed = await api().get('/v1/theaudiodb/api/v2/json/artist/1')
    expect(replayed.headers['x-cache']).toBe('HIT')
    expect(replayed.text).toBe('{"echo":"REDACTED"}')

    const other = await api().get('/v1/theaudiodb/api/v2/json/artist/2')
    expect(other.status).toBe(200)
    expect(other.text).toBe('{"echo":"lastfmsecretvalue"}')
    expect(echoes('theaudiodb')).toBe(before + 1)
  })

  it('e3. does not sweep a 2xx body for a key shorter than 16 characters', async (): Promise<void> => {
    // The fanart.tv key of this suite is 13 characters. A value that short can
    // be guessed through the sweep and collides with ordinary ids, so its
    // responses are passed through as they are; the boot inventory says so.
    upstream.on(
      (u): boolean => u.hostname === 'webservice.fanart.tv',
      (): MockReply => json({ echo: 'testfanartkey' }),
    )

    const res = await api().get('/v1/fanarttv/v3/music/ba853904-ae25-4ebb-89d6-c44cfbd71bd2')
    expect(res.status).toBe(200)
    expect(res.text).toBe('{"echo":"testfanartkey"}')
  })

  it('e4. sweeps the response headers it returns and stores by the same rule', async (): Promise<void> => {
    // TheAudioDB repeats its own key and Last.fm's in a header the proxy keeps.
    // Only its own is masked: in what the miss returns, and in the stored copy
    // that a hit replays.
    upstream.on(
      (u): boolean => u.hostname === 'www.theaudiodb.com',
      (): MockReply => ({
        status: 200,
        body: '{"ok":true}',
        headers: {
          'content-type': 'application/json',
          'content-disposition':
            'attachment; filename="theaudiodbsecretvalue-lastfmsecretvalue.json"',
        },
      }),
    )
    const masked = 'attachment; filename="REDACTED-lastfmsecretvalue.json"'

    const miss = await api().get('/v1/theaudiodb/api/v2/json/artist/3')
    expect(miss.status).toBe(200)
    expect(miss.headers['x-cache']).toBe('MISS')
    expect(miss.headers['content-disposition']).toBe(masked)
    const hit = await api().get('/v1/theaudiodb/api/v2/json/artist/3')
    expect(hit.headers['x-cache']).toBe('HIT')
    expect(hit.headers['content-disposition']).toBe(masked)
    expect(upstream.countForHost('www.theaudiodb.com')).toBe(1)

    // An anonymous upstream was given nothing, so nothing is masked in what it
    // answers, whatever secret of ours the text happens to be.
    const untouched = 'attachment; filename="lastfmsecretvalue-theaudiodbsecretvalue.json"'
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => ({
        status: 200,
        body: '{"ok":true}',
        headers: { 'content-type': 'application/json', 'content-disposition': untouched },
      }),
    )

    const anonymousMiss = await api().get('/v1/lrclib/api/get?artist=header&track=echo')
    expect(anonymousMiss.headers['x-cache']).toBe('MISS')
    expect(anonymousMiss.headers['content-disposition']).toBe(untouched)
    const anonymousHit = await api().get('/v1/lrclib/api/get?artist=header&track=echo')
    expect(anonymousHit.headers['x-cache']).toBe('HIT')
    expect(anonymousHit.headers['content-disposition']).toBe(untouched)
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

    const first = await api().get('/v1/tunein/Search.ashx?query=jazz')
    expect(first.status).toBe(200)
    expect(first.headers['x-cache']).toBe('MISS')

    const second = await api().get('/v1/tunein/Search.ashx?query=jazz')
    expect(second.status).toBe(200)
    expect(second.headers['x-cache']).toBe('HIT')
  })

  it('g1. negatively caches a 404 (second request served from cache, upstream hit once)', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => ({ status: 404, body: 'not found' }),
    )

    const first = await api().get('/v1/lrclib/api/get?artist=missing')
    expect(first.status).toBe(404)
    expect(first.headers['x-cache']).toBe('MISS')

    const second = await api().get('/v1/lrclib/api/get?artist=missing')
    expect(second.status).toBe(404)
    expect(second.headers['x-cache']).toBe('HIT')

    expect(upstream.countForHost('lrclib.net')).toBe(1)
  })

  it('g2. passes through 429 with Retry-After and does NOT cache it, then rests the upstream', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => ({ status: 429, body: null, headers: { 'retry-after': '30' } }),
    )

    const first = await api().get('/v1/lrclib/api/get?artist=ratelimited')
    expect(first.status).toBe(429)
    expect(first.headers['retry-after']).toBe('30')
    expect(first.headers['x-cache']).toBe('MISS')

    const second = await api().get('/v1/lrclib/api/get?artist=ratelimited')
    expect(second.status).toBe(429)
    expect(second.headers['x-cache']).toBe('MISS')
    expect(second.headers['retry-after']).toBeDefined()

    // 429 is never cached, and during the cool-down it started the upstream is
    // not asked again.
    expect(await redis.keys('mapx:*')).toHaveLength(0)
    expect(upstream.countForHost('lrclib.net')).toBe(1)
  })

  it('h1. HEAD shares the GET cache (GET populates, HEAD hits, empty body, content-length set)', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ lyrics: 'shared' }),
    )

    const get = await api().get('/v1/lrclib/api/get?artist=head&track=share')
    expect(get.status).toBe(200)
    expect(get.headers['x-cache']).toBe('MISS')

    const head = await api().head('/v1/lrclib/api/get?artist=head&track=share')
    expect(head.status).toBe(200)
    expect(head.headers['x-cache']).toBe('HIT')
    expect(Number(head.headers['content-length'])).toBeGreaterThan(0)
    expect(head.text === undefined || head.text === '').toBe(true)

    expect(upstream.countForHost('lrclib.net')).toBe(1)
  })

  it('h2. D1: a HEAD miss is served but never stored, so the next GET returns the real body', async (): Promise<void> => {
    const body = { lyrics: 'hf' }
    // A real HEAD upstream answers with zero bytes, which is the whole problem:
    // HEAD folds into the GET cache key, so storing that response pinned
    // `200 / Content-Length: 0` for every later GET of the URL, for up to 30 days.
    upstream.on(
      (u, method): boolean => u.hostname === 'lrclib.net' && method === 'HEAD',
      (): MockReply => ({
        status: 200,
        body: null,
        headers: { 'content-type': 'application/json' },
      }),
    )
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json(body),
    )

    const head = await api().head('/v1/lrclib/api/get?artist=hf&track=t')
    expect(head.status).toBe(200)
    expect(head.headers['x-cache']).toBe('MISS')
    // Fetched, returned, dropped: nothing was written under the shared key.
    expect((await redis.keys('mapx:v4:*')).length).toBe(0)

    const get = await api().get('/v1/lrclib/api/get?artist=hf&track=t')
    expect(get.status).toBe(200)
    expect(get.headers['x-cache']).toBe('MISS')
    expect(get.body).toEqual(body)
    expect(Number(get.headers['content-length'])).toBeGreaterThan(0)

    // The GET is what populates the shared entry, and it serves the real body.
    const again = await api().get('/v1/lrclib/api/get?artist=hf&track=t')
    expect(again.headers['x-cache']).toBe('HIT')
    expect(again.body).toEqual(body)

    // Two fetches: the HEAD's own, and the GET that populated the cache. The
    // HEAD is deliberately not upgraded to an upstream GET.
    expect(upstream.countForHost('lrclib.net')).toBe(2)
  })

  it('h3. D8: returns the same ETag for GET and HEAD on the same entry', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ lyrics: 'etag' }),
    )

    const get = await api().get('/v1/lrclib/api/get?artist=etag&track=t')
    expect(get.status).toBe(200)
    expect(get.headers['etag']).toBeDefined()

    const head = await api().head('/v1/lrclib/api/get?artist=etag&track=t')
    expect(head.status).toBe(200)
    expect(head.headers['x-cache']).toBe('HIT')
    // The HEAD path ends via res.end(), which skips the ETag res.send()
    // generates, so a conditional-request client saw two different validators
    // for the one resource.
    expect(head.headers['etag']).toBe(get.headers['etag'])
    expect(head.headers['last-modified']).toBe(get.headers['last-modified'])
  })

  it('i. C2/C3: refuses client credentials for a provider that injects nothing', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ lyrics: 'nope' }),
    )

    const res = await api().get('/v1/lrclib/api/get?track=x&api_key=CLIENTSECRET&api_sig=CLIENTSIG')
    expect(res.status).toBe(400)
    // The offending names help a developer; the values are theirs and are not
    // echoed back, logged or stored.
    expect(res.text).not.toContain('CLIENTSECRET')
    expect(res.text).not.toContain('CLIENTSIG')

    // Nothing reached the upstream and nothing was persisted.
    expect(upstream.calls.length).toBe(0)
    expect((await redis.keys('mapx:v4:*')).length).toBe(0)
  })

  it('i2. D3: refuses near misses of a deny-listed parameter before a credentialed upstream sees them', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'ws.audioscrobbler.com',
      (): MockReply => json({ artist: {} }),
    )

    // Every one of these cleared an exact-match deny check, reached the
    // credentialed upstream, entered the cache key and sat in Redis's canon and
    // upstream fields for a week.
    const nearMisses = [
      'api_key%20=BYPASS',
      '%20api_key=BYPASS',
      'api_key%00=BYPASS',
      'api_key[]=BYPASS',
      'api+key=BYPASS',
    ]

    for (const nearMiss of nearMisses) {
      const res = await api().get(
        `/v1/lastfm/2.0/?method=artist.getinfo&artist=cher&format=json&${nearMiss}`,
      )
      expect(res.status).toBe(400)
      expect(res.text).not.toContain('BYPASS')
    }

    expect(upstream.calls.length).toBe(0)
    expect((await redis.keys('mapx:v4:*')).length).toBe(0)
  })

  it('i4. C2 (deny-list folding): refuses the spellings that reached Last.fm as the real key', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'ws.audioscrobbler.com',
      (): MockReply => json({ artist: {} }),
    )

    // `api.key` is the one that mattered: PHP's $_GET rewrites the dot to an
    // underscore, so it arrived at Last.fm as the real parameter, rode upstream
    // beside our injected key and was persisted in Redis for a week.
    for (const nearMiss of [
      'api.key=FINALTOKEN_DOT',
      'api%2Ekey=FINALTOKEN_DOT',
      'api_key[0][1]=FINALTOKEN_DOT',
      'api_key[][]=FINALTOKEN_DOT',
      'token[0][0]=FINALTOKEN_DOT',
      'api_key%2520=FINALTOKEN_DOT',
      'api_key;=FINALTOKEN_DOT',
    ]) {
      const res = await api().get(
        `/v1/lastfm/2.0/?method=artist.getinfo&artist=cher&format=json&${nearMiss}`,
      )
      expect(res.status).toBe(400)
      expect(res.text).not.toContain('FINALTOKEN_DOT')
    }

    expect(upstream.calls.length).toBe(0)
    expect((await redis.keys('mapx:v4:*')).length).toBe(0)
  })

  it('i3. D3: still serves the legitimate parameters providers actually use', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ ok: true }),
    )

    // The other half of the fold: names nobody would call credential material
    // must still get through, and reach the upstream unchanged.
    const res = await api().get(
      '/v1/lrclib/api/search?track_name=a&artist_name=b&album=c&q=d&term=e&entity=f&limit=1' +
        '&format=json&method=x&chan=y&fingerprint=z&duration=2&meta=m&rows=3&output=json',
    )
    expect(res.status).toBe(200)

    const sent = new URL(upstream.calls[0].url).searchParams
    expect(sent.get('track_name')).toBe('a')
    expect(sent.get('artist_name')).toBe('b')
    expect(sent.get('fingerprint')).toBe('z')
    expect(sent.get('method')).toBe('x')
  })

  it('j. C5: keeps a secret embedded in the request path out of Redis', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'www.theaudiodb.com',
      (): MockReply => json({ artists: [] }),
    )

    // The v2 surface, not v1: v1 spells a key at a fixed position in the path
    // and is refused outright now (see P1 below), so the only way a secret can
    // still reach the path is a caller writing one into an ordinary segment.
    const res = await api().get(
      '/v1/theaudiodb/api/v2/json/search/theaudiodbsecretvalue?s=coldplay',
    )
    expect(res.status).toBe(200)

    const call = upstream.calls[0]
    expect(call.headers['x-api-key']).toBe('theaudiodbsecretvalue')

    const keys = await redis.keys('mapx:v4:*')
    expect(keys.length).toBe(1)
    // Both the audit URL and the canonical string are stored redacted. The copy
    // the key was hashed from is not redacted, so the entry is still reachable.
    expect(await redis.hget(keys[0], 'upstream')).not.toContain('theaudiodbsecretvalue')
    expect(await redis.hget(keys[0], 'canon')).not.toContain('theaudiodbsecretvalue')

    const second = await api().get(
      '/v1/theaudiodb/api/v2/json/search/theaudiodbsecretvalue?s=coldplay',
    )
    expect(second.headers['x-cache']).toBe('HIT')
    expect(upstream.countForHost('www.theaudiodb.com')).toBe(1)
  })

  it('k. H6: replaces an upstream error body that quotes our key', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'webservice.fanart.tv',
      (): MockReply => ({
        status: 500,
        body: JSON.stringify({ error: 'invalid api_key testfanartkey' }),
        headers: { 'content-type': 'application/json' },
      }),
    )

    const res = await api().get('/v1/fanarttv/v3/music/errorbody')
    expect(res.status).toBe(500)
    expect(res.text).not.toContain('testfanartkey')
    expect(res.body).toEqual({ error: 'Upstream request failed' })
  })

  it('k2. H6: leaves an anonymous provider error body alone', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => ({ status: 500, body: 'upstream exploded' }),
    )

    const res = await api().get('/v1/lrclib/api/get?artist=boom')
    expect(res.status).toBe(500)
    expect(res.text).toBe('upstream exploded')
  })

  it('l. H7: maps a credentialed 401 to 502 and never caches it', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'webservice.fanart.tv',
      (): MockReply => ({
        status: 401,
        body: JSON.stringify({ error: 'invalid api_key testfanartkey' }),
        headers: { 'content-type': 'application/json', 'www-authenticate': 'Bearer realm="api"' },
      }),
    )

    const first = await api().get('/v1/fanarttv/v3/music/authstate')
    // 401/403 would tell a client whether our key is missing, valid, revoked or
    // throttled. The proxy answers with its own failure instead.
    expect(first.status).toBe(502)
    expect(first.body).toEqual({ error: 'Upstream request failed' })
    expect(first.text).not.toContain('testfanartkey')
    expect(first.headers['www-authenticate']).toBeUndefined()

    const second = await api().get('/v1/fanarttv/v3/music/authstate')
    expect(second.status).toBe(502)
    // Never cached: credential state can change at any moment.
    expect(upstream.countForHost('webservice.fanart.tv')).toBe(2)
    expect((await redis.keys('mapx:v4:*')).length).toBe(0)
  })

  it('l2. H7: leaves 401 alone for a provider with no credentials of ours', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => ({ status: 401, body: 'client problem' }),
    )

    const res = await api().get('/v1/lrclib/api/get?artist=unauth')
    expect(res.status).toBe(401)
    expect(res.text).toBe('client problem')
  })

  it('m. H10: refuses a Range request to a credentialed provider', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'webservice.fanart.tv',
      (): MockReply => json({ ok: true }),
    )

    // The bypass path is uncached and unmetered; allowing it for a credentialed
    // provider turns the proxy into a free credentialed upstream, one byte
    // range at a time. Refused with the shared 404 rather than a 400 naming the
    // reason: this check is only reachable once the provider resolved, so a
    // distinct answer here reported that fanart.tv's key is configured (P2).
    const unknown = await api().get('/v1/evilhost/whatever')
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const res = await api().get('/v1/fanarttv/v3/music/rangebypass').set('Range', 'bytes=0-99')
      expect(res.status).toBe(404)
      expect(res.text).toBe(unknown.text)
    }
    expect(upstream.calls.length).toBe(0)
  })

  it('m2. H10: still bypasses the cache for an anonymous provider', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'itunes.apple.com',
      (): MockReply => ({
        status: 206,
        body: 'partial',
        headers: { 'content-type': 'audio/mpeg' },
      }),
    )

    const res = await api().get('/v1/itunes/preview/1.mp3').set('Range', 'bytes=0-6')
    expect(res.status).toBe(206)
    expect(res.headers['x-cache']).toBe('BYPASS')
    expect(upstream.countForHost('itunes.apple.com')).toBe(1)
  })

  it('m3. D5: asks a range-honouring upstream for identity encoding, not gzip', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'itunes.apple.com',
      (): MockReply => ({
        status: 206,
        body: 'partial',
        headers: { 'content-type': 'audio/mpeg' },
      }),
    )

    const ranged = await api().get('/v1/itunes/preview/2.mp3').set('Range', 'bytes=0-6')
    expect(ranged.status).toBe(206)
    // The reported symptom was a 206 with Content-Length 0 on an upstream that
    // honours ranges, while a direct fetch returned the real bytes.
    expect(Number(ranged.headers['content-length'])).toBe('partial'.length)
    // Forwarding the range while asking for gzip requested a byte range of the
    // COMPRESSED representation, so fetch was handed a truncated gzip member
    // and decoded it to nothing: 206 with Content-Length 0.
    expect(upstream.calls[0].headers['range']).toBe('bytes=0-6')
    expect(upstream.calls[0].headers['accept-encoding']).toBe('identity')

    // identity is a bot-like signal some WAFs answer with 426, so the exception
    // must stay on the range path.
    const plain = await api().get('/v1/itunes/search?term=x')
    expect(plain.status).toBe(206)
    expect(upstream.calls[1].headers['accept-encoding']).toBe('gzip, deflate, br')
  })

  it('n. M14: rounds Retry-After up on a credentialed 429 only', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'webservice.fanart.tv',
      (): MockReply => ({ status: 429, body: null, headers: { 'retry-after': '42' } }),
    )

    const res = await api().get('/v1/fanarttv/v3/music/throttled')
    expect(res.status).toBe(429)
    // The exact Retry-After on a shared key reports how close OUR quota is to
    // its limit; the step it is rounded up to does not.
    expect(res.headers['retry-after']).toBe('60')
  })

  it('o. M15: refuses a path outside the provider constraint before any key is attached', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'ws.audioscrobbler.com',
      (): MockReply => json({ artist: {} }),
    )

    const allowed = await api().get('/v1/lastfm/2.0/?method=artist.getinfo&artist=x')
    expect(allowed.status).toBe(200)
    expect(new URL(upstream.calls[0].url).searchParams.get('api_key')).toBe('lastfmsecretvalue')

    // 404 rather than 403: a 403 would confirm the path exists upstream.
    const refused = await api().get('/v1/lastfm/somewhere/else')
    expect(refused.status).toBe(404)
    expect(upstream.countForHost('ws.audioscrobbler.com')).toBe(1)
  })

  it('o2. D4: refuses a disallowed path exactly like an unknown provider', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'api.music.apple.com',
      (): MockReply => json({ data: [] }),
    )

    // Establish that this provider really does resolve, which is the point: the
    // path check is only reachable once the secret is configured, so a distinct
    // rejection there told an outsider the Apple token was set while an
    // unconfigured provider answered 'Unknown provider'.
    const allowed = await api().get('/v1/applemusic/v1/catalog/us/artists/1')
    expect(allowed.status).toBe(200)

    const refusedPath = await api().get('/v1/applemusic/v1/me/library/albums')
    const unknown = await api().get('/v1/evilhost/whatever')

    expect(refusedPath.status).toBe(404)
    expect(refusedPath.status).toBe(unknown.status)
    expect(refusedPath.body).toEqual(unknown.body)
    expect(refusedPath.text).toBe(unknown.text)
    // Only the client-visible answer is indistinguishable; the counters stay
    // distinct, and no credential was attached to the refused path.
    expect(upstream.countForHost('api.music.apple.com')).toBe(1)
  })

  it('o3. serves the RadioBrowser directory but refuses its click counter, without fetching it', async (): Promise<void> => {
    // RadioBrowser counts a click once a day per caller address: relayed,
    // every listener would count as the proxy's address.
    upstream.on(
      (u): boolean => u.hostname === 'all.api.radio-browser.info',
      (): MockReply => json([]),
    )

    const directory = await api().get('/v1/radiobrowser/json/stations/search?name=jazz')
    const click = await api().get('/v1/radiobrowser/json/url/96062a7b-0601-11e8-ae97-52543be04c81')

    expect(directory.status).toBe(200)
    expect(click.status).toBe(404)
    expect(click.body.message).toBe('Unknown provider')
    expect(upstream.calls.map((call): string => new URL(call.url).pathname)).toEqual([
      '/json/stations/search',
    ])
  })

  it('o4. serves TuneIn searches and station details but refuses its streams and browse menus, without fetching them', async (): Promise<void> => {
    // Tune.ashx answers stream URLs and Browse.ashx can name a user, so
    // neither belongs in the shared cache.
    upstream.on(
      (u): boolean => u.hostname === 'opml.radiotime.com',
      (): MockReply => json({ head: { status: '200' }, body: [] }),
    )

    const search = await api().get('/v1/tunein/Search.ashx?query=jazz&render=json')
    const details = await api().get('/v1/tunein/Describe.ashx?id=s24896&render=json')
    const stream = await api().get('/v1/tunein/Tune.ashx?id=s24896&render=json')
    const presets = await api().get('/v1/tunein/Browse.ashx?c=presets&username=someone')

    expect([search.status, details.status]).toEqual([200, 200])
    for (const refused of [stream, presets]) {
      expect(refused.status).toBe(404)
      expect(refused.body.message).toBe('Unknown provider')
    }
    expect(upstream.calls.map((call): string => new URL(call.url).pathname)).toEqual([
      '/Search.ashx',
      '/Describe.ashx',
    ])
  })

  it('p. H8/D4: refuses an unconfigured provider and a disallowed path exactly like an unknown one', async (): Promise<void> => {
    const unconfigured = await api().get('/v1/qobuz/api.json/0.2/album/get?album_id=1')
    const refusedPath = await api().get('/v1/applemusic/v1/me/library/albums')
    const unknown = await api().get('/v1/evilhost/whatever')

    expect(unconfigured.status).toBe(404)
    // Byte-identical to the unknown-provider answer: an outsider cannot probe
    // which providers hold a working key. All three refusals, not just two -
    // the path refusal is reachable only for a provider that HAS a working key.
    expect(unconfigured.body).toEqual(unknown.body)
    expect(unconfigured.text).toBe(unknown.text)
    expect(refusedPath.status).toBe(404)
    expect(refusedPath.body).toEqual(unknown.body)
    expect(refusedPath.text).toBe(unknown.text)
    expect(upstream.calls.length).toBe(0)
  })

  it('q. L20: refuses a percent-encoded provider segment instead of failing open', async (): Promise<void> => {
    // `@Param('provider')` arrives decoded while originalUrl does not, so the
    // split marker was unfindable and the request proceeded with an empty path
    // AND query, fetching the provider's bare base URL.
    const res = await api().get('/v1/lrc%6cib/api/get?artist=z')
    expect(res.status).toBe(400)
    expect(upstream.calls.length).toBe(0)
  })

  it('r. C1 (dot segments): refuses a traversal instead of aiming a shared token at it', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'api.music.apple.com',
      (): MockReply => json({ data: [] }),
    )

    // Positive control: the provider resolves and its token is configured, so
    // every refusal below is the path check rather than a missing credential.
    const allowed = await rawGet(app, '/v1/applemusic/v1/catalog/us/artists/1')
    expect(allowed.status).toBe(200)

    const unknown = await rawGet(app, '/v1/evilhost/whatever')
    // Each of these fetched /v1/me/recent/played with our Bearer token
    // attached: the allowlist read the literal path, the URL parser resolved it
    // on the wire, and Apple answered 403 to a request nobody approved.
    for (const path of [
      '/v1/applemusic/v1/catalog/../me/recent/played',
      '/v1/applemusic/v1/catalog/%2e%2e/me/recent/played',
      '/v1/applemusic/v1/catalog%2f..%2fme/recent/played',
      '/v1/applemusic/v1/catalog%2F..%2Fme/recent/played',
      '/v1/applemusic/v1/catalog%252f..%252fme/recent/played',
      '/v1/applemusic/v1/catalog\\..\\me/recent/played',
    ]) {
      const refused = await rawGet(app, path)
      expect(refused.status).toBe(404)
      expect(refused.text).toBe(unknown.text)
    }

    // Only the positive control ever reached Apple.
    expect(upstream.countForHost('api.music.apple.com')).toBe(1)
  })

  it('s. C1 (host escape): still cannot be walked off the provider host', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ ok: true }),
    )

    // A traversal above the base path is refused outright now rather than
    // clamped by the URL parser into a fetch of /etc/passwd on the provider.
    const traversal = await rawGet(app, '/v1/lrclib/../../etc/passwd')
    expect(traversal.status).toBe(404)

    // These two are odd paths, not escapes: they stay on the provider host, so
    // they are served rather than refused.
    const schemed = await rawGet(app, '/v1/lrclib/https://evil.example.com/x')
    const doubled = await rawGet(app, '/v1/lrclib//evil.example.com/x')
    expect(schemed.status).toBe(200)
    expect(doubled.status).toBe(200)

    expect(upstream.calls.length).toBeGreaterThan(0)
    for (const call of upstream.calls) {
      expect(new URL(call.url).hostname).toBe('lrclib.net')
    }
  })

  it('t. C4 (allowlist oracle): answers a garbage path on a credentialed provider like an unknown one', async (): Promise<void> => {
    // theaudiodb and fanarttv declared no allowlist, so a garbage path was
    // fetched upstream and came back as the 35-byte generic error while an
    // unknown provider came back as the 67-byte shared refusal. The length of
    // the answer was the oracle.
    const unknown = await api().get('/v1/evilhost/nope/here')
    const theaudiodb = await api().get('/v1/theaudiodb/nope/here')
    const fanarttv = await api().get('/v1/fanarttv/nope/here')

    expect(theaudiodb.status).toBe(404)
    expect(theaudiodb.text).toBe(unknown.text)
    expect(fanarttv.status).toBe(404)
    expect(fanarttv.text).toBe(unknown.text)
    expect(upstream.calls.length).toBe(0)
  })

  it('u. C5 (upstream body in the log): logs a refused key without what the upstream answered', async (): Promise<void> => {
    // The upstream quotes our key and the request back. This line is logged at
    // ERROR level, so it survives a production logger keeping errors only.
    upstream.on(
      (u): boolean => u.hostname === 'webservice.fanart.tv',
      (u): MockReply => ({
        status: 401,
        body: JSON.stringify({ error: `key testfanartkey may not read ${u.pathname}` }),
      }),
    )

    // Patched rather than spied: `jest` is not a global under ESM, and the
    // ERROR-level line is exactly what this test has to read back.
    const logged: string[] = []
    const originalError = Logger.prototype.error
    Logger.prototype.error = function capture(...args: unknown[]): void {
      logged.push(String(args[0]))
    } as typeof originalError

    try {
      const res = await api().get('/v1/fanarttv/v3/music/folklore')
      expect(res.status).toBe(502)
    } finally {
      Logger.prototype.error = originalError
    }

    expect(logged.filter((line): boolean => line.startsWith('AUTH'))).toEqual([
      'AUTH   fanarttv GET v3/music/<id> <- upstream 401; check the configured credential',
    ])
    expect(logged.join('\n')).not.toContain('testf')
    expect(logged.join('\n')).not.toContain('folklore')
  })

  it('P1. refuses a caller credential spelled as a path segment (theaudiodb v1)', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'www.theaudiodb.com',
      (): MockReply => json({ artists: [] }),
    )

    // v1 is `/api/v1/json/<key>/<endpoint>`. The path was forwarded verbatim, so
    // this spent the CALLER's quota, was canonicalized into the shared cache key
    // and was written to `canon` and the debug log - and the whole fleet was
    // then served a payload fetched with one caller's credential.
    for (const path of [
      '/v1/theaudiodb/api/v1/json/CALLERKEY123/search.php?s=x',
      '/v1/theaudiodb/api/v1/json/CALLERKEY123/artist.php?i=1',
      // The canonical form is what is matched, so the separator and dot-segment
      // spellings cannot walk the key past the check.
      '/v1/theaudiodb/api%2fv1%2fjson/CALLERKEY123/search.php?s=x',
      '/v1/theaudiodb/api/v1/./json/CALLERKEY123/search.php?s=x',
      '/v1/theaudiodb/api/v1/json/x/../CALLERKEY123/search.php?s=x',
    ]) {
      const res = await rawGet(app, path)
      expect(res.status).toBe(400)
      // The offending position is named; the value belongs to the caller.
      expect(res.text).toContain("path segment after '/api/v1/json/'")
      expect(res.text).not.toContain('CALLERKEY123')
    }

    expect(upstream.calls.length).toBe(0)
    expect((await redis.keys('mapx:v4:*')).length).toBe(0)
  })

  it('P1. still serves the surface whose credential the proxy supplies itself', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'www.theaudiodb.com',
      (): MockReply => json({ artists: [] }),
    )

    // The rule is one declared position on one provider, not a guess about what
    // a key looks like: v2 takes the injected header, and its path segments are
    // ordinary opaque ids that must keep working.
    const res = await api().get('/v1/theaudiodb/api/v2/json/artist/112024')
    expect(res.status).toBe(200)
    expect(upstream.calls[0].headers['x-api-key']).toBe('theaudiodbsecretvalue')
  })

  it('P1. redacts the refused path credential out of the refusal log line', async (): Promise<void> => {
    // The refusal is logged, and `safePath` masks only OUR configured values, so
    // without the path redactor the one line written about the refusal carried
    // the very value the refusal exists to protect.
    const logged: string[] = []
    const originalDebug = Logger.prototype.debug
    Logger.prototype.debug = function capture(...args: unknown[]): void {
      logged.push(String(args[0]))
    } as typeof originalDebug

    try {
      const res = await rawGet(app, '/v1/theaudiodb/api/v1/json/LOGGEDKEY456/search.php?s=x')
      expect(res.status).toBe(400)
    } finally {
      Logger.prototype.debug = originalDebug
    }

    const refusal = logged.find((line): boolean => line.startsWith('REFUSE'))
    expect(refusal).toBeDefined()
    expect(refusal).toContain('REDACTED')
    expect(refusal).not.toContain('LOGGEDKEY456')
    expect(logged.join('\n')).not.toContain('LOGGEDKEY456')
  })

  it('P2. answers a client-supplied credential identically for configured, unconfigured and unknown providers', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'ws.audioscrobbler.com',
      (): MockReply => json({ artist: {} }),
    )

    // lastfm resolves here, qobuz is deliberately unconfigured, evilhost is not
    // a provider at all. The guard used to run only after the provider
    // resolved, so the first answered 400 and the other two 404: one request
    // told a configured provider from an unconfigured one.
    const configured = await api().get('/v1/lastfm/2.0/?api_key=CLIENTKEY')
    const unconfigured = await api().get('/v1/qobuz/api.json/0.2/album/get?api_key=CLIENTKEY')
    const unknown = await api().get('/v1/evilhost/whatever?api_key=CLIENTKEY')

    expect(configured.status).toBe(400)
    expect(unconfigured.status).toBe(configured.status)
    expect(unknown.status).toBe(configured.status)
    expect(unconfigured.text).toBe(configured.text)
    expect(unknown.text).toBe(configured.text)
    // The 400 still names the offending parameter, which is the whole point of
    // keeping it: it is now decided from the registry alone, so it reports
    // nothing about which keys this deployment holds.
    expect(configured.text).toContain('api_key')
    expect(configured.text).not.toContain('CLIENTKEY')
    expect(upstream.calls.length).toBe(0)
  })

  it('P2. answers a Range request identically for configured, unconfigured and unknown providers', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'ws.audioscrobbler.com',
      (): MockReply => json({ artist: {} }),
    )

    // Positive control: lastfm really does resolve, so the refusal below is the
    // Range check and not a missing credential.
    const served = await api().get('/v1/lastfm/2.0/?method=artist.getinfo&artist=range')
    expect(served.status).toBe(200)
    // Read before the refusal: the counter is shared by every test in the file.
    const bypassRefused = (): number =>
      (
        app.get(MetricsService).snapshot() as {
          providers: Record<string, { bypassRefused: number } | undefined>
        }
      ).providers['lastfm']?.bypassRefused ?? 0
    const refusedBefore = bypassRefused()

    const ranged = (path: string): request.Test => api().get(path).set('Range', 'bytes=0-1')

    const configured = await ranged('/v1/lastfm/2.0/?method=artist.getinfo&artist=range')
    const unconfigured = await ranged('/v1/qobuz/api.json/0.2/album/get')
    const unknown = await ranged('/v1/evilhost/whatever')

    // 'Range requests are not supported for this provider' said outright that
    // this deployment holds the key for that provider, because the check is
    // only reachable once it resolved.
    expect(configured.status).toBe(404)
    expect(unconfigured.status).toBe(configured.status)
    expect(unknown.status).toBe(configured.status)
    expect(unconfigured.text).toBe(configured.text)
    expect(unknown.text).toBe(configured.text)

    // The counter stays distinct even though the answer does not.
    expect(bypassRefused()).toBe(refusedBefore + 1)
    // Only the positive control reached Last.fm.
    expect(upstream.countForHost('ws.audioscrobbler.com')).toBe(1)
  })

  it('P3. does not cache an upstream 404 whose body exceeds MAX_CACHEABLE_BYTES', async (): Promise<void> => {
    // archive.org and Apple answer a 404 with a full HTML error page. The 2xx
    // store was gated on the size limit and this branch was not, so a 40 MB
    // error page was written to Redis bounded only by MAX_FETCH_BYTES - and
    // under the documented maxmemory + allkeys-lru it evicts everything useful.
    // The limit is lowered for the duration of the test rather than allocating a
    // real 10 MB body; the branch under test reads the same flag either way.
    const maxCacheableBytes = 4096
    const oversized = Buffer.alloc(maxCacheableBytes * 2, 0x41)
    upstream.on(
      (u): boolean => u.hostname === 'archive.org',
      (): MockReply => ({
        status: 404,
        body: oversized,
        headers: { 'content-type': 'text/html' },
      }),
    )

    const config = app.get(ConfigService)
    const originalGet = config.get.bind(config)
    config.get = ((key: string): unknown =>
      key === 'MAX_CACHEABLE_BYTES'
        ? String(maxCacheableBytes)
        : originalGet(key)) as typeof config.get

    try {
      const first = await api().get('/v1/archive/metadata/toolarge')
      expect(first.status).toBe(404)
      expect(first.headers['x-cache']).toBe('MISS')
      expect((await redis.keys('mapx:v4:*')).length).toBe(0)

      const second = await api().get('/v1/archive/metadata/toolarge')
      expect(second.headers['x-cache']).toBe('MISS')
      expect(upstream.countForHost('archive.org')).toBe(2)

      // The control: the same provider and status under the same lowered limit,
      // with a body that fits - cached, so the assertions above are about the
      // size and not about 404s never being stored.
      upstream.reset()
      upstream.on(
        (u): boolean => u.hostname === 'archive.org',
        (): MockReply => ({ status: 404, body: 'small', headers: { 'content-type': 'text/html' } }),
      )
      const warm = await api().get('/v1/archive/metadata/small')
      expect([warm.status, warm.headers['x-cache'], upstream.countForHost('archive.org')]).toEqual([
        404,
        'MISS',
        1,
      ])
      const cached = await api().get('/v1/archive/metadata/small')
      expect(cached.headers['x-cache']).toBe('HIT')
    } finally {
      config.get = originalGet as typeof config.get
    }
  })

  it.each([
    '/v1/archive/download/gd1977-05-08/gd77-05-08d1t01.mp3',
    '/v1/archive/serve/gd1977-05-08/gd77-05-08d1t01.flac',
    '/v1/phishin/blob/v4wjm3bxxd7mntc7ccs4f9gh8ymg.mp3',
  ])(
    'P3b. refuses the audio file %s with the shared 404, without fetching it',
    async (path): Promise<void> => {
      upstream.on(
        (u): boolean => u.hostname === 'archive.org' || u.hostname === 'phish.in',
        (): MockReply => ({
          status: 200,
          body: Buffer.alloc(64),
          headers: { 'content-type': 'audio/mpeg' },
        }),
      )

      const res = await api().get(path)

      expect(res.status).toBe(404)
      expect(res.body.message).toBe('Unknown provider')
      expect(upstream.calls.length).toBe(0)
    },
  )

  it('P4. does not cache an upstream 404 marked no-store', async (): Promise<void> => {
    // The error path returned a flat 60s and never looked at Cache-Control, so
    // a 404 the upstream explicitly forbids storing was held for the whole
    // fleet - the opposite of TTL policy item 1.
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => ({
        status: 404,
        body: 'gone',
        headers: { 'cache-control': 'no-store' },
      }),
    )

    const first = await api().get('/v1/lrclib/api/get?artist=nostore')
    expect(first.status).toBe(404)
    expect((await redis.keys('mapx:v4:*')).length).toBe(0)

    const second = await api().get('/v1/lrclib/api/get?artist=nostore')
    expect(second.status).toBe(404)
    expect(second.headers['x-cache']).toBe('MISS')
    expect(upstream.countForHost('lrclib.net')).toBe(2)
  })

  it('P4. honours no-store on a credentialed provider 404 too', async (): Promise<void> => {
    // A credentialed provider has its error headers replaced wholesale before
    // the storage policy runs, so the TTL decision has to read the upstream's
    // own directive off the raw reply or it never sees one at all.
    upstream.on(
      (u): boolean => u.hostname === 'webservice.fanart.tv' && u.pathname.endsWith('nostore'),
      (): MockReply => ({ status: 404, body: 'nope', headers: { 'cache-control': 'no-store' } }),
    )
    upstream.on(
      (u): boolean => u.hostname === 'webservice.fanart.tv',
      (): MockReply => ({ status: 404, body: 'nope' }),
    )

    const first = await api().get('/v1/fanarttv/v3/music/nostore')
    expect(first.status).toBe(404)
    const second = await api().get('/v1/fanarttv/v3/music/nostore')
    expect(second.headers['x-cache']).toBe('MISS')

    // The control: the same provider, the same status, no directive - cached.
    const plain = await api().get('/v1/fanarttv/v3/music/storable')
    expect(plain.status).toBe(404)
    const plainAgain = await api().get('/v1/fanarttv/v3/music/storable')
    expect(plainAgain.headers['x-cache']).toBe('HIT')

    expect(upstream.countForHost('webservice.fanart.tv')).toBe(3)
  })

  it('P4. still caches an upstream 404 that carries no such directive', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => ({ status: 404, body: 'gone', headers: { 'cache-control': 'max-age=5' } }),
    )

    const first = await api().get('/v1/lrclib/api/get?artist=storable')
    expect(first.status).toBe(404)
    const second = await api().get('/v1/lrclib/api/get?artist=storable')
    expect(second.headers['x-cache']).toBe('HIT')
    expect(upstream.countForHost('lrclib.net')).toBe(1)
  })

  it('P5. does not invent an ETag for a HEAD miss', async (): Promise<void> => {
    upstream.on(
      (u, method): boolean => u.hostname === 'lrclib.net' && method === 'HEAD',
      (): MockReply => ({ status: 200, body: null, headers: { 'content-type': 'text/plain' } }),
    )
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ lyrics: 'real' }),
    )

    // A HEAD miss is answered from an upstream HEAD, whose body is zero bytes by
    // design, so the generated `W/"0-47DEQpj..."` was a well-formed validator
    // for a resource that is neither empty nor that ETag.
    const head = await api().head('/v1/lrclib/api/get?artist=headmiss')
    expect(head.status).toBe(200)
    expect(head.headers['x-cache']).toBe('MISS')
    expect(head.headers['etag']).toBeUndefined()
    expect(head.headers['content-length']).toBeUndefined()
    // And nothing else claims a length either: a HEAD carries no body, so the
    // response must not be framed as if one were coming.
    expect(head.headers['transfer-encoding']).toBeUndefined()

    // Once a GET has stored the real representation, the HEAD describes it again.
    const get = await api().get('/v1/lrclib/api/get?artist=headmiss')
    const cachedHead = await api().head('/v1/lrclib/api/get?artist=headmiss')
    expect(cachedHead.headers['x-cache']).toBe('HIT')
    expect(cachedHead.headers['etag']).toBe(get.headers['etag'])
    expect(Number(cachedHead.headers['content-length'])).toBe(Number(get.headers['content-length']))
  })

  it('P6. collapses unbounded Accept and Accept-Language values onto one cache entry', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ bounded: true }),
    )

    // Every one of these asks for the same thing, and each used to be its own
    // cache key and its own upstream fetch on the shared credential. Edge rate
    // limiting is keyed on the URL and never sees a header, so nothing else
    // bounded this.
    const equivalent = [
      { accept: 'application/json', language: 'en-US' },
      { accept: 'application/json;q=0.9', language: 'en-GB' },
      { accept: 'application/json, text/html;q=0.8', language: 'en;q=0.5, fr' },
      { accept: `application/json;padding=${'x'.repeat(400)}`, language: 'en-Latn-US-x-pad' },
      { accept: 'APPLICATION/JSON', language: 'EN' },
    ]

    const cacheHeaders: string[] = []
    for (const variant of equivalent) {
      const res = await api()
        .get('/v1/lrclib/api/get?artist=bounded')
        .set('Accept', variant.accept)
        .set('Accept-Language', variant.language)
      expect(res.status).toBe(200)
      cacheHeaders.push(res.headers['x-cache'])
    }

    expect(cacheHeaders).toEqual(['MISS', 'HIT', 'HIT', 'HIT', 'HIT'])
    expect(upstream.countForHost('lrclib.net')).toBe(1)
    // The bounded value is what went upstream too: normalizing the key alone
    // would let the client steer the representation without steering the key.
    expect(upstream.calls[0].headers['accept']).toBe('application/json')
    expect(upstream.calls[0].headers['accept-language']).toBe('en')
    expect((await redis.keys('mapx:v4:*')).length).toBe(1)
  })

  it('P6. still varies the cache entry where the representation genuinely differs', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ varies: true }),
    )

    const asJson = await api()
      .get('/v1/lrclib/api/get?artist=varies')
      .set('Accept', 'application/json')
    const asXml = await api()
      .get('/v1/lrclib/api/get?artist=varies')
      .set('Accept', 'application/xml')
    const inGerman = await api()
      .get('/v1/lrclib/api/get?artist=varies')
      .set('Accept', 'application/json')
      .set('Accept-Language', 'de-DE')

    expect(asJson.headers['x-cache']).toBe('MISS')
    expect(asXml.headers['x-cache']).toBe('MISS')
    expect(inGerman.headers['x-cache']).toBe('MISS')
    expect(upstream.countForHost('lrclib.net')).toBe(3)
    expect((await redis.keys('mapx:v4:*')).length).toBe(3)
  })

  it('P7. counts the post-queue cache re-check as a hit, not as coalescing', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ recheck: true }),
    )

    const metrics = app.get(MetricsService)
    const counters = (): { cacheHit: number; coalesced: number } => {
      const snapshot = metrics.snapshot() as {
        providers: Record<string, { cacheHit: number; coalesced: number } | undefined>
      }
      return snapshot.providers['lrclib'] ?? { cacheHit: 0, coalesced: 0 }
    }

    const populate = await api().get('/v1/lrclib/api/get?artist=recheck')
    expect(populate.headers['x-cache']).toBe('MISS')

    // Forces the loader's post-queue re-check: the entry exists, but the lookup
    // in `handle` misses once, exactly as it does when another request stores
    // the entry while this one is queueing.
    const cache = app.get(RedisCacheService)
    const originalGet = cache.get.bind(cache)
    let missed = false
    cache.get = async (key: string): Promise<CachedEntry | null> => {
      if (!missed) {
        missed = true
        return null
      }
      return originalGet(key)
    }

    const before = counters()
    let res: request.Response
    try {
      res = await api().get('/v1/lrclib/api/get?artist=recheck')
    } finally {
      cache.get = originalGet
    }

    // It is answered from Redis and reported as a HIT, so it is counted as one:
    // this request ran the loader rather than joining anyone's flight.
    expect(res.headers['x-cache']).toBe('HIT')
    expect(counters().cacheHit - before.cacheHit).toBe(1)
    expect(counters().coalesced - before.coalesced).toBe(0)
    expect(upstream.countForHost('lrclib.net')).toBe(1)
  })

  it('v. C6 (cache fan-out): collapses dot-segment padding onto one key and one fetch', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json({ pad: true }),
    )

    // Five spellings of one resource used to be five Redis entries, each
    // holding the same body for the full TTL and each paid for with its own
    // upstream fetch - unbounded and entirely client-driven.
    const cacheHeaders: string[] = []
    for (let pad = 1; pad <= 5; pad += 1) {
      const res = await rawGet(app, `/v1/lrclib/api/pad${pad}/../search?track_name=x`)
      expect(res.status).toBe(200)
      cacheHeaders.push(res.headers['x-cache'])
    }

    expect(cacheHeaders).toEqual(['MISS', 'HIT', 'HIT', 'HIT', 'HIT'])
    expect(upstream.countForHost('lrclib.net')).toBe(1)
    expect(new URL(upstream.calls[0].url).pathname).toBe('/api/search')
    expect((await redis.keys('mapx:v4:*')).length).toBe(1)
  })
  it('w. answers a counted 502 when the upstream is unreachable, not an uncounted 500', async (): Promise<void> => {
    // A mirror that refuses a connection is the upstream's problem, not ours.
    // Surfacing it as a 500 misreports whose fault it is, leaves the operator
    // with no counter to alert on, and sends error tooling an unhandled
    // exception for something that happens routinely on community-run hosts.
    upstream.on(
      (u): boolean => u.hostname === 'all.api.radio-browser.info',
      (): MockReply => {
        throw new TypeError('fetch failed')
      },
    )

    const metrics = app.get(MetricsService)
    const before = (metrics.snapshot() as { totals: Record<string, number> }).totals.upstreamError

    const res = await api().get('/v1/radiobrowser/json/stations/bytag/jazz')

    expect(res.status).toBe(502)
    expect(res.body).toEqual({ error: 'Upstream request failed' })
    const after = (metrics.snapshot() as { totals: Record<string, number> }).totals.upstreamError
    expect(after).toBe(before + 1)

    // Nothing is cached for a failure, so the next request retries the upstream.
    expect((await redis.keys('mapx:v4:*')).length).toBe(0)
  })

  it('w2. answers a failed fetch and a refused key with the same 502 bytes', async (): Promise<void> => {
    // Two bodies would tell a caller whether our key failed or the network did.
    upstream.on(
      (u): boolean => u.hostname === 'webservice.fanart.tv' && u.pathname.endsWith('/down'),
      (): MockReply => {
        throw new TypeError('fetch failed')
      },
    )
    upstream.on(
      (u): boolean => u.hostname === 'webservice.fanart.tv' && u.pathname.endsWith('/refused'),
      (): MockReply => ({
        status: 401,
        body: JSON.stringify({ error: 'invalid api_key' }),
        headers: { 'content-type': 'application/json' },
      }),
    )

    const down = await api().get('/v1/fanarttv/v3/music/down')
    const refused = await api().get('/v1/fanarttv/v3/music/refused')

    expect(down.status).toBe(502)
    expect(refused.status).toBe(502)
    expect(down.text).toBe(refused.text)
    const shared = (headers: Record<string, string>): Record<string, string | undefined> => ({
      'content-type': headers['content-type'],
      'cache-control': headers['cache-control'],
      'x-cache': headers['x-cache'],
      age: headers['age'],
      vary: headers['vary'],
      'retry-after': headers['retry-after'],
    })
    expect(shared(down.headers)).toEqual(shared(refused.headers))
    expect(down.headers['x-cache']).toBe('MISS')

    const downHead = await api().head('/v1/fanarttv/v3/music/down')
    const refusedHead = await api().head('/v1/fanarttv/v3/music/refused')
    expect(downHead.status).toBe(502)
    expect(refusedHead.status).toBe(502)
    expect(shared(downHead.headers)).toEqual(shared(refusedHead.headers))
  })

  it('w3. answers a failed Range fetch with the same 502 as a failed miss', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'itunes.apple.com' && u.pathname.includes('/unreachable'),
      (): MockReply => {
        throw new TypeError('fetch failed')
      },
    )

    const miss = await api().get('/v1/itunes/preview/unreachable-a.mp3')
    const ranged = await api().get('/v1/itunes/preview/unreachable-b.mp3').set('Range', 'bytes=0-6')

    expect(miss.status).toBe(502)
    expect(ranged.status).toBe(502)
    expect(ranged.text).toBe(miss.text)
    expect(ranged.body).toEqual({ error: 'Upstream request failed' })
    for (const name of ['content-type', 'cache-control', 'x-cache', 'age', 'vary', 'retry-after']) {
      expect([name, ranged.headers[name]]).toEqual([name, miss.headers[name]])
    }
    expect(ranged.headers['x-cache']).toBe('MISS')
  })

  it.each([
    ['an anonymous provider', 'lrclib.net', '/v1/lrclib/api/get?artist=tok&track=en'],
    ['a provider with an injected query key', 'webservice.fanart.tv', '/v1/fanarttv/v3/music/tok'],
    [
      'a provider with an injected header key',
      'www.theaudiodb.com',
      '/v1/theaudiodb/api/v2/json/artist/1',
    ],
    [
      'a provider with its own bearer token',
      'api.music.apple.com',
      '/v1/applemusic/v1/catalog/us/artists/2',
    ],
  ])(
    'x1. never sends the client proxy token upstream: %s',
    async (_label, host, path): Promise<void> => {
      upstream.on(
        (u): boolean => u.hostname === host,
        (): MockReply => json({ ok: true }),
      )
      const token = mintTestToken()

      for (const method of ['get', 'head'] as const) {
        const res = await request(app.getHttpServer())
          [method](`${path}&m=${method}`.replace(/^([^?]*)&/, '$1?'))
          .set('Authorization', bearer(token))
        expect(res.status).toBe(200)
      }

      expect(upstream.calls).toHaveLength(2)
      for (const call of upstream.calls) {
        // Nowhere in what was sent: not as the bearer, not under another name.
        expect(JSON.stringify(call)).not.toContain(token)
        expect(call.headers['authorization'] ?? '').not.toContain(token)
      }
      // The anonymous and key-injected providers get no Authorization at all.
      if (host !== 'api.music.apple.com') {
        expect(upstream.calls.map((call) => call.headers['authorization'])).toEqual([
          undefined,
          undefined,
        ])
      }
    },
  )

  it.each(['get', 'head'] as const)(
    'x2. refuses with the same status, body and headers whatever the reason (%s)',
    async (method): Promise<void> => {
      upstream.on(
        (u): boolean => u.hostname === 'api.music.apple.com',
        (): MockReply => json({ data: [] }),
      )
      // The provider whose path is refused below does resolve: its key is set.
      await api().get('/v1/applemusic/v1/catalog/us/artists/3').expect(200)
      upstream.calls.length = 0

      const send = (path: string, range = false): request.Test => {
        const req = api()[method](path)
        return range ? req.set('Range', 'bytes=0-1') : req
      }
      const unknown = await send('/v1/evilhost/whatever')
      const others = {
        'an unconfigured provider': await send('/v1/qobuz/api.json/0.2/album/get?album_id=1'),
        'a disallowed path': await send('/v1/applemusic/v1/me/library/albums'),
        'a Range request to a credentialed provider': await send(
          '/v1/lastfm/2.0/?method=artist.getinfo&artist=parity',
          true,
        ),
        'a Range request to an unknown provider': await send('/v1/evilhost/whatever', true),
      }

      // Everything a client can see. Only the clock differs between two answers,
      // and X-Log-Path, which repeats the request for nginx's access log (nginx
      // strips it): it differs with the request, never with the reason.
      const visible = (res: request.Response): unknown => ({
        status: res.status,
        body: res.text,
        headers: Object.fromEntries(
          Object.entries(res.headers).filter(([name]) => name !== 'date' && name !== 'x-log-path'),
        ),
      })
      expect(unknown.status).toBe(404)
      expect(unknown.headers['x-cache']).toBeUndefined()
      for (const [reason, res] of Object.entries(others)) {
        expect([reason, visible(res)]).toEqual([reason, visible(unknown)])
      }
      expect(upstream.calls).toHaveLength(0)
    },
  )

  it('x3. writes no configured key and no client token to any log line on the failure paths', async (): Promise<void> => {
    const keys = ['testfanartkey', 'theaudiodbsecretvalue', 'lastfmsecretvalue']
    const token = mintTestToken()
    const logged: string[] = []
    const restore: Array<() => void> = []
    for (const level of ['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const) {
      const original = Logger.prototype[level]
      Logger.prototype[level] = function capture(this: Logger, ...args: unknown[]): void {
        logged.push(
          args
            .map((arg) =>
              arg instanceof Error ? `${arg.message} ${arg.stack ?? ''}` : JSON.stringify(arg),
            )
            .join(' '),
        )
      }
      restore.push((): void => {
        Logger.prototype[level] = original
      })
    }
    // Each upstream quotes back everything it was sent, or fails naming its URL.
    const echo = (u: URL): MockReply => ({
      status: u.href.includes('refused') ? 401 : 500,
      body: JSON.stringify({ error: `bad request ${u.href} ${keys.join(' ')}` }),
      headers: { 'content-type': 'application/json' },
    })
    upstream.on(
      (u): boolean => u.href.includes('unreachable'),
      (u): MockReply => {
        throw new TypeError(`fetch failed for ${u.href} with ${keys.join(' ')}`)
      },
    )
    upstream.on((): boolean => true, echo)
    const send = (path: string): request.Test =>
      request(app.getHttpServer()).get(path).set('Authorization', bearer(token))

    try {
      const statuses = [
        await send('/v1/fanarttv/v3/music/refused'),
        await send('/v1/fanarttv/v3/music/unreachable'),
        await send('/v1/fanarttv/v3/music/broken'),
        await send('/v1/lastfm/2.0/?method=artist.getinfo&artist=refused'),
        await send('/v1/lastfm/2.0/?method=artist.getinfo&artist=unreachable'),
        await send('/v1/theaudiodb/api/v2/json/artist/refused'),
        await send('/v1/theaudiodb/api/v2/json/artist/unreachable'),
        // Refusals of a caller's own credential, in the query and in a header.
        await send('/v1/lrclib/api/get?api_key=callers-own-key-123'),
        await send('/v1/lrclib/api/get?track=x').set('X-Api-Key', 'callers-own-key-456'),
      ].map((res) => res.status)

      expect(statuses).toEqual([502, 502, 500, 502, 502, 502, 502, 400, 400])
    } finally {
      for (const undo of restore) undo()
    }

    const everything = logged.join('\n')
    // The paths under test did log: this is not an empty capture.
    expect(everything).toContain('AUTH')
    expect(everything).toContain('Upstream fetch failed')
    for (const secret of [...keys, token, 'callers-own-key-123', 'callers-own-key-456']) {
      expect([secret, everything.includes(secret)]).toEqual([secret, false])
    }
  })

  it('x4. writes no id, search term or query value to any log line', async (): Promise<void> => {
    const logged: string[] = []
    const restore: Array<() => void> = []
    for (const level of ['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const) {
      const original = Logger.prototype[level]
      Logger.prototype[level] = function capture(this: Logger, ...args: unknown[]): void {
        logged.push(args.map((arg): string => String(arg)).join(' '))
      }
      restore.push((): void => {
        Logger.prototype[level] = original
      })
    }
    const mbid = 'f5093c06-23e3-404f-aeaa-40f72885ee3a'
    const evidence = encodeURIComponent('https://example.com/a?access_token=NESTEDSECRET66')
    // Both upstreams quote the request back: in an error body, and in what
    // fetch throws.
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (u): MockReply => {
        throw new TypeError(`fetch failed for ${u.href}`)
      },
    )
    upstream.on(
      (u): boolean => u.hostname === 'webservice.fanart.tv',
      (u): MockReply => ({
        status: 401,
        body: JSON.stringify({ error: `no access to ${u.href}` }),
      }),
    )
    upstream.on(
      (): boolean => true,
      (): MockReply => json({ ok: true }),
    )

    try {
      const statuses = [
        // A miss, then a hit.
        await api().get('/v1/theaudiodb/api/v2/json/search/album/folklore?artist=Taylor'),
        await api().get('/v1/theaudiodb/api/v2/json/search/album/folklore?artist=Taylor'),
        // The upstream refuses our key: an error line.
        await api().get(`/v1/fanarttv/v3/music/${mbid}`),
        // The upstream cannot be reached: a warning.
        await api().get(`/v1/lrclib/api/get?track_name=folklore&url=${evidence}`),
      ].map((res) => res.status)
      expect(statuses).toEqual([200, 200, 502, 502])
    } finally {
      for (const undo of restore) undo()
    }

    const everything = logged.join('\n')
    // The paths under test did log: this is not an empty capture.
    for (const line of ['MISS', 'HIT', 'AUTH', 'Upstream fetch failed']) {
      expect(everything).toContain(line)
    }
    for (const value of ['folklore', 'Taylor', mbid, 'NESTEDSECRET66']) {
      expect([value, everything.includes(value)]).toEqual([value, false])
    }
  })

  it.each([
    // `/V1` does not route at all (404); an encoded provider segment is a
    // malformed request URL (400). Pinned, so one cannot turn into the other.
    ['a second marker in the query', '/V1/archive/x?/v1/archive/metadata/item', 404],
    ['a second marker in the path', '/V1/archive/x/v1/archive/metadata/item', 404],
    ['an encoded provider and a second marker', '/v1/arch%69ve/x?y=/v1/archive/metadata/item', 400],
  ])(
    'M1 (unanchored marker): never takes the upstream path from %s',
    async (_label: string, target: string, status: number): Promise<void> => {
      // The marker was found anywhere in the URL, so the fetched path came from
      // wherever the client planted a second copy, while the edge and the log
      // saw a different path. Nothing may reach the upstream.
      upstream.on(
        (u): boolean => u.hostname === 'archive.org',
        (): MockReply => json({ smuggled: true }),
      )

      const res = await rawGet(app, target)

      expect(res.status).toBe(status)
      expect(upstream.calls.length).toBe(0)
    },
  )

  it.each(['/METRICS', '/Metrics', '/__HEARTBEAT__', '/V1/lrclib/api/search?q=x'])(
    'M1 (case-insensitive routing): does not route %s',
    async (target: string): Promise<void> => {
      // Edge rules that keep /metrics and the health paths off the public
      // hostname match the documented spelling; a case variant must not route.
      upstream.on(
        (u): boolean => u.hostname === 'lrclib.net',
        (): MockReply => json([]),
      )

      const res = await rawGet(app, target)

      expect(res.status).toBe(404)
      expect(upstream.calls.length).toBe(0)
    },
  )

  it('M1. still serves the documented spellings and an absolute-form target', async (): Promise<void> => {
    upstream.on(
      (u): boolean => u.hostname === 'lrclib.net',
      (): MockReply => json([]),
    )

    expect((await rawGet(app, '/metrics')).status).toBe(200)
    expect((await rawGet(app, '/v1/lrclib/api/search?q=x')).status).toBe(200)
    expect((await rawGet(app, 'http://proxy.test/v1/lrclib/api/search?q=y')).status).toBe(200)
    expect(upstream.calls.map((c): string => new URL(c.url).pathname)).toEqual([
      '/api/search',
      '/api/search',
    ])
  })

  it('Q2 (query order): sends one upstream URL for every spelling that shares a key', async (): Promise<void> => {
    // The key sorted the pairs and the fetch kept the client's order, so
    // `limit=100&limit=1` and `limit=1&limit=100` shared an entry while a
    // last-wins upstream answered them differently.
    upstream.on(
      (u): boolean => u.hostname === 'all.api.radio-browser.info',
      (u): MockReply => json({ limit: u.searchParams.getAll('limit') }),
    )

    const first = await api().get(
      '/v1/radiobrowser/json/stations/search?name=jazz&limit=100&limit=1',
    )
    const second = await api().get(
      '/v1/radiobrowser/json/stations/search?limit=1&limit=100&name=jazz',
    )

    expect(first.headers['x-cache']).toBe('MISS')
    expect(second.headers['x-cache']).toBe('HIT')
    expect(upstream.calls).toHaveLength(1)
    expect(new URL(upstream.calls[0].url).search).toBe('?limit=1&limit=100&name=jazz')
  })

  it('Q3 (injected credential last): puts the injected key first in the upstream query', async (): Promise<void> => {
    // Appended last, the proxy's key was the first thing a parameter-capping
    // upstream dropped.
    upstream.on(
      (u): boolean => u.hostname === 'ws.audioscrobbler.com',
      (): MockReply => json({ ok: true }),
    )

    await api().get('/v1/lastfm/2.0/?method=artist.getinfo&artist=cher')

    const sent = new URL(upstream.calls[0].url)
    expect([...sent.searchParams.keys()][0]).toBe('api_key')
    expect(sent.searchParams.getAll('api_key')).toEqual(['lastfmsecretvalue'])
  })

  it.each([
    ['no Location', 302, {}],
    ['a 300', 300, {}],
  ])(
    'R3 (unfollowed redirect cached): does not store a credentialed %s response',
    async (_label: string, status: number, headers: Record<string, string>): Promise<void> => {
      // Stored for the full provider floor, with the upstream's own `private`
      // discarded by the sanitizer before the TTL was computed.
      upstream.on(
        (u): boolean => u.hostname === 'webservice.fanart.tv',
        (): MockReply => ({
          status,
          body: '',
          headers: { 'cache-control': 'private', ...headers },
        }),
      )

      await api().get('/v1/fanarttv/v3/music/some-mbid')

      expect((await redis.keys('mapx:v4:*')).length).toBe(0)
    },
  )

  it('T1 (v1 allowlist): refuses a TheAudioDB v1 shape the segment check does not cover', async (): Promise<void> => {
    // `/api/v1/xml/<key>/` passed the json-only credential check, was fetched
    // with the caller's key in the path and stored it in the audit fields.
    upstream.on(
      (u): boolean => u.hostname === 'www.theaudiodb.com',
      (): MockReply => json({ ok: true }),
    )

    const res = await api().get('/v1/theaudiodb/api/v1/xml/CALLERKEY789/search.php?s=x')

    expect(res.status).toBe(404)
    expect(upstream.calls.length).toBe(0)
    expect((await redis.keys('mapx:v4:*')).length).toBe(0)
  })
})
