import { BudgetService } from '../budget/budget.service.js'
import { localeChecks } from '../../test/fixtures/spotify-batching/contract.js'
import { MetricsService } from '../metrics/metrics.service.js'
import { CoolDownService } from '../proxy/cool-down.service.js'
import { SpotifyBatch } from '../proxy/spotify-batch.js'
import { replay } from '../../test/fixtures/spotify-batching/replay.js'
import { ConfigService } from '@nestjs/config'
import { createTestApp, fakeTokenEndpoint, type TestApp } from '../../test/app-factory.js'
import { authedRequest, TEST_CLIENT_ID } from '../../test/auth-helper.js'
import { BudgetExhaustedException } from '../budget/budget-exhausted.exception.js'
import { CacheWriter } from '../redis/cache-writer.js'
import { RedisCacheService, type WriteOutcome } from '../redis/redis-cache.service.js'
import { BUDGET_LIMITERS, type BudgetLimiters } from '../budget/budget-limiters.js'
import { validate } from '../config/config-validation.js'
import { FORCED_REFRESH_MIN_INTERVAL_MS } from '../minting/client-credentials.minter.js'
import { MINTER_CLOCK, MinterRegistry } from '../minting/minter.registry.js'
import type { ProxyResult } from '../proxy/proxy.models.js'
import { ProxyService } from '../proxy/proxy.service.js'

const kinds = 'artists,albums,tracks'
const id = (index: number): string => index.toString(36).padStart(22, '0')
const [a, b, c] = [1, 2, 3].map(id)
const item = (key: string): { id: string; name: string } => ({
  id: key,
  name: 'A "quoted" name, with [brackets] and 🐈',
})

/** Synthetic catalog responses. No Spotify credentials or external network access. */
class Catalog {
  readonly languages: (string | null)[] = []
  readonly calls: URL[] = []
  readonly tokens: string[] = []
  clock = Date.now()
  respond: (keys: string[], kind: string, bulk: boolean) => Response = (
    keys,
    kind,
    bulk,
  ): Response => Response.json(bulk ? { [kind]: keys.map(item) } : item(keys[0]))

  async start(
    batch = true,
    populate = false,
    windowMs = 20,
    sharedWith?: TestApp,
    maxIds = 512,
  ): Promise<TestApp> {
    const config = new ConfigService({
      ...validate({
        ...process.env,
        SPOTIFY_BATCH_KINDS: batch ? kinds : '',
        SPOTIFY_MULTI_GET: batch ? 'true' : 'false',
        ASYNC_CACHE_KINDS: populate ? kinds : '',
        SPOTIFY_BATCH_MAX_IDS: String(maxIds),
        SPOTIFY_BATCH_WINDOW_MS: String(windowMs),
      }),
    })
    return createTestApp({
      sharedWith,
      tokenFetch: fakeTokenEndpoint({ tokens: this.tokens }),
      overrides: (builder) =>
        builder
          .overrideProvider(ConfigService)
          .useValue(config)
          .overrideProvider(MINTER_CLOCK)
          .useValue({
            now: (): number => this.clock,
            setTimer: (): number => 0,
            clearTimer: (): void => {},
          }),
      upstreamFetch: async (input, init): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : input)
        this.languages.push(new Headers(init?.headers).get('accept-language'))
        this.calls.push(url)
        const [, , kind, key] = url.pathname.split('/')
        const ids = url.searchParams.get('ids')
        return this.respond(ids?.split(',') ?? [key], kind, ids !== null)
      },
    })
  }
}

/** Issue leaders in one turn without relying on the scheduling of TCP connections. */
function lookup(
  worker: TestApp,
  path: string,
  clientId: string,
  language?: string,
): Promise<ProxyResult> {
  const [resource, query = ''] = path.split('?')
  return worker.app.get(ProxyService).handle({
    provider: 'spotify',
    method: 'GET',
    path: 'v1/' + resource,
    query,
    headers: { 'accept-language': language },
    client: { clientId, createdAt: 1 },
  })
}

async function spent(worker: TestApp, clientId: string): Promise<number> {
  const budget = worker.app.get<BudgetLimiters>(BUDGET_LIMITERS)
  return (await budget.sustained.get(clientId))?.consumedPoints ?? 0
}

