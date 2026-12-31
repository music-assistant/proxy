import { Inject, Injectable, Logger, type FactoryProvider } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Redis } from 'ioredis'
import {
  type RateLimiterAbstract,
  RateLimiterMemory,
  RateLimiterRedis,
} from 'rate-limiter-flexible'
import { MetricsService } from '../metrics/metrics.service.js'
import { isProviderKey, PROVIDERS } from '../providers/provider-registry.js'
import type { ProviderDefinition } from '../providers/provider.types.js'
import { STATE_REDIS_CLIENT } from '../redis/redis.constants.js'
import { errorClass, isLimiterRes, isProgrammingError } from '../shared/limiter-errors.js'

/** One limiter per pace: a provider's key, or the pace group it shares. */
export type PaceLimiters = Record<string, RateLimiterAbstract>

/** Injection token for PaceLimiters; the default suite swaps in memory limiters. */
export const PACE_LIMITERS = Symbol('PACE_LIMITERS')

/** How long a request waits for a free upstream slot before it is refused. */
export const MAX_PACE_WAIT_MS = 2000

/** The wait a request refused while the state store is unreachable is told. */
export const PACE_UNAVAILABLE_WAIT_MS = 1000

/** The outcome of UpstreamPacer.take. */
export interface PaceOutcome {
  /**
   * Milliseconds until a slot frees up, when the request was refused;
   * undefined when it may go upstream.
   */
  refusedForMs?: number
  /** Whether the request waited for a slot before this outcome. */
  waited: boolean
  /** Gives back the slot taken, for a request that does not go upstream after all. */
  release: () => Promise<void>
}

/** The outcome for a request that takes no slot. */
const NO_SLOT: Omit<PaceOutcome, 'waited'> = { release: (): Promise<void> => Promise.resolve() }

/**
 * The pace a provider counts against: its group's, or its own.
 * @param provider - The provider definition.
 * @returns The limiter key.
 */
function paceOf(provider: ProviderDefinition): string {
  return provider.upstreamPaceGroup ?? provider.key
}

/**
 * The paces the registry gives an upstream rate, with that rate.
 * @returns Limiter key and requests per second, once per pace.
 */
function pacedProviders(): Array<[string, number]> {
  const paces = new Map<string, number>()
  for (const provider of Object.values(PROVIDERS)) {
    if (provider.upstreamPerSecond !== undefined) {
      paces.set(paceOf(provider), provider.upstreamPerSecond)
    }
  }
  return [...paces]
}

/**
 * Builds the pace limiters on the state store, shared by every worker that
 * reaches it. They have no in-memory insurance limiter: workers counting on
 * their own could go over the rate together.
 * @param redis - The state store client.
 * @returns The limiters.
 */
export function buildRedisPaceLimiters(redis: Redis): PaceLimiters {
  return Object.fromEntries(
    pacedProviders().map(([key, perSecond]): [string, RateLimiterAbstract] => [
      key,
      new RateLimiterRedis({
        keyPrefix: `pace:${key}`,
        points: perSecond,
        duration: 1,
        storeClient: redis,
        rejectIfRedisNotReady: true,
      }),
    ]),
  )
}

/**
 * Builds the same limiters in process memory, for the default suite.
 * @returns The limiters.
 */
export function buildMemoryPaceLimiters(): PaceLimiters {
  return Object.fromEntries(
    pacedProviders().map(([key, perSecond]): [string, RateLimiterAbstract] => [
      key,
      new RateLimiterMemory({ keyPrefix: `pace:${key}`, points: perSecond, duration: 1 }),
    ]),
  )
}

/** Provider for PACE_LIMITERS. */
export const paceLimitersProvider: FactoryProvider<PaceLimiters> = {
  provide: PACE_LIMITERS,
  inject: [STATE_REDIS_CLIENT],
  useFactory: (redis: Redis): PaceLimiters => buildRedisPaceLimiters(redis),
}

/**
 * Keeps the upstream requests of a provider with an `upstreamPerSecond` rate
 * below that rate per egress address (`UPSTREAM_EGRESS_ID`), across every
 * worker that shares the address. The providers of an `upstreamPaceGroup`
 * share one rate for the whole deployment.
 *
 * A request over the rate waits for the next free slot, up to
 * MAX_PACE_WAIT_MS, and is refused after that, or at once when as many
 * requests are already waiting as that wait can serve. While the state store cannot
 * answer, every request for a paced provider is refused.
 */
