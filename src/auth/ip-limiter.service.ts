import { Inject, Injectable, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Redis } from 'ioredis'
import {
  type RateLimiterAbstract,
  RateLimiterMemory,
  RateLimiterRedis,
} from 'rate-limiter-flexible'
import { MetricsService } from '../metrics/metrics.service.js'
import { STATE_REDIS_CLIENT } from '../redis/redis.constants.js'
import { errorClass, isProgrammingError } from '../shared/limiter-errors.js'
import type { ClientAddressHashes } from './ip-hash.service.js'
import { OAuthError } from './oauth-error.js'

/**
 * The per-address limiters on `/register` and `/token`: one set keyed by the
 * address (IPv4) or /64 (IPv6), and a looser set keyed by the IPv6 /48.
 */
export interface IpLimiters {
  registerHour: RateLimiterAbstract
  registerDay: RateLimiterAbstract
  token: RateLimiterAbstract
  registerHourWide: RateLimiterAbstract
  registerDayWide: RateLimiterAbstract
  tokenWide: RateLimiterAbstract
}

/** Injection token for IpLimiters; the default suite swaps in memory limiters. */
export const IP_LIMITERS = Symbol('IP_LIMITERS')

/**
 * How much more an IPv6 /48 may do than one /64. A /48 is usually one site,
 * which may hold several homes' worth of installs, so it gets more room; but
 * a bounded amount, where 65,536 separate /64 limits would not be.
 */
export const WIDE_LIMIT_FACTOR = 16

/** The four configured numbers. */
export interface IpLimitSettings {
  registerPerHour: number
  registerPerDay: number
  registerBlockSeconds: number
  tokenPerHour: number
}

/** One limiter's shape, independent of its store. */
interface LimiterShape {
  keyPrefix: string
  points: number
  duration: number
  blockDuration?: number
}

const HOUR = 3600
const DAY = 86_400

/**
 * Reads the limit settings.
 * @param configService - Validated configuration.
 * @returns The numbers.
 */
export function readIpLimitSettings(configService: ConfigService): IpLimitSettings {
  const int = (name: string): number => Number(configService.getOrThrow<string>(name))
  return {
    registerPerHour: int('REGISTER_LIMIT_PER_HOUR'),
    registerPerDay: int('REGISTER_LIMIT_PER_DAY'),
    registerBlockSeconds: int('REGISTER_BLOCK_SECONDS'),
    tokenPerHour: int('TOKEN_LIMIT_PER_HOUR'),
  }
}

/**
 * The limiters' shapes. Exceeding either registration limit blocks further
 * registrations from the address (or /48) for `registerBlockSeconds`. Only the
 * hourly limiters carry the block: on a limiter, `blockDuration` replaces the
 * key's expiry, so on the daily one it would end the 24-hour count after an
 * hour. Exceeding the daily limit blocks the hourly limiter instead
 * (`IpLimiterService.consumeDaily`).
 * @param settings - The numbers.
 * @returns Shapes keyed like IpLimiters.
 */
function shapes(settings: IpLimitSettings): Record<keyof IpLimiters, LimiterShape> {
  const block = settings.registerBlockSeconds
  const wide = WIDE_LIMIT_FACTOR
  return {
    registerHour: {
      keyPrefix: 'auth:rl:register:h',
      points: settings.registerPerHour,
      duration: HOUR,
      blockDuration: block,
    },
    registerDay: {
      keyPrefix: 'auth:rl:register:d',
      points: settings.registerPerDay,
      duration: DAY,
    },
    token: { keyPrefix: 'auth:rl:token:h', points: settings.tokenPerHour, duration: HOUR },
    registerHourWide: {
      keyPrefix: 'auth:rl:register:h48',
      points: settings.registerPerHour * wide,
      duration: HOUR,
      blockDuration: block,
    },
    registerDayWide: {
      keyPrefix: 'auth:rl:register:d48',
      points: settings.registerPerDay * wide,
      duration: DAY,
    },
    tokenWide: {
      keyPrefix: 'auth:rl:token:h48',
      points: settings.tokenPerHour * wide,
      duration: HOUR,
    },
  }
}

/**
 * Builds a limiter for each shape.
 * @param settings - The numbers.
 * @param build - Makes one limiter.
 * @returns The limiters.
 */
function buildAll(
  settings: IpLimitSettings,
  build: (shape: LimiterShape) => RateLimiterAbstract,
): IpLimiters {
  const all = shapes(settings)
  return Object.fromEntries(
    (Object.keys(all) as Array<keyof IpLimiters>).map((name) => [name, build(all[name])]),
  ) as unknown as IpLimiters
}

/**
 * Builds the limiters on the state store. Each has an in-memory insurance
 * limiter, used while the store is unreachable (`rejectIfRedisNotReady`
 * hands the request to it at once instead of queueing behind a reconnect), so
 * the limits keep holding per worker during an outage.
 * @param redis - The state store client.
 * @param settings - The numbers.
 * @returns The limiters.
 */
