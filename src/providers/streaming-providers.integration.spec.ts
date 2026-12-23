import type { INestApplication } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type RedisMock from 'ioredis-mock'
import request from 'supertest'
import { createTestApp } from '../../test/app-factory.js'
import { authedRequest, bearer, mintTestToken } from '../../test/auth-helper.js'
import { setupTestEnv } from '../../test/setup-env.js'
import { BUDGET_LIMITERS, type BudgetLimiters } from '../budget/budget-limiters.js'
import { ProviderConfigService } from '../config/provider-config.js'
import { CredentialRegistryService } from '../credentials/credential-registry.service.js'
import type { SecretName } from '../credentials/credential.types.js'
import { MINTERS } from '../minting/minter-definitions.js'
import { MinterRegistry } from '../minting/minter.registry.js'
import { ProxyService } from '../proxy/proxy.service.js'
import type { FetchFn } from '../proxy/upstream-client.js'

setupTestEnv()

/** One outbound request, as the upstream saw it. */
interface Call {
  url: string
  authorization: string | undefined
}

/** An upstream that records what it was sent and answers as scripted. */
class Upstream {
  readonly calls: Call[] = []
  /** Every header set, in full. */
  readonly sent: Array<Record<string, string>> = []
  respond: (url: string) => Response = (): Response =>
    new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
  readonly fetch: FetchFn = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const authorization = (init?.headers as Record<string, string> | undefined)?.authorization
    this.calls.push({ url, authorization })
    this.sent.push({ ...(init?.headers as Record<string, string> | undefined) })
    return this.respond(url)
  }
}

/** A credential registry that reports the named secrets as unconfigured. */
class WithoutSecrets extends CredentialRegistryService {
  constructor(
    config: ConfigService,
    private readonly missing: ReadonlySet<SecretName>,
  ) {
    super(config)
  }
  override has(name: SecretName): boolean {
    return !this.missing.has(name) && super.has(name)
  }
}

