import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common'
import type { Redis } from 'ioredis'
import { MetricsService } from '../metrics/metrics.service.js'
import { PROVIDERS } from '../providers/provider-registry.js'
import type { ProviderKey } from '../providers/provider.types.js'
import { STATE_REDIS_CLIENT } from '../redis/redis.constants.js'
import { describeRedisError } from '../redis/redis-errors.js'

/** The longest a provider is held in cool-down: the cap on a Retry-After, and on the backoff. */
export const MAX_COOL_DOWN_SEC = 300

/**
 * The cool-down after an upstream 429 that names no wait the proxy can read
 * (Apple Music sends none): long enough for a per-second limit to pass, short
 * enough that a passing capacity limit does not hold the provider back for long.
 * Also the first rest of a backoff.
 */
export const DEFAULT_COOL_DOWN_SEC = 10

/** How soon after a rest ends a start without an asked wait doubles that rest. */
const BACKOFF_WINDOW_MS = 60_000

/** How often each worker reads the rests the other workers started. */
const SYNC_INTERVAL_MS = 1000

/** Every provider that can rest, in the order sync() reads their keys. */
const PROVIDER_KEYS = Object.keys(PROVIDERS) as ProviderKey[]

/**
 * Starts or extends a provider's rest. KEYS[1] the provider's key, holding
 * "<until> <delay>": when the rest ends and the longest wait it was set for,
 * in ms. ARGV the caller's time and the asked wait (empty for none), in ms.
 *
 * A rest in progress is only extended, by a longer asked wait, and keeps the
 * longer of its waits, so a short extension does not shrink the next backoff.
 * Otherwise the new rest lasts the asked wait; without one, twice the last rest (capped, and
 * at least the default) when that ended within the backoff window, else the
 * default. The key outlives the rest by that window. Returns { until, 1 } when
 * a rest started, { until, 0 } when one was already in progress.
 *
 * Every decision compares against the caller's time, never the server's.
 * Numbers are integers and are written with '%.0f': ioredis-mock's Lua holds
 * epoch milliseconds as floats, which plain concatenation prints with '.0'.
 */
const START_SCRIPT = `
local now, asked = tonumber(ARGV[1]), tonumber(ARGV[2])
local untilMs, lastDelay = string.match(redis.call('GET', KEYS[1]) or '0 0', '^(%d+) (%d+)$')
untilMs, lastDelay = tonumber(untilMs), tonumber(lastDelay)
local started = 1
local delay = asked
local kept = 0
if untilMs > now then
  if asked == nil or now + asked <= untilMs then
    return { untilMs, 0 }
  end
  started = 0
  kept = lastDelay
elseif asked == nil then
  delay = ${DEFAULT_COOL_DOWN_SEC * 1000}
  if now - untilMs < ${BACKOFF_WINDOW_MS} then
    delay = math.max(math.min(lastDelay * 2, ${MAX_COOL_DOWN_SEC * 1000}), ${DEFAULT_COOL_DOWN_SEC * 1000})
  end
end
redis.call('SET', KEYS[1], string.format('%.0f %.0f', now + delay, math.max(delay, kept)), 'PX', delay + ${BACKOFF_WINDOW_MS})
return { now + delay, started }
`

/** The client, with the start script registered as a command. */
type ScriptedRedis = Redis & {
  startCoolDown(key: string, now: string, askedMs: string): Promise<[number, number]>
}

/**
 * The state-store key of a provider's cool-down.
 * @param provider - The provider key.
 * @returns The key.
 */
function keyOf(provider: string): string {
  return `cooldown:${provider}`
}

/**
 * Each provider's cool-down: while it lasts, the proxy sends that provider
 * nothing. Shared by every worker through the state store; a worker that
 * starts a rest keeps to it at once, and the others learn of it within a
 * second. A rest is never shortened, only extended. While the state store
 * cannot be reached, each worker rests on its own.
 *
 * No clock of its own: callers pass the time, in epoch ms.
 */
