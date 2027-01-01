import RedisMock from 'ioredis-mock'
import type { Redis } from 'ioredis'
import { ConfigService } from '@nestjs/config'
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible'
import type { ProxyClient } from '../auth/auth.types.js'
import { MetricsService } from '../metrics/metrics.service.js'
import { BUDGET_EXHAUSTED_MESSAGE, BudgetExhaustedException } from './budget-exhausted.exception.js'
import {
  type BudgetLimiters,
  type BudgetSettings,
  buildMemoryBudgetLimiters,
  buildRedisBudgetLimiters,
  budgetLimitersProvider,
} from './budget-limiters.js'
import {
  BUILT_IN_RAMP_EXEMPT_UNTIL,
  BudgetService,
  DEFAULT_MISS_COST,
  MAX_REMEMBERED_REFUSALS,
} from './budget.service.js'

const SETTINGS: BudgetSettings = {
  pointsPerMinute: 60,
  burstPoints: 300,
  burstWindowSeconds: 600,
  blockSeconds: 600,
}

/** Configuration with the rollout window closed, whatever the environment holds. */
const NO_CONFIG = new ConfigService({ BUDGET_RAMP_EXEMPT_UNTIL: '1970-01-01' })

const NOW_MS = 1_800_000_000_000
const DAY = 86_400

/** A client whose key registered `ageSec` seconds before NOW_MS. */
const clientAged = (clientId: string, ageSec: number): ProxyClient => ({
  clientId,
  createdAt: NOW_MS / 1000 - ageSec,
})

/** The budget snapshot section and one provider's counters. */
interface Snapshot {
  providers: Record<string, { budgetPointsCharged: number; budgetRejected: number }>
  budget: { insurance: number }
}

