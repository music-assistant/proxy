import { randomUUID } from 'node:crypto'
import { ConfigService } from '@nestjs/config'
import { Redis } from 'ioredis'
import type { ProxyClient } from '../../src/auth/auth.types.js'
import { BudgetExhaustedException } from '../../src/budget/budget-exhausted.exception.js'
import { type BudgetSettings, buildRedisBudgetLimiters } from '../../src/budget/budget-limiters.js'
import { BudgetService, DEFAULT_MISS_COST } from '../../src/budget/budget.service.js'
import { MetricsService } from '../../src/metrics/metrics.service.js'
import { REAL_STATE_REDIS_URL } from './setup-real-env.js'

/** The production defaults (.env.example). */
const SETTINGS: BudgetSettings = {
  pointsPerMinute: 60,
  burstPoints: 300,
  burstWindowSeconds: 600,
  blockSeconds: 600,
}

/** A key registered a month ago: full budget, 2 points a miss. */
const establishedClient = (): ProxyClient => ({
  clientId: `real-budget-${randomUUID()}`,
  createdAt: Math.floor(Date.now() / 1000) - 30 * 86_400,
})

/**
 * Waits until the client is connected.
 * @param client - The client.
 * @returns Nothing.
 */
async function ready(client: Redis): Promise<void> {
  if (client.status !== 'ready') {
    await new Promise<void>((resolve): void => void client.once('ready', resolve))
  }
}

/**
 * The budget on rate-limiter-flexible and the real state Valkey: the windows,
 * the block and the insurance limiter as production runs them.
 */
