import type { FactoryProvider } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Redis } from 'ioredis'
import {
  type RateLimiterAbstract,
  RateLimiterMemory,
  RateLimiterRes,
  RateLimiterRedis,
} from 'rate-limiter-flexible'
import { MetricsService } from '../metrics/metrics.service.js'
import { STATE_REDIS_CLIENT } from '../redis/redis.constants.js'

/**
 * The two fixed windows of a client's budget. The burst window is spent only
 * once the sustained one is exhausted (BudgetService), and only it carries a
 * block.
 */
export interface BudgetLimiters {
  sustained: BudgetLimiter
  burst: BudgetLimiter
}

export type Refund = () => Promise<void>
type BudgetLimiter = RateLimiterAbstract & {
  reserveDebit?: (key: string, points: number) => Promise<Refund>
}

/** Injection token for BudgetLimiters; the default suite swaps in memory limiters. */
export const BUDGET_LIMITERS = Symbol('BUDGET_LIMITERS')

/** The four configured numbers. */
export interface BudgetSettings {
  /** Sustained window: points per 60 seconds. */
  pointsPerMinute: number
  /** Burst window: points per `burstWindowSeconds`. */
  burstPoints: number
  burstWindowSeconds: number
  /** How long an exhausted burst window refuses the client. */
  blockSeconds: number
}

/** One limiter's shape, independent of its store. */
interface LimiterShape {
  keyPrefix: string
  points: number
  duration: number
  blockDuration?: number
}

/**
 * Reads the budget settings.
 * @param configService - Validated configuration.
 * @returns The numbers.
 */
export function readBudgetSettings(configService: ConfigService): BudgetSettings {
  const int = (name: string): number => Number(configService.getOrThrow<string>(name))
  return {
    pointsPerMinute: int('BUDGET_POINTS_PER_MINUTE'),
    burstPoints: int('BUDGET_BURST_POINTS'),
    burstWindowSeconds: int('BUDGET_BURST_WINDOW_SECONDS'),
    blockSeconds: int('BUDGET_BLOCK_SECONDS'),
  }
}

/**
 * The two windows' shapes. `blockDuration` sits on the burst limiter only: on
 * a limiter it replaces the key's expiry once the points run out, so on the
 * sustained one it would turn every one-minute overrun into a long block.
 * @param settings - The numbers.
 * @returns The shapes.
 */
function shapes(settings: BudgetSettings): Record<keyof BudgetLimiters, LimiterShape> {
  return {
    sustained: { keyPrefix: 'bud:s', points: settings.pointsPerMinute, duration: 60 },
    burst: {
      keyPrefix: 'bud:b',
      points: settings.burstPoints,
      duration: settings.burstWindowSeconds,
      blockDuration: settings.blockSeconds,
    },
  }
}

// Only provisional admissions need receipts. Use the same integer keys as
// rate-limiter-flexible. Do not debit a refused sustained window: a funded
// burst request then has exactly one counter to refund.
const RESERVE = `
local cost, cap, duration, block = tonumber(ARGV[1]), tonumber(ARGV[2]), ARGV[3], tonumber(ARGV[4])
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
if used + cost > cap then
  if used <= cap and block > 0 then
    redis.call('SET', KEYS[1], used + cost, 'EX', block)
    return {0, block * 1000}
  end
  return {0, redis.call('PTTL', KEYS[1])}
end
redis.call('SET', KEYS[1], 0, 'EX', duration, 'NX')
local expiry = redis.call('PEXPIRETIME', KEYS[1])
if expiry <= 0 then return redis.error_reply('Missing budget expiry') end
redis.call('INCRBY', KEYS[1], cost)
return {1, expiry}
`

// Fixed windows keep one absolute expiry across increments. A block always
// stores more than the cap, even if it happens to share that same expiry.
const REFUND = `
if redis.call('PEXPIRETIME', KEYS[1]) ~= tonumber(ARGV[1]) then return 0 end
local used = tonumber(redis.call('GET', KEYS[1]))
if not used or used > tonumber(ARGV[2]) or used < tonumber(ARGV[3]) then return 0 end
return redis.call('INCRBY', KEYS[1], -tonumber(ARGV[3]))
`

/** In-memory counters are replaced on block, reset and rollover. Capture
 * the exact record synchronously with consume, before any other caller runs. */
