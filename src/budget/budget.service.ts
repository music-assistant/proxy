import { Inject, Injectable, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { ProxyClient } from '../auth/auth.types.js'
import { MetricsService } from '../metrics/metrics.service.js'
import { errorClass, isLimiterRes, isProgrammingError } from '../shared/limiter-errors.js'
import { BudgetExhaustedException } from './budget-exhausted.exception.js'
import {
  BUDGET_LIMITERS,
  type BudgetLimiters,
  PendingLimit,
  type Settlement,
} from './budget-limiters.js'
import { rampMultiplier } from './reputation-ramp.js'

/** A provisional debit can be committed or returned once, even for shared collections. */
export interface BudgetReservation {
  commit(): number
  release(): Promise<void>
}

const UNCHARGED: BudgetReservation = { commit: () => 0, release: async () => {} }

/**
 * A typical miss cost. The proxy charges the policy row's `missCost`; this is
 * kept as the reference value for the budget specs.
 */
export const DEFAULT_MISS_COST = 2

/**
 * How far the sustained window may end before the burst block without being
 * blocked again. A block is set in whole seconds, so it can end up to a second
 * past the burst block; it is never more than that short of it once set.
 */
const BLOCK_TOLERANCE_MS = 1000

/** How many refused clients one worker remembers (BudgetService.rememberRefusal). */
export const MAX_REMEMBERED_REFUSALS = 10_000

/**
 * End of the rollout window when BUDGET_RAMP_EXEMPT_UNTIL is unset or empty:
 * Music Assistant 2.12 turns the proxy on for every install, and each one
 * registers a new key.
 */
export const BUILT_IN_RAMP_EXEMPT_UNTIL = '2027-02-01'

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
 * the burst window only once it is exhausted (the order BurstyRateLimiter
 * uses, driven here directly so the burst refusal itself is at hand). When
 * the burst window is exhausted as well, its block starts, and the sustained
 * window is blocked for the same remaining time: otherwise a fresh sustained
 * minute would let the client keep spending through the block, and the
 * `Retry-After` the caller was given would be a lie in the other direction.
 *
 * The wait comes from the burst limiter's own refusal, never from a later
 * read: when the state store refuses writes but still serves reads (a full
 * `noeviction` instance), the consume is answered by the insurance limiter
 * and a read would find nothing. The sustained block goes through the same
 * limiter, which hands a failed write to its insurance limiter in turn.
 */
@Injectable()
export class BudgetService {
  private readonly logger = new Logger(BudgetService.name)
  /** Refused clients and when their refusal ends, in epoch ms (rememberRefusal). */
  private readonly refusedUntil = new Map<string, number>()

  /**
   * End of the rollout window (BUDGET_RAMP_EXEMPT_UNTIL, else
   * BUILT_IN_RAMP_EXEMPT_UNTIL), in whole epoch seconds like the `created_at`
   * claim it is compared with.
   */
  private readonly rampExemptUntilSec: number

  /** The clock the ramp and the remembered refusals read; replaceable in specs. */
  now: () => number = (): number => Date.now()

  constructor(
    @Inject(BUDGET_LIMITERS) private readonly limiters: BudgetLimiters,
    private readonly metrics: MetricsService,
    configService: ConfigService,
  ) {
    const exemptUntil =
      configService.get<string>('BUDGET_RAMP_EXEMPT_UNTIL') || BUILT_IN_RAMP_EXEMPT_UNTIL
    this.rampExemptUntilSec = Math.floor(Date.parse(exemptUntil) / 1000)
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
    return (await this.admit(client, cost, provider, false)).commit()
  }

  /** Hold points across admission I/O. Record billing only at dispatch. */
  async reserve(client: ProxyClient, cost: number, provider: string): Promise<BudgetReservation> {
    return this.admit(client, cost, provider, true)
  }

  private async admit(
    client: ProxyClient,
    cost: number,
    provider: string,
    refundable: boolean,
  ): Promise<BudgetReservation> {
    this.assertNotRefused(client, provider)

    const now = this.now()
    const points = cost * rampMultiplier(client.createdAt, now, this.rampExemptUntilSec)
    const { sustained, burst } = this.limiters
    let settle: Settlement | undefined
    const debit = async (
      limiter: BudgetLimiters['sustained'],
      allowBlock = true,
    ): Promise<void> => {
      if (limiter.debit)
        settle = await limiter.debit(client.clientId, points, refundable, allowBlock)
      else await limiter.consume(client.clientId, points)
    }
    try {
      await debit(sustained)
    } catch (sustainedRefusal) {
      if (!isLimiterRes(sustainedRefusal)) {
        return this.unlimited(sustainedRefusal)
      }
      try {
        await debit(burst, !(sustainedRefusal instanceof PendingLimit))
      } catch (burstRefusal) {
        if (!isLimiterRes(burstRefusal)) {
          return this.unlimited(burstRefusal)
        }
        this.metrics.budgetRejected(provider)
        if (burstRefusal instanceof PendingLimit) throw new BudgetExhaustedException(1)
        // Over its points, the burst limiter reports the rest of its block.
        const waitMs = burstRefusal.msBeforeNext
        await this.blockSustained(client.clientId, sustainedRefusal.msBeforeNext, waitMs)
        // From the time the wait was measured, not from before the round trips:
        // the remembered refusal must not end before the Retry-After it sent.
        this.rememberRefusal(client.clientId, this.now() + waitMs)
        throw new BudgetExhaustedException(toRetryAfterSec(waitMs))
      }
    }
    let settled = false
    return {
      commit: (): number => {
        if (!settled) {
          this.metrics.budgetCharged(provider, points)
          void settle?.(true).catch((error: unknown) => {
            this.metrics.budgetUnavailable()
            this.logger.warn('Budget commit unavailable (' + errorClass(error) + ')')
          })
        }
        settled = true
        return points
      },
      release: async (): Promise<void> => {
        if (settled) return
        settled = true
        try {
          await settle?.(false)
        } catch (error) {
          this.metrics.budgetUnavailable()
          this.logger.warn('Budget refund unavailable (' + errorClass(error) + ')')
        }
      },
    }
  }

  /**
   * Whether this worker remembers refusing the client, without asking the
   * state store.
   * @param client - The caller.
   * @returns True while a refusal this worker gave the client lasts.
   */
  refuses(client: ProxyClient): boolean {
    const refusedUntil = this.refusedUntil.get(client.clientId)
    return refusedUntil !== undefined && refusedUntil > this.now()
  }

  /**
   * Refuses a client this worker already knows to be over its budget, without
   * charging it or asking the state store.
   * @param client - The caller, as the proxy token identified it.
   * @param provider - The provider, for the bounded metrics label only.
   * @throws BudgetExhaustedException while the client's refusal lasts.
   */
  assertNotRefused(client: ProxyClient, provider: string): void {
    const refusedUntil = this.refusedUntil.get(client.clientId)
    if (refusedUntil === undefined) {
      return
    }
    const now = this.now()
    if (refusedUntil > now) {
      this.metrics.budgetRejected(provider)
      throw new BudgetExhaustedException(toRetryAfterSec(refusedUntil - now))
    }
    this.refusedUntil.delete(client.clientId)
  }

  /**
   * Lets a miss through uncharged when a limiter answered with an error rather
   * than a verdict. The insurance limiter should make this unreachable; the
   * budget is abuse control, not access control, so the request goes ahead.
   * Counted (`budget.unavailable`) and logged with the error's class. A bug is
   * not let through this way: it is rethrown, so it fails loudly instead of
   * quietly turning the budget off.
   * @param error - What the limiter rejected with.
   * @returns An uncharged reservation.
   * @throws The error itself when it is a programming error.
   */
  private unlimited(error: unknown): BudgetReservation {
    if (isProgrammingError(error)) {
      throw error
    }
    this.metrics.budgetUnavailable()
    this.logger.warn(`Budget limiter unavailable (${errorClass(error)}); miss not charged`)
    return UNCHARGED
  }

  /**
   * Blocks the sustained window until the burst block ends, unless it already
   * ends then. Once blocked, the sustained window ends with the burst block (to
   * the second it was rounded up to), so later refusals during the block skip
   * the write; the tolerance absorbs that rounding.
   * @param key - The client id.
   * @param sustainedMs - When the sustained window ends, as its refusal reported.
   * @param blockMs - When the burst block ends.
   * @returns Nothing; a failed block only costs the truthfulness of later waits.
   */
  private async blockSustained(key: string, sustainedMs: number, blockMs: number): Promise<void> {
    if (sustainedMs >= blockMs - BLOCK_TOLERANCE_MS) {
      return
    }
    try {
      await this.limiters.sustained.block(key, toRetryAfterSec(blockMs))
    } catch {
      this.logger.warn('Could not block the sustained budget window')
    }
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
}
