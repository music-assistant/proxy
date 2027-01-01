import { randomUUID } from 'node:crypto'
import type { FactoryProvider } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Redis } from 'ioredis'
import {
  type RateLimiterAbstract,
  RateLimiterMemory,
  RateLimiterRes,
  RateLimiterRedis,
} from 'rate-limiter-flexible'
import { isProgrammingError } from '../shared/limiter-errors.js'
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

/** A pending debit, if cancelled, would make room for this request. */
export class PendingLimit extends RateLimiterRes {}
export type Settlement = (commit: boolean) => Promise<void>
type BudgetLimiter = RateLimiterAbstract & {
  debit?: (
    key: string,
    points: number,
    provisional: boolean,
    allowBlock: boolean,
  ) => Promise<Settlement | undefined>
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
local expiry = redis.call('PEXPIRETIME', KEYS[1])
-- A counter can be replaced while an earlier receipt is still live.
-- Never move a previous window's receipts onto the new deadline.
if redis.call('PEXPIRETIME', KEYS[2]) ~= expiry then redis.call('DEL', KEYS[2]) end
if expiry > 0 and redis.call('HEXISTS', KEYS[2], ARGV[5]) == 1 then
  return {1, expiry}
end
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
if used + cost > cap then
  -- Only outstanding receipts are holds. A committed debit stays in the
  -- counter but loses its receipt. Check both windows before blocking.
  if used <= cap then
    local committed = used
    for _, held in ipairs(redis.call('HVALS', KEYS[2])) do
      committed = committed - tonumber(held)
    end
    if ARGV[6] == '0' or committed + cost <= cap then return {-1, 1000} end
  end
  if used <= cap and block > 0 then
    redis.call('DEL', KEYS[2])
    redis.call('SET', KEYS[1], used + cost, 'EX', block)
    return {0, block * 1000}
  end
  return {0, redis.call('PTTL', KEYS[1])}
end
if expiry == -2 then
  redis.call('SET', KEYS[1], 0, 'EX', duration)
  expiry = redis.call('PEXPIRETIME', KEYS[1])
end
if expiry <= 0 then return redis.error_reply('Missing budget expiry') end
if ARGV[5] == '' then
  redis.call('INCRBY', KEYS[1], cost)
  return {1, expiry}
end
-- A receipt lives exactly as long as its counter. Check permissions before
-- creating the hash: a script error would not roll back earlier commands.
if not redis.acl_check_cmd('PEXPIREAT', KEYS[2], expiry)
  or not redis.acl_check_cmd('HDEL', KEYS[2], ARGV[5]) then
  return redis.error_reply('Budget receipt commands unavailable')
end
redis.call('HSET', KEYS[2], ARGV[5], cost)
redis.call('PEXPIREAT', KEYS[2], expiry)
local result = redis.pcall('INCRBY', KEYS[1], cost)
if type(result) == 'table' and result.err then
  redis.call('HDEL', KEYS[2], ARGV[5])
  return result
end
return {1, expiry}
`

// Explicit blocks retire every receipt, even if the deadline is unchanged.
const BLOCK = `
local ttl = redis.call('PTTL', KEYS[1])
redis.call('DEL', KEYS[2])
if tonumber(ARGV[2]) > 0 and (ttl == -1 or ttl >= tonumber(ARGV[2]) * 1000) then
  redis.call('SET', KEYS[1], ARGV[1], 'KEEPTTL')
elseif tonumber(ARGV[2]) > 0 then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
else
  redis.call('SET', KEYS[1], ARGV[1])
end
return redis.call('PTTL', KEYS[1])
`

const RECONCILE_COMMIT = `
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 then return 0 end
local removed = redis.pcall('HDEL', KEYS[1], ARGV[1])
if type(removed) == 'table' and removed.err then
  redis.call('HSET', KEYS[1], ARGV[1], 0)
end
return 1
`

const REFUND = `
local cost = tonumber(redis.call('HGET', KEYS[2], ARGV[1]))
if not cost then return 0 end
local expiry = redis.call('PEXPIRETIME', KEYS[1])
if expiry <= 0 or expiry ~= redis.call('PEXPIRETIME', KEYS[2]) then return 0 end
local used = tonumber(redis.call('GET', KEYS[1]))
-- A burst overrun always blocks, including automatic blocks installed by
-- rate-limiter-flexible itself. Sustained overruns do not.
if not used or used < cost or (tonumber(ARGV[2]) > 0 and used > tonumber(ARGV[3])) then return 0 end
redis.call('HDEL', KEYS[2], ARGV[1])
return redis.call('INCRBY', KEYS[1], -cost)
`

/** In-memory counters are replaced on block, reset and rollover. Capture
 * the exact record synchronously with consume, before any other caller runs. */
class WindowLimiter extends RateLimiterMemory {
  private readonly held = new WeakMap<object, number>()
  private get records(): Map<string, { value: number; expiresAt: number }> | undefined {
    // rate-limiter-flexible 11.7.1 does not expose record identity publicly.
    // Keep this adapter isolated and fail closed on refund if the shape changes.
    return (
      this as unknown as {
        _memoryStorage?: { _storage?: Map<string, { value: number; expiresAt: number }> }
      }
    )._memoryStorage?._storage
  }

  override block(key: string | number, seconds: number): Promise<RateLimiterRes> {
    const current = this.records?.get(this.getKey(key))
    if (current && seconds > 0) {
      seconds = current.expiresAt ? Math.max(seconds, (current.expiresAt - Date.now()) / 1000) : 0
    }
    return super.block(key, seconds)
  }

  async debit(
    key: string,
    points: number,
    provisional: boolean,
    allowBlock: boolean,
  ): Promise<Settlement | undefined> {
    const records = this.records
    const id = this.getKey(key)
    const current = records?.get(id)
    const now = Date.now()
    const live = current && current.expiresAt > now ? current : undefined
    const used = live?.value ?? 0
    if (used + points > this.points) {
      const held = live ? (this.held.get(live) ?? 0) : 0
      if (used <= this.points && (!allowBlock || used - held + points <= this.points))
        throw new PendingLimit(0, 1000, used, false)
      if (!this.blockDuration)
        throw new RateLimiterRes(0, live ? live.expiresAt - now : 0, used, false)
    }
    const debit = this.consume(key, points)
    const original = records?.get(id)
    if (!provisional || !original || original.value > this.points) {
      await debit
      return
    }
    this.held.set(original, (this.held.get(original) ?? 0) + points)
    await debit
    return async (commit): Promise<void> => {
      this.held.set(original, (this.held.get(original) ?? points) - points)
      if (commit) return
      if (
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
  override debit(...args: Parameters<WindowLimiter['debit']>): ReturnType<WindowLimiter['debit']> {
    this.onUse()
    return super.debit(...args)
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
    const receipts = (id: string): string => 'bud:holds:' + id
    limiter.block = async (key, seconds): Promise<RateLimiterRes> => {
      const id = limiter.getKey(key)
      if (redis.status !== 'ready') return insurance.block(key, seconds)
      try {
        const ttl = await redis.eval(BLOCK, 2, id, receipts(id), shape.points + 1, seconds)
        return new RateLimiterRes(0, Number(ttl), shape.points + 1)
      } catch (error) {
        if (isProgrammingError(error)) throw error
        return insurance.block(key, seconds)
      }
    }
    limiter.debit = async (
      key,
      points,
      provisional,
      allowBlock,
    ): Promise<Settlement | undefined> => {
      const id = limiter.getKey(key)
      if (redis.status !== 'ready') return insurance.debit(key, points, provisional, allowBlock)
      const token = provisional ? randomUUID() : ''
      const ledger = receipts(id)
      const settle: Settlement = async (commit): Promise<void> => {
        if (commit) {
          // A lost reply is safe to replay. If HDEL itself is unavailable,
          // retire the hold in place without recreating a rolled-over ledger.
          try {
            await redis.hdel(ledger, token)
          } catch (error) {
            if (isProgrammingError(error)) throw error
            await redis.eval(RECONCILE_COMMIT, 1, ledger, token)
          }
          return
        }
        await redis.eval(REFUND, 2, id, ledger, token, shape.blockDuration ?? 0, shape.points)
      }
      const reserve = async (): Promise<[number, number]> =>
        (await redis.eval(
          RESERVE,
          2,
          id,
          ledger,
          points,
          shape.points,
          shape.duration,
          shape.blockDuration ?? 0,
          token,
          allowBlock ? 1 : 0,
        )) as [number, number]
      // Replay with the same token once. A successful first attempt returns
      // its existing receipt, while an active block still refuses admission.
      let receipt: [number, number] | undefined
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          receipt = await reserve()
          break
        } catch (error) {
          if (isProgrammingError(error)) throw error
          if (!provisional || redis.status !== 'ready') break
        }
      }
      if (!receipt) {
        // Even if both replies were lost, cancellation can still identify
        // the original shared debit alongside the insurance reservation.
        if (!provisional) return insurance.debit(key, points, false, allowBlock)
        let local: Settlement | undefined
        try {
          local = await insurance.debit(key, points, provisional, allowBlock)
        } catch (error) {
          await settle(false).catch(() => undefined)
          throw error
        }
        return async (commit): Promise<void> => {
          await Promise.all([local?.(commit), settle(commit)])
        }
      }
      const [accepted, wait] = receipt
      if (accepted === -1) throw new PendingLimit(0, wait, shape.points, false)
      if (!accepted) throw new RateLimiterRes(0, Math.max(0, wait), shape.points + points, false)
      return provisional ? settle : undefined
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
