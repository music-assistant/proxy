import { Inject, Injectable, Logger } from '@nestjs/common'
import { BurstyRateLimiter, type RateLimiterRes } from 'rate-limiter-flexible'
import type { ProxyClient } from '../auth/auth.types.js'
import { MetricsService } from '../metrics/metrics.service.js'
import { BudgetExhaustedException } from './budget-exhausted.exception.js'
import { BUDGET_LIMITERS, type BudgetLimiters } from './budget-limiters.js'
import { rampMultiplier } from './reputation-ramp.js'

/**
 * What a miss costs until the cache policy (Phase 5) gives each route its own
 * cost.
 */
export const DEFAULT_MISS_COST = 2

/**
 * Reads a limiter rejection as a "limit reached" answer (a RateLimiterRes,
 * which carries `msBeforeNext`) rather than an error. Duck-typed: the class
 * can come from another module instance, where `instanceof` fails.
 * @param value - A rejection.
 * @returns True for a limit-reached answer, false for an error.
 */
function isLimiterRes(value: unknown): value is RateLimiterRes {
  return (
    typeof value === 'object' &&
    value !== null &&
    !(value instanceof Error) &&
    typeof (value as { msBeforeNext?: unknown }).msBeforeNext === 'number'
  )
}

/**
 * How far the sustained window may end before the burst block without being
 * blocked again. A block is set in whole seconds, so it can end up to a second
 * past the burst block; it is never more than that short of it once set.
 */
const BLOCK_TOLERANCE_MS = 1000

/** How many refused clients one worker remembers (BudgetService.rememberRefusal). */
export const MAX_REMEMBERED_REFUSALS = 10_000

/**
 * Converts a wait to a `Retry-After` value.
 * @param ms - The wait in milliseconds.
 * @returns Whole seconds, at least 1.
 */
function toRetryAfterSec(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000))
}

/**
 * Charges each upstream miss to the client that leads it.
 *
 * Two fixed windows keyed by `client_id`: the sustained window is spent first,
 * the burst window only once it is exhausted (BurstyRateLimiter). When the
 * burst window is exhausted as well, its block starts, and the sustained window
 * is blocked for the same remaining time: otherwise a fresh sustained minute
 * would let the client keep spending through the block, and the `Retry-After`
 * the caller was given would be a lie in the other direction.
 */
@Injectable()
export class BudgetService {
  private readonly logger = new Logger(BudgetService.name)
  private readonly limiter: BurstyRateLimiter
  /** Refused clients and when their refusal ends, in epoch ms (rememberRefusal). */
  private readonly refusedUntil = new Map<string, number>()

  /** The clock the ramp and the remembered refusals read; replaceable in specs. */
  now: () => number = (): number => Date.now()

  constructor(
    @Inject(BUDGET_LIMITERS) private readonly limiters: BudgetLimiters,
    private readonly metrics: MetricsService,
  ) {
    this.limiter = new BurstyRateLimiter(limiters.sustained, limiters.burst)
  }

  /**
   * Charges one miss.
   * @param client - The caller, as the proxy token identified it.
   * @param cost - The miss's base cost, before the reputation ramp.
   * @param provider - The provider, for the bounded metrics label only.
   * @returns The points charged.
   * @throws BudgetExhaustedException when the budget cannot cover the miss.
   */
  async charge(client: ProxyClient, cost: number, provider: string): Promise<number> {
    const now = this.now()
    const refusedUntil = this.refusedUntil.get(client.clientId)
    if (refusedUntil !== undefined) {
      if (refusedUntil > now) {
        this.metrics.budgetRejected(provider)
        throw new BudgetExhaustedException(toRetryAfterSec(refusedUntil - now))
      }
      this.refusedUntil.delete(client.clientId)
    }

    const points = cost * rampMultiplier(client.createdAt, now)
    try {
      await this.limiter.consume(client.clientId, points)
    } catch (rejection) {
      if (!isLimiterRes(rejection)) {
        // Neither the state store nor the insurance limiter answered, which the
        // insurance limiter should make unreachable. The budget is abuse
        // control, not access control, so the request goes ahead.
        this.logger.warn('Budget limiter unavailable; miss not charged')
        return 0
      }
      this.metrics.budgetRejected(provider)
      const waitMs = await this.waitAfterRefusal(client.clientId, rejection.msBeforeNext)
      this.rememberRefusal(client.clientId, now + waitMs)
      throw new BudgetExhaustedException(toRetryAfterSec(waitMs))
    }
    this.metrics.budgetCharged(provider, points)
    return points
  }

  /**
   * Remembers, in this worker, until when a client is refused. A refused client
   * that keeps asking is then answered without a state-store round trip, which
   * a flood of refused misses would otherwise cost four times each; and the
   * refusal holds here even if the state store stops answering and the
   * insurance limiter, which knows nothing of the block, takes over.
   *
   * Bounded: past the cap, expired entries are dropped first, then the oldest.
   * A dropped entry only costs that client's next request a round trip.
   * @param clientId - The refused client.
   * @param until - Epoch milliseconds when the refusal ends.
   * @returns Nothing.
   */
  private rememberRefusal(clientId: string, until: number): void {
    this.refusedUntil.delete(clientId)
    if (this.refusedUntil.size >= MAX_REMEMBERED_REFUSALS) {
      const now = this.now()
      for (const [id, expiry] of this.refusedUntil) {
        if (expiry <= now) {
          this.refusedUntil.delete(id)
        }
      }
      const oldest = this.refusedUntil.keys().next()
      if (this.refusedUntil.size >= MAX_REMEMBERED_REFUSALS && oldest.done !== true) {
        this.refusedUntil.delete(oldest.value)
      }
    }
    this.refusedUntil.set(clientId, until)
  }

  /**
   * How many refused clients this worker remembers.
   * @returns The count.
   */
  rememberedRefusals(): number {
    return this.refusedUntil.size
  }

  /**
   * Works out how long a refused client must wait, from the window that
   * actually refused rather than the combined lower bound BurstyRateLimiter
   * reports (the sooner of the two resets, which during a burst block is the
   * sustained minute). When the burst window is over its points, the sustained
   * window is blocked until the burst block ends, so the wait is the truth.
   * @param key - The client id.
   * @param combinedMs - BurstyRateLimiter's combined wait, the fallback.
   * @returns The wait in milliseconds.
   */
  private async waitAfterRefusal(key: string, combinedMs: number): Promise<number> {
    const { sustained, burst } = this.limiters
    try {
      const [sustainedRes, burstRes] = await Promise.all([sustained.get(key), burst.get(key)])
      if (burstRes !== null && burstRes.consumedPoints > burst.points) {
        const blockMs = burstRes.msBeforeNext
        // Once blocked, the sustained window ends with the burst block (to the
        // second it was rounded up to), so later refusals during the block skip
        // the write; the tolerance absorbs that rounding.
        if (sustainedRes === null || sustainedRes.msBeforeNext < blockMs - BLOCK_TOLERANCE_MS) {
          await sustained.block(key, toRetryAfterSec(blockMs))
        }
        return blockMs
      }
      return sustainedRes?.msBeforeNext ?? combinedMs
    } catch {
      // The reads go to the same store (or insurance limiter) the consume just
      // used; if they fail, the combined value is still a lower bound.
      return combinedMs
    }
  }
}