describe('budget against a real Valkey', (): void => {
  let redis: Redis
  let insurance: number
  let budget: BudgetService

  beforeEach(async (): Promise<void> => {
    // disconnectTimeout: a test disconnects this client and keeps using it;
    // ioredis would otherwise hold a 2 s timer that outlives the run.
    redis = new Redis(REAL_STATE_REDIS_URL, { maxRetriesPerRequest: 0, disconnectTimeout: 1 })
    await ready(redis)
    insurance = 0
    budget = new BudgetService(
      buildRedisBudgetLimiters(redis, SETTINGS, (): void => {
        insurance += 1
      }),
      new MetricsService(),
      new ConfigService({ BUDGET_RAMP_EXEMPT_UNTIL: '1970-01-01' }),
    )
  })

  afterEach(async (): Promise<void> => {
    redis.disconnect()
    // A client of its own: the test may have disconnected the one it used.
    const cleanup = new Redis(REAL_STATE_REDIS_URL, { maxRetriesPerRequest: 0 })
    try {
      const keys = await cleanup.keys('bud:*')
      if (keys.length > 0) {
        await cleanup.del(...keys)
      }
    } finally {
      cleanup.disconnect()
    }
  })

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

      const client = establishedClient()
      const first = buildRedisBudgetLimiters(redis, settings)
      const worker = new BudgetService(first, new MetricsService(), new ConfigService())
      const peer = new BudgetService(
        buildRedisBudgetLimiters(redis, settings),
        new MetricsService(),
        new ConfigService(),
      )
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
      expect(await redis.exists('bud:holds:' + first.sustained.getKey(client.clientId))).toBe(0)
      await expect(peer.charge(client, 1, 'lrclib')).rejects.toBeInstanceOf(
        BudgetExhaustedException,
      )
    },
  )

  it.each(['burst', 'sustained'] as const)(
    'only temporarily refuses misses when a %s hold could fund them',
    async (window) => {
      const client = establishedClient()
      const peer = buildRedisBudgetLimiters(redis, SETTINGS)
      const other = new BudgetService(peer, new MetricsService(), new ConfigService())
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

  it.each(['sustained', 'burst'] as const)(
    'protects a replacement %s block, even at the same expiry',
    async (window) => {
      const client = establishedClient()
      const peer = buildRedisBudgetLimiters(redis, SETTINGS)
      if (window === 'burst')
        await peer.sustained.consume(client.clientId, SETTINGS.pointsPerMinute)
      const limiter = peer[window]
      const key = limiter.getKey(client.clientId)
      const hold = await budget.reserve(client, 2, 'spotify')
      const expiry = await redis.pexpiretime(key)
      await limiter.block(client.clientId, 600)
      await redis.pexpireat(key, expiry)
      await hold.release()
      expect(Number(await redis.get(key))).toBe(limiter.points + 1)
      await expect(limiter.consume(client.clientId, 1)).rejects.toBeDefined()
    },
  )

  it.each(['sustained', 'burst'] as const)(
    'never refunds a new %s window after expiry',
    async (window) => {
      const client = establishedClient()
      const peer = buildRedisBudgetLimiters(redis, SETTINGS)
      if (window === 'burst')
        await peer.sustained.consume(client.clientId, SETTINGS.pointsPerMinute)
      const limiter = peer[window]
      const key = limiter.getKey(client.clientId)
      const hold = await budget.reserve(client, 2, 'spotify')
      await redis.pexpireat(key, 1)
      await limiter.set(client.clientId, 2, 15)
      const expiry = await redis.pexpiretime(key)
      const another = await budget.reserve(client, 2, 'spotify')
      await hold.release()
      expect(await redis.get(key)).toBe('4')
      await another.release()
      expect(await redis.get(key)).toBe('2')
      expect(await redis.pexpiretime(key)).toBe(expiry)
    },
  )

  it.each([false, true])(
    'reconciles failed commit removal (already executed=%s)',
    async (executed) => {
      const client = establishedClient()
      const limits = buildRedisBudgetLimiters(redis, SETTINGS)
      await limits.sustained.consume(client.clientId, 60)
      await limits.burst.consume(client.clientId, 298)
      const original = redis.hdel.bind(redis)
      let attempts = 0
      redis.hdel = (async (key: string, field: string) => {
        attempts++
        if (executed) await original(key, field)
        throw new Error('lost reply')
      }) as unknown as Redis['hdel']
      const hold = await budget.reserve(client, 2, 'spotify')
      hold.commit()
      await new Promise((resolve) => setImmediate(resolve))
      expect(attempts).toBe(1)
      await expect(budget.charge(client, 2, 'spotify')).rejects.toMatchObject({
        retryAfterSec: 600,
      })
      expect(budget.refuses(client)).toBe(true)
    },
  )

  it('refunds sustained holds after an ordinary charge spills into burst', async () => {
    const client = establishedClient()
    const peer = buildRedisBudgetLimiters(redis, SETTINGS)
    const other = new BudgetService(peer, new MetricsService(), new ConfigService())
    await peer.sustained.consume(client.clientId, 56)
    const one = await budget.reserve(client, 2, 'spotify')
    const two = await budget.reserve(client, 2, 'spotify')
    await other.charge(client, 2, 'spotify')
    expect((await peer.sustained.get(client.clientId))?.consumedPoints).toBe(60)
    await Promise.all([one.release(), two.release()])
    expect((await peer.sustained.get(client.clientId))?.consumedPoints).toBe(56)
    expect((await peer.burst.get(client.clientId))?.consumedPoints).toBe(2)
  })

  it.each([
    ['sustained', false],
    ['burst', false],
    ['sustained', true],
    ['burst', true],
  ] as const)(
    'reconciles a lost %s receipt after Valkey executed the debit (second reply also lost=%s)',
    async (window, loseRetry) => {
      const client = establishedClient()
      const peer = buildRedisBudgetLimiters(redis, SETTINGS)
      if (window === 'burst') await peer.sustained.consume(client.clientId, 60)
      const counter = peer[window].getKey(client.clientId)
      let lost = false
      const original = redis.eval.bind(redis)
      const wrapped = new Proxy(redis, {
        get(target, prop): unknown {
          if (prop !== 'eval') return Reflect.get(target, prop, target)
          return async (script: string, count: number, ...args: string[]): Promise<unknown> => {
            const result = await original(script, count, ...args)
            if ((!lost || loseRetry) && args[0] === counter && args.length === 8) {
              lost = true
              throw new Error('Command timed out')
            }
            return result
          }
        },
      })
      const service = new BudgetService(
        buildRedisBudgetLimiters(wrapped, SETTINGS),
        new MetricsService(),
        new ConfigService(),
      )
      const hold = await service.reserve(client, 2, 'spotify')
      expect(lost).toBe(true)
      await peer[window].consume(client.clientId, 4)
      await hold.release()
      expect(await redis.get(counter)).toBe('4')
    },
  )

  it('refunds only the held points alongside other workers in the same window', async () => {
    const client = establishedClient()
    const peer = buildRedisBudgetLimiters(redis, SETTINGS)
    const hold = await budget.reserve(client, 2, 'spotify')
    expect(insurance).toBe(0)
    await peer.sustained.consume(client.clientId, 4)
    await hold.release()
    expect((await peer.sustained.get(client.clientId))?.consumedPoints).toBe(4)
  })

  it('spends the sustained window, then the burst window, then blocks', async (): Promise<void> => {
    const client = establishedClient()

    const { accepted } = await chargeUntilRefused(client)

    // 30 misses fill the sustained 60 points, 150 more fill the burst 300.
    expect(accepted).toBe(180)
    expect(Number(await redis.get(`bud:s:${client.clientId}`))).toBeGreaterThan(60)
    expect(Number(await redis.get(`bud:b:${client.clientId}`))).toBeGreaterThan(300)
    expect(insurance).toBe(0)
  })

  it('answers the remaining block as Retry-After, and blocks both windows for it', async (): Promise<void> => {
    const client = establishedClient()

    const { refusal } = await chargeUntilRefused(client)

    expect(refusal.retryAfterSec).toBeGreaterThan(SETTINGS.blockSeconds - 10)
    expect(refusal.retryAfterSec).toBeLessThanOrEqual(SETTINGS.blockSeconds)
    // The sustained window now ends with the block, not within the minute.
    const sustainedTtl = await redis.pttl(`bud:s:${client.clientId}`)
    const burstTtl = await redis.pttl(`bud:b:${client.clientId}`)
    expect(sustainedTtl).toBeGreaterThan((SETTINGS.blockSeconds - 10) * 1000)
    expect(Math.abs(sustainedTtl - burstTtl)).toBeLessThan(2000)
  })

  it('keeps refusing during the block with the same wait', async (): Promise<void> => {
    const client = establishedClient()
    const { refusal: first } = await chargeUntilRefused(client)

    const second: unknown = await budget
      .charge(client, DEFAULT_MISS_COST, 'lrclib')
      .catch((error: unknown) => error)

    expect(second).toBeInstanceOf(BudgetExhaustedException)
    const wait = (second as BudgetExhaustedException).retryAfterSec
    expect(Math.abs(wait - first.retryAfterSec)).toBeLessThanOrEqual(1)
  })

  it('hands the budget to the insurance limiter when the state store is gone', async (): Promise<void> => {
    const client = establishedClient()
    redis.disconnect()

    await expect(budget.charge(client, DEFAULT_MISS_COST, 'lrclib')).resolves.toBe(2)
    expect(insurance).toBeGreaterThan(0)

    // The insurance limiter enforces the same windows, per worker, and the
    // refusal still reports the burst block, not the sustained minute.
    const { accepted, refusal } = await chargeUntilRefused(client)
    expect(accepted).toBe(179)
    expect(refusal.retryAfterSec).toBeGreaterThan(SETTINGS.blockSeconds - 10)
    expect(refusal.retryAfterSec).toBeLessThanOrEqual(SETTINGS.blockSeconds)
  })
})
