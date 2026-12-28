import { metricValue } from '../../test/metric-value.js'
import { type INestApplication, Logger } from '@nestjs/common'
import type RedisMock from 'ioredis-mock'
import { RateLimiterMemory } from 'rate-limiter-flexible'
import request from 'supertest'
import { clearCoolDowns, createTestApp, type TestApp } from '../../test/app-factory.js'
import { bearer, mintTestToken } from '../../test/auth-helper.js'
import {
  comparableKey,
  FakeMirror,
  loadFixture,
  MIRROR_HOST,
  type MirrorReply,
} from '../../test/fake-mirror.js'
import { setupTestEnv } from '../../test/setup-env.js'
import { BudgetExhaustedException } from '../budget/budget-exhausted.exception.js'
import { BUDGET_LIMITERS, type BudgetLimiters } from '../budget/budget-limiters.js'
import { BudgetService } from '../budget/budget.service.js'
import {
  buildMemoryFleetLimiters,
  FleetCapService,
  type FleetLimiterTable,
} from '../budget/fleet-cap.js'
import { MetricsService } from '../metrics/metrics.service.js'
import { MUSICBRAINZ_MAX_BODY_BYTES } from '../providers/provider-registry.js'
import { CacheKeyService, canonicalQueryOrder } from '../proxy/cache-key.service.js'
import { CoolDownService } from '../proxy/cool-down.service.js'
import { type MissRefusal, ProxyService } from '../proxy/proxy.service.js'
import { UpstreamClient } from '../proxy/upstream-client.js'
import {
  PACE_LIMITERS,
  type PaceLimiters,
  type PaceOutcome,
  UpstreamPacer,
} from '../proxy/upstream-pacer.js'
import { RedisCacheService } from '../redis/redis-cache.service.js'
import { AggregateService } from './aggregate.service.js'
import {
  artistRequest,
  barcodeRequest,
  isrcRequest,
  recordingRequest,
  releaseGroupRequest,
  releaseRequest,
  urlRequest,
} from './musicbrainz-requests.js'

setupTestEnv()

const DAY_MS = 86_400_000

/**
 * A synthetic MusicBrainz id.
 * @param n - Tells ids apart.
 * @returns The id.
 */
const mbid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

/**
 * A URL relation as an entity's `url-rels` list it.
 * @param resource - The URL.
 * @param ended - Whether the relation ended.
 * @returns The relation.
 */
const link = (resource: string, ended = false): Record<string, unknown> => ({
  type: 'free streaming',
  'target-type': 'url',
  ended,
  url: { id: mbid(9000), resource },
})

/**
 * A release's details.
 * @param id - The release id.
 * @param options - Its group and links.
 * @returns The body.
 */
const release = (
  id: string,
  options: { group?: string; links?: string[] } = {},
): Record<string, unknown> => ({
  id,
  title: 'Synthetic',
  ...(options.group === undefined ? {} : { 'release-group': { id: options.group } }),
  relations: (options.links ?? []).map((url) => link(url)),
})

/**
 * A URL lookup's answer linking entities.
 * @param entity - artist, release or recording.
 * @param ids - The linked ids.
 * @returns The body.
 */
const linked = (entity: string, ...ids: string[]): Record<string, unknown> => ({
  id: mbid(8000),
  resource: 'https://example.invalid',
  relations: ids.map((id) => ({ ended: false, 'target-type': entity, [entity]: { id } })),
})

/** A 200 reply. */
const ok = (body: unknown): { status: number; body: unknown } => ({ status: 200, body })
/** A 404 reply. */
const notFound = { status: 404, body: { error: 'Not Found' } }

