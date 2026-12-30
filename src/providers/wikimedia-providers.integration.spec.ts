import type { INestApplication } from '@nestjs/common'
import type RedisMock from 'ioredis-mock'
import { clearCoolDowns, createTestApp } from '../../test/app-factory.js'
import { authedRequest } from '../../test/auth-helper.js'
import { setupTestEnv } from '../../test/setup-env.js'
import type { FetchFn } from '../proxy/upstream-client.js'
import {
  MAX_PACE_WAIT_MS,
  PACE_LIMITERS,
  type PaceLimiters,
  UpstreamPacer,
} from '../proxy/upstream-pacer.js'

setupTestEnv()

const DAY = 86_400

/** An upstream that records the URLs it was sent and answers as scripted. */
class Upstream {
  readonly urls: string[] = []
  body = '{"batchcomplete":"","query":{"pages":{"1":{"pageid":1,"title":"A","extract":"A band."}}}}'
  /** The `Retry-After` of a 429; unset, the upstream answers. */
  retryAfter: string | undefined
  readonly fetch: FetchFn = async (input, init): Promise<Response> => {
    this.urls.push(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    )
    if (this.retryAfter !== undefined) {
      return new Response('', { status: 429, headers: { 'retry-after': this.retryAfter } })
    }
    return new Response(init?.method === 'HEAD' ? null : this.body, {
      status: 200,
      // What Wikimedia sends on every API answer.
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'private, must-revalidate, max-age=0',
      },
    })
  }
}

