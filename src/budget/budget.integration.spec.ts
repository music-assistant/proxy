import type { INestApplication } from '@nestjs/common'
import type RedisMock from 'ioredis-mock'
import request from 'supertest'
import { createTestApp } from '../../test/app-factory.js'
import { bearer, mintTestToken } from '../../test/auth-helper.js'
import { setupTestEnv } from '../../test/setup-env.js'
import { MetricsService } from '../metrics/metrics.service.js'
import { ProxyService } from '../proxy/proxy.service.js'
import type { FetchFn } from '../proxy/upstream-client.js'
import { BUDGET_EXHAUSTED_MESSAGE } from './budget-exhausted.exception.js'
import { BUDGET_LIMITERS, type BudgetLimiters } from './budget-limiters.js'

setupTestEnv()

const DAY = 86_400

/**
 * What a miss costs on the providers these specs use (lrclib and itunes): their
 * policy rows charge 1 point, before the reputation ramp.
 */
const MISS_COST = 1

/** A promise with its resolver, to hold one side of a race until the other arrives. */
interface Gate {
  promise: Promise<void>
  open: () => void
}

/**
 * Makes a closed gate.
 * @returns The gate.
 */
function gate(): Gate {
  let open!: () => void
  const promise = new Promise<void>((resolve): void => {
    open = resolve
  })
  return { promise, open }
}

/**
 * Waits until a condition holds, checking on every macrotask.
 * @param condition - The condition.
 * @param what - Named in the error if it never holds.
 * @returns Nothing.
 */