@Injectable()
export class UpstreamPacer {
  private readonly logger = new Logger(UpstreamPacer.name)
  private readonly egressId: string
  /** Requests waiting for a slot right now, per pace. */
  private readonly waiting = new Map<string, number>()

  /** How long a request may wait for a slot; replaceable in specs. */
  maxWaitMs = MAX_PACE_WAIT_MS

  constructor(
    @Inject(PACE_LIMITERS) private readonly limiters: PaceLimiters,
    private readonly metrics: MetricsService,
    configService: ConfigService,
  ) {
    this.egressId = configService.get<string>('UPSTREAM_EGRESS_ID') || 'all'
  }

  /**
   * Takes one upstream slot for a provider, waiting for one when needed.
   * @param provider - The provider key.
   * @returns Whether the request may go upstream, and how to give the slot back.
   * @throws A programming error the limiter rejected with.
   */
  async take(provider: string): Promise<PaceOutcome> {
    const definition = isProviderKey(provider) ? PROVIDERS[provider] : undefined
    const pace = definition === undefined ? provider : paceOf(definition)
    const limiter = this.limiters[pace]
    if (limiter === undefined) {
      return { ...NO_SLOT, waited: false }
    }
    // A group's upstream counts the client, whatever address it leaves from.
    const counter = definition?.upstreamPaceGroup === undefined ? this.egressId : 'all'
    const deadline = Date.now() + this.maxWaitMs
    for (let waited = false; ; waited = true) {
      try {
        const taken = await limiter.consume(counter)
        const windowEndsAt = Date.now() + taken.msBeforeNext
        return {
          waited,
          release: (): Promise<void> => this.release(limiter, counter, windowEndsAt),
        }
      } catch (refusal) {
        if (!isLimiterRes(refusal)) {
          return { ...NO_SLOT, waited, refusedForMs: this.unavailable(provider, refusal) }
        }
        const waitMs = Math.max(1, refusal.msBeforeNext)
        const waiting = this.waiting.get(pace) ?? 0
        if (Date.now() + waitMs > deadline || waiting >= this.maxWaiting(provider)) {
          this.metrics.paceRefused(provider)
          return { ...NO_SLOT, waited, refusedForMs: waitMs }
        }
        this.waiting.set(pace, waiting + 1)
        try {
          await new Promise((resolve): void => void setTimeout(resolve, waitMs))
        } finally {
          this.waiting.set(pace, (this.waiting.get(pace) ?? 1) - 1)
        }
      }
    }
  }

  /**
   * The most requests that may wait for a slot at once in this worker: as many
   * as the rate can serve within the longest wait. One more could only be
   * refused after holding its connection and a timer for that long, so it is
   * refused at once instead, and a client cannot queue requests without end.
   * @param provider - The provider key.
   * @returns The bound, at least the provider's rate for one second.
   */
  private maxWaiting(provider: string): number {
    const perSecond =
      (PROVIDERS as Record<string, { upstreamPerSecond?: number } | undefined>)[provider]
        ?.upstreamPerSecond ?? 1
    return perSecond * Math.max(1, Math.ceil(this.maxWaitMs / 1000))
  }

  /**
   * Gives a slot back while its window lasts; in a later window it is no
   * longer counted.
   * @param limiter - The pace's limiter.
   * @param counter - The key the slot was taken under.
   * @param windowEndsAt - When the slot's window ends, in epoch ms.
   * @returns Nothing; a slot that cannot be given back only lowers the rate.
   */
  private async release(
    limiter: RateLimiterAbstract,
    counter: string,
    windowEndsAt: number,
  ): Promise<void> {
    if (Date.now() >= windowEndsAt) {
      return
    }
    try {
      await limiter.reward(counter, 1)
    } catch {
      this.logger.debug('Could not give back an upstream slot')
    }
  }

  /**
   * Refuses a request when the limiter answered with an error rather than a
   * verdict: without the shared count no worker knows the rate, and going
   * over it puts the provider's key at risk. A bug is rethrown instead.
   * @param provider - The provider key.
   * @param error - What the limiter rejected with.
   * @returns The wait to tell the refused request.
   * @throws The error itself when it is a programming error.
   */
  private unavailable(provider: string, error: unknown): number {
    if (isProgrammingError(error)) {
      throw error
    }
    this.metrics.paceRefused(provider)
    this.logger.warn(`Upstream pacing unavailable (${errorClass(error)}); request refused`)
    return PACE_UNAVAILABLE_WAIT_MS
  }
}
