import { metricValue } from '../../test/metric-value.js'
import { type INestApplication, Logger } from '@nestjs/common'
import type RedisMock from 'ioredis-mock'
import request from 'supertest'
import { createTestApp, fakeTokenEndpoint } from '../../test/app-factory.js'
import { authedRequest } from '../../test/auth-helper.js'
import { setupTestEnv } from '../../test/setup-env.js'
import { MetricsService } from '../metrics/metrics.service.js'
import type { FetchFn } from '../proxy/upstream-client.js'
import { MAX_TOKEN_LENGTH } from './token-endpoint.client.js'
import type { MinterClock } from './client-credentials.minter.js'
import { ProxyService } from '../proxy/proxy.service.js'
import { MINTER_CLOCK, MinterRegistry } from './minter.registry.js'
import { FORCED_REFRESH_MIN_INTERVAL_MS } from './client-credentials.minter.js'

setupTestEnv()

/** A clock that moves only when told to; its timers never fire. */
class ManualClock implements MinterClock {
  time = Date.now()
  now(): number {
    return this.time
  }
  setTimer(): number {
    return 0
  }
  clearTimer(): void {}
}

/** A switchable token endpoint that records every token it issued. */
class TokenEndpoint {
  readonly issued: string[] = []
  failing = false
  /** When set, every exchange hands back this same token. */
  fixed: string | undefined = undefined
  private readonly issue = fakeTokenEndpoint({ tokens: this.issued })
  readonly fetch: FetchFn = async (input, init) => {
    if (this.failing) {
      return new Response('{"error":"server_error"}', { status: 503 })
    }
    if (this.fixed !== undefined) {
      return new Response(JSON.stringify({ access_token: this.fixed, expires_in: 3600 }), {
        status: 200,
      })
    }
    return this.issue(input, init)
  }
}

/** An upstream that records the Authorization it was sent and answers as scripted. */
class Upstream {
  readonly authorizations: Array<string | undefined> = []
  respond: (authorization: string | undefined) => Response | Promise<Response> = (): Response =>
    new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
  readonly fetch: FetchFn = async (_input, init) => {
    const authorization = (init?.headers as Record<string, string> | undefined)?.authorization
    this.authorizations.push(authorization)
    return await this.respond(authorization)
  }
}

/**
 * Lets queued work (a bootstrap token exchange) finish.
 * @param condition - What to wait for.
 */
async function until(condition: () => boolean): Promise<void> {
  // Real time, not a number of ticks: a slow CI runner can need thousands.
  const deadline = performance.now() + 5000
  while (!condition()) {
    if (performance.now() > deadline) {
      throw new Error('condition never held')
    }
    await new Promise((resolve): void => void setImmediate(resolve))
  }
}

