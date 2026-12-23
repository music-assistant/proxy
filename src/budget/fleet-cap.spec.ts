import { Redis } from 'ioredis'
import { RateLimiterMemory } from 'rate-limiter-flexible'
import { MetricsService } from '../metrics/metrics.service.js'
import {
  buildMemoryFleetLimiters,
  buildRedisFleetLimiters,
  FleetCapService,
  type FleetLimiterTable,
  UNCAPPED_TICKET,
} from './fleet-cap.js'

/**
 * A fleet cap on memory limiters.
 * @param perMinute - Misses per minute.
 * @param backgroundPerMinute - The background share.
 * @returns The service and its metrics.
 */
function memoryCap(
  perMinute: number,
  backgroundPerMinute: number,
): { cap: FleetCapService; metrics: MetricsService } {
  const metrics = new MetricsService()
  const limiters = buildMemoryFleetLimiters({ musicbrainz: { perMinute, backgroundPerMinute } })
  return { cap: new FleetCapService(limiters, metrics), metrics }
}

/**
 * Admits misses until one is refused.
 * @param cap - The cap.
 * @param background - Whether they are background work.
 * @returns How many were admitted.
 */
async function admitted(cap: FleetCapService, background: boolean): Promise<number> {
  for (let count = 0; count < 1000; count += 1) {
    if ((await cap.admit('musicbrainz', background)) === undefined) {
      return count
    }
  }
  throw new Error('never refused')
}

/**
 * The fleet counters.
 * @param metrics - The metrics.
 * @returns Misses refused by the cap per provider and class, and those refused
 *   without a verdict.
 */
function fleetCounters(metrics: MetricsService): {
  unavailable: number
  refused: Record<string, { background: number; interactive: number }>
} {
  return (metrics.snapshot() as { fleet: ReturnType<typeof fleetCounters> }).fleet
}

/** A whole minute since the epoch, where a fleet cap window starts. */
const MINUTE = 29_500_000
/** That minute in epoch ms. */
const MINUTE_MS = MINUTE * 60_000

describe('FleetCapService', (): void => {
  it('caps only the providers it has limiters for', async (): Promise<void> => {
    const { cap } = memoryCap(1, 1)

    expect(cap.caps('musicbrainz')).toBe(true)
    expect(cap.caps('lrclib')).toBe(false)
    expect(await cap.admit('lrclib', true)).toBe(UNCAPPED_TICKET)
  })

  it('admits the cap per minute, background work only its share of it', async (): Promise<void> => {
    const { cap } = memoryCap(100, 70)

    expect(await admitted(cap, true)).toBe(70)
    expect(await admitted(cap, false)).toBe(30)
    expect(await admitted(cap, true)).toBe(0)
  })

  it('gives both points back on release', async (): Promise<void> => {
    const { cap } = memoryCap(2, 1)
    const ticket = await cap.admit('musicbrainz', true)
    await ticket?.release()

    expect(await admitted(cap, true)).toBe(1)
    expect(await admitted(cap, false)).toBe(1)
  })

  it('gives the background point back when the whole cap refuses', async (): Promise<void> => {
    const { cap } = memoryCap(1, 2)
    cap.now = (): number => MINUTE_MS + 30_000
    await cap.admit('musicbrainz', false)

    expect(await cap.admit('musicbrainz', true)).toBeUndefined()

    const limiters = (cap as unknown as { limiters: FleetLimiterTable }).limiters
    const background = await limiters.musicbrainz?.background.get(
      `musicbrainz:background:${MINUTE}`,
    )
    expect(background?.consumedPoints ?? 0).toBe(0)
  })

  it('resets the background share and the whole cap together, on the minute', async (): Promise<void> => {
    const { cap } = memoryCap(5, 3)
    const at = async (second: number, background: boolean, count = 1): Promise<number> => {
      cap.now = (): number => MINUTE_MS + second * 1000
      let admittedCount = 0
      for (let n = 0; n < count; n += 1) {
        if ((await cap.admit('musicbrainz', background)) !== undefined) {
          admittedCount += 1
        }
      }
      return admittedCount
    }

    const admittedCounts = [
      await at(0, false),
      await at(30, true),
      await at(61, true, 2),
      await at(91, true, 3),
      await at(92, false),
    ]

    // The window from 60 to 120 holds 3 background misses at most, so a user
    // still finds room in it.
    expect(admittedCounts).toEqual([1, 1, 2, 1, 1])
  })

  it('counts a miss the cap refused, by its class', async (): Promise<void> => {
    const { cap, metrics } = memoryCap(1, 1)
    await cap.admit('musicbrainz', false)

    await cap.admit('musicbrainz', false)
    await cap.admit('musicbrainz', true)

    expect(fleetCounters(metrics)).toEqual({
      unavailable: 0,
      refused: { musicbrainz: { background: 1, interactive: 1 } },
    })
  })

  it('gives a point back only within the window it was taken in', async (): Promise<void> => {
    const { cap } = memoryCap(1, 1)
    cap.now = (): number => MINUTE_MS + 59_000
    const ticket = await cap.admit('musicbrainz', false)
    cap.now = (): number => MINUTE_MS + 61_000
    await cap.admit('musicbrainz', false)

    await ticket?.release()

    expect(await cap.admit('musicbrainz', false)).toBeUndefined()
  })

  it('refuses when no limiter gives a verdict, because the cap protects the upstream', async (): Promise<void> => {
    const metrics = new MetricsService()
    const broken = new RateLimiterMemory({ points: 1, duration: 60 })
    broken.consume = (): never => {
      throw Object.assign(new Error('store down'), { name: 'ReplyError' })
    }
    const cap = new FleetCapService({ musicbrainz: { all: broken, background: broken } }, metrics)

    expect(await cap.admit('musicbrainz', false)).toBeUndefined()
    // Not a refusal of the cap: that counter is what the cap is sized by.
    expect(fleetCounters(metrics)).toEqual({ unavailable: 1, refused: {} })
  })

  it('rethrows a programming error instead of refusing quietly', async (): Promise<void> => {
    const broken = new RateLimiterMemory({ points: 1, duration: 60 })
    broken.consume = (): never => {
      throw new TypeError('bug')
    }
    const cap = new FleetCapService(
      { musicbrainz: { all: broken, background: broken } },
      new MetricsService(),
    )

    await expect(cap.admit('musicbrainz', false)).rejects.toThrow(TypeError)
  })

  it('refuses every miss while the state store is down, with no per-worker allowance', async (): Promise<void> => {
    // Never connected: the store cannot answer.
    const redis = new Redis('redis://127.0.0.1:1', { lazyConnect: true, enableOfflineQueue: false })
    const metrics = new MetricsService()
    const limiters = buildRedisFleetLimiters(redis, {
      musicbrainz: { perMinute: 100, backgroundPerMinute: 70 },
    })
    const cap = new FleetCapService(limiters, metrics)

    try {
      expect(await admitted(cap, true)).toBe(0)
      expect(await admitted(cap, false)).toBe(0)
      expect(fleetCounters(metrics)).toEqual({ unavailable: 2, refused: {} })
    } finally {
      redis.disconnect()
    }
  })
})