async function until(condition: () => boolean, what: string): Promise<void> {
  // Real time, not a number of ticks: a slow CI runner can need thousands.
  const deadline = performance.now() + 5000
  while (!condition()) {
    if (performance.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`)
    }
    await new Promise((resolve): void => void setImmediate(resolve))
  }
}

/**
 * A fake upstream that answers every request with a small JSON body, counts
 * what it was asked, and can be held until the test opens its gate.
 */
class CountingUpstream {
  calls = 0
  status = 200
  hold: Gate | undefined = undefined

  readonly fetch: FetchFn = async (): Promise<Response> => {
    this.calls += 1
    await this.hold?.promise
    return new Response(JSON.stringify({ ok: true }), {
      status: this.status,
      headers: { 'content-type': 'application/json' },
    })
  }
}

/** The parts of the metrics snapshot these specs read. */
interface BudgetSnapshot {
  providers: Record<
    string,
    { budgetPointsCharged: number; budgetRejected: number; coalesced: number } | undefined
  >
}

describe('Budget through the proxy', (): void => {
  let app: INestApplication
  let redis: InstanceType<typeof RedisMock>
  let limiters: BudgetLimiters
  let metrics: MetricsService
  const upstream = new CountingUpstream()
  const originalConsume: { sustained?: BudgetLimiters['sustained']['consume'] } = {}
  // Every gate a test closes; opened after each test so a failed wait never
  // leaves a request held, which would hang app.close().
  const gates: Gate[] = []
  const closedGate = (): Gate => {
    const created = gate()
    gates.push(created)
    return created
  }
  let clientSeq = 0
  let pathSeq = 0

  beforeAll(async (): Promise<void> => {
    ;({ app, redis } = await createTestApp({ upstreamFetch: upstream.fetch }))
    limiters = app.get<BudgetLimiters>(BUDGET_LIMITERS)
    metrics = app.get(MetricsService)
    originalConsume.sustained = limiters.sustained.consume.bind(limiters.sustained)
  })

  afterAll(async (): Promise<void> => {
    if (app) await app.close()
  })

  beforeEach(async (): Promise<void> => {
    await redis.flushall()
    upstream.calls = 0
    upstream.status = 200
    upstream.hold = undefined
  })

  afterEach((): void => {
    for (const held of gates.splice(0)) {
      held.open()
    }
    if (originalConsume.sustained !== undefined) {
      limiters.sustained.consume = originalConsume.sustained
    }
  })

  /** A fresh client id per test, so no budget carries over. */
  const newClientId = (): string => `budget-client-${(clientSeq += 1)}`

  /** Each test uses its own path, so no cache entry carries over either. */
  const freshPath = (): string => `/v1/lrclib/api/get?artist=a&track=${(pathSeq += 1)}`

  /**
   * A request as one client.
   * @param method - GET or HEAD.
   * @param clientId - The client.
   * @param path - The request path.
   * @param ageSec - How long ago the client's key registered.
   * @returns The request.
   */
  const as = (
    method: 'get' | 'head',
    clientId: string,
    path: string,
    ageSec = 30 * DAY,
  ): request.Test =>
    request(app.getHttpServer() as Parameters<typeof request>[0])
      [method](path)
      .set(
        'Authorization',
        bearer(mintTestToken({ clientId, createdAt: Math.floor(Date.now() / 1000) - ageSec })),
      )

  const getAs = (clientId: string, path: string, ageSec?: number): request.Test =>
    as('get', clientId, path, ageSec)

  /** Points the client has spent in the sustained window. */
  const spent = async (clientId: string): Promise<number> =>
    (await limiters.sustained.get(clientId))?.consumedPoints ?? 0

  /** Exhausts both windows for a client, as a long run of misses would. */
  const exhaust = async (clientId: string): Promise<void> => {
    await limiters.burst.block(clientId, 600)
    await limiters.sustained.block(clientId, 600)
  }

  const lrclib = (): NonNullable<BudgetSnapshot['providers'][string]> => {
    const counters = (metrics.snapshot() as unknown as BudgetSnapshot).providers['lrclib']
    return counters ?? { budgetPointsCharged: 0, budgetRejected: 0, coalesced: 0 }
  }

  /**
   * Holds the first charge of the given client (or of anyone) at its sustained
   * consume until the returned gate opens.
   * @param clientId - Only this client's charge is held; undefined for the first charge.
   * @returns `reached` opens when the charge is being held; open `release` to let it go.
   */
  const holdCharge = (clientId?: string): { reached: Gate; release: Gate } => {
    const reached = closedGate()
    const release = closedGate()
    const consume = originalConsume.sustained!
    let held = false
    limiters.sustained.consume = async (...args): ReturnType<typeof consume> => {
      if (!held && (clientId === undefined || args[0] === clientId)) {
        held = true
        reached.open()
        await release.promise
      }
      return consume(...args)
    }
    return { reached, release }
  }

  it('charges the miss to the client that led it', async (): Promise<void> => {
    const client = newClientId()

    const res = await getAs(client, freshPath())

    expect(res.status).toBe(200)
    expect(res.headers['x-cache']).toBe('MISS')
    expect(await spent(client)).toBe(MISS_COST)
  })

  it('charges a HEAD miss, which reaches the upstream too', async (): Promise<void> => {
    const client = newClientId()

    const res = await as('head', client, freshPath())

    expect(res.status).toBe(200)
    expect(res.headers['x-cache']).toBe('MISS')
    expect(await spent(client)).toBe(MISS_COST)
  })

  it('does not charge a cache hit, nor ask the budget limiters about it', async (): Promise<void> => {
    const client = newClientId()
    const path = freshPath()
    await getAs(client, path)
    // The budget limiters are the only state-store access on the proxy path, so
    // a hit that never consults them never touches the state store.
    let consults = 0
    const consume = originalConsume.sustained!
    limiters.sustained.consume = async (...args): ReturnType<typeof consume> => {
      consults += 1
      return consume(...args)
    }

    const hit = await getAs(client, path)

    expect(hit.headers['x-cache']).toBe('HIT')
    expect(consults).toBe(0)
    expect(await spent(client)).toBe(MISS_COST)
  })

  it('serves a hit to a client whose budget is exhausted', async (): Promise<void> => {
    const path = freshPath()
    await getAs(newClientId(), path)
    const broke = newClientId()
    await exhaust(broke)

    const hit = await getAs(broke, path)

    expect(hit.status).toBe(200)
    expect(hit.headers['x-cache']).toBe('HIT')
  })

  it('charges only the leader when others arrive while it is being charged', async (): Promise<void> => {
    const path = freshPath()
    const clients = [newClientId(), newClientId(), newClientId(), newClientId()]
    const coalescedBefore = lrclib().coalesced
    const { reached, release } = holdCharge()

    const leader = getAs(clients[0], path).then((res) => res)
    await reached.promise
    const joiners = clients.slice(1).map((client) => getAs(client, path).then((res) => res))
    await until(() => lrclib().coalesced === coalescedBefore + 3, 'three joins')
    release.open()
    const responses = await Promise.all([leader, ...joiners])

    for (const res of responses) {
      expect(res.status).toBe(200)
      expect(res.headers['x-cache']).toBe('MISS')
    }
    expect(upstream.calls).toBe(1)
    expect(await Promise.all(clients.map(spent))).toEqual([MISS_COST, 0, 0, 0])
  })

  it('applies the reputation ramp to a new key', async (): Promise<void> => {
    const fresh = newClientId()
    const middling = newClientId()

    await getAs(fresh, freshPath(), 3600)
    await getAs(middling, freshPath(), 2 * DAY)

    expect(await spent(fresh)).toBe(4 * MISS_COST)
    expect(await spent(middling)).toBe(2 * MISS_COST)
  })

  it('answers an exhausted budget with 429, its own Retry-After and no upstream call', async (): Promise<void> => {
    const client = newClientId()
    await exhaust(client)

    const res = await getAs(client, freshPath())

    expect(res.status).toBe(429)
    expect(res.body).toEqual({
      statusCode: 429,
      error: 'Too Many Requests',
      message: BUDGET_EXHAUSTED_MESSAGE,
    })
    expect(JSON.stringify(res.body)).not.toContain('lrclib')
    const retryAfter = Number(res.headers['retry-after'])
    expect(retryAfter).toBeGreaterThan(590)
    expect(retryAfter).toBeLessThanOrEqual(600)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.headers['x-cache']).toBeUndefined()
    expect(upstream.calls).toBe(0)
  })

  it('counts budget charges and refusals per provider, never per client', async (): Promise<void> => {
    const before = lrclib()
    const broke = newClientId()
    await exhaust(broke)

    await getAs(newClientId(), freshPath())
    await getAs(broke, freshPath())

    const after = lrclib()
    expect(after.budgetPointsCharged).toBe(before.budgetPointsCharged + MISS_COST)
    expect(after.budgetRejected).toBe(before.budgetRejected + 1)
    expect(JSON.stringify(metrics.snapshot())).not.toContain(broke)
  })

  it('keeps a refusal for client A away from client B waiting on the same key', async (): Promise<void> => {
    const path = freshPath()
    const broke = newClientId()
    const paying = newClientId()
    await exhaust(broke)
    const coalescedBefore = lrclib().coalesced
    // Hold A inside its charge until B has joined A's flight; then let A be
    // refused. B must not be handed A's 429: it leads a flight of its own.
    const { reached, release } = holdCharge(broke)

    const refusedRequest = getAs(broke, path).then((res) => res)
    await reached.promise
    const servedRequest = getAs(paying, path).then((res) => res)
    await until(() => lrclib().coalesced === coalescedBefore + 1, 'B joining A')
    release.open()
    const [refused, served] = await Promise.all([refusedRequest, servedRequest])

    expect(refused.status).toBe(429)
    expect(served.status).toBe(200)
    expect(served.body).toEqual({ ok: true })
    expect(await spent(paying)).toBe(MISS_COST)
    expect(upstream.calls).toBe(1)
  })

  it('serves a refused leader its stale entry while the client that joined it fetches and pays', async (): Promise<void> => {
    const path = freshPath()
    const broke = newClientId()
    const paying = newClientId()
    await getAs(newClientId(), path).expect(200)
    // Past LRCLIB's two-week freshness, inside its stale window.
    const proxy = app.get(ProxyService)
    const realNow = proxy.now
    proxy.now = (): number => Date.now() + 15 * DAY * 1000
    try {
      await exhaust(broke)
      const coalescedBefore = lrclib().coalesced
      const callsBefore = upstream.calls
      const { reached, release } = holdCharge(broke)

      const refusedRequest = getAs(broke, path).then((res) => res)
      await reached.promise
      const servedRequest = getAs(paying, path).then((res) => res)
      await until(() => lrclib().coalesced === coalescedBefore + 1, 'B joining A')
      release.open()
      const [refused, served] = await Promise.all([refusedRequest, servedRequest])

      // A cannot pay, and is answered from the expired entry rather than 429.
      expect(refused.status).toBe(200)
      expect(refused.headers['x-cache']).toBe('STALE')
      // B is not handed A's stale answer: it leads its own flight and pays.
      expect(served.status).toBe(200)
      expect(served.headers['x-cache']).toBe('MISS')
      expect(upstream.calls).toBe(callsBefore + 1)
      expect(await spent(paying)).toBe(MISS_COST)
    } finally {
      proxy.now = realNow
    }
  })

  it('lets an exhausted client join a load another client is paying for', async (): Promise<void> => {
    const path = freshPath()
    const broke = newClientId()
    await exhaust(broke)
    upstream.hold = closedGate()

    const leader = getAs(newClientId(), path).then((res) => res)
    await until(() => upstream.calls === 1, 'the leader reaching the upstream')
    // Measured from here: the metrics are shared with earlier tests.
    const coalescedBefore = lrclib().coalesced
    const joiner = getAs(broke, path).then((res) => res)
    await until(() => lrclib().coalesced === coalescedBefore + 1, 'the exhausted client joining')
    upstream.hold.open()

    const joined = await joiner
    expect(joined.status).toBe(200)
    // A MISS, not a hit served after the leader stored the entry.
    expect(joined.headers['x-cache']).toBe('MISS')
    expect((await leader).status).toBe(200)
    expect(upstream.calls).toBe(1)
  })

  it('keeps the charge when the upstream fails', async (): Promise<void> => {
    const client = newClientId()
    upstream.status = 500

    const res = await getAs(client, freshPath())

    expect(res.status).toBe(500)
    expect(upstream.calls).toBe(1)
    expect(await spent(client)).toBe(MISS_COST)
  })

  it('charges a Range request, which always reaches the upstream', async (): Promise<void> => {
    const client = newClientId()

    const res = await getAs(client, '/v1/itunes/preview/1.mp3').set('Range', 'bytes=0-6')

    expect(res.headers['x-cache']).toBe('BYPASS')
    expect(upstream.calls).toBe(1)
    expect(await spent(client)).toBe(MISS_COST)
  })

  it('refuses a Range request from an exhausted client before the fetch', async (): Promise<void> => {
    const client = newClientId()
    await exhaust(client)

    const res = await getAs(client, '/v1/itunes/preview/1.mp3').set('Range', 'bytes=0-6')

    expect(res.status).toBe(429)
    expect(upstream.calls).toBe(0)
  })
})