describe('wikipedia and wikidata through the proxy', (): void => {
  let app: INestApplication
  let redis: InstanceType<typeof RedisMock>
  let pacer: UpstreamPacer
  const upstream = new Upstream()
  let seq = 0

  /**
   * The request Music Assistant sends for an article's lead, with a fresh title
   * unless one is given.
   */
  const lead = (language = 'en', title = `Band ${(seq += 1)}`): string =>
    `/v1/wikipedia/${language}/w/api.php?` +
    new URLSearchParams({
      action: 'query',
      prop: 'extracts',
      exintro: 'true',
      explaintext: 'true',
      redirects: '1',
      titles: title,
      format: 'json',
    }).toString()
  /** The request Music Assistant sends for an entity's Wikipedia titles. */
  const sitelinks = (): string =>
    `/v1/wikidata/w/api.php?action=wbgetentities&ids=Q${(seq += 1)}` +
    '&props=sitelinks&sitefilter=dewiki%7Cenwiki&format=json'

  beforeAll(async (): Promise<void> => {
    ;({ app, redis } = await createTestApp({ upstreamFetch: upstream.fetch }))
    pacer = app.get(UpstreamPacer)
    pacer.maxWaitMs = 0
  })

  afterAll(async (): Promise<void> => {
    pacer.maxWaitMs = MAX_PACE_WAIT_MS
    if (app) await app.close()
  })

  beforeEach(async (): Promise<void> => {
    upstream.urls.length = 0
    upstream.retryAfter = undefined
    upstream.body =
      '{"batchcomplete":"","query":{"pages":{"1":{"pageid":1,"title":"A","extract":"A band."}}}}'
    await redis.flushall()
    await clearCoolDowns(app)
    // The rate is a shared limiter that outlives a test; start each one with it unused.
    await app.get<PaceLimiters>(PACE_LIMITERS).wikimedia.delete('all')
  })

  const api = (): ReturnType<typeof authedRequest> => authedRequest(app)

  it("fetches an article's lead from its language's host and keeps it 30 days", async (): Promise<void> => {
    const path = lead('de', 'Die Ärzte')
    const first = await api().get(path)
    const second = await api().get(path)

    expect([first.status, second.status]).toEqual([200, 200])
    expect([first.headers['x-cache'], second.headers['x-cache']]).toEqual(['MISS', 'HIT'])
    expect(first.headers['cache-control']).toBe(`private, max-age=${30 * DAY}`)
    expect(upstream.urls).toEqual([
      'https://de.wikipedia.org/w/api.php?action=query&exintro=true&explaintext=true' +
        '&format=json&prop=extracts&redirects=1&titles=Die+%C3%84rzte',
    ])
  })

  it("fetches an entity's sitelinks from Wikidata and keeps them 30 days", async (): Promise<void> => {
    upstream.body =
      '{"entities":{"Q1":{"type":"item","id":"Q1","sitelinks":{"enwiki":{"site":"enwiki","title":"A","badges":[]}}}},"success":1}'
    const path = sitelinks()

    const res = await api().get(path)

    expect(res.headers['cache-control']).toBe(`private, max-age=${30 * DAY}`)
    expect(upstream.urls).toEqual([
      `https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&ids=${new URL(path, 'http://x').searchParams.get('ids')}&props=sitelinks&sitefilter=dewiki%7Cenwiki`,
    ])
  })

  it('keeps one entry per language, and one for every order of the same parameters', async (): Promise<void> => {
    const english = lead('en', 'Muse')
    const [, query] = english.split('?')
    const reversed = new URLSearchParams([...new URLSearchParams(query)].reverse()).toString()

    await api().get(english).expect(200)
    const reordered = await api().get(`/v1/wikipedia/en/w/api.php?${reversed}`)
    const dutch = await api().get(lead('nl', 'Muse'))

    expect(reordered.headers['x-cache']).toBe('HIT')
    expect(dutch.headers['x-cache']).toBe('MISS')
    expect(upstream.urls.map((url) => new URL(url).host)).toEqual([
      'en.wikipedia.org',
      'nl.wikipedia.org',
    ])
  })

  it.each([
    ['an unlisted language', lead('xx')],
    ['a host in the language segment', lead('en.evil.example')],
    ['a language in capitals', lead('EN')],
    ['an edit', lead().replace('action=query', 'action=edit')],
    ['a second action', `${lead()}&action=login`],
    ['an array action', lead().replace('action=', 'action[]=')],
    ['an action in capitals', lead().replace('action=', 'ACTION=')],
    ['an encoded action', lead().replace('action=query', 'act%69on=edit')],
    ['two titles', lead('en', 'Radiohead|Muse')],
    ['an extra parameter', `${lead()}&callback=f`],
    ['a Wikidata edit', sitelinks().replace('wbgetentities', 'wbeditentity')],
    ['two Wikidata ids', sitelinks().replace('&props', '%7CQ1&props')],
  ])('refuses %s with the shared 404, without fetching it', async (_label, path): Promise<void> => {
    const unknown = await api().get('/v1/nope/w/api.php')

    const res = await api().get(path)

    expect(res.status).toBe(404)
    expect(res.text).toBe(unknown.text)
    expect(upstream.urls).toEqual([])
  })

  it.each([
    [
      'a missing article',
      lead,
      '{"batchcomplete":"","query":{"pages":{"-1":{"ns":0,"title":"A","missing":""}}}}',
    ],
    ['a missing entity', sitelinks, '{"entities":{"Q1":{"id":"Q1","missing":""}},"success":1}'],
    [
      'an entity without the sitelinks asked for',
      sitelinks,
      '{"entities":{"Q1":{"type":"item","id":"Q1","sitelinks":{}}},"success":1}',
    ],
  ])('keeps %s a day, with no stale window', async (_label, path, body): Promise<void> => {
    upstream.body = body

    const res = await api().get(path())

    expect(res.status).toBe(200)
    expect(res.text).toBe(body)
    expect(res.headers['cache-control']).toBe(`private, max-age=${DAY}`)
    const [key] = await redis.keys('mapx:v4:*')
    expect(await redis.ttl(key)).toBeLessThanOrEqual(DAY)
  })

  it('keeps an article without a lead 30 days, like any answer', async (): Promise<void> => {
    upstream.body =
      '{"batchcomplete":"","query":{"pages":{"1":{"pageid":1,"title":"A","extract":""}}}}'

    const res = await api().get(lead())

    expect(res.headers['cache-control']).toBe(`private, max-age=${30 * DAY}`)
  })

  it.each([
    ['a rate limit', 'ratelimited', 429],
    ['another error', 'internal_api_error_DBQueryError', 503],
  ])(
    'answers %s in a 200 with the status it stands for and stores nothing',
    async (_label, code, status): Promise<void> => {
      upstream.body = `{"error":{"code":"${code}","info":"…"},"servedby":"mw1"}`

      const res = await api().get(lead())

      expect(res.status).toBe(status)
      expect(res.headers['cache-control']).toBe('no-store')
      expect(await redis.keys('mapx:v4:*')).toHaveLength(0)
    },
  )

  it('answers a HEAD, which has no body to read an error from', async (): Promise<void> => {
    await api().head(lead()).expect(200)
  })

  it.each([
    ['Wikipedia', lead, sitelinks],
    ['Wikidata', sitelinks, lead],
  ])('rests both providers when %s answers 429', async (_label, limited, other): Promise<void> => {
    upstream.retryAfter = '30'
    await api().get(limited()).expect(429)
    upstream.retryAfter = undefined

    await api().get(other()).expect(429)

    expect(upstream.urls).toHaveLength(1)
  })

  it('refuses a Range request, which would take no upstream slot', async (): Promise<void> => {
    const res = await api().get(lead()).set('Range', 'bytes=0-10')

    expect(res.status).toBe(404)
    expect(upstream.urls).toEqual([])
  })

  it('sends Wikipedia and Wikidata misses under one rate of 3 a second', async (): Promise<void> => {
    await api().get(lead()).expect(200)
    await api().get(sitelinks()).expect(200)
    await api().get(lead('fr')).expect(200)

    const wikidata = await api().get(sitelinks())
    const wikipedia = await api().get(lead())

    expect([wikidata.status, wikipedia.status]).toEqual([429, 429])
    expect(upstream.urls).toHaveLength(3)
  })
})
