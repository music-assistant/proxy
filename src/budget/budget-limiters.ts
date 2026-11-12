import type { FactoryProvider } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Redis } from 'ioredis'
import {
  type RateLimiterAbstract,
  RateLimiterMemory,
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
  sustained: RateLimiterAbstract
  burst: RateLimiterAbstract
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

/**
 * An in-memory insurance limiter that reports each time it answers, which is
 * each time the state store did not.
 */
class ReportingMemoryLimiter extends RateLimiterMemory {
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
  const build = (shape: LimiterShape): RateLimiterAbstract =>
    new RateLimiterRedis({
      ...shape,
      storeClient: redis,
      rejectIfRedisNotReady: true,
      insuranceLimiter: new ReportingMemoryLimiter(shape, onInsurance),
    })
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
    sustained: new RateLimiterMemory(all.sustained),
    burst: new RateLimiterMemory(all.burst),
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