describe('Spotify catalog on a worker', (): void => {
  it('keeps overflow IDs on the ordinary path without poisoning valid leaders', async () => {
    const catalog = new Catalog()
    const overflow = 'z'.repeat(22)
    catalog.respond = (keys, kind): Response =>
      keys.includes(overflow)
        ? new Response('{}', { status: 400 })
        : Response.json({ [kind]: keys.map(item) })
    const worker = await catalog.start()
    try {
      const results = await Promise.all([
        lookup(worker, 'artists/' + a, 'valid'),
        lookup(worker, 'artists/' + overflow, 'invalid'),
        lookup(worker, 'artists?ids=' + a + ',' + overflow, 'mixed'),
      ])
      expect(results.map((result) => result.status)).toEqual([200, 400, 400])
      expect(
        catalog.calls.map((url) => url.searchParams.get('ids') ?? url.pathname).sort(),
      ).toEqual([a, '/v1/artists/' + overflow, a + ',' + overflow].sort())
    } finally {
      await worker.app.close()
    }
  })
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'combines repeated IDs before batching (batch=%s, async=%s)',
    async (batch, populate): Promise<void> => {
      const catalog = new Catalog()
      const worker = await catalog.start(batch, populate)
      try {
        const responses = await Promise.all(
          [a, a, b].map((key, i) => lookup(worker, 'artists/' + key, 'caller' + i)),
        )
        expect(responses.map((result) => result.body.toString())).toEqual(
          [a, a, b].map((key) => JSON.stringify(item(key))),
        )
        expect(catalog.calls).toHaveLength(batch ? 1 : 2)
        expect(
          responses.every((result) => result.maxAgeSec === (populate ? undefined : 14 * 86400)),
        ).toBe(true)
        const costs = await Promise.all([0, 1, 2].map((i) => spent(worker, 'caller' + i)))
        expect(costs.sort()).toEqual([0, 2, 2])
        const again = await lookup(worker, 'artists/' + a, 'late')
        expect(again.body.equals(responses[0].body)).toBe(true)
        expect(await spent(worker, 'late')).toBe(0)
        expect(catalog.calls).toHaveLength(batch ? 1 : 2)
      } finally {
        await worker.app.close()
      }
    },
  )

  it('publishes the whole result before ACK and serves late readers without cache I/O', async (): Promise<void> => {
    const catalog = new Catalog()
    const worker = await catalog.start(true, true)
    const cache = worker.app.get(RedisCacheService)
    const write = cache.setMany.bind(cache)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const sizes: number[] = []
    cache.setMany = async (writes): Promise<WriteOutcome[]> => {
      sizes.push(writes.length)
      await gate
      return write(writes)
    }
    try {
      const [leader, joined] = await Promise.all([
        lookup(worker, 'artists?ids=' + [a, b].join(','), 'leader'),
        lookup(worker, 'artists/' + a, 'joined'),
      ])
      expect(leader.maxAgeSec).toBeUndefined()
      expect(joined.maxAgeSec).toBeUndefined()
      const get = cache.get.bind(cache)
      cache.get = async (): Promise<never> => {
        throw new Error('pending read reached Valkey')
      }
      const api = authedRequest(worker.app)
      await api
        .get('/v1/spotify/v1/artists/' + a)
        .expect(200)
        .expect('X-Cache', 'MISS')
        .expect('Cache-Control', 'no-store')
        .expect(item(a))
      cache.get = get
      expect(catalog.calls).toHaveLength(1)
      expect(await spent(worker, TEST_CLIENT_ID)).toBe(0)
      expect(sizes).toEqual([2])
      release()
      await worker.app.get(CacheWriter).sealAndDrain()
      await api
        .get('/v1/spotify/v1/artists/' + a)
        .expect(200)
        .expect('X-Cache', 'HIT')
        .expect(item(a))
    } finally {
      release()
      await worker.app.close()
    }
  })

  it('drains a delayed write during shutdown without replacing another worker’s newer answer', async (): Promise<void> => {
    const first = new Catalog()
    const second = new Catalog()
    const worker = await first.start(true, true)
    const sibling = await second.start(true, false, 5, worker)
    const cache = worker.app.get(RedisCacheService)
    const write = cache.setMany.bind(cache)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let outcome: WriteOutcome[] = []
    cache.setMany = async (writes): Promise<WriteOutcome[]> => {
      await gate
      outcome = await write(writes)
      return outcome
    }
    const path = 'artists/' + a
    const latest = { ...item(a), name: 'newer' }
    let closing: Promise<void> | undefined
    second.respond = (): Response => Response.json({ artists: [latest] })
    try {
      await lookup(worker, path, 'leader')
      expect((await lookup(sibling, path, 'second')).body.toString()).toBe(JSON.stringify(latest))
      expect(outcome).toEqual([])
      closing = worker.app.close()
      release()
      await closing
      expect(outcome).toEqual(['conflict'])
      const result = await lookup(sibling, path, 'late')
      expect(result.cache).toBe('HIT')
      expect(result.body.toString()).toBe(JSON.stringify(latest))
      expect(second.calls).toHaveLength(1)
    } finally {
      release()
      await (closing ?? worker.app.close())
      await sibling.app.close()
    }
  })

  it.each([
    [1, 0],
    [2, 1],
  ])('falls back whole at capacity %i with %i reserved', async (limit, used) => {
    const catalog = new Catalog()
    const worker = await catalog.start(true, false, 5, undefined, limit)
    const scheduler = worker.app.get(SpotifyBatch)
    try {
      if (used) expect(scheduler.reserve(used)).toBe(true)
      const path = 'artists?ids=' + [a, b].join(',')
      const answer = await lookup(worker, path, 'cold')
      expect(answer.status).toBe(200)
      expect(catalog.calls).toHaveLength(1)
      expect(catalog.calls[0].searchParams.get('ids')).toBe([a, b].join(','))
      expect(await spent(worker, 'cold')).toBe(2)
      expect((await lookup(worker, path, 'again')).cache).toBe('HIT')
      expect(await worker.redis.keys('mapx:*')).toHaveLength(1)
    } finally {
      if (used) scheduler.release()
      await worker.app.close()
    }
  })

  it('keeps legacy multi-get whole and independent of the item cache by default', async (): Promise<void> => {
    const catalog = new Catalog()
    const worker = await catalog.start(false)
    try {
      const api = authedRequest(worker.app)
      const url = '/v1/spotify/v1/artists?ids=' + [a, b].join(',')
      await api.get(url).expect(200).expect('X-Cache', 'MISS')
      await api.get(url).expect(200).expect('X-Cache', 'HIT')
      await api
        .get('/v1/spotify/v1/artists/' + b)
        .expect(200)
        .expect('X-Cache', 'MISS')
      expect(catalog.calls).toHaveLength(2)
    } finally {
      await worker.app.close()
    }
  })
})