describe('BudgetService', (): void => {
  let limiters: BudgetLimiters
  let metrics: MetricsService
  let budget: BudgetService

  beforeEach((): void => {
    limiters = buildMemoryBudgetLimiters(SETTINGS)
    metrics = new MetricsService()
    budget = new BudgetService(limiters, metrics, NO_CONFIG)
    budget.now = (): number => NOW_MS
  })

  const snapshot = (): Snapshot => metrics.snapshot() as unknown as Snapshot

  /**
   * Charges until refused.
   * @param client - The client.
   * @returns How many charges succeeded, and the refusal.
   */
  const chargeUntilRefused = async (
    client: ProxyClient,
  ): Promise<{ accepted: number; refusal: BudgetExhaustedException }> => {
    for (let accepted = 0; accepted < 1000; accepted += 1) {
      try {
        await budget.charge(client, DEFAULT_MISS_COST, 'lrclib')
      } catch (error) {
        expect(error).toBeInstanceOf(BudgetExhaustedException)
        return { accepted, refusal: error as BudgetExhaustedException }
      }
    }
    throw new Error('never refused')
  }

  it.each([
    [10, 57, 2, 4],
    [30, 59, 0, 2],
  ])(
    'closes spare sustained capacity across workers for a %is burst block',
    async (blockSeconds, used, pending, cost) => {
      const settings = { ...SETTINGS, blockSeconds }
      const shared = buildMemoryBudgetLimiters(settings)
      const client = clientAged('short', 30 * DAY)
      const first = shared
      const worker = new BudgetService(first, new MetricsService(), new ConfigService())
      const peer = new BudgetService(shared, new MetricsService(), new ConfigService())
      await first.sustained.consume(client.clientId, used)
      await first.burst.consume(client.clientId, 300)
      const hold = pending ? await worker.reserve(client, pending, 'spotify') : undefined
      await expect(worker.reserve(client, cost, 'spotify')).rejects.toMatchObject({
        retryAfterSec: blockSeconds,
      })
      await hold?.release()
      const blocked = await first.sustained.get(client.clientId)
      expect(blocked?.consumedPoints).toBe(61)
      expect(blocked?.msBeforeNext).toBeGreaterThan(55000)

      await expect(peer.charge(client, 1, 'lrclib')).rejects.toBeInstanceOf(
        BudgetExhaustedException,
      )
    },
  )

  it.each(['burst', 'sustained'] as const)(
    'only temporarily refuses misses when a %s hold could fund them',
    async (window) => {
      const client = clientAged('pending', 30 * DAY)
      const peer = limiters
      const other = budget
      await peer.sustained.consume(client.clientId, window === 'burst' ? 60 : 58)
      await peer.burst.consume(client.clientId, window === 'burst' ? 298 : 300)
      const hold = await budget.reserve(client, 2, 'spotify')
      await expect(other.reserve(client, 2, 'spotify')).rejects.toMatchObject({ retryAfterSec: 1 })
      await expect(other.charge(client, 2, 'lrclib')).rejects.toMatchObject({ retryAfterSec: 1 })
      expect(other.refuses(client)).toBe(false)
      await hold.release()
      const next = await other.reserve(client, 2, 'spotify')
      next.commit()
      await expect(other.charge(client, 2, 'lrclib')).rejects.toMatchObject({
        retryAfterSec: expect.any(Number),
      })
      expect(other.refuses(client)).toBe(true)
    },
  )

  it.each([false, true])(
    'skips an unaffordable sustained debit in an empty memory window (expired=%s)',
    async (expired) => {
      const small = buildMemoryBudgetLimiters({ ...SETTINGS, pointsPerMinute: 1 })
      const service = new BudgetService(small, metrics, NO_CONFIG)
      service.now = (): number => NOW_MS
      const client = clientAged('small', 30 * DAY)
      if (expired) {
        await small.sustained.set(client.clientId, 1, 0.001)
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      const hold = await service.reserve(client, 2, 'spotify')
      expect((await small.burst.get(client.clientId))?.consumedPoints).toBe(2)
      await hold.release()
      expect((await small.burst.get(client.clientId))?.consumedPoints).toBe(0)
      expect(await small.sustained.get(client.clientId)).toBeNull()
    },
  )

  it('returns provisional burst and sustained debits once without recording a charge', async () => {
    const client = clientAged('held', 30 * DAY)
    await limiters.sustained.consume(client.clientId, SETTINGS.pointsPerMinute)
    const hold = await budget.reserve(client, 2, 'spotify')
    expect((await limiters.burst.get(client.clientId))?.consumedPoints).toBe(2)
    await Promise.all([hold.release(), hold.release()])
    expect((await limiters.burst.get(client.clientId))?.consumedPoints).toBe(0)
    expect((await limiters.sustained.get(client.clientId))?.consumedPoints).toBe(
      SETTINGS.pointsPerMinute,
    )
    expect(snapshot().providers.spotify).toBeUndefined()
  })

  it.each(['block', 'set'] as const)(
    'cannot undo a memory counter replacement by %s',
    async (action) => {
      const client = clientAged('replaced', 30 * DAY)
      const hold = await budget.reserve(client, 2, 'spotify')
      if (action === 'block') await limiters.sustained.block(client.clientId, 60)
      else await limiters.sustained.set(client.clientId, 2, 60)
      await hold.release()
      expect((await limiters.sustained.get(client.clientId))?.consumedPoints).toBe(
        action === 'block' ? 61 : 2,
      )
    },
  )

  it('keeps a shared reservation once any dispatch commits it', async () => {
    const client = clientAged('shared', 30 * DAY)
    const hold = await budget.reserve(client, 2, 'spotify')
    hold.commit()
    hold.commit()
    await hold.release()
    expect((await limiters.sustained.get(client.clientId))?.consumedPoints).toBe(2)
    expect(snapshot().providers.spotify.budgetPointsCharged).toBe(2)
  })

  it.each([
    ['a key registered this hour', 3600, 8],
    ['a two-day-old key', 2 * DAY, 4],
    ['a month-old key', 30 * DAY, 2],
  ])('charges %s the cost times its ramp', async (_label, ageSec, expected): Promise<void> => {
    const client = clientAged('client-a', ageSec)

    await expect(budget.charge(client, DEFAULT_MISS_COST, 'lrclib')).resolves.toBe(expected)

    expect((await limiters.sustained.get('client-a'))?.consumedPoints).toBe(expected)
    expect(snapshot().providers['lrclib'].budgetPointsCharged).toBe(expected)
  })

  it('charges a token without created_at as a brand-new key', async (): Promise<void> => {
    await expect(
      budget.charge({ clientId: 'client-a', createdAt: undefined }, DEFAULT_MISS_COST, 'lrclib'),
    ).resolves.toBe(8)
  })

  it('charges a key registered before BUDGET_RAMP_EXEMPT_UNTIL the base cost', async (): Promise<void> => {
    const exemptUntil = new Date(NOW_MS + 3600_000).toISOString()
    const service = new BudgetService(
      limiters,
      metrics,
      new ConfigService({ BUDGET_RAMP_EXEMPT_UNTIL: exemptUntil }),
    )
    service.now = (): number => NOW_MS

    await expect(
      service.charge(clientAged('fresh', 60), DEFAULT_MISS_COST, 'lrclib'),
    ).resolves.toBe(DEFAULT_MISS_COST)
  })

  describe('without BUDGET_RAMP_EXEMPT_UNTIL', (): void => {
    const builtInEndMs = Date.parse(BUILT_IN_RAMP_EXEMPT_UNTIL)

    /**
     * A service whose configuration holds the given value, and nothing from the
     * environment (a ConfigService falls back to process.env for an undefined key).
     * @param value - The configured BUDGET_RAMP_EXEMPT_UNTIL.
     * @param nowMs - The service's clock.
     * @returns The service.
     */
    const serviceWith = (value: string | undefined, nowMs: number): BudgetService => {
      const config = { get: (): string | undefined => value } as unknown as ConfigService
      const service = new BudgetService(limiters, metrics, config)
      service.now = (): number => nowMs
      return service
    }

    it.each([
      ['unset', undefined],
      ['empty', ''],
    ])(
      'charges a key registered before the built-in end the base cost when %s',
      async (_label, value): Promise<void> => {
        const service = serviceWith(value, builtInEndMs - 60_000)

        await expect(
          service.charge(
            { clientId: 'fresh', createdAt: builtInEndMs / 1000 - 120 },
            DEFAULT_MISS_COST,
            'lrclib',
          ),
        ).resolves.toBe(DEFAULT_MISS_COST)
      },
    )

    it('ramps a key registered after the built-in end', async (): Promise<void> => {
      const service = serviceWith(undefined, builtInEndMs + 120_000)

      await expect(
        service.charge(
          { clientId: 'fresh', createdAt: builtInEndMs / 1000 + 60 },
          DEFAULT_MISS_COST,
          'lrclib',
        ),
      ).resolves.toBe(4 * DEFAULT_MISS_COST)
    })

    it('ramps a key registered inside the built-in window when a past date is set', async (): Promise<void> => {
      const service = serviceWith('2026-01-01', builtInEndMs - 60_000)

      await expect(
        service.charge(
          { clientId: 'fresh', createdAt: builtInEndMs / 1000 - 120 },
          DEFAULT_MISS_COST,
          'lrclib',
        ),
      ).resolves.toBe(4 * DEFAULT_MISS_COST)
    })
  })

  it('ramps a key registered in the same second as a fractional BUDGET_RAMP_EXEMPT_UNTIL', async (): Promise<void> => {
    const service = new BudgetService(
      limiters,
      metrics,
      new ConfigService({ BUDGET_RAMP_EXEMPT_UNTIL: new Date(NOW_MS + 500).toISOString() }),
    )
    service.now = (): number => NOW_MS + 600

    await expect(service.charge(clientAged('fresh', 0), DEFAULT_MISS_COST, 'lrclib')).resolves.toBe(
      4 * DEFAULT_MISS_COST,
    )
  })

  it('lets a fresh key lead 7 misses in the sustained minute before spilling into burst', async (): Promise<void> => {
    const client = clientAged('fresh', 60)
    for (let miss = 0; miss < 7; miss += 1) {
      await budget.charge(client, DEFAULT_MISS_COST, 'lrclib')
    }
    expect((await limiters.sustained.get('fresh'))?.consumedPoints).toBe(56)
    expect(await limiters.burst.get('fresh')).toBeNull()

    await budget.charge(client, DEFAULT_MISS_COST, 'lrclib')

    expect((await limiters.burst.get('fresh'))?.consumedPoints).toBe(8)
  })

  it('spends the sustained window, then the burst window, then refuses', async (): Promise<void> => {
    // A full-budget key: 2 points a miss. 30 misses fill the sustained 60,
    // the 31st spills into burst, which takes 150 more before it is over 300.
    const { accepted } = await chargeUntilRefused(clientAged('old', 30 * DAY))

    expect(accepted).toBe(30 + 150)
    expect(snapshot().providers['lrclib'].budgetRejected).toBe(1)
  })

  it('answers the remaining burst block as Retry-After, not the sustained minute', async (): Promise<void> => {
    const { refusal } = await chargeUntilRefused(clientAged('old', 30 * DAY))

    expect(refusal.getStatus()).toBe(429)
    expect(refusal.retryAfterSec).toBeGreaterThan(SETTINGS.blockSeconds - 5)
    expect(refusal.retryAfterSec).toBeLessThanOrEqual(SETTINGS.blockSeconds)
    expect(refusal.getResponse()).toEqual({
      statusCode: 429,
      error: 'Too Many Requests',
      message: BUDGET_EXHAUSTED_MESSAGE,
    })
  })

  it('blocks the sustained window for the burst block, so a new minute does not reopen it', async (): Promise<void> => {
    await chargeUntilRefused(clientAged('old', 30 * DAY))

    // Without the sustained block, its window would reset within 60 s and
    // the client could spend again while the burst window is blocked.
    const sustained = await limiters.sustained.get('old')
    expect(sustained?.msBeforeNext).toBeGreaterThan((SETTINGS.blockSeconds - 5) * 1000)
    expect(sustained?.consumedPoints).toBeGreaterThan(SETTINGS.pointsPerMinute)
  })

  it('keeps refusing during the block, with the same truthful wait', async (): Promise<void> => {
    const client = clientAged('old', 30 * DAY)
    const { refusal: first } = await chargeUntilRefused(client)

    const second: unknown = await budget
      .charge(client, DEFAULT_MISS_COST, 'lrclib')
      .catch((error: unknown) => error)

    expect(second).toBeInstanceOf(BudgetExhaustedException)
    const wait = (second as BudgetExhaustedException).retryAfterSec
    expect(Math.abs(wait - first.retryAfterSec)).toBeLessThanOrEqual(1)
  })

  it('keeps budgets per client', async (): Promise<void> => {
    await chargeUntilRefused(clientAged('spender', 30 * DAY))

    await expect(
      budget.charge(clientAged('bystander', 30 * DAY), DEFAULT_MISS_COST, 'lrclib'),
    ).resolves.toBe(2)
  })

  it('takes the wait and the block from the limiters that refused, never from a read', async (): Promise<void> => {
    // A full noeviction Valkey: writes fail, so the insurance limiters answer
    // the consumes, while reads still reach the store and find nothing.
    const sustained = new RateLimiterMemory({ points: 60, duration: 60 })
    const burst = new RateLimiterMemory({ points: 300, duration: 600 })
    sustained.consume = (): Promise<never> =>
      Promise.reject(new RateLimiterRes(0, 30_000, 62, false))
    burst.consume = (): Promise<never> => Promise.reject(new RateLimiterRes(0, 500_000, 302, false))
    const absent = (): Promise<null> => Promise.resolve(null)
    sustained.get = absent
    burst.get = absent
    const blocks: number[] = []
    sustained.block = (
      _key: string | number,
      seconds: number,
    ): ReturnType<typeof sustained.block> => {
      blocks.push(seconds)
      return Promise.resolve(new RateLimiterRes(0, seconds * 1000, 61, false))
    }
    const service = new BudgetService({ sustained, burst }, metrics, NO_CONFIG)
    service.now = (): number => NOW_MS

    const refusal: unknown = await service
      .charge(clientAged('client-a', 30 * DAY), DEFAULT_MISS_COST, 'lrclib')
      .catch((error: unknown) => error)

    expect(refusal).toBeInstanceOf(BudgetExhaustedException)
    expect((refusal as BudgetExhaustedException).retryAfterSec).toBe(500)
    expect(blocks).toEqual([500])
  })

  it('remembers a refusal from when its wait was measured, not from before the round trips', async (): Promise<void> => {
    const sustained = new RateLimiterMemory({ points: 60, duration: 60 })
    const burst = new RateLimiterMemory({ points: 300, duration: 600 })
    let clock = NOW_MS
    // Each store call takes 2 s, measured by the service clock.
    sustained.consume = (): Promise<never> => {
      clock += 2000
      return Promise.reject(new RateLimiterRes(0, 600_000, 62, false))
    }
    burst.consume = (): Promise<never> => {
      clock += 2000
      return Promise.reject(new RateLimiterRes(0, 600_000, 302, false))
    }
    const service = new BudgetService({ sustained, burst }, metrics, NO_CONFIG)
    service.now = (): number => clock
    const client = clientAged('client-a', 30 * DAY)
    await service.charge(client, DEFAULT_MISS_COST, 'lrclib').catch((): undefined => undefined)

    // 599 s after the refusal was sent, the client must still be refused.
    clock += 599_000
    const again: unknown = await service
      .charge(client, DEFAULT_MISS_COST, 'lrclib')
      .catch((error: unknown) => error)

    expect(again).toBeInstanceOf(BudgetExhaustedException)
    expect((again as BudgetExhaustedException).retryAfterSec).toBe(1)
  })

  it('lets the miss through, uncharged, when no limiter answers at all', async (): Promise<void> => {
    const failing = new RateLimiterMemory({ points: 1, duration: 1 })
    failing.consume = (): Promise<never> => Promise.reject(new Error('store down'))
    const service = new BudgetService({ sustained: failing, burst: failing }, metrics, NO_CONFIG)

    await expect(
      service.charge(clientAged('client-a', 30 * DAY), DEFAULT_MISS_COST, 'lrclib'),
    ).resolves.toBe(0)
    expect(snapshot().providers['lrclib']).toBeUndefined()
    expect((metrics.snapshot() as { budget: { unavailable: number } }).budget.unavailable).toBe(1)
  })

  it.each([
    ['TypeError', new TypeError('points is not a number')],
    ['RangeError', new RangeError('bad points')],
  ])('rethrows a %s instead of turning the budget off', async (_name, bug): Promise<void> => {
    const failing = new RateLimiterMemory({ points: 1, duration: 1 })
    failing.consume = (): Promise<never> => Promise.reject(bug)
    const service = new BudgetService({ sustained: failing, burst: failing }, metrics, NO_CONFIG)
    const before = (metrics.snapshot() as { budget: { unavailable: number } }).budget.unavailable

    await expect(
      service.charge(clientAged('client-a', 30 * DAY), DEFAULT_MISS_COST, 'lrclib'),
    ).rejects.toBe(bug)
    expect((metrics.snapshot() as { budget: { unavailable: number } }).budget.unavailable).toBe(
      before,
    )
  })

  it('rethrows a bug in the burst limiter too', async (): Promise<void> => {
    const refusing = new RateLimiterMemory({ points: 1, duration: 60 })
    await refusing.consume('client-a', 1)
    const broken = new RateLimiterMemory({ points: 1, duration: 1 })
    const bug = new TypeError('burst is broken')
    broken.consume = (): Promise<never> => Promise.reject(bug)
    const service = new BudgetService({ sustained: refusing, burst: broken }, metrics, NO_CONFIG)

    await expect(
      service.charge(clientAged('client-a', 30 * DAY), DEFAULT_MISS_COST, 'lrclib'),
    ).rejects.toBe(bug)
  })

  describe('remembered refusals', (): void => {
    /**
     * Limiters that refuse everything for `waitMs` and count consumes.
     * @param waitMs - The wait every refusal reports.
     * @returns The limiters and the consume count.
     */
    const alwaysRefusing = (
      waitMs: number,
    ): { limiters: BudgetLimiters; consumes: () => number } => {
      let consumes = 0
      const refusing = new RateLimiterMemory({ points: 1, duration: 600 })
      refusing.consume = (): Promise<never> => {
        consumes += 1
        return Promise.reject(new RateLimiterRes(0, waitMs, 2, false))
      }
      refusing.get = (): Promise<null> => Promise.resolve(null)
      return { limiters: { sustained: refusing, burst: refusing }, consumes: () => consumes }
    }

    it('answers a refused client again from memory, with the remaining wait', async (): Promise<void> => {
      await chargeUntilRefused(clientAged('old', 30 * DAY))
      let consults = 0
      const consume = limiters.sustained.consume.bind(limiters.sustained)
      limiters.sustained.consume = (...args): ReturnType<typeof consume> => {
        consults += 1
        return consume(...args)
      }
      budget.now = (): number => NOW_MS + 100_000

      const again: unknown = await budget
        .charge(clientAged('old', 30 * DAY), DEFAULT_MISS_COST, 'lrclib')
        .catch((error: unknown) => error)

      expect(again).toBeInstanceOf(BudgetExhaustedException)
      expect(consults).toBe(0)
      const wait = (again as BudgetExhaustedException).retryAfterSec
      expect(wait).toBeGreaterThan(SETTINGS.blockSeconds - 100 - 5)
      expect(wait).toBeLessThanOrEqual(SETTINGS.blockSeconds - 100)
    })

    it('tells whether it refuses a client, without asking the limiters', async (): Promise<void> => {
      const { limiters: refusing, consumes } = alwaysRefusing(5000)
      const service = new BudgetService(refusing, metrics, NO_CONFIG)
      service.now = (): number => NOW_MS
      const client = clientAged('client-a', 30 * DAY)
      expect(service.refuses(client)).toBe(false)
      await service.charge(client, DEFAULT_MISS_COST, 'lrclib').catch((): undefined => undefined)
      const afterCharge = consumes()

      const refusedNow = service.refuses(client)
      service.now = (): number => NOW_MS + 5001
      const refusedLater = service.refuses(client)

      expect([refusedNow, refusedLater]).toEqual([true, false])
      expect(service.refuses(clientAged('client-b', 30 * DAY))).toBe(false)
      expect(consumes()).toBe(afterCharge)
    })

    it('asks the limiters again once the remembered refusal has ended', async (): Promise<void> => {
      const { limiters: refusing, consumes } = alwaysRefusing(5000)
      const service = new BudgetService(refusing, metrics, NO_CONFIG)
      service.now = (): number => NOW_MS
      const client = clientAged('client-a', 30 * DAY)
      await service.charge(client, DEFAULT_MISS_COST, 'lrclib').catch((): undefined => undefined)
      const afterFirst = consumes()

      service.now = (): number => NOW_MS + 5001
      await service.charge(client, DEFAULT_MISS_COST, 'lrclib').catch((): undefined => undefined)

      expect(consumes()).toBeGreaterThan(afterFirst)
    })

    it('remembers a bounded number of clients', async (): Promise<void> => {
      const { limiters: refusing } = alwaysRefusing(60_000)
      const service = new BudgetService(refusing, metrics, NO_CONFIG)
      service.now = (): number => NOW_MS

      for (let n = 0; n <= MAX_REMEMBERED_REFUSALS; n += 1) {
        await service
          .charge(clientAged(`client-${n}`, 30 * DAY), DEFAULT_MISS_COST, 'lrclib')
          .catch((): undefined => undefined)
      }

      expect(service.rememberedRefusals()).toBe(MAX_REMEMBERED_REFUSALS)
    })
  })
})

describe('budget insurance limiters', (): void => {
  /** A port no other spec's ioredis-mock uses. */
  const NOT_READY_MOCK_PORT = 15_990
  let redis: Redis

  beforeEach((): void => {
    redis = new RedisMock({ port: NOT_READY_MOCK_PORT }) as unknown as Redis
    // What ioredis reports while it reconnects; the limiter reads only this.
    Object.defineProperty(redis, 'status', { value: 'reconnecting', configurable: true })
  })

  afterEach((): void => {
    redis.disconnect()
  })

  it.each([1, 2])('propagates programming errors on Valkey debit attempt %i', async (attempt) => {
    Object.defineProperty(redis, 'status', { value: 'ready' })
    let calls = 0
    let insurance = 0
    const bug =
      attempt === 1 ? new TypeError('invalid command') : new RangeError('invalid argument')
    redis.eval = (async () => {
      if (++calls === attempt) throw bug
      throw new Error('store timeout')
    }) as Redis['eval']
    const service = new BudgetService(
      buildRedisBudgetLimiters(redis, SETTINGS, () => {
        insurance++
      }),
      new MetricsService(),
      NO_CONFIG,
    )
    await expect(service.reserve(clientAged('broken', 30 * DAY), 2, 'spotify')).rejects.toBe(bug)
    expect(calls).toBe(attempt)
    expect(insurance).toBe(0)
  })

  it('counts each insurance debit even when both windows reject pending holds', async () => {
    let calls = 0
    const limiters = buildRedisBudgetLimiters(
      redis,
      { ...SETTINGS, pointsPerMinute: 2, burstPoints: 2 },
      () => {
        calls++
      },
    )
    const service = new BudgetService(limiters, new MetricsService(), NO_CONFIG)
    service.now = (): number => NOW_MS
    const client = clientAged('pending', 30 * DAY)
    const first = await service.reserve(client, 2, 'spotify')
    expect(calls).toBe(1)
    const second = await service.reserve(client, 2, 'spotify')
    expect(calls).toBe(3)
    await expect(service.charge(client, 2, 'spotify')).rejects.toMatchObject({ retryAfterSec: 1 })
    expect(calls).toBe(5)
    await Promise.all([first.release(), second.release()])
  })

  it('answers from the insurance limiter, and reports it, while the store is not ready', async (): Promise<void> => {
    let insurance = 0
    const limiters = buildRedisBudgetLimiters(redis, SETTINGS, (): void => {
      insurance += 1
    })
    const budget = new BudgetService(limiters, new MetricsService(), NO_CONFIG)
    budget.now = (): number => NOW_MS

    await expect(budget.charge(clientAged('client-a', 30 * DAY), 2, 'lrclib')).resolves.toBe(2)

    expect(insurance).toBe(1)
  })

  it('returns a provisional insurance debit to memory even after Redis reconnects', async () => {
    const limiters = buildRedisBudgetLimiters(redis, SETTINGS)
    const service = new BudgetService(limiters, new MetricsService(), NO_CONFIG)
    service.now = (): number => NOW_MS
    const hold = await service.reserve(clientAged('offline', 30 * DAY), 2, 'spotify')
    Object.defineProperty(redis, 'status', { value: 'ready' })
    await hold.release()
    Object.defineProperty(redis, 'status', { value: 'reconnecting', configurable: true })
    const remaining = await limiters.sustained.consume('offline', SETTINGS.pointsPerMinute)
    expect(remaining.consumedPoints).toBe(SETTINGS.pointsPerMinute)
  })

  it('counts insurance use in the metrics snapshot when built by the provider', async (): Promise<void> => {
    const metrics = new MetricsService()
    const config = {
      getOrThrow: (name: string): string =>
        ({
          BUDGET_POINTS_PER_MINUTE: '60',
          BUDGET_BURST_POINTS: '300',
          BUDGET_BURST_WINDOW_SECONDS: '600',
          BUDGET_BLOCK_SECONDS: '600',
        })[name] ?? '',
    } as unknown as ConfigService
    const limiters = budgetLimitersProvider.useFactory(redis, config, metrics) as BudgetLimiters
    const budget = new BudgetService(limiters, metrics, NO_CONFIG)

    await budget.charge(clientAged('client-a', 30 * DAY), 2, 'lrclib')

    expect((metrics.snapshot() as unknown as Snapshot).budget.insurance).toBe(1)
  })
})