@Injectable()
export class CoolDownService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(CoolDownService.name)

  /** Per provider, when (epoch ms) its rest ends as this worker knows it. */
  private readonly coolUntil = new Map<string, number>()

  private syncTimer: NodeJS.Timeout | undefined
  private syncing = false

  constructor(
    @Inject(STATE_REDIS_CLIENT) private readonly redis: Redis,
    private readonly metrics: MetricsService,
  ) {}

  /** Starts reading the rests the other workers started, every second. */
  onApplicationBootstrap(): void {
    this.syncTimer = setInterval((): void => void this.sync(), SYNC_INTERVAL_MS).unref()
  }

  /**
   * Stops reading them. In `onApplicationShutdown`, not `onModuleDestroy`:
   * that is after the HTTP server has drained (HttpDrainService), so a request
   * still in progress keeps to a rest another worker starts meanwhile.
   */
  onApplicationShutdown(): void {
    clearInterval(this.syncTimer)
  }

  /**
   * When a provider's rest ends, as this worker knows it.
   * @param provider - The provider key.
   * @returns Epoch ms; 0 when it has had none.
   */
  until(provider: string): number {
    return this.coolUntil.get(provider) ?? 0
  }

  /**
   * Rests a provider, on every worker. This worker rests at once; the state
   * store then decides the length for all of them, and may only lengthen it.
   *
   * A rest in progress is only extended, by a longer asked wait. Without an
   * asked wait the rest lasts DEFAULT_COOL_DOWN_SEC, doubling (up to
   * MAX_COOL_DOWN_SEC) for each start that comes within a minute after the
   * previous rest ended. While the state store does not answer, the rest is
   * this worker's alone, and never doubles.
   *
   * A started rest is logged once and counted as `coolDownStarted`.
   * @param provider - The provider key.
   * @param now - The caller's time, epoch ms.
   * @param askedMs - How long to rest, in ms; undefined to let the backoff decide.
   * @param reason - What started it, for the log.
   * @returns Nothing; never rejects.
   */
  async start(
    provider: string,
    now: number,
    askedMs: number | undefined,
    reason: string,
  ): Promise<void> {
    const asked = askedMs === undefined ? undefined : Math.ceil(askedMs)
    const resting = this.until(provider) > now
    if (asked !== undefined) {
      this.extend(provider, now + asked)
    } else if (!resting) {
      this.extend(provider, now + DEFAULT_COOL_DOWN_SEC * 1000)
    }

    const shared = await this.startShared(provider, now, asked)
    if (shared === undefined) {
      if (!resting) {
        this.report(provider, this.until(provider) - now, 'this worker', reason)
      }
      return
    }
    const [untilMs, started] = shared
    this.extend(provider, untilMs)
    if (started === 1) {
      this.report(provider, untilMs - now, 'every worker', reason)
    }
  }

  /**
   * Reads the rests every worker started, keeping the later end of what this
   * worker knows and what the state store holds. Skipped while the state store
   * is not connected, and while the previous read is still running.
   * @returns Nothing; never rejects.
   */
  async sync(): Promise<void> {
    if (this.syncing || !this.ready()) {
      return
    }
    this.syncing = true
    try {
      const values = await this.redis.mget(...PROVIDER_KEYS.map(keyOf))
      for (const [index, provider] of PROVIDER_KEYS.entries()) {
        const value = values[index]
        if (value !== null) {
          this.extend(provider, Number.parseInt(value, 10))
        }
      }
    } catch (error) {
      this.logger.debug(`Cool-downs not read: ${describeRedisError(error)}`)
    } finally {
      this.syncing = false
    }
  }

  /**
   * Starts or extends the rest in the state store.
   * @param provider - The provider key.
   * @param now - The caller's time, epoch ms.
   * @param askedMs - The asked wait in whole ms, if any.
   * @returns When the rest ends and 1 when this call started it (else 0), or
   *   undefined when the state store did not answer.
   */
  private async startShared(
    provider: string,
    now: number,
    askedMs: number | undefined,
  ): Promise<[number, number] | undefined> {
    if (!this.ready()) {
      return undefined
    }
    try {
      return await this.scripted().startCoolDown(
        keyOf(provider),
        String(now),
        askedMs === undefined ? '' : String(askedMs),
      )
    } catch (error) {
      this.logger.debug(`${provider} cool-down not shared: ${describeRedisError(error)}`)
      return undefined
    }
  }

  /**
   * Moves a provider's rest end later; an earlier end is ignored.
   * @param provider - The provider key.
   * @param untilMs - The end, epoch ms.
   */
  private extend(provider: string, untilMs: number): void {
    if (untilMs > this.until(provider)) {
      this.coolUntil.set(provider, untilMs)
    }
  }

  /**
   * Logs and counts a started rest.
   * @param provider - The provider key.
   * @param lengthMs - How long it lasts.
   * @param scope - Who rests: every worker, or this worker.
   * @param reason - What started it.
   */
  private report(provider: string, lengthMs: number, scope: string, reason: string): void {
    this.metrics.coolDownStarted(provider)
    this.logger.log(
      `COOL   ${provider} rests ${Math.ceil(lengthMs / 1000)}s on ${scope} (${reason})`,
    )
  }

  /**
   * Whether the state store is connected, checked as rate-limiter-flexible
   * checks it. A client without a status (ioredis-mock) counts as connected.
   * @returns True when commands can be sent.
   */
  private ready(): boolean {
    const status: string | undefined = this.redis.status
    return status === undefined || status === 'ready'
  }

  /**
   * The client with the start script registered (once; ioredis sends it by SHA
   * and reloads it if the server has forgotten it).
   * @returns The client.
   */
  private scripted(): ScriptedRedis {
    const client = this.redis as ScriptedRedis
    if (typeof client.startCoolDown !== 'function') {
      this.redis.defineCommand('startCoolDown', { numberOfKeys: 1, lua: START_SCRIPT })
    }
    return client
  }
}
