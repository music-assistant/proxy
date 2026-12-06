import { Inject, Injectable, Logger, type FactoryProvider } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Redis } from 'ioredis'
import {
  type RateLimiterAbstract,
  RateLimiterMemory,
  RateLimiterRedis,
} from 'rate-limiter-flexible'
import { MetricsService } from '../metrics/metrics.service.js'
import { PROVIDERS } from '../providers/provider-registry.js'
import { STATE_REDIS_CLIENT } from '../redis/redis.constants.js'
import { errorClass, isLimiterRes, isProgrammingError } from '../shared/limiter-errors.js'

/** One limiter per paced provider, keyed by provider key. */
export type PaceLimiters = Record<string, RateLimiterAbstract>

/** Injection token for PaceLimiters; the default suite swaps in memory limiters. */
export const PACE_LIMITERS = Symbol('PACE_LIMITERS')

/** How long a request waits for a free upstream slot before it is refused. */
export const MAX_PACE_WAIT_MS = 2000

/**
 * The per-worker limit while the state store is unreachable: one request per
 * two seconds, so a node of six workers stays at three a second.
 */
const INSURANCE_SHAPE = { points: 1, duration: 2 }

/**
 * The providers the registry gives an upstream rate, with that rate.
 * @returns Provider key and requests per second.
 */
function pacedProviders(): Array<[string, number]> {
  return Object.values(PROVIDERS).flatMap((provider): Array<[string, number]> =>
    provider.upstreamPerSecond === undefined ? [] : [[provider.key, provider.upstreamPerSecond]],
  )
}

/**
 * Builds the pace limiters on the state store, shared by every worker that
 * reaches it, each with an in-memory insurance limiter for an outage.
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
        insuranceLimiter: new RateLimiterMemory({ keyPrefix: `pace:${key}`, ...INSURANCE_SHAPE }),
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
 * worker that shares the address.
 *
 * A request over the rate waits for the next free slot, up to
 * MAX_PACE_WAIT_MS, and is refused after that.
 */
@Injectable()
export class UpstreamPacer {
  private readonly logger = new Logger(UpstreamPacer.name)
  private readonly egressId: string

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
   * @returns Undefined when the request may go upstream; otherwise how many
   * milliseconds until a slot frees up.
   */
  async take(provider: string): Promise<number | undefined> {
    const limiter = this.limiters[provider]
    if (limiter === undefined) {
      return undefined
    }
    const deadline = Date.now() + this.maxWaitMs
    for (;;) {
      try {
        await limiter.consume(this.egressId)
        return undefined
      } catch (refusal) {
        if (!isLimiterRes(refusal)) {
          return this.unpaced(refusal)
        }
        const waitMs = Math.max(1, refusal.msBeforeNext)
        if (Date.now() + waitMs > deadline) {
          this.metrics.paceRefused(provider)
          return waitMs
        }
        await new Promise((resolve): void => void setTimeout(resolve, waitMs))
      }
    }
  }

  /**
   * Lets a request through when the limiter answered with an error rather than
   * a verdict, as the budget does; a bug is rethrown instead.
   * @param error - What the limiter rejected with.
   * @returns Undefined: the request goes upstream.
   * @throws The error itself when it is a programming error.
   */
  private unpaced(error: unknown): undefined {
    if (isProgrammingError(error)) {
      throw error
    }
    this.logger.warn(`Upstream pacing unavailable (${errorClass(error)}); request let through`)
    return undefined
  }
}
