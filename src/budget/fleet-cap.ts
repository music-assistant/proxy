import { Inject, Injectable, Logger, type FactoryProvider } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Redis } from 'ioredis'
import {
  type RateLimiterAbstract,
  RateLimiterMemory,
  RateLimiterRedis,
} from 'rate-limiter-flexible'
import { MetricsService } from '../metrics/metrics.service.js'
import type { ProviderKey } from '../providers/provider.types.js'
import { STATE_REDIS_CLIENT } from '../redis/redis.constants.js'
import { errorClass, isLimiterRes, isProgrammingError } from '../shared/limiter-errors.js'

/**
 * One capped provider's two fixed windows: every miss for that provider takes
 * a point from `all`; a background miss also takes one from `background`, so
 * the rest of `all` stays free for a user who is waiting. Both windows start
 * and end together, on the minute.
 */
export interface FleetLimiters {
  all: RateLimiterAbstract
  background: RateLimiterAbstract
}

/** The limiters of each capped provider. */
export type FleetLimiterTable = Partial<Record<ProviderKey, FleetLimiters>>

/** Injection token for the fleet limiters; the default suite swaps in memory limiters. */
export const FLEET_LIMITERS = Symbol('FLEET_LIMITERS')

/** One capped provider's numbers: misses per minute, and the background share of them. */
export interface FleetCapSettings {
  perMinute: number
  backgroundPerMinute: number
}

/** The capped providers, by the settings that size their caps. */
const FLEET_CAP_SETTINGS = {
  musicbrainz: {
    perMinute: 'MUSICBRAINZ_FLEET_MISSES_PER_MINUTE',
    backgroundPerMinute: 'MUSICBRAINZ_FLEET_BACKGROUND_PER_MINUTE',
  },
} as const satisfies Partial<Record<ProviderKey, Record<keyof FleetCapSettings, string>>>

/** How long a fleet cap window lasts. */
const WINDOW_SEC = 60

/** One limiter's shape, independent of its store. */
interface LimiterShape {
  keyPrefix: string
  points: number
  duration: number
}

/** What admit() hands an admitted miss. */
export interface FleetTicket {
  /** Gives the points back, for a miss that is not fetched after all. */
  release: () => Promise<void>
}

/** The ticket of a provider without a cap. */
export const UNCAPPED_TICKET: FleetTicket = { release: (): Promise<void> => Promise.resolve() }

/**
 * Reads the caps of every capped provider.
 * @param configService - Validated configuration.
 * @returns The numbers, by provider.
 */
export function readFleetCapSettings(
  configService: ConfigService,
): Partial<Record<ProviderKey, FleetCapSettings>> {
  const int = (name: string): number => Number(configService.getOrThrow<string>(name))
  return Object.fromEntries(
    Object.entries(FLEET_CAP_SETTINGS).map(([provider, names]) => [
      provider,
      { perMinute: int(names.perMinute), backgroundPerMinute: int(names.backgroundPerMinute) },
    ]),
  )
}

/**
 * Reads how many workers share this node.
 * @param configService - Validated configuration.
 * @returns The count, at least 1.
 */
export function readWorkersPerNode(configService: ConfigService): number {
  return Number(configService.getOrThrow<string>('WORKERS_PER_NODE'))
}

/**
 * The two windows' shapes. Keyed by provider and window, so the state store
 * holds `fleet:<provider>:<window>` and `fleet:<provider>:background:<window>`.
 * @param settings - The provider's numbers.
 * @returns The shapes.
 */