describe('minted app tokens through the proxy', (): void => {
  let app: INestApplication
  let redis: InstanceType<typeof RedisMock>
  let minters: MinterRegistry
  const clock = new ManualClock()
  const tokens = new TokenEndpoint()
  const upstream = new Upstream()
  const logged: string[] = []
  const restoreLogger: Array<() => void> = []
  let pathSeq = 0
  const freshPath = (): string => `/v1/spotify/v1/albums/album${(pathSeq += 1)}`

  /**
   * Renders a logger argument the way a log line would carry it, objects
   * included, so a token nested in a context object is still seen.
   * @param arg - One argument.
   * @returns Its text.
   */
  const render = (arg: unknown): string => {
    if (arg instanceof Error) return `${arg.message} ${arg.stack ?? ''}`
    if (typeof arg === 'string') return arg
    try {
      return JSON.stringify(arg) ?? String(arg)
    } catch {
      return String(arg)
    }
  }

  beforeAll(async (): Promise<void> => {
    // Everything any Nest Logger writes. (pino-http request logging is off in
    // tests, and the proxy never logs headers.)
    for (const level of ['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const) {
      const original = Logger.prototype[level]
      Logger.prototype[level] = function capture(this: Logger, ...args: unknown[]): void {
        logged.push(args.map(render).join(' '))
      }
      restoreLogger.push((): void => {
        Logger.prototype[level] = original
      })
    }
    ;({ app, redis } = await createTestApp({
      upstreamFetch: upstream.fetch,
      tokenFetch: tokens.fetch,
      overrides: (builder) => builder.overrideProvider(MINTER_CLOCK).useValue(clock),
    }))
    minters = app.get(MinterRegistry)
    await until(() => minters.states().spotify === 'ok' && minters.states().tidal === 'ok')
  })

  afterAll(async (): Promise<void> => {
    if (app) await app.close()
    for (const restore of restoreLogger) restore()
  })

  // Every test starts from a working endpoint and freshly minted tokens, so no
  // test depends on what an earlier one did to the clock or the minters.
  beforeEach(async (): Promise<void> => {
    upstream.authorizations.length = 0
    upstream.respond = (): Response =>
      new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    tokens.failing = false
    tokens.fixed = undefined
    await minters.minter('spotify')?.refreshNow()
    await minters.minter('tidal')?.refreshNow()
    expect(minters.states()).toEqual({ spotify: 'ok', tidal: 'ok' })
  })

  const api = (): ReturnType<typeof authedRequest> => authedRequest(app)
  const metrics = (): {
    providers: Record<string, { minterForcedRefresh?: number } | undefined>
    minters: Record<string, { minterRefreshOk: number; minterRefreshFailed: number }>
  } => app.get(MetricsService).snapshot() as never
  /** Moves past the forced-refresh floor, so a 401 may force a refresh. */
  const pastForcedRefreshFloor = (): void => {
    clock.time += FORCED_REFRESH_MIN_INTERVAL_MS + 1000
  }

  it('sends the current minted token as the bearer on a miss', async (): Promise<void> => {
    const res = await api().get(freshPath())

    expect(res.status).toBe(200)
    expect(upstream.authorizations).toEqual([`Bearer ${minters.current('spotify')}`])
  })

  it('sends it on a HEAD miss too', async (): Promise<void> => {
    const res = await api().head(freshPath())

    expect(res.status).toBe(200)
    expect(upstream.authorizations).toEqual([`Bearer ${minters.current('spotify')}`])
  })

  it('refuses a Range request, as for any credentialed provider', async (): Promise<void> => {
    const res = await api().get(freshPath()).set('Range', 'bytes=0-1')

    expect(res.status).toBe(404)
    expect(upstream.authorizations).toHaveLength(0)
  })

  it('keeps the token out of the response and the stored entry when the upstream echoes it', async (): Promise<void> => {
    upstream.respond = (authorization): Response =>
      new Response(JSON.stringify({ echoed: authorization }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-echo': authorization ?? '' },
      })
    const token = minters.current('spotify') ?? ''
    expect(token).not.toBe('')
    await redis.flushall()

    const res = await api().get(freshPath())

    expect(res.status).toBe(200)
    expect(res.text).toContain('REDACTED')
    expect(res.text).not.toContain(token)
    expect(JSON.stringify(res.headers)).not.toContain(token)
    const keys = await redis.keys('*')
    expect(keys.length).toBeGreaterThan(0)
    const stored = (
      await Promise.all(
        keys.map(async (key) =>
          Object.values(await redis.hgetallBuffer(key))
            .map((value) => value.toString('utf8'))
            .join('\n'),
        ),
      )
    ).join('\n')
    expect(stored).toContain('REDACTED')
    expect(stored).not.toContain(token)
  })

  it('masks an escaped echo of a token that rotated out while its request was in flight', async (): Promise<void> => {
    // While the upstream takes its time, spotify rotates once and tidal six
    // times: the sent token is retired and pushed past the recent-history
    // window, but the in-flight request still holds it.
    upstream.respond = async (authorization): Promise<Response> => {
      const sent = (authorization ?? '').replace(/^Bearer /, '')
      await minters.minter('spotify')?.refreshNow()
      for (let n = 0; n < 6; n += 1) await minters.minter('tidal')?.refreshNow()
      const escaped = [...sent].map((char) => `%${char.charCodeAt(0).toString(16)}`).join('')
      return new Response(`{"t":"${escaped}"}`, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const res = await api().get(freshPath())

    const sent = (upstream.authorizations[0] ?? '').replace(/^Bearer /, '')
    expect(sent).not.toBe('')
    expect(minters.current('spotify')).not.toBe(sent)
    expect(res.text).toBe(`{"t":"REDACTED"}`)
  })

  it('logs a refused token without the body the upstream refused it with', async (): Promise<void> => {
    // The body is never logged: it may quote the token, or the request.
    let long = ''
    while (long.length < MAX_TOKEN_LENGTH) long += Math.random().toString(36).slice(2)
    tokens.fixed = long.slice(0, MAX_TOKEN_LENGTH)
    await minters.minter('spotify')?.refreshNow()
    const token = minters.current('spotify') ?? ''
    expect(token).toHaveLength(MAX_TOKEN_LENGTH)
    const escaped = [...token].map((char) => `\\u00${char.charCodeAt(0).toString(16)}`).join('')
    upstream.respond = (): Response => new Response(`{"t":"${escaped}"}`, { status: 403 })
    const loggedBefore = logged.length

    const res = await api().get(freshPath())

    expect(res.status).toBe(502)
    const lines = logged.slice(loggedBefore)
    const auth = lines.find((line) => line.includes('check the configured credential')) ?? ''
    expect(auth).toContain('<- upstream 403')
    expect(lines.join('\n')).not.toContain('{"t":')
    expect(lines.join('\n')).not.toContain('\\u00')
  })

  it('still serves a cached entry while the token endpoint fails, and 502s a miss', async (): Promise<void> => {
    const cached = freshPath()
    await api().get(cached).expect(200)
    const failedBefore = metrics().minters['spotify']?.minterRefreshFailed ?? 0
    tokens.failing = true
    // The token expires, and the refresh that should replace it fails.
    clock.time += 3601 * 1000
    await minters.minter('spotify')?.refreshNow()

    expect(minters.states().spotify).toBe('no-token')
    expect(metrics().minters['spotify']?.minterRefreshFailed).toBe(failedBefore + 1)
    expect(logged.join('\n')).toContain(
      'spotify app token refresh failed: token endpoint answered 503',
    )
    const hit = await api().get(cached)
    const miss = await api().get(freshPath())
    expect(hit.status).toBe(200)
    expect(hit.headers['x-cache']).toBe('HIT')
    expect(miss.status).toBe(502)
    expect(miss.body).toEqual({ error: 'Upstream request failed' })
    expect(upstream.authorizations).toHaveLength(1)
  })

  it('serves an expired entry as STALE while there is no token, instead of the 502', async (): Promise<void> => {
    const cached = freshPath()
    await api().get(cached).expect(200)
    tokens.failing = true
    clock.time += 3601 * 1000
    await minters.minter('spotify')?.refreshNow()
    expect(minters.states().spotify).toBe('no-token')
    // Past the entry's 30-day freshness, inside its stale window.
    const proxy = app.get(ProxyService)
    const realNow = proxy.now
    proxy.now = (): number => Date.now() + 31 * 86_400_000
    try {
      const res = await api().get(cached)

      expect(res.status).toBe(200)
      expect(res.headers['x-cache']).toBe('STALE')
      expect(res.body).toEqual({ ok: true })
      expect(upstream.authorizations).toHaveLength(1)
    } finally {
      proxy.now = realNow
    }
  })

  it('answers "no token" exactly as it answers "token refused"', async (): Promise<void> => {
    pastForcedRefreshFloor()
    upstream.respond = (): Response => new Response('{"error":"invalid_token"}', { status: 401 })
    tokens.fixed = minters.current('spotify')
    const refused = await api().get(freshPath())
    tokens.fixed = undefined
    tokens.failing = true
    clock.time += 3601 * 1000
    await minters.minter('spotify')?.refreshNow()
    expect(minters.states().spotify).toBe('no-token')

    const missing = await api().get(freshPath())

    // Everything a client can see, apart from per-response noise.
    const visible = (res: request.Response): unknown => ({
      status: res.status,
      body: res.text,
      headers: Object.fromEntries(
        Object.entries(res.headers).filter(([name]) => !['date', 'etag'].includes(name)),
      ),
    })
    expect(refused.status).toBe(502)
    expect(visible(missing)).toEqual(visible(refused))
  })

  it('charges nothing for a miss it cannot fetch for want of a token', async (): Promise<void> => {
    // The budget is one per client across all providers: charging for these
    // 502s would let a Spotify token outage spend the allowance for the rest.
    const charged = (): number =>
      (
        app.get(MetricsService).snapshot() as {
          providers: Record<string, { budgetPointsCharged?: number } | undefined>
        }
      ).providers.spotify?.budgetPointsCharged ?? 0
    tokens.failing = true
    clock.time += 3601 * 1000
    await minters.minter('spotify')?.refreshNow()
    expect(minters.states().spotify).toBe('no-token')
    const before = charged()
    const sent = upstream.authorizations.length

    const first = await api().get(freshPath())
    const second = await api().get(freshPath())

    expect(first.status).toBe(502)
    expect(second.status).toBe(502)
    expect(upstream.authorizations).toHaveLength(sent)
    expect(charged()).toBe(before)

    // With a token again, a miss is fetched and charged as usual.
    tokens.failing = false
    upstream.respond = (): Response =>
      new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    await minters.minter('spotify')?.refreshNow()
    expect(minters.states().spotify).not.toBe('no-token')

    await api().get(freshPath()).expect(200)

    expect(charged()).toBe(before + 2)
  })

  it('masks a token echoed with JSON-escaped slashes', async (): Promise<void> => {
    tokens.fixed = `slashed/token-${Math.random().toString(36).slice(2)}/abcdef`
    await minters.minter('spotify')?.refreshNow()
    const token = minters.current('spotify') ?? ''
    expect(token).toContain('/')
    upstream.respond = (): Response =>
      new Response(`{"t":"${token.replaceAll('/', '\\/')}"}`, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })

    const res = await api().get(freshPath())

    expect(res.status).toBe(200)
    expect((res.body as { t: string }).t).not.toBe(token)
    expect(res.text).toContain('REDACTED')
  })

  it('on a 401 refreshes the token once and retries with the new one', async (): Promise<void> => {
    const attempts = (): Promise<number> =>
      metricValue(
        app.get(MetricsService),
        'upstream_request_duration_seconds_count{provider="spotify"}',
      )
    const initial = await attempts()
    pastForcedRefreshFloor()
    const stale = minters.current('spotify')
    upstream.respond = (authorization): Response =>
      authorization === `Bearer ${stale}`
        ? new Response('{"error":"invalid_token"}', { status: 401 })
        : new Response('{"ok":true}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
    const before = metrics().providers['spotify']?.minterForcedRefresh ?? 0

    const res = await api().get(freshPath())

    expect(res.status).toBe(200)
    expect(upstream.authorizations).toEqual([
      `Bearer ${stale}`,
      `Bearer ${minters.current('spotify')}`,
    ])
    expect(await attempts()).toBe(initial + 2)
    expect(minters.current('spotify')).not.toBe(stale)
    expect(metrics().providers['spotify']?.minterForcedRefresh).toBe(before + 1)
  })

  it('counts one forced refresh for concurrent 401s on the same token', async (): Promise<void> => {
    pastForcedRefreshFloor()
    const stale = minters.current('spotify')
    upstream.respond = (authorization): Response =>
      authorization === `Bearer ${stale}`
        ? new Response('{"error":"invalid_token"}', { status: 401 })
        : new Response('{"ok":true}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
    const before = metrics().providers['spotify']?.minterForcedRefresh ?? 0
    const issued = tokens.issued.length

    const responses = await Promise.all([
      api().get(freshPath()),
      api().get(freshPath()),
      api().get(freshPath()),
    ])

    for (const res of responses) expect(res.status).toBe(200)
    expect(tokens.issued.length).toBe(issued + 1)
    expect(metrics().providers['spotify']?.minterForcedRefresh).toBe(before + 1)
  })

  it('answers a second 401 with the proxy-owned 502 and does not cache it', async (): Promise<void> => {
    pastForcedRefreshFloor()
    upstream.respond = (): Response => new Response('{"error":"invalid_token"}', { status: 401 })
    const path = freshPath()

    const res = await api().get(path)

    expect(res.status).toBe(502)
    expect(upstream.authorizations).toHaveLength(2)
    upstream.authorizations.length = 0
    await api().get(path)
    expect(upstream.authorizations.length).toBeGreaterThan(0)
  })

  it('retries with a token another request already minted, without forcing a refresh', async (): Promise<void> => {
    const stale = minters.current('spotify')
    const forcedBefore = metrics().providers['spotify']?.minterForcedRefresh ?? 0
    // While this request waits on its 401, another request's refresh replaces
    // the token. The forced-refresh floor has not passed, so only reusing the
    // newer token can save this request.
    upstream.respond = async (authorization): Promise<Response> => {
      if (authorization === `Bearer ${stale}`) {
        await minters.minter('spotify')?.refreshNow()
        return new Response('{"error":"invalid_token"}', { status: 401 })
      }
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const res = await api().get(freshPath())

    expect(res.status).toBe(200)
    expect(upstream.authorizations).toEqual([
      `Bearer ${stale}`,
      `Bearer ${minters.current('spotify')}`,
    ])
    expect(metrics().providers['spotify']?.minterForcedRefresh ?? 0).toBe(forcedBefore)
  })

  it('does not retry when the refresh hands back the token that was refused', async (): Promise<void> => {
    pastForcedRefreshFloor()
    const stale = minters.current('spotify') ?? ''
    tokens.fixed = stale
    upstream.respond = (): Response => new Response('{"error":"invalid_token"}', { status: 401 })
    const issued = tokens.issued.length

    const res = await api().get(freshPath())

    expect(res.status).toBe(502)
    expect(upstream.authorizations).toEqual([`Bearer ${stale}`])
    expect(minters.current('spotify')).toBe(stale)
    expect(tokens.issued.length).toBe(issued)
  })

  it('does not force a refresh within the floor after the last exchange', async (): Promise<void> => {
    upstream.respond = (): Response => new Response('{}', { status: 401 })
    const issued = tokens.issued.length

    const res = await api().get(freshPath())

    expect(res.status).toBe(502)
    expect(upstream.authorizations).toHaveLength(1)
    expect(tokens.issued.length).toBe(issued)
  })

  it('does not retry a 403', async (): Promise<void> => {
    pastForcedRefreshFloor()
    upstream.respond = (): Response => new Response('{}', { status: 403 })
    const issued = tokens.issued.length

    const res = await api().get(freshPath())

    expect(res.status).toBe(502)
    expect(upstream.authorizations).toHaveLength(1)
    expect(tokens.issued.length).toBe(issued)
  })

  it('reports each minter on the heartbeat and counts refreshes', async (): Promise<void> => {
    const res = await request(app.getHttpServer() as Parameters<typeof request>[0])
      .get('/__heartbeat__')
      .expect(200)

    expect(res.body).toMatchObject({ 'minter.spotify': 'ok', 'minter.tidal': 'ok' })
    expect(metrics().minters['spotify']?.minterRefreshOk).toBeGreaterThan(0)
  })

  // Last on purpose: it reads everything the tests above logged, the failure,
  // 401 and refresh paths included.
  it('never wrote any minted token to a log', (): void => {
    const all = logged.join('\n')
    expect(logged.length).toBeGreaterThan(0)
    expect(tokens.issued.length).toBeGreaterThan(2)
    for (const issued of tokens.issued) {
      expect(all).not.toContain(issued)
    }
  })
})