class WindowLimiter extends RateLimiterMemory {
  async reserveDebit(key: string, points: number): Promise<Refund> {
    // rate-limiter-flexible 11.7.1 does not expose record identity publicly.
    // Keep this adapter isolated and fail closed on refund if the shape changes.
    const records = (
      this as unknown as {
        _memoryStorage?: { _storage?: Map<string, { value: number; expiresAt: number }> }
      }
    )._memoryStorage?._storage
    const id = this.getKey(key)
    const current = records?.get(id)
    if (
      !this.blockDuration &&
      current &&
      current.expiresAt > Date.now() &&
      current.value + points > this.points
    )
      throw new RateLimiterRes(0, current.expiresAt - Date.now(), current.value, false)
    const debit = this.consume(key, points)
    const original = records?.get(id)
    await debit
    return async (): Promise<void> => {
      if (
        original &&
        records?.get(id) === original &&
        original.expiresAt > Date.now() &&
        original.value >= points
      )
        original.value -= points
    }
  }
}

/**
 * An in-memory insurance limiter that reports each time it answers, which is
 * each time the state store did not.
 */
class ReportingMemoryLimiter extends WindowLimiter {
  constructor(
    shape: LimiterShape,
    private readonly onUse: () => void,
  ) {
    super(shape)
  }

  /** @inheritdoc */
  override consume(
    ...args: Parameters<RateLimiterMemory['consume']>
  ): ReturnType<RateLimiterMemory['consume']> {
    this.onUse()
    return super.consume(...args)
  }
}

/**
 * Builds the limiters on the state store, keyed by `client_id`. Each has an
 * in-memory insurance limiter, used while the store is unreachable
 * (`rejectIfRedisNotReady` hands the request to it at once instead of
 * queueing behind a reconnect), so the budget keeps holding per worker during
 * an outage.
 * @param redis - The state store client.
 * @param settings - The numbers.
 * @param onInsurance - Called each time an insurance limiter answers.
 * @returns The limiters.
 */
export function buildRedisBudgetLimiters(
  redis: Redis,
  settings: BudgetSettings,
  onInsurance: () => void = (): void => undefined,
): BudgetLimiters {
  const all = shapes(settings)
  const build = (shape: LimiterShape): BudgetLimiter => {
    const insurance = new ReportingMemoryLimiter(shape, onInsurance)
    const limiter: BudgetLimiter = new RateLimiterRedis({
      ...shape,
      storeClient: redis,
      rejectIfRedisNotReady: true,
      insuranceLimiter: insurance,
    })
    limiter.reserveDebit = async (key, points): Promise<Refund> => {
      const id = limiter.getKey(key)
      if (redis.status !== 'ready') return insurance.reserveDebit(key, points)
      let receipt: [number, number]
      try {
        receipt = (await redis.eval(
          RESERVE,
          1,
          id,
          points,
          shape.points,
          shape.duration,
          shape.blockDuration ?? 0,
        )) as [number, number]
      } catch {
        return insurance.reserveDebit(key, points)
      }
      const [accepted, expiry] = receipt
      if (!accepted) throw new RateLimiterRes(0, Math.max(0, expiry), shape.points + points, false)
      return async (): Promise<void> => {
        if (expiry > 0) await redis.eval(REFUND, 1, id, expiry, shape.points, points)
      }
    }
    return limiter
  }
  return { sustained: build(all.sustained), burst: build(all.burst) }
}

/**
 * Builds the same limiters in process memory, for the default suite.
 * @param settings - The numbers.
 * @returns The limiters.
 */
export function buildMemoryBudgetLimiters(settings: BudgetSettings): BudgetLimiters {
  const all = shapes(settings)
  return {
    sustained: new WindowLimiter(all.sustained),
    burst: new WindowLimiter(all.burst),
  }
}

/** Provider for BUDGET_LIMITERS. */
export const budgetLimitersProvider: FactoryProvider<BudgetLimiters> = {
  provide: BUDGET_LIMITERS,
  inject: [STATE_REDIS_CLIENT, ConfigService, MetricsService],
  useFactory: (
    redis: Redis,
    configService: ConfigService,
    metrics: MetricsService,
  ): BudgetLimiters =>
    buildRedisBudgetLimiters(redis, readBudgetSettings(configService), (): void =>
      metrics.budgetInsurance(),
    ),
}