function shapes(settings: FleetCapSettings): Record<keyof FleetLimiters, LimiterShape> {
  return {
    all: { keyPrefix: 'fleet', points: settings.perMinute, duration: WINDOW_SEC },
    background: { keyPrefix: 'fleet', points: settings.backgroundPerMinute, duration: WINDOW_SEC },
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
 * Builds the fleet limiters on the state store, shared by every worker. While
 * the store is unreachable each worker counts on its own, against the cap
 * divided by the node's worker count, rounded up.
 * @param redis - The state store client.
 * @param settings - The caps, by provider.
 * @param workersPerNode - How many workers share the node.
 * @param onInsurance - Called each time an insurance limiter answers.
 * @returns The limiters.
 */
export function buildRedisFleetLimiters(
  redis: Redis,
  settings: Partial<Record<ProviderKey, FleetCapSettings>>,
  workersPerNode: number,
  onInsurance: () => void = (): void => undefined,
): FleetLimiterTable {
  const build = (shape: LimiterShape): RateLimiterAbstract =>
    new RateLimiterRedis({
      ...shape,
      storeClient: redis,
      rejectIfRedisNotReady: true,
      insuranceLimiter: new ReportingMemoryLimiter(
        { ...shape, points: Math.ceil(shape.points / workersPerNode) },
        onInsurance,
      ),
    })
  return mapSettings(settings, (shape) => ({
    all: build(shape.all),
    background: build(shape.background),
  }))
}

/**
 * Builds the same limiters in process memory, for the default suite.
 * @param settings - The caps, by provider.
 * @returns The limiters.
 */
export function buildMemoryFleetLimiters(
  settings: Partial<Record<ProviderKey, FleetCapSettings>>,
): FleetLimiterTable {
  return mapSettings(settings, (shape) => ({
    all: new RateLimiterMemory(shape.all),
    background: new RateLimiterMemory(shape.background),
  }))
}

/** Provider for FLEET_LIMITERS. */
export const fleetLimitersProvider: FactoryProvider<FleetLimiterTable> = {
  provide: FLEET_LIMITERS,
  inject: [STATE_REDIS_CLIENT, ConfigService, MetricsService],
  useFactory: (
    redis: Redis,
    configService: ConfigService,
    metrics: MetricsService,
  ): FleetLimiterTable =>
    buildRedisFleetLimiters(
      redis,
      readFleetCapSettings(configService),
      readWorkersPerNode(configService),
      (): void => metrics.fleetInsurance(),
    ),
}

/**
 * Caps how many upstream misses the whole deployment sends a provider per
 * minute, whoever leads them. Only capped providers are limited.
 *
 * Fails closed: when neither the state store nor the insurance limiter gives a
 * verdict, the miss is refused, because the cap is there to protect the
 * upstream. A refusal is the caller's to answer (a stale copy, or nothing).
 */
@Injectable()
export class FleetCapService {
  private readonly logger = new Logger(FleetCapService.name)

  /** The clock the windows read; replaceable in specs. */
  now: () => number = (): number => Date.now()

  constructor(
    @Inject(FLEET_LIMITERS) private readonly limiters: FleetLimiterTable,
    private readonly metrics: MetricsService,
  ) {}

  /**
   * Whether a provider's misses are capped.
   * @param provider - The provider key.
   * @returns True for a capped provider.
   */
  caps(provider: string): boolean {
    return this.limiters[provider as ProviderKey] !== undefined
  }

  /**
   * Takes a point for one miss: from the provider's cap, and for a background
   * miss also from its background share.
   * @param provider - The provider key.
   * @param background - Whether the miss is background work (`priority=low`).
   * @returns A ticket whose release gives the points back, or undefined when the
   *   cap refused the miss.
   * @throws A programming error a limiter rejected with.
   */
  async admit(provider: string, background: boolean): Promise<FleetTicket | undefined> {
    const limiters = this.limiters[provider as ProviderKey]
    if (limiters === undefined) {
      return UNCAPPED_TICKET
    }
    // Both keys name the same window, so the background share and the whole
    // cap reset together and background work cannot spill across a reset.
    const window = Math.floor(this.now() / (WINDOW_SEC * 1000))
    const windowEndsAt = (window + 1) * WINDOW_SEC * 1000
    const taken: Array<() => Promise<void>> = []
    try {
      if (background) {
        taken.push(
          await this.take(limiters.background, `${provider}:background:${window}`, windowEndsAt),
        )
      }
      taken.push(await this.take(limiters.all, `${provider}:${window}`, windowEndsAt))
    } catch (refusal) {
      await releaseAll(taken)
      if (!isLimiterRes(refusal)) {
        if (isProgrammingError(refusal)) {
          throw refusal
        }
        this.metrics.fleetUnavailable()
        this.logger.warn(`Fleet cap unavailable (${errorClass(refusal)}); miss refused`)
      }
      return undefined
    }
    return { release: (): Promise<void> => releaseAll(taken) }
  }

  /**
   * Takes one point from a limiter.
   * @param limiter - The limiter.
   * @param key - The key in it.
   * @param windowEndsAt - When the key's window ends, in epoch ms.
   * @returns Gives the point back while its window lasts; in a later window it
   *   is no longer counted.
   */
  private async take(
    limiter: RateLimiterAbstract,
    key: string,
    windowEndsAt: number,
  ): Promise<() => Promise<void>> {
    await limiter.consume(key)
    return async (): Promise<void> => {
      if (this.now() >= windowEndsAt) {
        return
      }
      try {
        await limiter.reward(key, 1)
      } catch {
        this.logger.debug('Could not give back a fleet cap point')
      }
    }
  }
}

/**
 * Builds one entry per capped provider.
 * @param settings - The caps, by provider.
 * @param build - Builds a provider's limiters from its shapes.
 * @returns The limiters, by provider.
 */
function mapSettings(
  settings: Partial<Record<ProviderKey, FleetCapSettings>>,
  build: (shape: Record<keyof FleetLimiters, LimiterShape>) => FleetLimiters,
): FleetLimiterTable {
  const table: FleetLimiterTable = {}
  for (const [provider, numbers] of Object.entries(settings)) {
    if (numbers !== undefined) {
      table[provider as ProviderKey] = build(shapes(numbers))
    }
  }
  return table
}

/**
 * Gives back every point taken.
 * @param taken - The release of each point.
 * @returns Nothing; never rejects.
 */
async function releaseAll(taken: Array<() => Promise<void>>): Promise<void> {
  await Promise.all(taken.map((release) => release()))
}