describe('spotify and tidal through the proxy', (): void => {
  let app: INestApplication
  let redis: InstanceType<typeof RedisMock>
  let minters: MinterRegistry
  const upstream = new Upstream()
  let seq = 0
  /** A fresh id, so no test reads another's entry. */
  const id = (): string => `id${(seq += 1)}`

  beforeAll(async (): Promise<void> => {
    ;({ app, redis } = await createTestApp({ upstreamFetch: upstream.fetch }))
    minters = app.get(MinterRegistry)
  })

  afterAll(async (): Promise<void> => {
    if (app) await app.close()
  })

  beforeEach((): void => {
    upstream.calls.length = 0
    upstream.sent.length = 0
    upstream.respond = (): Response =>
      new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
  })

  const api = (): ReturnType<typeof authedRequest> => authedRequest(app)

  /**
   * Everything the cache holds, as text, to search for a token.
   * @returns Every field of every entry, joined.
   */
  const everythingStored = async (): Promise<string> => {
    const keys = await redis.keys('mapx:*')
    const entries = await Promise.all(keys.map((key) => redis.hgetall(key)))
    return JSON.stringify(entries)
  }

  it('serves a Spotify album MISS then HIT, fetched once with the spotify app token', async (): Promise<void> => {
    const album = id()
    const first = await api().get(`/v1/spotify/v1/albums/${album}`)
    const second = await api().get(`/v1/spotify/v1/albums/${album}`)

    expect([first.status, second.status]).toEqual([200, 200])
    expect([first.headers['x-cache'], second.headers['x-cache']]).toEqual(['MISS', 'HIT'])
    expect(first.headers['cache-control']).toBe('private, max-age=2592000')
    expect(upstream.calls).toEqual([
      {
        url: `https://api.spotify.com/v1/albums/${album}`,
        authorization: `Bearer ${minters.current('spotify')}`,
      },
    ])
  })

  it('serves a Tidal album MISS then HIT, fetched once with the tidal app token', async (): Promise<void> => {
    const album = id()
    const path = `/v1/tidal/v2/albums/${album}?countryCode=US`
    const first = await api().get(path)
    const second = await api().get(path)

    expect([first.headers['x-cache'], second.headers['x-cache']]).toEqual(['MISS', 'HIT'])
    expect(first.headers['cache-control']).toBe('private, max-age=2592000')
    expect(upstream.calls).toEqual([
      {
        url: `https://openapi.tidal.com/v2/albums/${album}?countryCode=US`,
        authorization: `Bearer ${minters.current('tidal')}`,
      },
    ])
    // Each provider carries its own minter's token, never the other's.
    expect(minters.current('tidal')).not.toBe(minters.current('spotify'))
  })

  it('keeps both minted tokens out of everything it stores', async (): Promise<void> => {
    await api().get(`/v1/spotify/v1/tracks/${id()}`)
    await api().get(`/v1/tidal/v2/tracks/${id()}?countryCode=US`)

    const stored = await everythingStored()
    expect(stored).toContain('https://api.spotify.com/v1/tracks/')
    for (const minter of ['spotify', 'tidal'] as const) {
      const token = minters.current(minter)
      expect(token).toBeDefined()
      expect(stored).not.toContain(token)
    }
  })

  it.each([
    '/v1/spotify/v1/me/tracks',
    '/v1/spotify/v1/me/player/currently-playing',
    '/v1/spotify/v1/users/someone/playlists',
    '/v1/spotify/v1/browse/new-releases',
    '/v1/spotify/V1/ME/tracks',
    '/v1/spotify/v1/%6De/tracks',
    '/v1/spotify/v1/albums%2F..%2Fme/tracks',
    '/v1/spotify/v1/shows/x',
    '/v1/spotify/v1/me',
    '/v1/spotify/v1/albums/%2e%2e/me/tracks',
    '/v1/spotify/v1/albums%5c..%5cme',
    '/v1/spotify/v1/albumsX/1',
    '/v1/spotify/v1/playlists/x/followers/contains',
    '/v1/tidal/v2/userCollections/1',
    '/v1/tidal/v2/trackStatistics/1',
  ])(
    'refuses %s exactly like an unknown provider, before any fetch',
    async (path): Promise<void> => {
      const refused = await api().get(path)
      const unknown = await api().get('/v1/evilhost/whatever')

      expect(refused.status).toBe(404)
      expect(refused.text).toBe(unknown.text)
      for (const header of ['content-type', 'cache-control', 'content-length']) {
        expect(refused.headers[header]).toBe(unknown.headers[header])
      }
      expect(upstream.calls).toEqual([])
    },
  )

  it('refuses a Spotify user token sent instead of the proxy token, and calls nothing', async (): Promise<void> => {
    const res = await request(app.getHttpServer())
      .get(`/v1/spotify/v1/albums/${id()}`)
      .set('Authorization', 'Bearer BQDUserTokenFromSpotifyAccountsAbCdEf0123456789')

    expect(res.status).toBe(400)
    expect(res.text).not.toContain('BQDUserToken')
    expect(upstream.calls).toEqual([])
  })

  it('refuses a user token in an access_token parameter alongside the proxy token', async (): Promise<void> => {
    const res = await api()
      .get(`/v1/spotify/v1/albums/${id()}`)
      .query({ access_token: 'BQDUserToken0123456789' })

    expect(res.status).toBe(400)
    expect(upstream.calls).toEqual([])
  })

  it('drops a user token in an unlisted header: the upstream sees only the app token', async (): Promise<void> => {
    const res = await api()
      .get(`/v1/spotify/v1/albums/${id()}`)
      .set('X-Spotify-Token', 'BQDUserToken0123456789')

    expect(res.status).toBe(200)
    expect(upstream.calls).toHaveLength(1)
    expect(JSON.stringify(upstream.sent)).not.toContain('BQDUserToken')
    expect(upstream.calls[0]?.authorization).toBe(`Bearer ${minters.current('spotify')}`)
  })

  it('answers an upstream 403 with the proxy-owned 502 and does not cache it', async (): Promise<void> => {
    upstream.respond = (): Response => new Response('{"error":"forbidden"}', { status: 403 })
    const path = `/v1/tidal/v2/artists/${id()}`

    const first = await api().get(path)
    const second = await api().get(path)

    expect([first.status, second.status]).toEqual([502, 502])
    expect(second.headers['cache-control']).toBe('no-store')
    expect(upstream.calls).toHaveLength(2)
  })

  it('keeps a private playlist 404 as a negative entry for an hour', async (): Promise<void> => {
    upstream.respond = (): Response =>
      new Response('{"error":{"status":404}}', {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    const path = `/v1/spotify/v1/playlists/${id()}`

    const first = await api().get(path)
    const second = await api().get(path)

    expect([first.status, second.status]).toEqual([404, 404])
    expect(second.headers['x-cache']).toBe('HIT')
    expect(first.headers['cache-control']).toBe('private, max-age=3600')
    expect(upstream.calls).toHaveLength(1)
  })
})

describe.each([
  ['spotify', 'spotify_client_secret', '/v1/spotify/v1/albums/x'],
  ['tidal', 'tidal_app_client_id', '/v1/tidal/v2/albums/x'],
] as const)('%s with an exchange secret unconfigured', (provider, secret, path): void => {
  let app: INestApplication
  const upstream = new Upstream()
  const tokenRequests: string[] = []

  beforeAll(async (): Promise<void> => {
    ;({ app } = await createTestApp({
      upstreamFetch: upstream.fetch,
      tokenFetch: async (input) => {
        tokenRequests.push(String(input))
        return new Response(
          JSON.stringify({ access_token: 'minted-token-value', expires_in: 3600 }),
        )
      },
      overrides: (builder) =>
        builder.overrideProvider(CredentialRegistryService).useFactory({
          factory: (config: ConfigService) => new WithoutSecrets(config, new Set([secret])),
          inject: [ConfigService],
        }),
    }))
  })

  afterAll(async (): Promise<void> => {
    if (app) await app.close()
  })

  it('answers the shared 404, byte-identical to an unknown provider, and never mints', async (): Promise<void> => {
    const refused = await authedRequest(app).get(path)
    const unknown = await authedRequest(app).get('/v1/evilhost/whatever')

    expect(refused.status).toBe(404)
    expect(refused.text).toBe(unknown.text)
    expect(upstream.calls).toEqual([])
    expect(tokenRequests).not.toContain(MINTERS[provider].tokenUrl)
    expect(app.get(MinterRegistry).states()[provider]).toBe('unconfigured')
  })
})

describe('Spotify playlist pages keyed by snapshot_id', (): void => {
  let app: INestApplication
  let redis: InstanceType<typeof RedisMock>
  let proxy: ProxyService
  let clock = Date.now()
  let seq = 0
  /** What the lookup answers: a snapshot id, or a whole scripted response. */
  let lookupAnswer: () => Response
  /** Bumped per page fetch, so a refetched page is told apart from a cached one. */
  let pageVersion = 0
  const lookups: string[] = []
  const pages: string[] = []

  const snapshotIs = (snapshotId: string): (() => Response) => {
    return (): Response =>
      new Response(JSON.stringify({ snapshot_id: snapshotId }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
  }

  /** When set, the page's answer instead of the next version. */
  let pageAnswer: (() => Response) | undefined
  /** The method of every page fetch. */
  const pageMethods: string[] = []

  const fetch: FetchFn = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('?fields=snapshot_id')) {
      lookups.push(url)
      // Lets concurrent requests meet in one flight.
      await new Promise((resolve): void => void setImmediate(resolve))
      return lookupAnswer()
    }
    pages.push(url)
    pageMethods.push(init?.method ?? 'GET')
    if (pageAnswer !== undefined) {
      return pageAnswer()
    }
    pageVersion += 1
    return new Response(JSON.stringify({ page: pageVersion }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  beforeAll(async (): Promise<void> => {
    ;({ app, redis } = await createTestApp({ upstreamFetch: fetch }))
    proxy = app.get(ProxyService)
    proxy.now = (): number => clock
  })

  afterAll(async (): Promise<void> => {
    proxy.now = (): number => Date.now()
    if (app) await app.close()
  })

  beforeEach((): void => {
    clock = Date.now()
    // A cool-down is per provider and outlives a test; start each one without.
    ;(proxy as unknown as { coolUntil: Map<string, number> }).coolUntil.clear()
    lookups.length = 0
    pages.length = 0
    pageMethods.length = 0
    pageAnswer = undefined
    lookupAnswer = snapshotIs('AAAAAx5eQ0Rx9Nd7mS0h3dmJx2Y9iA0H')
  })

  /** A fresh playlist's first page. */
  const page = (): string => `/v1/spotify/v1/playlists/pl${(seq += 1)}/items?offset=0&limit=100`
  const minutes = (count: number): void => {
    clock += count * 60_000
  }
  /** A client of its own, so its budget starts untouched. */
  const freshClient = (): string => `snapshot-client-${(seq += 1)}-${Math.random().toString(36)}`
  const getAs = (client: string, path: string): request.Test =>
    request(app.getHttpServer() as Parameters<typeof request>[0])
      .get(path)
      .set('Authorization', bearer(mintTestToken({ clientId: client })))
  const spent = async (client: string): Promise<number> =>
    (await app.get<BudgetLimiters>(BUDGET_LIMITERS).sustained.get(client))?.consumedPoints ?? 0

  it('keeps a page past the half-hour lookup while the snapshot holds, fetching the page once', async (): Promise<void> => {
    const path = page()
    const first = await authedRequest(app).get(path)
    minutes(31)
    const second = await authedRequest(app).get(path)

    expect([first.headers['x-cache'], second.headers['x-cache']]).toEqual(['MISS', 'HIT'])
    expect(second.body).toEqual(first.body)
    expect(pages).toHaveLength(1)
    // The lookup itself is half-hour data, so it was asked again.
    expect(lookups).toHaveLength(2)
    // The upstream URL is the page as asked: the snapshot is in the key only.
    expect(pages[0]).toMatch(/^https:\/\/api\.spotify\.com\/v1\/playlists\/pl\d+\/items\?/)
    expect(pages[0]).not.toContain('snapshot')
  })

  it('fetches the page again once the snapshot changes', async (): Promise<void> => {
    const path = page()
    const first = await authedRequest(app).get(path)
    minutes(31)
    lookupAnswer = snapshotIs('AAAAAyChangedSnapshot0000000000000')
    const second = await authedRequest(app).get(path)

    expect(second.headers['x-cache']).toBe('MISS')
    expect(second.body).not.toEqual(first.body)
    expect(pages).toHaveLength(2)
  })

  it('advertises only the snapshot lifetime to the client, aged from the lookup', async (): Promise<void> => {
    const path = page()
    const miss = await authedRequest(app).get(path)
    minutes(4)
    const hit = await authedRequest(app).get(path)

    expect(miss.headers['cache-control']).toBe('private, max-age=1800')
    expect(hit.headers['cache-control']).toBe('private, max-age=1800')
    // The lookup was fetched four minutes ago; that is how old the page's
    // warrant is, whenever the page itself was stored.
    expect(hit.headers['age']).toBe('240')
  })

  it('ages a page MISS by the cached snapshot behind it', async (): Promise<void> => {
    const playlist = `pl${(seq += 1)}`
    await authedRequest(app).get(`/v1/spotify/v1/playlists/${playlist}/items?offset=0`).expect(200)
    minutes(4)

    const next = await authedRequest(app).get(
      `/v1/spotify/v1/playlists/${playlist}/items?offset=100`,
    )

    expect(next.headers['x-cache']).toBe('MISS')
    expect(next.headers['cache-control']).toBe('private, max-age=1800')
    expect(next.headers['age']).toBe('240')
    expect(lookups).toHaveLength(1)
  })

  it('sends no Age on a plain MISS', async (): Promise<void> => {
    const res = await authedRequest(app).get(`/v1/spotify/v1/albums/al${(seq += 1)}`)

    expect(res.headers['x-cache']).toBe('MISS')
    expect(res.headers['age']).toBeUndefined()
  })

  it.each([
    ['a body that is not JSON', (): Response => new Response('<html>', { status: 200 })],
    ['a snapshot id with a separator', snapshotIs('AAAA\nvariant=x')],
    ['a snapshot id with spaces', snapshotIs('not a token')],
    ['an overlong snapshot id', snapshotIs('A'.repeat(129))],
    ['a numeric snapshot id', (): Response => new Response('{"snapshot_id":42}', { status: 200 })],
    ['an array', (): Response => new Response('[{"snapshot_id":"AAAA"}]', { status: 200 })],
  ])('falls back to the unkeyed half-hour page on %s', async (_label, answer): Promise<void> => {
    lookupAnswer = answer
    const path = page()

    const first = await authedRequest(app).get(path)
    minutes(15)
    const within = await authedRequest(app).get(path)
    minutes(16)
    const after = await authedRequest(app).get(path)

    expect(first.status).toBe(200)
    expect(first.headers['cache-control']).toBe('private, max-age=1800')
    expect([within.headers['x-cache'], after.headers['x-cache']]).toEqual(['HIT', 'MISS'])
    expect(pages).toHaveLength(2)
  })

  it('answers a private playlist with the lookup 404, never fetching the page', async (): Promise<void> => {
    lookupAnswer = (): Response =>
      new Response('{"error":{"status":404,"message":"Not found."}}', {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    const path = page()

    const first = await authedRequest(app).get(path)
    const second = await authedRequest(app).get(path)

    expect([first.status, second.status]).toEqual([404, 404])
    expect(second.headers['x-cache']).toBe('HIT')
    expect(first.headers['cache-control']).toBe('private, max-age=3600')
    expect(pages).toEqual([])
    expect(lookups).toHaveLength(1)
  })

  it('charges a cold page once, a page behind a cached snapshot nothing, and a 404 lookup once', async (): Promise<void> => {
    const cold = freshClient()
    const path = page()
    await getAs(cold, path).expect(200)
    expect(await spent(cold)).toBe(2)

    const warm = freshClient()
    await getAs(warm, path).expect(200)
    expect(await spent(warm)).toBe(0)

    // A page behind an expired lookup costs the lookup, not the page too.
    minutes(31)
    const later = freshClient()
    await getAs(later, path).expect(200)
    expect(await spent(later)).toBe(2)

    lookupAnswer = (): Response => new Response('{}', { status: 404 })
    const prober = freshClient()
    await getAs(prober, page()).expect(404)
    expect(await spent(prober)).toBe(2)
  })

  it.each([
    ['a 500', (): Response => new Response('{}', { status: 500 })],
    [
      'a 429 that starts a cool-down',
      (): Response => new Response('{}', { status: 429, headers: { 'retry-after': '120' } }),
    ],
  ])(
    'answers a cached page STALE behind a stale snapshot when the lookup gets %s',
    async (_label, failure): Promise<void> => {
      const path = page()
      await authedRequest(app).get(path).expect(200)
      minutes(31)
      lookupAnswer = failure

      const res = await authedRequest(app).get(path)

      expect(res.status).toBe(200)
      expect(res.headers['x-cache']).toBe('STALE')
      // Stale to the client as well: older than the lifetime it is given.
      expect(res.headers['cache-control']).toBe('private, max-age=1800')
      expect(res.headers['age']).toBe('1860')
      expect(pages).toHaveLength(1)
    },
  )

  it('answers a private playlist from its 404 for the hour, then the failing lookup itself', async (): Promise<void> => {
    await redis.flushall()
    lookupAnswer = (): Response => new Response('{}', { status: 404 })
    const path = page()
    await authedRequest(app).get(path).expect(404)
    lookupAnswer = (): Response => new Response('{}', { status: 503 })

    minutes(30)
    const within = await authedRequest(app).get(path)
    expect(within.status).toBe(404)
    expect(within.headers['x-cache']).toBe('HIT')
    expect(lookups).toHaveLength(1)

    // A negative entry has no stale window: Redis drops it at its hour.
    const keys = await redis.keys('mapx:*')
    const ttls = await Promise.all(keys.map((key) => redis.ttl(key)))
    expect(Math.max(...ttls)).toBeLessThanOrEqual(3600)
    await redis.flushall()
    minutes(31)

    const after = await authedRequest(app).get(path)
    expect(after.status).toBe(503)
    expect(after.headers['x-cache']).toBe('MISS')
    expect(after.headers['cache-control']).toBe('no-store')
    expect(pages).toEqual([])
  })

  it.each([
    ['a 500', 500],
    ['a 503', 503],
    ['a 429', 429],
  ] as const)(
    'answers a lookup that fails with %s itself, without a second upstream call',
    async (_label, status): Promise<void> => {
      lookupAnswer = (): Response => new Response('{}', { status })

      const res = await authedRequest(app).get(page())

      expect(res.status).toBe(status)
      expect(res.headers['cache-control']).toBe('no-store')
      expect(pages).toEqual([])
    },
  )

  it('answers a lookup the proxy cannot complete with the proxy-owned 502', async (): Promise<void> => {
    lookupAnswer = (): Response => {
      throw new TypeError('fetch failed')
    }

    const res = await authedRequest(app).get(page())

    expect(res.status).toBe(502)
    expect(pages).toEqual([])
  })

  it('keeps a stored negative page on its own lifetime', async (): Promise<void> => {
    pageAnswer = (): Response =>
      new Response('{"error":{"status":404}}', {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })

    const res = await authedRequest(app).get(page())

    expect(res.status).toBe(404)
    // The page row's negative TTL, not the snapshot's half hour.
    expect(res.headers['cache-control']).toBe('private, max-age=3600')
  })

  it('runs one lookup and one page fetch for concurrent requests to one page', async (): Promise<void> => {
    const path = page()

    const results = await Promise.all([1, 2, 3].map(() => authedRequest(app).get(path)))

    expect(results.map((res) => res.status)).toEqual([200, 200, 200])
    expect(new Set(results.map((res) => res.text)).size).toBe(1)
    expect(lookups).toHaveLength(1)
    expect(pages).toHaveLength(1)
  })

  it('answers HEAD from the keyed page a GET stored, and a private playlist HEAD with 404', async (): Promise<void> => {
    const path = page()
    await authedRequest(app).get(path).expect(200)
    const head = await authedRequest(app).head(path)

    expect(head.status).toBe(200)
    expect(head.headers['x-cache']).toBe('HIT')
    expect(pages).toHaveLength(1)

    lookupAnswer = (): Response => new Response('{}', { status: 404 })
    const missing = await authedRequest(app).head(page())
    expect(missing.status).toBe(404)
    expect(pageMethods).toEqual(['GET'])
  })

  it('refuses an exhausted caller at the lookup, before any upstream call', async (): Promise<void> => {
    const client = freshClient()
    const limiters = app.get<BudgetLimiters>(BUDGET_LIMITERS)
    await limiters.burst.block(client, 600)
    await limiters.sustained.block(client, 600)

    const res = await getAs(client, page())

    expect(res.status).toBe(429)
    expect(lookups).toEqual([])
    expect(pages).toEqual([])
  })

  it('leaves a non-page playlist path alone: no lookup', async (): Promise<void> => {
    await authedRequest(app).get(`/v1/spotify/v1/playlists/pl${(seq += 1)}`)

    expect(lookups).toEqual([])
  })
})

describe('Apple Music playlist pages keyed by lastModifiedDate', (): void => {
  let app: INestApplication
  let proxy: ProxyService
  let clock = Date.now()
  let seq = 0
  /** What the playlist answers: a lastModifiedDate, or a whole scripted response. */
  let lookupAnswer: () => Response
  /** Bumped per page fetch, so a refetched page is told apart from a cached one. */
  let pageVersion = 0
  const lookups: string[] = []
  const pages: string[] = []

  /**
   * The playlist as Apple answers it.
   * @param date - Its lastModifiedDate; undefined leaves it out.
   * @param tracks - How many tracks it carries, as Apple sends the first 100.
   * @returns The scripted answer.
   */
  const modifiedAt = (date: string | undefined, tracks = 0): (() => Response) => {
    const attributes = date === undefined ? { name: 'x' } : { name: 'x', lastModifiedDate: date }
    const songs = Array.from({ length: tracks }, (_, i) => ({
      id: String(i),
      type: 'songs',
      attributes: { name: 'x'.repeat(1000) },
    }))
    const playlist = { data: [{ attributes, relationships: { tracks: { data: songs } } }] }
    return (): Response =>
      new Response(JSON.stringify(playlist), {
        status: 200,
        headers: { 'content-type': 'application/json;charset=utf-8' },
      })
  }

  const fetch: FetchFn = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!new URL(url).pathname.endsWith('/tracks')) {
      lookups.push(url)
      // Lets concurrent requests meet in one flight.
      await new Promise((resolve): void => void setImmediate(resolve))
      return lookupAnswer()
    }
    pages.push(url)
    pageVersion += 1
    return new Response(JSON.stringify({ page: pageVersion }), {
      status: 200,
      headers: { 'content-type': 'application/json;charset=utf-8' },
    })
  }

  beforeAll(async (): Promise<void> => {
    ;({ app } = await createTestApp({ upstreamFetch: fetch }))
    proxy = app.get(ProxyService)
    proxy.now = (): number => clock
  })

  afterAll(async (): Promise<void> => {
    proxy.now = (): number => Date.now()
    if (app) await app.close()
  })

  beforeEach((): void => {
    clock = Date.now()
    // A cool-down is per provider and outlives a test; start each one without.
    ;(proxy as unknown as { coolUntil: Map<string, number> }).coolUntil.clear()
    lookups.length = 0
    pages.length = 0
    lookupAnswer = modifiedAt('2026-12-11T05:00:44Z')
  })

  /** A fresh catalog playlist id. */
  const playlistId = (): string => `pl.${(seq += 1)}`
  /** The playlist as Music Assistant requests it for its change check. */
  const head = (id: string): string => `/v1/applemusic/v1/catalog/us/playlists/${id}?l=en-US`
  /** A page of the playlist as Music Assistant requests it. */
  const pageOf = (id: string, offset = 0): string =>
    `/v1/applemusic/v1/catalog/us/playlists/${id}/tracks?include=artists,catalog&limit=100&offset=${offset}&l=en-US`
  const page = (): string => pageOf(playlistId())
  const minutes = (count: number): void => {
    clock += count * 60_000
  }
  /** A client of its own, so its budget starts untouched. */
  const freshClient = (): string => `apple-client-${(seq += 1)}-${Math.random().toString(36)}`
  const getAs = (client: string, path: string): request.Test =>
    request(app.getHttpServer() as Parameters<typeof request>[0])
      .get(path)
      .set('Authorization', bearer(mintTestToken({ clientId: client })))
  const spent = async (client: string): Promise<number> =>
    (await app.get<BudgetLimiters>(BUDGET_LIMITERS).sustained.get(client))?.consumedPoints ?? 0

  it('keeps a page past the hourly lookup while lastModifiedDate holds, fetching the page once', async (): Promise<void> => {
    const path = page()
    const first = await authedRequest(app).get(path)
    minutes(61)
    const second = await authedRequest(app).get(path)

    expect([first.headers['x-cache'], second.headers['x-cache']]).toEqual(['MISS', 'HIT'])
    expect(second.body).toEqual(first.body)
    expect(pages).toHaveLength(1)
    expect(lookups).toHaveLength(2)
    expect(first.headers['cache-control']).toBe('private, max-age=3600')
    // The upstream URL is the page as asked: the date is in the key only.
    expect(new URL(pages[0]).searchParams.toString()).toBe(
      'include=artists%2Ccatalog&l=en-US&limit=100&offset=0',
    )
  })

  it('fetches the page again once lastModifiedDate moves', async (): Promise<void> => {
    const path = page()
    const first = await authedRequest(app).get(path)
    minutes(61)
    lookupAnswer = modifiedAt('2026-12-12T05:00:12Z')
    const second = await authedRequest(app).get(path)

    expect(second.headers['x-cache']).toBe('MISS')
    expect(second.body).not.toEqual(first.body)
    expect(pages).toHaveLength(2)
  })

  it('never answers a page fetched before the date Music Assistant was just given', async (): Promise<void> => {
    const id = playlistId()
    await authedRequest(app).get(head(id)).set('Accept', '*/*').expect(200)
    minutes(30)
    const before = await authedRequest(app).get(pageOf(id)).expect(200)
    // The playlist changes; the next check of Music Assistant sees the new
    // date while the page from before is still within its own hour.
    minutes(31)
    lookupAnswer = modifiedAt('2026-12-12T05:00:12Z')
    const check = await authedRequest(app).get(head(id)).set('Accept', '*/*')
    const after = await authedRequest(app).get(pageOf(id))

    expect(check.text).toContain('2026-12-12T05:00:12Z')
    expect(after.headers['x-cache']).toBe('MISS')
    expect(after.body).not.toEqual(before.body)
    expect(pages).toHaveLength(2)
  })

  it("shares one entry with Music Assistant's own request for the playlist", async (): Promise<void> => {
    const id = playlistId()
    await authedRequest(app).get(head(id)).set('Accept', '*/*').expect(200)
    await authedRequest(app).get(pageOf(id)).expect(200)
    await authedRequest(app).get(pageOf(id, 100)).expect(200)

    const other = playlistId()
    await authedRequest(app).get(pageOf(other)).expect(200)
    const check = await authedRequest(app).get(head(other)).set('Accept', '*/*')

    expect(check.headers['x-cache']).toBe('HIT')
    expect(lookups).toEqual([
      `https://api.music.apple.com/v1/catalog/us/playlists/${id}?l=en-US`,
      `https://api.music.apple.com/v1/catalog/us/playlists/${other}?l=en-US`,
    ])
  })

  it('shares that entry whatever Music Assistant negotiates', async (): Promise<void> => {
    const negotiated = { Accept: 'application/json', 'Accept-Language': 'en-US' }
    const id = playlistId()
    await authedRequest(app).get(head(id)).set(negotiated).expect(200)
    await authedRequest(app).get(pageOf(id)).set(negotiated).expect(200)

    expect(lookups).toHaveLength(1)
    expect(pages).toHaveLength(1)
  })

  it('reads the date from a playlist that carries a full first page of tracks', async (): Promise<void> => {
    lookupAnswer = modifiedAt('2026-12-11T05:00:44Z', 100)
    const path = page()
    await authedRequest(app).get(path).expect(200)
    minutes(61)
    const second = await authedRequest(app).get(path)

    expect(second.headers['x-cache']).toBe('HIT')
    expect(pages).toHaveLength(1)
  })

  it('falls back to the unkeyed hour page for a playlist without lastModifiedDate', async (): Promise<void> => {
    lookupAnswer = modifiedAt(undefined)
    const path = page()

    await authedRequest(app).get(path).expect(200)
    minutes(59)
    const within = await authedRequest(app).get(path)
    minutes(2)
    const after = await authedRequest(app).get(path)

    expect([within.headers['x-cache'], after.headers['x-cache']]).toEqual(['HIT', 'MISS'])
    expect(pages).toHaveLength(2)
  })

  it('answers a missing playlist with the lookup 404, never fetching the page', async (): Promise<void> => {
    lookupAnswer = (): Response => new Response('{"errors":[{"status":"404"}]}', { status: 404 })
    const path = page()

    const first = await authedRequest(app).get(path)
    const second = await authedRequest(app).get(path)

    expect([first.status, second.status]).toEqual([404, 404])
    expect(second.headers['x-cache']).toBe('HIT')
    expect(pages).toEqual([])
    expect(lookups).toHaveLength(1)
  })

  it("answers Apple's capacity 429 itself, and a cached page STALE behind it", async (): Promise<void> => {
    const path = page()
    await authedRequest(app).get(path).expect(200)
    minutes(61)
    lookupAnswer = (): Response => new Response('API capacity exceeded', { status: 429 })

    const cached = await authedRequest(app).get(path)
    const uncached = await authedRequest(app).get(page())

    expect(cached.status).toBe(200)
    expect(cached.headers['x-cache']).toBe('STALE')
    expect(uncached.status).toBe(429)
    expect(pages).toHaveLength(1)
  })

  it('charges a cold page once and a page behind a cached date nothing', async (): Promise<void> => {
    const path = page()
    const cold = freshClient()
    await getAs(cold, path).expect(200)
    expect(await spent(cold)).toBe(2)

    const warm = freshClient()
    await getAs(warm, path).expect(200)
    expect(await spent(warm)).toBe(0)

    // A page behind an expired lookup costs the lookup, not the page too.
    minutes(61)
    const later = freshClient()
    await getAs(later, path).expect(200)
    expect(await spent(later)).toBe(2)
  })
})

describe('Tidal playlists, on by default', (): void => {
  let app: INestApplication
  const upstream = new Upstream()

  beforeAll(async (): Promise<void> => {
    ;({ app } = await createTestApp({ upstreamFetch: upstream.fetch }))
  })

  afterAll(async (): Promise<void> => {
    if (app) await app.close()
  })

  it('serves a playlist on its own row, with the tidal app token', async (): Promise<void> => {
    const res = await authedRequest(app).get('/v1/tidal/v2/playlists/0b6c2a3f?countryCode=US')

    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('private, max-age=3600')
    expect(upstream.calls).toEqual([
      {
        url: 'https://openapi.tidal.com/v2/playlists/0b6c2a3f?countryCode=US',
        authorization: `Bearer ${app.get(MinterRegistry).current('tidal')}`,
      },
    ])
  })

  it('serves the collection form on the playlist row, but not a neighbouring path', async (): Promise<void> => {
    upstream.calls.length = 0
    const res = await authedRequest(app).get(
      '/v1/tidal/v2/playlists?countryCode=US&filter[id]=0b6c2a3f',
    )
    const neighbour = await authedRequest(app).get('/v1/tidal/v2/playlistsX?countryCode=US')

    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('private, max-age=3600')
    expect(neighbour.status).toBe(404)
    expect(upstream.calls.map((call) => new URL(call.url).pathname)).toEqual(['/v2/playlists'])
  })
})

describe('Tidal playlists with TIDAL_PLAYLISTS_ENABLED=false', (): void => {
  let app: INestApplication
  const upstream = new Upstream()

  beforeAll(async (): Promise<void> => {
    ;({ app } = await createTestApp({
      upstreamFetch: upstream.fetch,
      overrides: (builder) =>
        builder.overrideProvider(ProviderConfigService).useFactory({
          factory: (config: ConfigService, secrets: CredentialRegistryService) =>
            new ProviderConfigService(
              {
                get: <T>(name: string): T | undefined =>
                  name === 'TIDAL_PLAYLISTS_ENABLED' ? ('false' as T) : config.get<T>(name),
              } as ConfigService,
              secrets,
            ),
          inject: [ConfigService, CredentialRegistryService],
        }),
    }))
  })

  afterAll(async (): Promise<void> => {
    if (app) await app.close()
  })

  it('refuses a playlist exactly like an unknown provider, before any fetch', async (): Promise<void> => {
    const refused = await authedRequest(app).get('/v1/tidal/v2/playlists/0b6c2a3f?countryCode=US')
    const collection = await authedRequest(app).get(
      '/v1/tidal/v2/playlists?countryCode=US&filter[id]=0b6c2a3f',
    )
    const unknown = await authedRequest(app).get('/v1/evilhost/whatever')

    for (const res of [refused, collection]) {
      expect(res.status).toBe(404)
      expect(res.text).toBe(unknown.text)
      for (const header of ['content-type', 'cache-control', 'content-length']) {
        expect(res.headers[header]).toBe(unknown.headers[header])
      }
    }
    expect(upstream.calls).toEqual([])
  })

  it('still serves the tidal catalog', async (): Promise<void> => {
    const res = await authedRequest(app).get('/v1/tidal/v2/albums/251380836?countryCode=US')

    expect(res.status).toBe(200)
  })
})