describe('Spotify multi-get', (): void => {
  let catalog: Catalog
  let worker: TestApp
  beforeEach(async (): Promise<void> => {
    catalog = new Catalog()
    worker = await catalog.start()
  })
  afterEach(async (): Promise<void> => {
    await worker.app.close()
  })

  it.each(localeChecks)(
    'preserves $kind item bytes and headers for $language',
    async ({ kind, language, market, contentType, contentLanguage }) => {
      const suffix = market ? '&market=' + market : ''
      const bulk = await lookup(worker, kind + '?ids=' + a + suffix, 'bulk', language)
      const single = await lookup(
        worker,
        kind + '/' + a + suffix.replace('&', '?'),
        'single',
        language,
      )
      expect(catalog.languages).toEqual([language.split('-')[0]])
      expect(catalog.calls[0].searchParams.get('market') ?? '').toBe(market)
      expect(single.body.toString()).toEqual(JSON.stringify(item(a)))
      expect(bulk.body.toString()).toContain(single.body.toString())
      for (const answer of [bulk, single]) {
        expect(answer.headers['content-type']).toBe(contentType)
        expect(answer.headers['content-language'] ?? null).toBe(contentLanguage)
      }
    },
  )

  it('shares overlapping multi-get and single flights, preserves duplicates, and charges once per leading caller', async (): Promise<void> => {
    const paths = [
      'artists?ids=' + [b, a, b].join(','),
      'artists?ids=' + [a, c].join(','),
      'artists/' + a,
    ]
    const results = await Promise.all(paths.map((path, i) => lookup(worker, path, 'user' + i)))
    expect(results.map((result) => JSON.parse(result.body.toString()) as unknown)).toEqual([
      { artists: [b, a, b].map(item) },
      { artists: [a, c].map(item) },
      item(a),
    ])
    expect(catalog.calls).toHaveLength(1)
    expect(catalog.calls[0].searchParams.get('ids')?.split(',').sort()).toEqual([a, b, c])
    expect(await Promise.all([0, 1, 2].map((i) => spent(worker, 'user' + i)))).toEqual([2, 2, 0])
    const cached = await lookup(worker, 'artists?ids=' + [c, b, a].join(','), 'cached')
    expect(cached.cache).toBe('HIT')
    expect(await spent(worker, 'cached')).toBe(0)
    expect(catalog.calls).toHaveLength(1)
  })

  it('lets a funded joiner take over after a bulk leader exhausts its budget', async (): Promise<void> => {
    const limits = worker.app.get<BudgetLimiters>(BUDGET_LIMITERS)
    await limits.burst.block('exhausted', 600)
    await limits.sustained.block('exhausted', 600)
    const path = 'artists?ids=' + [a, b].join(',')
    const [leader, joiner] = await Promise.allSettled([
      lookup(worker, path, 'exhausted'),
      lookup(worker, path, 'funded'),
    ])
    expect(leader).toMatchObject({
      status: 'rejected',
      reason: expect.any(BudgetExhaustedException),
    })
    expect(joiner).toMatchObject({ status: 'fulfilled', value: { status: 200 } })
    expect(worker.app.get(ProxyService)['catalogBytes']).toBe(0)
    expect(await spent(worker, 'funded')).toBe(2)
    expect(catalog.calls).toHaveLength(1)
  })

  it('checks the collection budget only in the shared charge', async () => {
    const budget = worker.app.get(BudgetService)
    let checks = 0
    const check = budget.assertNotRefused.bind(budget)
    budget.assertNotRefused = (...args): void => {
      checks++
      check(...args)
    }
    expect((await lookup(worker, 'artists?ids=' + [a, b, c].join(','), 'buyer')).status).toBe(200)
    expect(checks).toBe(1)
    expect(await spent(worker, 'buyer')).toBe(2)
  })

  it('charges one cold 50-ID collection once and only fetches missing IDs on the next request', async (): Promise<void> => {
    const keys = Array.from({ length: 50 }, (_, i) => id(i + 1))
    const api = authedRequest(worker.app)
    const path = '/v1/spotify/v1/artists?ids='
    await api
      .get(path + keys.join(','))
      .expect(200)
      .expect('X-Cache', 'MISS')
      .expect({ artists: keys.map(item) })
    expect(await spent(worker, TEST_CLIENT_ID)).toBe(2)
    const next = [a, id(51), a]
    await api
      .get(path + next.join(','))
      .expect(200)
      .expect('X-Cache', 'MISS')
      .expect({ artists: next.map(item) })
    expect(catalog.calls).toHaveLength(2)
    expect(catalog.calls[1].href).not.toContain(a)
    await api
      .get(path + next.join(','))
      .expect(200)
      .expect('X-Cache', 'HIT')
    expect(catalog.calls).toHaveLength(2)
  })

  it('retains the requested track identity when the provider relinks a market-specific result', async (): Promise<void> => {
    const replacement = { ...item(c), linked_from: { id: a } }
    catalog.respond = (): Response => Response.json({ tracks: [replacement, item(b)] })
    const answer = await lookup(worker, 'tracks?ids=' + [a, b].join(',') + '&market=GB', 'caller')
    expect(JSON.parse(answer.body.toString())).toEqual({ tracks: [replacement, item(b)] })
    const repeat = await lookup(worker, 'tracks/' + a + '?market=GB', 'repeat')
    expect(repeat.cache).toBe('HIT')
    expect(JSON.parse(repeat.body.toString())).toEqual(replacement)
    expect(catalog.calls).toHaveLength(1)
  })

  it('keeps null slots without amplifying requests or caching a missing item', async (): Promise<void> => {
    catalog.respond = (keys, kind): Response =>
      Response.json({ [kind]: keys.map((key) => (key === b ? null : item(key))) })
    const answer = await lookup(worker, 'albums?ids=' + [a, b, a].join(','), 'caller')
    expect(JSON.parse(answer.body.toString())).toEqual({ albums: [item(a), null, item(a)] })
    expect(answer.maxAgeSec).toBeUndefined()
    expect(catalog.calls).toHaveLength(1)
    const repeat = await lookup(worker, 'albums/' + b, 'repeat')
    expect([repeat.status, repeat.cache, repeat.maxAgeSec]).toEqual([404, 'MISS', undefined])
    expect(catalog.calls).toHaveLength(2)
    expect(catalog.calls[1].searchParams.get('ids')).toBe(b)
  })

  it('serves a mixed stale and fresh answer without extending the client freshness lifetime', async (): Promise<void> => {
    const path = 'artists?ids=' + [a, b].join(',')
    await lookup(worker, path, 'caller')
    const keys = await worker.redis.keys('mapx:*')
    expect(keys).toHaveLength(2)
    await worker.redis.hset(keys[0], 'freshUntil', String(Math.floor(Date.now() / 1000) - 1))
    catalog.respond = (): Response => new Response(null, { status: 503 })
    const answer = await lookup(worker, path, 'repeat')
    expect(answer.cache).toBe('STALE')
    expect(answer.maxAgeSec).toBeUndefined()
    expect(JSON.parse(answer.body.toString())).toEqual({ artists: [item(a), item(b)] })
    expect(catalog.calls).toHaveLength(2)
  })

  it('separates markets, languages and resource kinds', async (): Promise<void> => {
    await Promise.all([
      lookup(worker, 'tracks/' + a + '?market=US', 'a', 'en'),
      lookup(worker, 'tracks/' + b + '?market=GB', 'b', 'en'),
      lookup(worker, 'tracks/' + c + '?market=GB', 'c', 'fr'),
      lookup(worker, 'albums/' + a + '?market=US', 'd', 'en'),
    ])
    expect(catalog.calls).toHaveLength(4)
  })

  it('refreshes a rejected app token once per batch without exposing its value', async (): Promise<void> => {
    catalog.clock += FORCED_REFRESH_MIN_INTERVAL_MS + 100
    const initial = catalog.tokens.length
    const old = worker.app.get(MinterRegistry).current('spotify')
    expect(old).toBeDefined()
    catalog.respond = (keys): Response =>
      catalog.calls.length === 1
        ? new Response('refused', { status: 401 })
        : Response.json({ artists: keys.map((key) => ({ ...item(key), name: old })) })
    const result = await lookup(worker, 'artists?ids=' + [a, b].join(','), 'u')
    expect(result.status).toBe(200)
    expect(result.body.toString()).not.toContain(old)
    expect(catalog.tokens).toHaveLength(initial + 1)
    expect(catalog.calls).toHaveLength(2)
    const cached = await lookup(worker, 'artists/' + a, 'other')
    expect(cached.cache).toBe('HIT')
    expect(cached.body.toString()).not.toContain(old)
  })

  it.each([404, 410])('drops large %i bodies before assembling null slots', async (status) => {
    await lookup(worker, 'artists/' + a, 'seed')
    const [key] = await worker.redis.keys('mapx:*')
    await worker.redis.hset(key, 'status', String(status), 'body', Buffer.alloc(10 * 1024 * 1024))
    const answer = await lookup(worker, 'artists?ids=' + [a, b].join(','), 'caller')
    expect(answer.status).toBe(200)
    expect(JSON.parse(answer.body.toString())).toEqual({ artists: [null, item(b)] })
  })

  it('bounds stale fallbacks before dispatch and releases reservations after failure', async () => {
    await lookup(worker, 'artists?ids=' + [a, b].join(','), 'seed')
    const keys = await worker.redis.keys('mapx:*')
    expect(keys).toHaveLength(2)
    for (const key of keys)
      await worker.redis.hset(key, 'freshUntil', '1', 'body', Buffer.alloc(6 * 1024 * 1024))
    const answer = await lookup(worker, 'artists?ids=' + [a, b].join(','), 'caller')
    expect(answer.status).toBe(502)
    expect(catalog.calls[1].searchParams.get('ids')?.split(',')).toHaveLength(1)
    expect(worker.app.get(SpotifyBatch)['admitted']).toBe(0)
    expect(worker.app.get(ProxyService)['catalogBytes']).toBe(0)
  })

  it('holds completed hit slots until the slow sibling finishes', async () => {
    await lookup(worker, 'artists/' + a, 'seed')
    const batch = worker.app.get(SpotifyBatch)
    let during = 0
    catalog.respond = (keys): Response => {
      during = batch['admitted']
      return Response.json({ artists: keys.map(item) })
    }
    expect((await lookup(worker, 'artists?ids=' + [a, b].join(','), 'caller')).status).toBe(200)
    expect(during).toBe(2)
    expect(batch['admitted']).toBe(0)
  })

  it('preserves throttling after cached siblings exhaust the assembly limit', async () => {
    await lookup(worker, 'artists/' + a, 'seed')
    const [key] = await worker.redis.keys('mapx:*')
    await worker.redis.hset(key, 'body', Buffer.alloc(10 * 1024 * 1024))
    catalog.respond = (): Response =>
      new Response('throttle', { status: 429, headers: { 'retry-after': '5' } })
    const answer = await lookup(worker, 'artists?ids=' + [a, b].join(','), 'caller')
    expect(answer.status).toBe(429)
    expect(answer.headers['retry-after']).toBe('5')
  })

  it('shares four body reads across concurrent collections and their leader rechecks', async () => {
    const metrics = worker.app.get(MetricsService)
    const begin = metrics.beginLookup.bind(metrics)
    let active = 0,
      peak = 0,
      calls = 0
    metrics.beginLookup = (): (() => void) => {
      calls++
      peak = Math.max(peak, ++active)
      const stop = begin()
      return (): void => {
        active--
        stop()
      }
    }
    const paths = [0, 1].map(
      (group) =>
        'artists?ids=' + Array.from({ length: 50 }, (_, i) => id(1 + group * 50 + i)).join(','),
    )
    const answers = await Promise.all(paths.map((path, i) => lookup(worker, path, 'reads' + i)))
    expect(answers.map((answer) => answer.status)).toEqual([200, 200])
    expect(calls).toBe(200)
    expect(peak).toBe(4)
    expect(active).toBe(0)
  })

  it('bounds concurrent collection assembly and releases the reservation after completion', async () => {
    const proxy = worker.app.get(ProxyService)
    const scheduler = worker.app.get(SpotifyBatch)
    const reserve = scheduler.reserve.bind(scheduler)
    let admitted = 0
    scheduler.reserve = (count): boolean => {
      admitted++
      return reserve(count)
    }
    const requests = Array.from({ length: 20 }, (_, i) =>
      lookup(worker, 'artists?ids=' + id(i + 100), 'caller' + i),
    )
    await Promise.all(requests)
    expect(admitted).toBeLessThan(20)
    expect(admitted).toBeGreaterThan(0)
    expect(proxy['catalogBytes']).toBe(0)
  })

  it('drops freshness if a hit expires while waiting for a sibling', async () => {
    const proxy = worker.app.get(ProxyService)
    let now = Date.now()
    proxy.now = (): number => now
    await lookup(worker, 'artists/' + a, 'seed')
    const [key] = await worker.redis.keys('mapx:*')
    await worker.redis.hset(key, 'freshUntil', String(Math.floor(now / 1000) + 1))
    catalog.respond = (keys): Response => {
      now += 5000
      return Response.json({ artists: keys.map(item) })
    }
    const answer = await lookup(worker, 'artists?ids=' + [a, b].join(','), 'slow')
    expect(answer.status).toBe(200)
    expect(answer.maxAgeSec).toBeUndefined()
    expect(catalog.calls[1].searchParams.get('ids')).toBe(b)
  })

  it('counts one physical authentication failure for a two-item group', async () => {
    catalog.respond = (): Response => new Response(null, { status: 403 })
    expect((await lookup(worker, 'artists?ids=' + [a, b].join(','), 'client')).status).toBe(502)
    const text = await worker.app.get(MetricsService).prometheus()
    expect(text).toContain('ma_proxy_upstream_auth_failure_total{provider="spotify"} 1\n')
    expect(text).toContain('ma_proxy_spotify_batch_item_failures_total{kind="artists"} 2\n')
  })

  it.each(['cool-down', 'drain'])(
    'cancels a paid group when %s starts during a sibling admission',
    async (reason) => {
      const budget = worker.app.get(BudgetService)
      const reserve = budget.reserve.bind(budget)
      let release!: () => void, ready!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const admitted = new Promise<void>((resolve) => {
        ready = resolve
      })
      let count = 0
      budget.reserve = async (...args): ReturnType<typeof reserve> => {
        const hold = await reserve(...args)
        if (++count === 2) {
          ready()
          await gate
        }
        return hold
      }
      const answers = Promise.all([
        lookup(worker, 'artists?ids=' + [a, b].join(','), 'bulk'),
        lookup(worker, 'artists/' + c, 'single'),
      ])
      await admitted
      try {
        expect(await spent(worker, 'bulk')).toBe(2)
        expect(await spent(worker, 'single')).toBe(2)
        if (reason === 'drain') await worker.app.get(SpotifyBatch).sealAndDrain()
        else await worker.app.get(CoolDownService).start('spotify', Date.now(), 5000, 'test')
      } finally {
        release()
      }
      const expected = reason === 'drain' ? 502 : 429
      expect((await answers).map((answer) => answer.status)).toEqual([expected, expected])
      expect(catalog.calls).toHaveLength(0)
      expect(await spent(worker, 'bulk')).toBe(0)
      expect(await spent(worker, 'single')).toBe(0)
      const metrics = await worker.app.get(MetricsService).prometheus()
      expect(metrics.includes('ma_proxy_spotify_batch_size_count{kind="artists"} 1')).toBe(false)
    },
  )

  it.each([true, false])(
    'preserves provider errors on oversized cache hits (stale=%s)',
    async (stale) => {
      await lookup(worker, 'artists/' + a, 'seed')
      const [key] = await worker.redis.keys('mapx:*')
      await worker.redis.hset(key, 'body', Buffer.alloc(10 * 1024 * 1024 + 1))
      if (stale) await worker.redis.hset(key, 'freshUntil', '1')
      catalog.respond = (): Response => new Response('busy', { status: 503 })
      expect((await lookup(worker, 'artists?ids=' + [a, b].join(','), 'bulk')).status).toBe(503)
    },
  )

  it.each([false, true])(
    'charges a leader whose token recovers in the queue (direct=%s)',
    async (direct) => {
      const scheduler = worker.app.get(SpotifyBatch)
      if (direct) expect(scheduler.reserve(512)).toBe(true)
      const load = scheduler.load.bind(scheduler)
      const now = catalog.clock
      catalog.clock += 24 * 3600 * 1000
      expect(worker.app.get(MinterRegistry).current('spotify')).toBeUndefined()
      scheduler.load = async (...args): ReturnType<typeof load> => {
        catalog.clock = now
        return load(...args)
      }
      try {
        expect((await lookup(worker, 'artists/' + a, 'recovered')).status).toBe(200)
        expect(catalog.calls).toHaveLength(1)
        expect(await spent(worker, 'recovered')).toBe(2)
      } finally {
        if (direct) scheduler.release(512)
      }
    },
  )

  it.each([false, true])(
    'does not commit when a token expires during admission (direct=%s)',
    async (direct) => {
      const batch = worker.app.get(SpotifyBatch)
      if (direct) expect(batch.reserve(512)).toBe(true)
      const budget = worker.app.get(BudgetService)
      const reserve = budget.reserve.bind(budget)
      let reserved = false
      budget.reserve = async (...args): ReturnType<typeof reserve> => {
        const hold = await reserve(...args)
        reserved = true
        catalog.clock += 24 * 3600 * 1000
        return hold
      }
      try {
        const answer = await lookup(worker, 'artists/' + a, 'expired')
        expect(reserved).toBe(true)
        expect(answer.status).toBe(502)
        expect(await spent(worker, 'expired')).toBe(0)
        expect(catalog.calls).toHaveLength(0)
        const metrics = await worker.app.get(MetricsService).prometheus()
        expect(metrics.includes('ma_proxy_spotify_batch_size_count{kind="artists"} 1')).toBe(false)
      } finally {
        if (direct) batch.release(512)
      }
    },
  )

  it('counts a cool-down starting after admission as a local refusal only', async () => {
    const scheduler = worker.app.get(SpotifyBatch)
    const load = scheduler.load.bind(scheduler)
    const cool = worker.app.get(CoolDownService)
    scheduler.load = async (...args): ReturnType<typeof load> => {
      await cool.start('spotify', Date.now(), 5000, 'test')
      return load(...args)
    }
    const answer = await lookup(worker, 'artists/' + a, 'client')
    expect(answer.status).toBe(429)
    expect(await spent(worker, 'client')).toBe(0)
    expect(catalog.calls).toHaveLength(0)
    const text = await worker.app.get(MetricsService).prometheus()
    expect(text).toContain('ma_proxy_cool_down_refused_total{provider="spotify"} 1\n')
    expect(text).not.toContain('ma_proxy_spotify_batch_size_count{kind="artists"} 1')
    expect(text).not.toContain('ma_proxy_spotify_batch_item_failures_total{kind="artists"} 1')
    expect(text).toContain('ma_proxy_upstream_error_total{provider="spotify"} 0\n')
  })

  it.each([429, 503])(
    'never fans out a batch %i into retries or stores it',
    async (status): Promise<void> => {
      catalog.respond = (): Response =>
        new Response('private error', { status, headers: { 'retry-after': '5' } })
      const result = await lookup(worker, 'artists?ids=' + [a, b].join(','), 'u')
      expect(result.status).toBe(status)
      if (status === 429) expect(Number(result.headers['retry-after'])).toBe(5)
      const text = await worker.app.get(MetricsService).prometheus()
      expect(text).toContain('ma_proxy_upstream_error_total{provider="spotify"} 1\n')
      expect(text).toContain('ma_proxy_spotify_batch_size_count{kind="artists"} 1\n')
      expect(text).toContain('ma_proxy_spotify_batch_item_failures_total{kind="artists"} 2\n')
      expect(result.body.toString()).not.toContain('private error')
      expect(result.maxAgeSec).toBeUndefined()
      expect(catalog.calls).toHaveLength(1)
      expect(await worker.redis.keys('mapx:*')).toEqual([])
    },
  )

  it('rejects swapped identities without populating either cache key', async (): Promise<void> => {
    catalog.respond = (keys): Response => Response.json({ artists: keys.reverse().map(item) })
    const result = await lookup(worker, 'artists?ids=' + [a, b].join(','), 'u')
    expect(result.status).toBe(502)
    expect(catalog.calls).toHaveLength(1)
    expect(await worker.redis.keys('mapx:*')).toEqual([])
  })
})

// SPOTIFY_REPLAY=1 pnpm test --runInBand spotify-batching.integration -t replay
if (process.env.SPOTIFY_REPLAY === '1') {
  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])('replay batch=%s async=%s', async (batch, asyncWrites): Promise<void> => {
    for (const failing of [false, true]) {
      const catalog = new Catalog()
      const worker = await catalog.start(batch, asyncWrites, 5)
      try {
        const stats = await replay(
          worker,
          (index, client) => lookup(worker, 'artists/' + id(index), client),
          (client) => spent(worker, client),
          failing,
        )
        process.stdout.write(
          JSON.stringify({ batch, asyncWrites, failing, calls: catalog.calls.length, ...stats }) +
            '\n',
        )
      } finally {
        await worker.app.close()
      }
    }
  })
}