export function buildRedisIpLimiters(redis: Redis, settings: IpLimitSettings): IpLimiters {
  return buildAll(
    settings,
    (shape: LimiterShape): RateLimiterAbstract =>
      new RateLimiterRedis({
        ...shape,
        storeClient: redis,
        rejectIfRedisNotReady: true,
        insuranceLimiter: new RateLimiterMemory(shape),
      }),
  )
}

/**
 * Builds the same limiters in process memory, for the default suite.
 * @param settings - The numbers.
 * @returns The limiters.
 */
export function buildMemoryIpLimiters(settings: IpLimitSettings): IpLimiters {
  return buildAll(
    settings,
    (shape: LimiterShape): RateLimiterAbstract => new RateLimiterMemory(shape),
  )
}

/** Provider for IP_LIMITERS. */
export const ipLimitersProvider = {
  provide: IP_LIMITERS,
  inject: [STATE_REDIS_CLIENT, ConfigService],
  useFactory: (redis: Redis, configService: ConfigService): IpLimiters =>
    buildRedisIpLimiters(redis, readIpLimitSettings(configService)),
}

/**
 * Whether a limiter rejection is a "limit reached" answer (a RateLimiterRes,
 * which carries `msBeforeNext`) rather than an error. Duck-typed: the class
 * can come from another module instance, where `instanceof` fails.
 * @param value - A rejection.
 * @returns The wait in milliseconds, or undefined for an error.
 */
function limitReachedWait(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null || value instanceof Error) {
    return undefined
  }
  const wait = (value as { msBeforeNext?: unknown }).msBeforeNext
  return typeof wait === 'number' ? wait : undefined
}

/**
 * Charges the per-address limits on the auth endpoints.
 *
 * Keys are address hashes (IpHashService), never addresses.
 */
@Injectable()
export class IpLimiterService {
  private readonly logger = new Logger(IpLimiterService.name)

  constructor(
    @Inject(IP_LIMITERS) private readonly limiters: IpLimiters,
    private readonly metrics: MetricsService,
  ) {}

  /**
   * Charges one registration attempt, at both widths.
   * @param hashes - The caller's address hashes.
   * @returns Nothing; throws a 429 OAuthError when a limit is exceeded.
   */
  async consumeRegister(hashes: ClientAddressHashes): Promise<void> {
    await this.consume(this.limiters.registerHour, hashes.address)
    await this.consumeDaily(this.limiters.registerDay, this.limiters.registerHour, hashes.address)
    if (hashes.wide !== undefined) {
      await this.consume(this.limiters.registerHourWide, hashes.wide)
      await this.consumeDaily(
        this.limiters.registerDayWide,
        this.limiters.registerHourWide,
        hashes.wide,
      )
    }
  }

  /**
   * Charges one token request, at both widths.
   * @param hashes - The caller's address hashes.
   * @returns Nothing; throws a 429 OAuthError when a limit is exceeded.
   */
  async consumeToken(hashes: ClientAddressHashes): Promise<void> {
    await this.consume(this.limiters.token, hashes.address)
    if (hashes.wide !== undefined) {
      await this.consume(this.limiters.tokenWide, hashes.wide)
    }
  }

  /**
   * Charges the daily limiter, leaving its 24-hour window intact. When it
   * refuses, the hourly limiter is blocked for its block length, so the
   * documented "blocked for an hour" holds even if the daily window happens
   * to end sooner.
   * @param day - The daily limiter.
   * @param hour - The hourly limiter, which carries the block.
   * @param key - The address hash.
   */
  private async consumeDaily(
    day: RateLimiterAbstract,
    hour: RateLimiterAbstract,
    key: string,
  ): Promise<void> {
    try {
      await this.consume(day, key)
    } catch (error) {
      if (error instanceof OAuthError && error.getStatus() === 429 && hour.blockDuration > 0) {
        await hour.block(key, hour.blockDuration).catch((): undefined => undefined)
      }
      throw error
    }
  }

  /**
   * Charges one point.
   * @param limiter - The limiter.
   * @param key - The address hash.
   */
  private async consume(limiter: RateLimiterAbstract, key: string): Promise<void> {
    try {
      await limiter.consume(key)
    } catch (rejection) {
      const wait = limitReachedWait(rejection)
      if (wait !== undefined) {
        throw new OAuthError(429, 'slow_down', 'Too many requests from this address', {
          'Retry-After': String(Math.max(1, Math.ceil(wait / 1000))),
        })
      }
      // Neither store answered (the insurance limiter should make this
      // unreachable). An address limit is abuse control, not access control,
      // so the request goes ahead rather than auth failing outright. A bug
      // is not let through this way: rethrown, it fails loudly instead of
      // quietly turning the limit off.
      if (isProgrammingError(rejection)) {
        throw rejection
      }
      this.metrics.addressLimitUnavailable()
      this.logger.warn(
        `Address limiter unavailable (${errorClass(rejection)}); request not limited`,
      )
    }
  }
}