describe('GET /v1/aggregate/{kind}', (): void => {
  let testApp: TestApp
  let app: INestApplication
  let redis: InstanceType<typeof RedisMock>
  let stateRedis: InstanceType<typeof RedisMock>
  let proxy: ProxyService
  let aggregates: AggregateService
  let budget: BudgetService
  let fleetCap: FleetCapService
  let metrics: MetricsService
  let cache: RedisCacheService
  let coolDown: CoolDownService
  const mirror = new FakeMirror()
  let clientSeq = 0
  let clock = Date.now()

  beforeAll(async (): Promise<void> => {
    testApp = await createTestApp({ upstreamFetch: mirror.fetch })
    ;({ app, redis, stateRedis } = testApp)
    proxy = app.get(ProxyService)
    aggregates = app.get(AggregateService)
    budget = app.get(BudgetService)
    fleetCap = app.get(FleetCapService)
    metrics = app.get(MetricsService)
    cache = app.get(RedisCacheService)
    coolDown = app.get(CoolDownService)
    proxy.now = (): number => clock
    fleetCap.now = (): number => clock
  })

  afterAll(async (): Promise<void> => {
    if (app) await app.close()
  })

  beforeEach(async (): Promise<void> => {
    await redis.flushall()
    await stateRedis.flushall()
    clock = Date.now()
    await clearCoolDowns(app)
    ;(aggregates as unknown as { mirrorWarnedAt: Map<number, number> }).mirrorWarnedAt.clear()
    ;(aggregates as unknown as { workerFullWarnedAt: number }).workerFullWarnedAt = 0
    setFleetCap(100, 70)
    aggregates.maxPoints = 12
    aggregates.deadlineMs = 5000
    mirror.answer({})
    mirror.clearSeen()
  })

  afterEach((): void => {
    for (const restore of restores.splice(0).reverse()) {
      restore()
    }
  })

  /** Undoes each replace() after the test. */
  const restores: Array<() => void> = []

  /**
   * Replaces a method for the rest of the test.
   * @param target - The object.
   * @param name - The method's name.
   * @param value - The replacement.
   */
  const replace = <T extends object, K extends keyof T>(target: T, name: K, value: T[K]): void => {
    const original = target[name]
    target[name] = value
    restores.push((): void => {
      target[name] = original
    })
  }

  /**
   * Makes the budget refuse misses with a wait.
   * @param retryAfterSec - The wait.
   * @param times - How many misses it refuses; every one by default.
   */
  const refuseBudget = (retryAfterSec: number, times = Infinity): void => {
    const charge = budget.charge.bind(budget)
    let refused = 0
    replace(budget, 'charge', async (...args: Parameters<BudgetService['charge']>) => {
      if (refused < times) {
        refused += 1
        throw new BudgetExhaustedException(retryAfterSec)
      }
      return charge(...args)
    })
  }

  /**
   * Replaces the fleet cap's limiters with fresh ones of the given size.
   * @param perMinute - Misses per minute.
   * @param backgroundPerMinute - The background share.
   */
  const setFleetCap = (perMinute: number, backgroundPerMinute: number): void => {
    ;(fleetCap as unknown as { limiters: FleetLimiterTable }).limiters = buildMemoryFleetLimiters({
      musicbrainz: { perMinute, backgroundPerMinute },
    })
  }

  /** A token of a client of its own, so no spec spends another's budget. */
  const newToken = (): string => mintTestToken({ clientId: `aggregate-${(clientSeq += 1)}` })

  /**
   * Requests an aggregate.
   * @param path - The path and query.
   * @param token - The proxy token; a new client's by default.
   * @returns The request.
   */
  const get = (path: string, token: string = newToken()): request.Test =>
    request(app.getHttpServer() as Parameters<typeof request>[0])
      .get(path)
      .set('Authorization', bearer(token))

  /**
   * Waits until the fake mirror has answered and the proxy stored the answer.
   * @param keyCount - How many cache entries to wait for.
   */
  const storedEntries = async (keyCount: number): Promise<void> => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if ((await redis.keys('mapx:*')).length >= keyCount) {
        return
      }
      await new Promise((resolve): void => void setTimeout(resolve, 10))
    }
    throw new Error('the entry was never stored')
  }

  const snapshot = (): {
    aggregate: { total: Record<string, { complete: number; incomplete: number }> }
    fleet: { refused: Record<string, { background: number; interactive: number }> }
    providers: Record<
      string,
      { budgetPointsCharged: number; coalesced: number; coolDownRefused: number }
    >
  } => metrics.snapshot() as ReturnType<typeof snapshot>

  /**
   * Waits.
   * @param ms - Milliseconds.
   * @returns Nothing.
   */
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve): void => void setTimeout(resolve, ms))

  /**
   * Waits until a condition holds, for up to two seconds.
   * @param condition - The condition.
   */
  const eventually = async (condition: () => boolean | Promise<boolean>): Promise<void> => {
    for (let attempt = 0; attempt < 200 && !(await condition()); attempt += 1) {
      await sleep(10)
    }
    expect(await condition()).toBe(true)
  }

  describe('the shared fixtures of note 14', (): void => {
    for (const name of [
      'artist-by-url',
      'album-release-group',
      'album-ambiguous',
      'track-by-isrc',
      'track-nothing-found',
    ]) {
      it(`answers ${name} as Music Assistant expects it`, async (): Promise<void> => {
        const fixture = loadFixture(name)
        mirror.answer(fixture.answer.musicbrainz.responses)

        const res = await get(`${fixture.request.path}?${fixture.request.query}`)

        expect(res.status).toBe(200)
        expect(res.headers['content-type']).toMatch(/^application\/json/)
        expect(res.headers['cache-control']).toBe('no-store')
        expect(res.body).toEqual(fixture.answer)
        expect(Object.keys(res.body)).toEqual(Object.keys(fixture.answer))
        expect(Object.keys(res.body.musicbrainz.responses)).toEqual(
          Object.keys(fixture.answer.musicbrainz.responses),
        )
        // Nothing outside the plan, and each piece once.
        expect(mirror.unexpected).toEqual([])
        for (const key of Object.keys(fixture.answer.musicbrainz.responses)) {
          expect([key, mirror.calls(key)]).toEqual([key, 1])
        }
      })
    }

    it('answers album-deferred: hits kept, the refused listing deferred with the budget wait', async (): Promise<void> => {
      const fixture = loadFixture('album-deferred')
      const path = `${fixture.request.path}?${fixture.request.query}`
      const listing = releaseGroupRequest('1e5b7c9d-2f4a-4c6e-8a0b-3d5f7a9c1e03').key
      // The URL lookup and the release are cached by an earlier lookup whose
      // listing failed.
      mirror.answer({ ...fixture.answer.musicbrainz.responses, [listing]: { status: 503 } })
      await get(path).expect(200)
      // That 503 rested the mirror; the budget refusal comes after the rest.
      clock = coolDown.until('musicbrainz') + 1
      mirror.clearSeen()
      const count = (): Promise<number> =>
        metricValue(metrics, 'aggregate_deferrals_total{kind="album",reason="budget"}')
      const initial = await count()
      refuseBudget(37)

      const res = await get(path)

      expect(res.status).toBe(200)
      expect(res.body).toEqual(fixture.answer)
      expect(await count()).toBe(initial + 1)
      expect(mirror.seen).toEqual([])
    })
  })

  describe('the plan', (): void => {
    it('looks an artist up by its id alone: a URL sent beside it is not looked up', async (): Promise<void> => {
      const id = mbid(1)
      mirror.answer({ [artistRequest(id).key]: ok({ id, name: 'A' }) })

      const res = await get(
        `/v1/aggregate/artist?mbid=${id.toUpperCase()}&url=https://open.spotify.com/artist/1dfeR4HaWDbWqFHLkxsg1d`,
      )

      expect(res.body.musicbrainz).toMatchObject({ id, via: 'mbid' })
      expect(mirror.seen.map((seen) => seen.key)).toHaveLength(1)
      expect(mirror.unexpected).toEqual([])
    })

    it('keys an id in the letter case it was sent in, and names the entity in lower case', async (): Promise<void> => {
      const sent = 'ABCDEF00-0000-4000-8000-000000000300'
      mirror.answer({ [artistRequest(sent).key]: ok({ id: sent.toLowerCase(), name: 'A' }) })

      const res = await get(`/v1/aggregate/artist?mbid=${sent}`)

      expect(res.body.musicbrainz.id).toBe(sent.toLowerCase())
      expect(Object.keys(res.body.musicbrainz.responses)).toEqual([artistRequest(sent).key])
      expect(mirror.unexpected).toEqual([])
    })

    it('stops an artist at its id even when the id is unknown', async (): Promise<void> => {
      const id = mbid(2)
      mirror.answer({ [artistRequest(id).key]: notFound })

      const res = await get(`/v1/aggregate/artist?mbid=${id}`)

      expect(res.body).toMatchObject({
        complete: true,
        musicbrainz: {
          id: null,
          via: null,
          responses: { [artistRequest(id).key]: { status: 404, body: null } },
        },
      })
    })

    it('skips a URL that links several artists and takes the next that links one', async (): Promise<void> => {
      const first = 'https://open.spotify.com/artist/1dfeR4HaWDbWqFHLkxsg1d'
      const second = 'https://www.deezer.com/artist/27'
      const id = mbid(3)
      mirror.answer({
        [urlRequest(first, 'artist').key]: ok(linked('artist', mbid(4), mbid(5))),
        [urlRequest(second, 'artist').key]: ok(linked('artist', id)),
        [artistRequest(id).key]: ok({ id, name: 'A' }),
      })

      const res = await get(`/v1/aggregate/artist?url=${first}&url=${second}`)

      expect(res.body.musicbrainz).toMatchObject({ id, via: 'url' })
      expect(mirror.unexpected).toEqual([])
    })

    it('takes the entity id from the body, which names the entity a merged id went into', async (): Promise<void> => {
      const merged = mbid(6)
      const target = mbid(7)
      mirror.answer({ [recordingRequest(merged).key]: ok({ id: target, title: 'T' }) })

      const res = await get(`/v1/aggregate/track?mbid=${merged}`)

      expect(res.body.musicbrainz).toMatchObject({ id: target, via: 'mbid' })
    })

    it.each([
      ['on its own origin', ''],
      ['on the origin a front names', 'https://musicbrainz.example'],
      ['on an internal address', 'http://10.0.0.5:5000'],
    ])(
      "takes the mirror's redirect of a merged id %s as the answer, without following it",
      async (_label, origin): Promise<void> => {
        const merged = mbid(176)
        const target = mbid(177)
        mirror.answer({
          [recordingRequest(merged).key]: {
            status: 301,
            headers: { location: `${origin}/ws/2/recording/${target}?fmt=json` },
            body: { id: target, title: 'T' },
          },
        })

        const res = await get(`/v1/aggregate/track?mbid=${merged}`)
        const again = await get(`/v1/aggregate/track?mbid=${merged}`)

        expect(res.body).toMatchObject({
          complete: true,
          musicbrainz: { id: target, via: 'mbid' },
        })
        expect(res.body.musicbrainz.responses[recordingRequest(merged).key]).toEqual(
          ok({ id: target, title: 'T' }),
        )
        expect(again.body).toMatchObject({ complete: true, musicbrainz: { id: target } })
        // Asked once and stored; the entity it went into was never requested.
        expect(mirror.seen).toHaveLength(1)
        expect(mirror.unexpected).toEqual([])
        expect(coolDown.until('musicbrainz')).toBe(0)
      },
    )

    it.each([
      ['to another path of the mirror', '/login', { error: 'Sign in' }],
      [
        'whose body is another entity',
        `/ws/2/recording/${mbid(179)}?fmt=json`,
        { id: mbid(180), title: 'T' },
      ],
      [
        'to another kind of entity',
        `/ws/2/release/${mbid(179)}?fmt=json`,
        { id: mbid(179), title: 'T' },
      ],
    ])(
      'takes no redirect %s for an answer: the piece is deferred and the mirror does not rest',
      async (_label, location, body): Promise<void> => {
        const [id, next] = [mbid(178), mbid(181)]
        mirror.answer({
          [recordingRequest(id).key]: { status: 301, headers: { location }, body },
          [recordingRequest(next).key]: ok({ id: next }),
        })

        const res = await get(`/v1/aggregate/track?mbid=${id}`)
        const after = await get(`/v1/aggregate/track?mbid=${next}`)

        expect(res.body).toMatchObject({
          complete: false,
          musicbrainz: { id: null, responses: {} },
        })
        // Not followed either, to the mirror or elsewhere.
        expect(mirror.calls(recordingRequest(id).key)).toBe(1)
        expect(mirror.unexpected).toEqual([])
        expect(coolDown.until('musicbrainz')).toBe(0)
        expect(after.body).toMatchObject({ complete: true, musicbrainz: { id: next } })
        expect(mirror.calls(recordingRequest(next).key)).toBe(1)
      },
    )

    it("ranks a barcode's releases as Music Assistant does and fetches the first two", async (): Promise<void> => {
      const barcode = '00602547924094'
      const [cd, digital, bootleg] = [mbid(10), mbid(11), mbid(12)]
      const group = mbid(13)
      mirror.answer({
        [barcodeRequest(barcode).key]: ok({
          count: 3,
          releases: [
            { id: cd, status: 'Official', country: 'GB', date: '2001', media: [{ format: 'CD' }] },
            { id: bootleg, status: 'Bootleg', country: 'XW', media: [{ format: 'Digital Media' }] },
            {
              id: digital,
              status: 'Official',
              country: 'XW',
              date: '2002',
              media: [{ format: 'Digital Media' }],
            },
          ],
        }),
        [releaseRequest(digital).key]: notFound,
        [releaseRequest(cd).key]: ok(release(cd, { group })),
        [releaseGroupRequest(group).key]: ok({ 'release-count': 0, releases: [] }),
      })

      const res = await get(`/v1/aggregate/album?barcode=${barcode}`)

      expect(res.body.musicbrainz).toMatchObject({ id: cd, via: 'barcode' })
      expect(mirror.seen.map((seen) => seen.key)).toEqual(
        [
          barcodeRequest(barcode).key,
          releaseRequest(digital).key,
          releaseRequest(cd).key,
          releaseGroupRequest(group).key,
        ].map((key) => key.replace(/ /g, '+')),
      )
      expect(mirror.unexpected).toEqual([])
    })

    it('moves to the next barcode when an answer is truncated', async (): Promise<void> => {
      const [first, second] = ['00602547924094', '00731454820526']
      const id = mbid(20)
      mirror.answer({
        [barcodeRequest(first).key]: ok({
          count: 101,
          releases: [{ id: mbid(21), status: 'Official' }],
        }),
        [barcodeRequest(second).key]: ok({ count: 1, releases: [{ id, status: 'Official' }] }),
        [releaseRequest(id).key]: ok(release(id)),
      })

      const res = await get(`/v1/aggregate/album?barcode=${first}&barcode=${second}`)

      expect(res.body.musicbrainz).toMatchObject({ id, via: 'barcode' })
      expect(mirror.unexpected).toEqual([])
    })

    it('looks the release group up by rgid when nothing names a release', async (): Promise<void> => {
      const group = mbid(30)
      const edition = mbid(31)
      mirror.answer({
        [releaseGroupRequest(group).key]: ok({
          'release-count': 1,
          releases: [
            {
              id: edition,
              status: 'Official',
              media: [{ format: 'Digital Media' }],
              relations: [link('https://open.spotify.com/album/6i6folBtxKV28WX3msQ4FE')],
            },
          ],
        }),
      })

      const res = await get(`/v1/aggregate/album?rgid=${group}&services=spotify`)

      expect(res.body).toMatchObject({
        complete: true,
        musicbrainz: { id: null, via: null },
        services: { spotify: { status: 'not_linked' } },
      })
      expect(Object.keys(res.body.musicbrainz.responses)).toEqual([releaseGroupRequest(group).key])
    })

    it('keys the release group listing by rgid in the letter case it was sent in', async (): Promise<void> => {
      const sent = 'ABCDEF00-0000-4000-8000-000000000301'
      mirror.answer({ [releaseGroupRequest(sent).key]: ok({ 'release-count': 0, releases: [] }) })

      const res = await get(`/v1/aggregate/album?rgid=${sent}`)

      expect(Object.keys(res.body.musicbrainz.responses)).toEqual([releaseGroupRequest(sent).key])
      expect(mirror.unexpected).toEqual([])
    })

    it('fetches the first two recordings of the first ISRC that names any, and stops there', async (): Promise<void> => {
      const [empty, named, later] = ['GBAYE1900001', 'GBAYE1900002', 'GBAYE1900003']
      const [a, b, c] = [mbid(40), mbid(41), mbid(42)]
      mirror.answer({
        [isrcRequest(empty).key]: notFound,
        [isrcRequest(named).key]: ok({
          isrc: named,
          recordings: [{ id: a }, { id: b }, { id: c }],
        }),
        [recordingRequest(a).key]: notFound,
        [recordingRequest(b).key]: ok({ id: b, title: 'B' }),
      })

      const res = await get(
        `/v1/aggregate/track?isrc=${empty}&isrc=${named.toLowerCase()}&isrc=${later}`,
      )

      expect(res.body.musicbrainz).toMatchObject({ id: b, via: 'isrc' })
      expect(mirror.unexpected).toEqual([])
      expect(mirror.calls(isrcRequest(later).key)).toBe(0)
    })

    it('sends each piece as Music Assistant does, under the key a plain request would have', async (): Promise<void> => {
      const id = mbid(50)
      mirror.answer({ [artistRequest(id).key]: ok({ id }) })

      await get(`/v1/aggregate/artist?mbid=${id}`).expect(200)

      const [seen] = mirror.seen
      expect(seen.url.pathname).toBe(`/ws/2/artist/${id}`)
      expect(seen.url.search).toBe('?fmt=json&inc=aliases+tags+genres+url-rels')
      expect(Object.keys(seen.headers).map((name) => name.toLowerCase())).not.toContain('accept')
      const { key } = app.get(CacheKeyService).build({
        provider: 'musicbrainz',
        method: 'GET',
        path: `ws/2/artist/${id}`,
        query: canonicalQueryOrder('inc=aliases+tags+genres+url-rels&fmt=json'),
        ignoreParams: [],
      })
      expect(await redis.exists(key)).toBe(1)
    })
  })

  describe('albums and their release group', (): void => {
    it('carries one page of the release group, and a group past the page links nothing', async (): Promise<void> => {
      const id = mbid(60)
      const group = mbid(61)
      const edition = {
        id: mbid(62),
        status: 'Official',
        media: [{ format: 'Digital Media' }],
        relations: [link('https://open.spotify.com/album/6i6folBtxKV28WX3msQ4FE')],
      }
      mirror.answer({
        [releaseRequest(id).key]: ok(release(id, { group })),
        [releaseGroupRequest(group).key]: ok({ 'release-count': 150, releases: [edition] }),
      })

      const res = await get(`/v1/aggregate/album?mbid=${id}&services=spotify`)

      expect(res.body.complete).toBe(true)
      expect(res.body.musicbrainz.responses[releaseGroupRequest(group).key]).toEqual(
        ok({ 'release-count': 150, releases: [edition] }),
      )
      expect(res.body.services).toEqual({ spotify: { status: 'not_linked' } })
      // No second page.
      expect(mirror.unexpected).toEqual([])
      expect(mirror.seen).toHaveLength(2)
    })

    it('leaves the group out with listing=0, and the edition links nothing', async (): Promise<void> => {
      const id = mbid(66)
      const group = mbid(67)
      mirror.answer({ [releaseRequest(id).key]: ok(release(id, { group })) })

      const res = await get(`/v1/aggregate/album?mbid=${id}&listing=0&services=spotify`)

      expect(res.body.complete).toBe(true)
      expect(Object.keys(res.body.musicbrainz.responses)).toEqual([releaseRequest(id).key])
      expect(res.body.services).toEqual({ spotify: { status: 'not_linked' } })
      expect(mirror.unexpected).toEqual([])
      expect(mirror.seen).toHaveLength(1)
    })

    it("lists the group of the release's own body, not the rgid sent", async (): Promise<void> => {
      const id = mbid(63)
      const group = mbid(64)
      mirror.answer({
        [releaseRequest(id).key]: ok(release(id, { group })),
        [releaseGroupRequest(group).key]: ok({ 'release-count': 0, releases: [] }),
      })

      await get(`/v1/aggregate/album?mbid=${id}&rgid=${mbid(65)}`).expect(200)

      expect(mirror.unexpected).toEqual([])
    })
  })

  describe('deferred pieces', (): void => {
    it('answers complete: false when a piece fails, and walks the rest from the cache only', async (): Promise<void> => {
      const count = (): Promise<number> =>
        metricValue(metrics, 'aggregate_deferrals_total{kind="album",reason="upstream"}')
      const initial = await count()
      const id = mbid(70)
      const url = 'https://open.spotify.com/album/6i6folBtxKV28WX3msQ4FE'
      mirror.answer({ [releaseRequest(id).key]: { status: 503 } })

      const res = await get(`/v1/aggregate/album?mbid=${id}&url=${url}&services=spotify,tidal`)

      expect(res.body).toEqual({
        version: 1,
        kind: 'album',
        complete: false,
        retry_after: null,
        musicbrainz: { id: null, via: null, responses: {} },
        services: {
          spotify: { status: 'evidence', id: '6i6folBtxKV28WX3msQ4FE' },
          tidal: { status: 'deferred' },
        },
      })
      // The URL lookup was a miss after the deferral, so it was not fetched.
      expect(mirror.seen).toHaveLength(1)
      expect(await count()).toBe(initial + 1)
    })

    it('still uses a cached answer after a deferral, without naming an entity', async (): Promise<void> => {
      const id = mbid(71)
      const url = 'https://open.spotify.com/album/6i6folBtxKV28WX3msQ4FE'
      const found = mbid(72)
      mirror.answer({
        [urlRequest(url, 'release').key]: ok(linked('release', found)),
        [releaseRequest(found).key]: ok(release(found)),
      })
      await get(`/v1/aggregate/album?url=${url}`).expect(200)
      mirror.also({ [releaseRequest(id).key]: { status: 503 } })

      const res = await get(`/v1/aggregate/album?mbid=${id}&url=${url}`)

      expect(res.body.complete).toBe(false)
      expect(res.body.musicbrainz.id).toBeNull()
      expect(Object.keys(res.body.musicbrainz.responses)).toEqual([
        urlRequest(url, 'release').key,
        releaseRequest(found).key,
      ])
    })

    it('defers a piece the mirror rate-limits, and admits no miss while it cools down', async (): Promise<void> => {
      const [a, b] = [mbid(80), mbid(81)]
      mirror.answer({
        [recordingRequest(a).key]: { status: 429, headers: { 'retry-after': '30' } },
        [recordingRequest(b).key]: ok({ id: b }),
      })

      const first = await get(`/v1/aggregate/track?mbid=${a}`)
      const second = await get(`/v1/aggregate/track?mbid=${b}`)

      expect(first.body.complete).toBe(false)
      expect(second.body).toMatchObject({
        complete: false,
        musicbrainz: { id: null, responses: {} },
      })
      expect(mirror.calls(recordingRequest(b).key)).toBe(0)
      // Refused before the fleet cap is asked: the provider is cooling down.
      expect(snapshot().providers.musicbrainz.coolDownRefused).toBeGreaterThan(0)
    })

    it('serves a stale copy while the mirror cools down', async (): Promise<void> => {
      const [a, b] = [mbid(82), mbid(83)]
      mirror.answer({ [recordingRequest(b).key]: ok({ id: b, title: 'old' }) })
      await get(`/v1/aggregate/track?mbid=${b}`).expect(200)
      clock += 8 * DAY_MS
      mirror.answer({
        [recordingRequest(a).key]: { status: 429, headers: { 'retry-after': '30' } },
      })
      await get(`/v1/aggregate/track?mbid=${a}`).expect(200)

      const attempts = (): Promise<number> =>
        metricValue(metrics, 'upstream_request_duration_seconds_count{provider="musicbrainz"}')
      const initial = await attempts()
      const deferrals = (): Promise<number> =>
        metricValue(metrics, 'aggregate_deferrals_total{kind="track",reason="cool_down"}')
      const before = await deferrals()
      const res = await get(`/v1/aggregate/track?mbid=${b}`)

      expect(await attempts()).toBe(initial)
      expect(await deferrals()).toBe(before)
      expect(res.body).toMatchObject({ complete: true, musicbrainz: { id: b, via: 'mbid' } })
      expect(mirror.calls(recordingRequest(b).key)).toBe(1)
    })
  })

  describe('a mirror that refuses the proxy or fails', (): void => {
    /**
     * Collects the warnings logged for the rest of the test.
     * @returns The messages.
     */
    const captureWarnings = (): string[] => {
      const warnings: string[] = []
      replace(Logger.prototype, 'warn', function capture(message: unknown): void {
        warnings.push(String(message))
      })
      return warnings
    }

    /**
     * The warning for one mirror status.
     * @param endpoint - The endpoint, as logged: without an id.
     * @param status - The status.
     * @returns The message.
     */
    const warning = (endpoint: string, status: number): string =>
      `MIRROR musicbrainz GET ${endpoint} <- ${status}: the mirror refused or failed an ` +
      `aggregate's request (logged at most once a minute per status)`

    it('warns once a minute per status, naming neither the client nor the evidence', async (): Promise<void> => {
      const warnings = captureWarnings()
      replace(aggregates, 'now', (): number => clock)
      const [blocked, failing] = [mbid(160), mbid(161)]
      const url = 'https://open.spotify.com/album/6i6folBtxKV28WX3msQ4FE'
      mirror.answer({
        [releaseRequest(blocked).key]: {
          status: 403,
          body: { error: 'Sorry, you have been blocked' },
        },
        [releaseRequest(failing).key]: { status: 502 },
      })
      const path = `/v1/aggregate/album?mbid=${blocked}&url=${url}`

      // Each request comes after the rest the one before it started.
      const first = await get(path)
      clock = coolDown.until('musicbrainz') + 1
      await get(path)
      clock = coolDown.until('musicbrainz') + 1
      await get(`/v1/aggregate/album?mbid=${failing}`)

      expect(first.body.complete).toBe(false)
      // One release each time; the URL lookup after the deferral is not fetched,
      // and the proxy's own "not served" for it logs nothing.
      expect(mirror.seen).toHaveLength(3)
      expect(warnings).toEqual([warning('ws/2/release', 403), warning('ws/2/release', 502)])

      clock += 60_000
      await get(path)

      expect(warnings).toEqual([
        warning('ws/2/release', 403),
        warning('ws/2/release', 502),
        warning('ws/2/release', 403),
      ])
    })

    it('does not warn for an answer the plan takes, nor for the 429 the cool-down handles', async (): Promise<void> => {
      const warnings = captureWarnings()
      const [a, b] = [mbid(162), mbid(163)]
      mirror.answer({
        [artistRequest(a).key]: notFound,
        [artistRequest(b).key]: { status: 429, headers: { 'retry-after': '30' } },
      })

      await get(`/v1/aggregate/artist?mbid=${a}`).expect(200)
      await get(`/v1/aggregate/artist?mbid=${b}`).expect(200)

      expect(mirror.seen).toHaveLength(2)
      expect(warnings).toEqual([])
    })

    it('warns about a failing mirror while a stale copy still answers', async (): Promise<void> => {
      const warnings = captureWarnings()
      const id = mbid(164)
      mirror.answer({ [recordingRequest(id).key]: ok({ id }) })
      await get(`/v1/aggregate/track?mbid=${id}`).expect(200)
      clock += 8 * DAY_MS
      mirror.answer({ [recordingRequest(id).key]: { status: 503 } })

      const res = await get(`/v1/aggregate/track?mbid=${id}`)

      expect(res.body).toMatchObject({ complete: true, musicbrainz: { id } })
      expect(warnings).toEqual([warning('ws/2/recording', 503)])
    })

    /** The failures that rest the mirror besides its 429. */
    const failures: Array<[string, MirrorReply]> = [
      ['a 401', { status: 401 }],
      ['a 403', { status: 403, body: { error: 'Sorry, you have been blocked' } }],
      ['a 503', { status: 503 }],
      ['a failed fetch', { status: 0, fails: true }],
    ]

    it.each(failures)(
      'rests the mirror after %s: the next aggregate neither reaches it nor charges',
      async (_label, failure): Promise<void> => {
        const [a, b] = [mbid(170), mbid(171)]
        mirror.answer({
          [recordingRequest(a).key]: failure,
          [recordingRequest(b).key]: ok({ id: b }),
        })
        const failed = await get(`/v1/aggregate/track?mbid=${a}`)
        const before = snapshot().providers.musicbrainz

        const next = await get(`/v1/aggregate/track?mbid=${b}`)

        expect(failed.body.complete).toBe(false)
        expect(next.body).toMatchObject({
          complete: false,
          musicbrainz: { id: null, responses: {} },
        })
        expect(mirror.calls(recordingRequest(b).key)).toBe(0)
        expect(snapshot().providers.musicbrainz).toMatchObject({
          budgetPointsCharged: before.budgetPointsCharged,
          coolDownRefused: before.coolDownRefused + 1,
        })
      },
    )

    it.each(failures)(
      "rests nothing after %s of a URL lookup, which carries the caller's own text",
      async (_label, failure): Promise<void> => {
        const url = 'https://open.spotify.com/artist/1dfeR4HaWDbWqFHLkxsg1d'
        const id = mbid(179)
        mirror.answer({
          [urlRequest(url, 'artist').key]: failure,
          [artistRequest(id).key]: ok({ id, name: 'A' }),
        })
        const failed = await get(`/v1/aggregate/artist?url=${url}`)

        const next = await get(`/v1/aggregate/artist?mbid=${id}`)

        expect(failed.body.complete).toBe(false)
        expect(coolDown.until('musicbrainz')).toBe(0)
        expect(next.body).toMatchObject({ complete: true, musicbrainz: { id, via: 'mbid' } })
        expect(mirror.calls(artistRequest(id).key)).toBe(1)
      },
    )

    it("rests nothing when this worker drops the mirror's answer for its own memory limit", async (): Promise<void> => {
      const [a, b] = [mbid(172), mbid(173)]
      mirror.answer({
        [recordingRequest(a).key]: ok({ id: a }),
        [recordingRequest(b).key]: ok({ id: b }),
      })
      let limit = 1
      replace(
        proxy as unknown as { maxDownloadingBytes: () => number },
        'maxDownloadingBytes',
        (): number => limit,
      )
      const dropped = await get(`/v1/aggregate/track?mbid=${a}`)
      limit = Number.POSITIVE_INFINITY

      const next = await get(`/v1/aggregate/track?mbid=${b}`)

      expect(dropped.body.complete).toBe(false)
      expect(coolDown.until('musicbrainz')).toBe(0)
      expect(next.body).toMatchObject({ complete: true, musicbrainz: { id: b } })
      expect(mirror.calls(recordingRequest(b).key)).toBe(1)
    })

    it("rests the mirror on a URL lookup's 429", async (): Promise<void> => {
      const url = 'https://open.spotify.com/artist/1dfeR4HaWDbWqFHLkxsg1d'
      mirror.answer({
        [urlRequest(url, 'artist').key]: { status: 429, headers: { 'retry-after': '30' } },
      })

      await get(`/v1/aggregate/artist?url=${url}`).expect(200)

      expect(coolDown.until('musicbrainz')).toBe(clock + 30_000)
    })

    it.each(failures)('answers %s with the stale copy', async (_label, failure): Promise<void> => {
      const id = mbid(172)
      const key = recordingRequest(id).key
      mirror.answer({ [key]: ok({ id, title: 'old' }) })
      await get(`/v1/aggregate/track?mbid=${id}`).expect(200)
      clock += 8 * DAY_MS
      mirror.answer({ [key]: failure })

      const res = await get(`/v1/aggregate/track?mbid=${id}`)

      expect(res.body).toMatchObject({ complete: true, musicbrainz: { id, via: 'mbid' } })
      expect(res.body.musicbrainz.responses[key]).toEqual(ok({ id, title: 'old' }))
      expect(mirror.calls(key)).toBe(2)
    })

    it('defers a piece that would take the answers held past their limit', async (): Promise<void> => {
      const id = mbid(169)
      mirror.answer({ [recordingRequest(id).key]: ok({ id }) })
      const held = aggregates.maxHeldBytes
      replace(aggregates, 'maxHeldBytes', 10)

      const refused = await get(`/v1/aggregate/track?mbid=${id}`)
      aggregates.maxHeldBytes = held
      const answered = await get(`/v1/aggregate/track?mbid=${id}`)

      expect(refused.body).toMatchObject({ complete: false, musicbrainz: { responses: {} } })
      expect(answered.body).toMatchObject({ complete: true, musicbrainz: { id } })
      expect(mirror.calls(recordingRequest(id).key)).toBe(1)
    })

    it('defers a piece while the aggregates in progress on the worker hold their limit', async (): Promise<void> => {
      const warnings = captureWarnings()
      const [album, group, track] = [mbid(173), mbid(174), mbid(175)]
      const recording = { id: track, title: 'x'.repeat(200) }
      mirror.answer({
        [releaseRequest(album).key]: ok(release(album, { group })),
        [releaseGroupRequest(group).key]: {
          ...ok({ 'release-count': 0, releases: [] }),
          delayMs: 500,
        },
        [recordingRequest(track).key]: ok(recording),
      })
      // Room for either item's answers, not for the release and the recording at once.
      replace(aggregates, 'maxWorkerHeldBytes', JSON.stringify(recording).length + 10)

      let answeredAlbum = false
      const inProgress = get(`/v1/aggregate/album?mbid=${album}`).then((res) => {
        answeredAlbum = true
        return res
      })
      // The album holds its release while it waits for the listing.
      for (let waited = 0; waited < 400 && !answeredAlbum; waited += 5) {
        if (mirror.calls(releaseGroupRequest(group).key) > 0) {
          break
        }
        await sleep(5)
      }
      const refused = await get(`/v1/aggregate/track?mbid=${track}`)
      const refusedMeanwhile = !answeredAlbum
      const finished = await inProgress
      const answered = await get(`/v1/aggregate/track?mbid=${track}`)

      expect(refusedMeanwhile).toBe(true)
      expect(finished.body).toMatchObject({ complete: true, musicbrainz: { id: album } })
      expect(Object.keys(finished.body.musicbrainz.responses)).toHaveLength(2)
      expect(refused.body).toMatchObject({ complete: false, musicbrainz: { responses: {} } })
      expect(answered.body).toMatchObject({ complete: true, musicbrainz: { id: track } })
      expect(mirror.calls(recordingRequest(track).key)).toBe(1)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('the aggregates in progress on this worker hold')
    })

    it('leaves out an answer too large to read, which is no failure of the mirror', async (): Promise<void> => {
      const warnings = captureWarnings()
      const id = mbid(159)
      mirror.answer({
        [recordingRequest(id).key]: ok('x'.repeat(MUSICBRAINZ_MAX_BODY_BYTES)),
      })

      const res = await get(`/v1/aggregate/track?mbid=${id}`)

      expect(res.body).toMatchObject({ complete: false, musicbrainz: { responses: {} } })
      expect(warnings).toEqual([])
      expect(coolDown.until('musicbrainz')).toBe(0)
    })

    it("rests the mirror as long as a failure's Retry-After asks", async (): Promise<void> => {
      const id = mbid(173)
      mirror.answer({
        [recordingRequest(id).key]: { status: 503, headers: { 'retry-after': '120' } },
      })

      await get(`/v1/aggregate/track?mbid=${id}`).expect(200)

      expect(coolDown.until('musicbrainz')).toBe(clock + 120_000)
    })

    it('doubles the rest while the mirror keeps failing, and starts again at ten seconds after a quiet minute', async (): Promise<void> => {
      const rests: string[] = []
      replace(Logger.prototype, 'log', function capture(message: unknown): void {
        if (String(message).startsWith('COOL')) {
          rests.push(String(message))
        }
      })
      const ids = [mbid(174), mbid(175), mbid(176)]
      mirror.answer(
        Object.fromEntries(ids.map((id) => [recordingRequest(id).key, { status: 503 }])),
      )

      await get(`/v1/aggregate/track?mbid=${ids[0]}`).expect(200)
      await eventually((): boolean => rests.length === 1)
      // A probe a second after that rest ended fails too.
      clock = coolDown.until('musicbrainz') + 1_000
      await get(`/v1/aggregate/track?mbid=${ids[1]}`).expect(200)
      await eventually((): boolean => rests.length === 2)
      // The next failure comes a quiet minute after that rest ended.
      clock = coolDown.until('musicbrainz') + 60_000
      await get(`/v1/aggregate/track?mbid=${ids[2]}`).expect(200)
      await eventually((): boolean => rests.length === 3)

      expect(rests).toEqual([
        'COOL   musicbrainz rests 10s on every worker (upstream 503)',
        'COOL   musicbrainz rests 20s on every worker (upstream 503)',
        'COOL   musicbrainz rests 10s on every worker (upstream 503)',
      ])
    })

    it('rests the mirror on another worker once it has synced', async (): Promise<void> => {
      const other = await createTestApp({ upstreamFetch: mirror.fetch, sharedWith: testApp })
      try {
        other.app.get(ProxyService).now = (): number => clock
        const otherCoolDown = other.app.get(CoolDownService)
        const [a, b] = [mbid(177), mbid(178)]
        mirror.answer({
          [recordingRequest(a).key]: { status: 403 },
          [recordingRequest(b).key]: ok({ id: b }),
        })
        await get(`/v1/aggregate/track?mbid=${a}`).expect(200)
        const restingBeforeSync = otherCoolDown.until('musicbrainz')
        await otherCoolDown.sync()

        const res = await request(other.app.getHttpServer() as Parameters<typeof request>[0])
          .get(`/v1/aggregate/track?mbid=${b}`)
          .set('Authorization', bearer(newToken()))

        expect(restingBeforeSync).toBe(0)
        expect(res.body).toMatchObject({
          complete: false,
          musicbrainz: { id: null, responses: {} },
        })
        expect(mirror.calls(recordingRequest(b).key)).toBe(0)
        const counters = (other.app.get(MetricsService).snapshot() as ReturnType<typeof snapshot>)
          .providers.musicbrainz
        expect(counters).toMatchObject({ budgetPointsCharged: 0, coolDownRefused: 1 })
      } finally {
        await other.app.close()
      }
    })

    it.each([
      ['a JSON array', ['not', 'an', 'object']],
      ['a JSON string', '<html>Service unavailable</html>'],
    ])(
      'keeps a 200 that is %s out of the cache and answers with the stale copy',
      async (_label, body): Promise<void> => {
        const warnings = captureWarnings()
        const id = mbid(166)
        const key = recordingRequest(id).key
        mirror.answer({ [key]: ok({ id }) })
        await get(`/v1/aggregate/track?mbid=${id}`).expect(200)
        clock += 8 * DAY_MS
        mirror.answer({ [key]: ok(body) })

        const stale = await get(`/v1/aggregate/track?mbid=${id}`)
        const warned = [...warnings]
        // The mirror rests after it, as after a 5xx; the next fetch fails too.
        clock = coolDown.until('musicbrainz') + 1_000
        mirror.answer({ [key]: { status: 503 } })
        const again = await get(`/v1/aggregate/track?mbid=${id}`)

        expect(stale.body).toMatchObject({ complete: true, musicbrainz: { id } })
        expect(warned).toEqual([warning('ws/2/recording', 503)])
        expect(again.body.musicbrainz.responses[key]).toEqual(ok({ id }))
        expect(mirror.calls(key)).toBe(3)
      },
    )

    it('logs no id, ISRC or submitted URL when a mirror fetch fails', async (): Promise<void> => {
      const lines: string[] = []
      for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
        replace(Logger.prototype, level, function capture(message: unknown): void {
          lines.push(String(message))
        })
      }
      // Each failure is warned about, not only the first of the minute.
      replace(app.get(UpstreamClient), 'now', (): number => clock)
      const id = mbid(168)
      const isrc = 'USUM71703861'
      const url = 'https://open.spotify.com/track/7ouMYWpwJ422jRcDASZB7P'
      const fails = { status: 200, fails: true }
      mirror.answer({
        [recordingRequest(id).key]: fails,
        [isrcRequest(isrc).key]: fails,
        [urlRequest(url, 'recording').key]: fails,
      })

      // A minute apart, so no earlier warning or rest of the mirror holds one back.
      for (const evidence of [`mbid=${id}`, `isrc=${isrc}`, `url=${url}`]) {
        clock += 60_000
        await get(`/v1/aggregate/track?${evidence}`).expect(200)
      }

      expect(mirror.seen).toHaveLength(3)
      expect(lines.filter((line) => line.startsWith('Upstream fetch failed'))).toHaveLength(3)
      for (const line of lines) {
        for (const value of [id, isrc, isrc.toLowerCase(), 'open.spotify.com', '7ouMYWpwJ422']) {
          expect([line, line.includes(value)]).toEqual([line, false])
        }
      }
    })
  })

  describe('the fleet cap', (): void => {
    it('keeps part of the cap for users: background work stops at its share', async (): Promise<void> => {
      setFleetCap(3, 2)
      const ids = [mbid(90), mbid(91), mbid(92), mbid(93)]
      mirror.answer(Object.fromEntries(ids.map((id) => [recordingRequest(id).key, ok({ id })])))
      const before = snapshot().fleet.refused.musicbrainz?.background ?? 0

      const background = []
      for (const id of ids.slice(0, 3)) {
        background.push((await get(`/v1/aggregate/track?mbid=${id}&priority=low`)).body)
      }
      const user = (await get(`/v1/aggregate/track?mbid=${ids[2]}`)).body
      const overCap = (await get(`/v1/aggregate/track?mbid=${ids[3]}`)).body

      expect(background.map((answer) => answer.complete)).toEqual([true, true, false])
      expect(background[2].retry_after).toBeNull()
      expect(user).toMatchObject({ complete: true, musicbrainz: { id: ids[2] } })
      expect(overCap.complete).toBe(false)
      expect(snapshot().fleet.refused.musicbrainz.background).toBe(before + 1)
    })

    it('hands the point back when the budget refuses the miss', async (): Promise<void> => {
      setFleetCap(1, 1)
      const id = mbid(94)
      mirror.answer({ [recordingRequest(id).key]: ok({ id }) })
      refuseBudget(12, 1)

      const refused = await get(`/v1/aggregate/track?mbid=${id}`)
      const next = await get(`/v1/aggregate/track?mbid=${id}`)

      expect(refused.body).toMatchObject({ complete: false, retry_after: 12 })
      expect(next.body).toMatchObject({ complete: true, retry_after: null })
    })

    it('hands the point back when another worker stored the entry meanwhile', async (): Promise<void> => {
      const [id, other] = [mbid(95), mbid(96)]
      mirror.answer({
        [recordingRequest(id).key]: ok({ id }),
        [recordingRequest(other).key]: ok({ id: other }),
      })
      await get(`/v1/aggregate/track?mbid=${id}`).expect(200)
      setFleetCap(1, 1)
      // The first read misses, as it would just before another worker stores
      // the entry; the leader's recheck then finds it.
      const read = cache.get.bind(cache)
      let missed = false
      replace(cache, 'get', async (key: string) => {
        if (!missed) {
          missed = true
          return null
        }
        return read(key)
      })

      const raced = await get(`/v1/aggregate/track?mbid=${id}`)
      const next = await get(`/v1/aggregate/track?mbid=${other}`)

      expect(raced.body).toMatchObject({ complete: true, musicbrainz: { id } })
      expect(next.body).toMatchObject({ complete: true, musicbrainz: { id: other } })
      expect(mirror.calls(recordingRequest(id).key)).toBe(1)
    })

    it('lets a user who joined a refused background fetch try the cap itself', async (): Promise<void> => {
      setFleetCap(5, 1)
      await fleetCap.admit('musicbrainz', true)
      const id = mbid(97)
      const piece = recordingRequest(id)
      mirror.answer({ [piece.key]: ok({ id }) })
      // The background leader waits in admission, so the user joins its flight.
      const admit = fleetCap.admit.bind(fleetCap)
      let leaderAdmitting: () => void = (): void => undefined
      const admitting = new Promise<void>((resolve): void => {
        leaderAdmitting = resolve
      })
      replace(fleetCap, 'admit', async (provider: string, background: boolean) => {
        if (background) {
          leaderAdmitting()
          await sleep(100)
        }
        return admit(provider, background)
      })
      const fetch = (background: boolean): ReturnType<ProxyService['fetchInternal']> =>
        proxy.fetchInternal({
          provider: 'musicbrainz',
          path: piece.path,
          query: piece.query,
          client: { clientId: `aggregate-${(clientSeq += 1)}`, createdAt: undefined },
          mode: 'normal',
          background,
        })
      const coalesced = snapshot().providers.musicbrainz?.coalesced ?? 0

      const background = fetch(true)
      await admitting
      const user = await fetch(false)

      expect(snapshot().providers.musicbrainz.coalesced).toBe(coalesced + 1)
      expect((await background).status).toBe(503)
      expect(user.status).toBe(200)
      expect(mirror.calls(piece.key)).toBe(1)
    })

    it('sends nothing for a miss whose mirror began cooling down while it waited for its point', async (): Promise<void> => {
      const [id, other] = [mbid(175), mbid(176)]
      const piece = recordingRequest(id)
      mirror.answer({
        [piece.key]: ok({ id }),
        [recordingRequest(other).key]: { status: 429, headers: { 'retry-after': '30' } },
      })
      const admit = fleetCap.admit.bind(fleetCap)
      let admits = 0
      let released = 0
      replace(fleetCap, 'admit', async (provider: string, background: boolean) => {
        admits += 1
        if (admits === 1) {
          // While this miss waits for its point, another is told to back off.
          await get(`/v1/aggregate/track?mbid=${other}`).expect(200)
          const ticket = await admit(provider, background)
          return (
            ticket && {
              release: (): Promise<void> => {
                released += 1
                return ticket.release()
              },
            }
          )
        }
        return admit(provider, background)
      })
      let paid = false

      const res = await proxy.fetchInternal({
        provider: 'musicbrainz',
        path: piece.path,
        query: piece.query,
        client: { clientId: `aggregate-${(clientSeq += 1)}`, createdAt: undefined },
        mode: 'normal',
        background: false,
        onPaid: (): void => {
          paid = true
        },
      })

      expect(res.status).toBe(429)
      expect(paid).toBe(false)
      expect(released).toBe(1)
      expect(mirror.calls(piece.key)).toBe(0)
    })

    it('does not follow a redirect, which would be a request without a point', async (): Promise<void> => {
      const id = mbid(302)
      const piece = recordingRequest(id)
      mirror.answer({
        [piece.key]: {
          status: 301,
          headers: { location: `https://${MIRROR_HOST}/ws/2/recording/${mbid(303)}?fmt=json` },
        },
      })

      const res = await get(`/v1/aggregate/track?mbid=${id}`)

      expect(res.body.complete).toBe(false)
      expect(mirror.seen.map((seen) => seen.key)).toEqual([comparableKey(piece.key)])
    })

    it('counts a miss a cool-down refused as that, not as a fleet refusal', async (): Promise<void> => {
      const id = mbid(304)
      mirror.answer({ [recordingRequest(id).key]: ok({ id }) })
      const assertNotRefused = budget.assertNotRefused.bind(budget)
      let resting: Promise<void> | undefined
      replace(budget, 'assertNotRefused', (...args: Parameters<typeof assertNotRefused>): void => {
        // The cool-down begins once this miss is past the first check of it.
        resting ??= coolDown.start('musicbrainz', clock, 30_000, 'upstream 429')
        assertNotRefused(...args)
      })
      const before = snapshot()

      const res = await get(`/v1/aggregate/track?mbid=${id}`)
      await resting

      const after = snapshot()
      expect(res.body.complete).toBe(false)
      expect(mirror.seen).toHaveLength(0)
      expect(after.fleet.refused.musicbrainz).toEqual(before.fleet.refused.musicbrainz)
      expect(after.providers.musicbrainz.coolDownRefused).toBe(
        (before.providers.musicbrainz?.coolDownRefused ?? 0) + 1,
      )
    })

    it('tells a background caller that joined a refused background fetch, so it stops fetching', async (): Promise<void> => {
      const id = mbid(177)
      const piece = recordingRequest(id)
      mirror.answer({ [piece.key]: ok({ id }) })
      await get(`/v1/aggregate/track?mbid=${id}`).expect(200)
      clock += 8 * DAY_MS
      setFleetCap(5, 1)
      await fleetCap.admit('musicbrainz', true)
      // The background leader waits in admission, so the other caller joins its flight.
      const admit = fleetCap.admit.bind(fleetCap)
      let leaderAdmitting: () => void = (): void => undefined
      const admitting = new Promise<void>((resolve): void => {
        leaderAdmitting = resolve
      })
      replace(fleetCap, 'admit', async (provider: string, background: boolean) => {
        leaderAdmitting()
        await sleep(100)
        return admit(provider, background)
      })
      const refusals: MissRefusal[][] = [[], []]
      const fetch = (caller: number): ReturnType<ProxyService['fetchInternal']> =>
        proxy.fetchInternal({
          provider: 'musicbrainz',
          path: piece.path,
          query: piece.query,
          client: { clientId: `aggregate-${(clientSeq += 1)}`, createdAt: undefined },
          mode: 'normal',
          background: true,
          onRefused: (refusal: MissRefusal): void => void refusals[caller].push(refusal),
        })
      const coalesced = snapshot().providers.musicbrainz?.coalesced ?? 0

      const leader = fetch(0)
      await admitting
      const joiner = await fetch(1)

      expect(snapshot().providers.musicbrainz.coalesced).toBe(coalesced + 1)
      expect((await leader).cache).toBe('STALE')
      expect(joiner.cache).toBe('STALE')
      expect(refusals).toEqual([[{ by: 'fleet' }], [{ by: 'fleet' }]])
      expect(mirror.calls(piece.key)).toBe(1)
    })

    it('refuses mirror misses while the state store is down: a stale copy answers, nothing is charged', async (): Promise<void> => {
      const [cached, cold] = [mbid(178), mbid(179)]
      mirror.answer({
        [recordingRequest(cached).key]: ok({ id: cached }),
        [recordingRequest(cold).key]: ok({ id: cold }),
      })
      await get(`/v1/aggregate/track?mbid=${cached}`).expect(200)
      clock += 8 * DAY_MS
      // What a state-store limiter answers while the store cannot.
      const down = new RateLimiterMemory({ points: 1, duration: 60 })
      down.consume = (): Promise<never> =>
        Promise.reject(new Error('Redis connection is not ready'))
      ;(fleetCap as unknown as { limiters: FleetLimiterTable }).limiters = {
        musicbrainz: { all: down, background: down },
      }
      const charge = budget.charge.bind(budget)
      let charges = 0
      replace(budget, 'charge', async (...args: Parameters<BudgetService['charge']>) => {
        charges += 1
        return charge(...args)
      })

      const stale = await get(`/v1/aggregate/track?mbid=${cached}`)
      const missing = await get(`/v1/aggregate/track?mbid=${cold}`)

      expect(stale.body).toMatchObject({ complete: true, musicbrainz: { id: cached } })
      expect(missing.body).toMatchObject({ complete: false, retry_after: null })
      expect(charges).toBe(0)
      expect(mirror.calls(recordingRequest(cached).key)).toBe(1)
      expect(mirror.calls(recordingRequest(cold).key)).toBe(0)
    })

    it('takes no Last.fm slot for a mirror miss, and no fleet point for a Last.fm miss', async (): Promise<void> => {
      const paceLimiters = app.get<PaceLimiters>(PACE_LIMITERS)
      await paceLimiters.lastfm.delete('all')
      const admit = fleetCap.admit.bind(fleetCap)
      const admitted: string[] = []
      replace(fleetCap, 'admit', async (provider: string, background: boolean) => {
        admitted.push(provider)
        return admit(provider, background)
      })
      const id = mbid(170)
      mirror.answer({ [recordingRequest(id).key]: ok({ id }) })

      await get(`/v1/aggregate/track?mbid=${id}`).expect(200)

      expect(admitted).toEqual(['musicbrainz'])
      expect(await paceLimiters.lastfm.get('all')).toBeNull()

      // The fake mirror answers no Last.fm request; the slot is taken before that.
      await get('/v1/lastfm/2.0/?method=artist.getInfo&mbid=171&format=json')

      expect(admitted).toEqual(['musicbrainz'])
      expect((await paceLimiters.lastfm.get('all'))?.consumedPoints).toBe(1)
    })

    it('hands the point back when the upstream slot is refused', async (): Promise<void> => {
      setFleetCap(1, 1)
      const id = mbid(172)
      mirror.answer({ [recordingRequest(id).key]: ok({ id }) })
      const pacer = app.get(UpstreamPacer)
      const take = pacer.take.bind(pacer)
      let refused = false
      replace(pacer, 'take', async (provider: string): Promise<PaceOutcome> => {
        if (!refused) {
          refused = true
          return {
            waited: false,
            refusedForMs: 500,
            release: (): Promise<void> => Promise.resolve(),
          }
        }
        return take(provider)
      })

      const deferrals = (reason: 'other' | 'upstream'): Promise<number> =>
        metricValue(metrics, `aggregate_deferrals_total{kind="track",reason="${reason}"}`)
      const local = await deferrals('other')
      const upstream = await deferrals('upstream')
      const first = await get(`/v1/aggregate/track?mbid=${id}`)
      expect(mirror.calls(recordingRequest(id).key)).toBe(0)
      expect(await deferrals('other')).toBe(local + 1)
      expect(await deferrals('upstream')).toBe(upstream)

      const next = await get(`/v1/aggregate/track?mbid=${id}`)

      expect(first.body.complete).toBe(false)
      expect(next.body).toMatchObject({ complete: true, musicbrainz: { id } })
    })

    it('takes no point for a client its worker knows to be over its budget', async (): Promise<void> => {
      const clientId = `aggregate-${(clientSeq += 1)}`
      const limiters = app.get<BudgetLimiters>(BUDGET_LIMITERS)
      await limiters.burst.block(clientId, 600)
      await limiters.sustained.block(clientId, 600)
      const admit = fleetCap.admit.bind(fleetCap)
      let admits = 0
      replace(fleetCap, 'admit', async (provider: string, background: boolean) => {
        admits += 1
        return admit(provider, background)
      })
      const [a, b] = [mbid(173), mbid(174)]
      mirror.answer({
        [recordingRequest(a).key]: ok({ id: a }),
        [recordingRequest(b).key]: ok({ id: b }),
      })
      const token = mintTestToken({ clientId })

      const charged = await get(`/v1/aggregate/track?mbid=${a}`, token)
      const known = await get(`/v1/aggregate/track?mbid=${b}`, token)

      expect(charged.body.complete).toBe(false)
      expect(known.body.complete).toBe(false)
      expect(admits).toBe(1)
      expect(mirror.seen).toHaveLength(0)
    })
  })

  describe('the per-aggregate cap', (): void => {
    it('reads 12 points from the configuration, which the largest plan fits', async (): Promise<void> => {
      expect(aggregates.maxPoints).toBe(12)
      // The longest album walk: every step falls through to the next.
      const urls = [
        'https://www.deezer.com/album/1',
        'https://www.deezer.com/album/2',
        'https://www.deezer.com/album/3',
      ]
      const barcodes = ['00602547924094', '00731454820526', '00888072000000']
      const [found, a, b, group] = [mbid(101), mbid(102), mbid(103), mbid(104)]
      mirror.answer({
        [releaseRequest(mbid(100)).key]: notFound,
        [urlRequest(urls[0], 'release').key]: notFound,
        [urlRequest(urls[1], 'release').key]: notFound,
        [urlRequest(urls[2], 'release').key]: ok(linked('release', found)),
        [releaseRequest(found).key]: notFound,
        [barcodeRequest(barcodes[0]).key]: ok({ count: 0, releases: [] }),
        [barcodeRequest(barcodes[1]).key]: notFound,
        [barcodeRequest(barcodes[2]).key]: ok({ count: 2, releases: [{ id: a }, { id: b }] }),
        [releaseRequest(a).key]: notFound,
        [releaseRequest(b).key]: notFound,
        [releaseGroupRequest(group).key]: ok({ 'release-count': 0, releases: [] }),
      })

      const res = await get(
        `/v1/aggregate/album?mbid=${mbid(100)}&rgid=${group}` +
          urls.map((url) => `&url=${url}`).join('') +
          barcodes.map((barcode) => `&barcode=${barcode}`).join(''),
      )

      expect(res.body.complete).toBe(true)
      expect(Object.keys(res.body.musicbrainz.responses)).toHaveLength(11)
      expect(mirror.unexpected).toEqual([])
    })

    it('walks the rest of the plan from the cache only once the cap is spent', async (): Promise<void> => {
      aggregates.maxPoints = 2
      const urls = ['https://www.deezer.com/album/1', 'https://www.deezer.com/album/2']
      mirror.answer({
        [releaseRequest(mbid(110)).key]: notFound,
        [urlRequest(urls[0], 'release').key]: notFound,
        [urlRequest(urls[1], 'release').key]: notFound,
      })

      const res = await get(`/v1/aggregate/album?mbid=${mbid(110)}&url=${urls[0]}&url=${urls[1]}`)

      expect(res.body.complete).toBe(false)
      expect(res.body.retry_after).toBeNull()
      expect(mirror.seen).toHaveLength(2)
    })
  })

  describe('the deadline', (): void => {
    it('reads 5 seconds from the configuration', (): void => {
      expect(aggregates.deadlineMs).toBe(5000)
    })

    it('answers with what it has at the deadline, and the piece in flight is stored for the next caller', async (): Promise<void> => {
      aggregates.deadlineMs = 100
      const deadlines = (): Promise<number> =>
        metricValue(metrics, 'aggregate_deferrals_total{kind="track",reason="deadline"}')
      const initial = await deadlines()
      const id = mbid(120)
      mirror.answer({ [recordingRequest(id).key]: { ...ok({ id }), delayMs: 400 } })

      const started = Date.now()
      const late = await get(`/v1/aggregate/track?mbid=${id}`)
      const tookMs = Date.now() - started
      await storedEntries(1)
      const next = await get(`/v1/aggregate/track?mbid=${id}`)

      expect(late.body).toMatchObject({ complete: false, musicbrainz: { id: null, responses: {} } })
      expect(await deadlines()).toBe(initial + 1)
      expect(tookMs).toBeLessThan(400)
      expect(next.body).toMatchObject({ complete: true, musicbrainz: { id } })
      expect(mirror.calls(recordingRequest(id).key)).toBe(1)
    })
  })

  describe('refresh=1', (): void => {
    const id = mbid(130)
    const path = `/v1/aggregate/track?mbid=${id}`

    it('fetches every piece again, once an hour per client and item', async (): Promise<void> => {
      const token = newToken()
      mirror.answer({ [recordingRequest(id).key]: ok({ id, title: 'old' }) })
      await get(path, token).expect(200)
      mirror.answer({ [recordingRequest(id).key]: ok({ id, title: 'new' }) })

      const cached = await get(path, token)
      const refreshed = await get(`${path}&refresh=1`, token)
      const again = await get(`${path}&refresh=1&priority=low`, token)
      const otherClient = await get(`${path}&refresh=1`)

      const titleOf = (res: request.Response): string =>
        res.body.musicbrainz.responses[recordingRequest(id).key].body.title
      expect(titleOf(cached)).toBe('old')
      expect(titleOf(refreshed)).toBe('new')
      expect(titleOf(again)).toBe('new')
      expect(mirror.calls(recordingRequest(id).key)).toBe(3)
      expect(otherClient.body.complete).toBe(true)
    })

    it('keeps the cached answer when the refresh fails', async (): Promise<void> => {
      mirror.answer({ [recordingRequest(id).key]: ok({ id, title: 'old' }) })
      await get(path).expect(200)
      mirror.answer({ [recordingRequest(id).key]: { status: 503 } })

      const res = await get(`${path}&refresh=1`)

      expect(res.body).toMatchObject({ complete: true, musicbrainz: { id } })
      expect(mirror.calls(recordingRequest(id).key)).toBe(2)
    })

    it('is a normal request while the state store cannot answer', async (): Promise<void> => {
      mirror.answer({ [recordingRequest(id).key]: ok({ id }) })
      await get(path).expect(200)
      replace(stateRedis, 'set', (async (): Promise<never> => {
        throw new Error('connection refused')
      }) as unknown as typeof stateRedis.set)

      const res = await get(`${path}&refresh=1`)

      expect(res.body.complete).toBe(true)
      expect(mirror.calls(recordingRequest(id).key)).toBe(1)
    })

    it('waits for the state store no longer than the deadline', async (): Promise<void> => {
      aggregates.deadlineMs = 200
      mirror.answer({ [recordingRequest(id).key]: ok({ id }) })
      await get(path).expect(200)
      const set = stateRedis.set.bind(stateRedis) as (...args: unknown[]) => Promise<unknown>
      replace(stateRedis, 'set', (async (...args: unknown[]): Promise<unknown> => {
        if (String(args[0]).startsWith('aggrefresh:')) {
          await sleep(1000)
        }
        return set(...args)
      }) as unknown as typeof stateRedis.set)

      const started = Date.now()
      const res = await get(`${path}&refresh=1`)
      const tookMs = Date.now() - started

      expect(res.status).toBe(200)
      expect(tookMs).toBeLessThan(1000)
      expect(mirror.calls(recordingRequest(id).key)).toBe(1)
    })

    it('claims nothing for a client its budget refuses', async (): Promise<void> => {
      const clientId = `aggregate-${(clientSeq += 1)}`
      mirror.answer({ [recordingRequest(id).key]: ok({ id }) })
      await get(path).expect(200)
      replace(budget, 'refuses', (client): boolean => client.clientId === clientId)

      const res = await get(`${path}&refresh=1`, mintTestToken({ clientId }))

      expect(res.body.complete).toBe(true)
      expect(await stateRedis.keys('aggrefresh:*')).toEqual([])
      expect(mirror.calls(recordingRequest(id).key)).toBe(1)
    })

    /**
     * The refresh claims in the state store.
     * @returns Their keys.
     */
    const claims = (): Promise<string[]> => stateRedis.keys('aggrefresh:*')

    /**
     * Records the refresh claims made from here on.
     * @param delayMs - How long each claim takes to land.
     * @returns The keys claimed, each added as it lands.
     */
    const recordClaims = (delayMs = 0): string[] => {
      const claimed: string[] = []
      const set = stateRedis.set.bind(stateRedis) as (...args: unknown[]) => Promise<unknown>
      replace(stateRedis, 'set', (async (...args: unknown[]): Promise<unknown> => {
        if (!String(args[0]).startsWith('aggrefresh:')) {
          return set(...args)
        }
        await sleep(delayMs)
        const reply = await set(...args)
        if (reply === 'OK') {
          claimed.push(String(args[0]))
        }
        return reply
      }) as unknown as typeof stateRedis.set)
      return claimed
    }

    it.each([
      [
        'the fleet cap refuses it',
        async (): Promise<void> => {
          setFleetCap(1, 1)
          await fleetCap.admit('musicbrainz', false)
        },
      ],
      [
        'the mirror rests',
        (): Promise<void> => coolDown.start('musicbrainz', clock, 60_000, 'upstream 429'),
      ],
      ['the budget refuses it', async (): Promise<void> => refuseBudget(12, 1)],
    ])(
      'gives the hour back when %s and the cached entry answers',
      async (_label, refuse): Promise<void> => {
        mirror.answer({ [recordingRequest(id).key]: ok({ id }) })
        await get(path).expect(200)
        await refuse()
        const claimed = recordClaims()

        const res = await get(`${path}&refresh=1`)

        expect(res.body).toMatchObject({ complete: true, musicbrainz: { id } })
        expect(mirror.calls(recordingRequest(id).key)).toBe(1)
        expect(claimed).toHaveLength(1)
        await eventually(async (): Promise<boolean> => (await claims()).length === 0)
      },
    )

    it('gives the hour back when the mirror rests and nothing is cached', async (): Promise<void> => {
      await coolDown.start('musicbrainz', clock, 60_000, 'upstream 429')
      const claimed = recordClaims()

      const res = await get(`${path}&refresh=1`)

      expect(res.body.complete).toBe(false)
      expect(mirror.seen).toEqual([])
      expect(claimed).toHaveLength(1)
      await eventually(async (): Promise<boolean> => (await claims()).length === 0)
    })

    it('gives the hour back before it answers, so the next refresh can claim it', async (): Promise<void> => {
      await coolDown.start('musicbrainz', clock, 60_000, 'upstream 429')
      const del = stateRedis.del.bind(stateRedis) as (...args: unknown[]) => Promise<number>
      replace(stateRedis, 'del', (async (...args: unknown[]): Promise<number> => {
        await sleep(50)
        return del(...args)
      }) as unknown as typeof stateRedis.del)

      await get(`${path}&refresh=1`).expect(200)

      expect(await claims()).toEqual([])
    })

    it('keeps the hour once the refresh charged a miss, also at 0 points', async (): Promise<void> => {
      mirror.answer({ [recordingRequest(id).key]: ok({ id }) })
      await get(path).expect(200)
      // The budget limiter is unavailable: the miss is let through at 0 points.
      const limiters = app.get<BudgetLimiters>(BUDGET_LIMITERS)
      replace(limiters.sustained, 'consume', async (): Promise<never> => {
        throw new Error('Connection is closed.')
      })
      const charged = snapshot().providers.musicbrainz.budgetPointsCharged

      const res = await get(`${path}&refresh=1`)

      expect(res.body).toMatchObject({ complete: true, musicbrainz: { id } })
      expect(mirror.calls(recordingRequest(id).key)).toBe(2)
      expect(snapshot().providers.musicbrainz.budgetPointsCharged).toBe(charged)
      expect(await claims()).toHaveLength(1)
    })

    it("leaves the first refresh's claim to a second one within the hour", async (): Promise<void> => {
      const token = newToken()
      mirror.answer({ [recordingRequest(id).key]: ok({ id }) })
      await get(path, token).expect(200)
      await get(`${path}&refresh=1`, token).expect(200)
      const first = await claims()

      const again = await get(`${path}&refresh=1`, token)

      expect(again.body).toMatchObject({ complete: true, musicbrainz: { id } })
      expect(mirror.calls(recordingRequest(id).key)).toBe(2)
      expect(first).toHaveLength(1)
      expect(await claims()).toEqual(first)
    })

    it('gives back a claim that lands after the deadline', async (): Promise<void> => {
      aggregates.deadlineMs = 200
      mirror.answer({ [recordingRequest(id).key]: ok({ id }) })
      await get(path).expect(200)
      const claimed = recordClaims(400)

      const res = await get(`${path}&refresh=1`)
      await eventually((): boolean => claimed.length === 1)

      expect(res.status).toBe(200)
      expect(mirror.calls(recordingRequest(id).key)).toBe(1)
      await eventually(async (): Promise<boolean> => (await claims()).length === 0)
    })
  })

  describe('refusals', (): void => {
    it('answers the shared 404 for /v1/musicbrainz/..., byte for byte as for an unknown provider', async (): Promise<void> => {
      const unknown = await get('/v1/nonexistent/ws/2/artist/x')
      const mirrorRoute = await get(`/v1/musicbrainz/ws/2/artist/${mbid(140)}?inc=aliases`)
      const head = await request(app.getHttpServer() as Parameters<typeof request>[0])
        .head(`/v1/musicbrainz/ws/2/artist/${mbid(140)}`)
        .set('Authorization', bearer(newToken()))

      expect(mirrorRoute.status).toBe(404)
      expect(mirrorRoute.text).toBe(unknown.text)
      expect(head.status).toBe(404)
      expect(mirror.seen).toEqual([])
    })

    it('answers the shared 404 for another kind', async (): Promise<void> => {
      const unknown = await get('/v1/nonexistent/x')

      for (const path of [
        `/v1/aggregate/label?mbid=${mbid(141)}`,
        `/v1/aggregate/Album?mbid=${mbid(141)}`,
        `/v1/aggregate/album/x?mbid=${mbid(141)}`,
      ]) {
        const res = await get(path)
        expect([path, res.status, res.text]).toEqual([path, 404, unknown.text])
      }
    })

    it('answers 400 to a URL carrying credentials, never repeating them', async (): Promise<void> => {
      const url = 'https://open.spotify.com/album/1?access_token=secret-value'

      const res = await get(`/v1/aggregate/album?url=${encodeURIComponent(url)}`)

      expect(res.status).toBe(400)
      expect(res.body.message).toContain("'url'")
      expect(res.text).not.toContain('secret-value')
      expect(mirror.seen).toEqual([])
    })

    it('answers 400 naming the parameter, never its value', async (): Promise<void> => {
      const res = await get('/v1/aggregate/track?isrc=NOT-AN-ISRC-AT-ALL')

      expect(res.status).toBe(400)
      expect(res.body.message).toContain("'isrc'")
      expect(res.text).not.toContain('NOT-AN-ISRC')
      expect(mirror.seen).toEqual([])
    })

    it('needs the proxy token', async (): Promise<void> => {
      const res = await request(app.getHttpServer() as Parameters<typeof request>[0]).get(
        `/v1/aggregate/artist?mbid=${mbid(142)}`,
      )

      expect(res.status).toBe(401)
    })
  })

  it('counts aggregates by kind and completeness', async (): Promise<void> => {
    const id = mbid(150)
    mirror.answer({ [artistRequest(id).key]: ok({ id }) })
    const before = snapshot().aggregate.total.artist?.complete ?? 0

    await get(`/v1/aggregate/artist?mbid=${id}`).expect(200)

    expect(snapshot().aggregate.total.artist.complete).toBe(before + 1)
  })

  describe('the test environment', (): void => {
    it('drops a MUSICBRAINZ_BASE_URL the developer exported, so the fake mirror answers', (): void => {
      process.env.MUSICBRAINZ_BASE_URL = 'http://mirror.internal:5000'

      setupTestEnv()

      expect(process.env.MUSICBRAINZ_BASE_URL).toBeUndefined()
    })
  })
})
