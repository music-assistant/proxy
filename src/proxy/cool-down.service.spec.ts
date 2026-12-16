import { Logger } from '@nestjs/common'
import type { Redis } from 'ioredis'
import RedisMock from 'ioredis-mock'
import { MetricsService } from '../metrics/metrics.service.js'
import { CoolDownService } from './cool-down.service.js'

/** The callers' clock: decisions read it, never the store's. */
const NOW = 1_765_000_000_000

describe('CoolDownService', (): void => {
  let port = 7600
  let redis: InstanceType<typeof RedisMock>
  let metrics: MetricsService
  let logged: string[]
  let restoreLog: () => void

  beforeEach((): void => {
    // A port of its own per test: ioredis-mock shares a keyspace per host:port.
    port += 1
    redis = new RedisMock({ port })
    metrics = new MetricsService()
    logged = []
    const original = Logger.prototype.log
    Logger.prototype.log = function capture(message: unknown): void {
      logged.push(String(message))
    }
    restoreLog = (): void => {
      Logger.prototype.log = original
    }
  })

  afterEach((): void => {
    restoreLog()
  })

  /**
   * One worker: a client of its own on the shared state store.
   * @param client - The worker's client.
   * @returns The worker's service.
   */
  const worker = (client = new RedisMock({ port })): CoolDownService =>
    new CoolDownService(client as unknown as Redis, metrics)

  /**
   * A client whose connection is not ready, as ioredis reports it.
   * @param status - The ioredis status.
   * @returns The client.
   */
  const notReady = (status = 'reconnecting'): InstanceType<typeof RedisMock> =>
    Object.assign(new RedisMock({ port }), { status })

  /**
   * How many rests were counted as started for a provider.
   * @param provider - The provider key.
   * @returns The count.
   */
  const started = (provider: string): number =>
    (
      metrics.snapshot() as {
        providers: Record<string, { coolDownStarted: number } | undefined>
      }
    ).providers[provider]?.coolDownStarted ?? 0

  /**
   * Waits until a condition holds, for up to three seconds.
   * @param condition - The condition.
   */
  const eventually = async (condition: () => boolean): Promise<void> => {
    const deadline = Date.now() + 3000
    while (!condition()) {
      if (Date.now() > deadline) {
        throw new Error('the condition never held')
      }
      await new Promise((resolve): void => void setTimeout(resolve, 10))
    }
  }

  describe('start', (): void => {
    it('rests for the asked wait, on this worker at once and in the state store', async (): Promise<void> => {
      const service = worker()

      const pending = service.start('tidal', NOW, 15_000, 'upstream 429')
      const atOnce = service.until('tidal')
      await pending

      expect(atOnce).toBe(NOW + 15_000)
      expect(service.until('tidal')).toBe(NOW + 15_000)
      expect(await redis.get('cooldown:tidal')).toBe(`${NOW + 15_000} 15000`)
      // Cleanup only: the key outlives the rest by the backoff window.
      const ttl = await redis.pttl('cooldown:tidal')
      expect(ttl).toBeGreaterThan(74_000)
      expect(ttl).toBeLessThanOrEqual(75_000)
      expect(logged).toEqual(['COOL   tidal rests 15s on every worker (upstream 429)'])
      expect(started('tidal')).toBe(1)
    })

    it('extends a rest in progress only for a longer asked wait', async (): Promise<void> => {
      const service = worker()
      await service.start('tidal', NOW, 30_000, 'upstream 429')

      await service.start('tidal', NOW + 5_000, 10_000, 'upstream 429')
      const shorter = service.until('tidal')
      await service.start('tidal', NOW + 5_000, 60_000, 'upstream 429')

      expect(shorter).toBe(NOW + 30_000)
      expect(service.until('tidal')).toBe(NOW + 65_000)
      expect(await redis.get('cooldown:tidal')).toBe(`${NOW + 65_000} 60000`)
      // One rest, extended: logged and counted once.
      expect(logged).toHaveLength(1)
      expect(started('tidal')).toBe(1)
    })

    it('doubles a rest without an asked wait for each start within a minute of the last ending, up to five minutes', async (): Promise<void> => {
      const service = worker()
      const rests: number[] = []
      let at = NOW

      for (let attempt = 0; attempt < 7; attempt += 1) {
        await service.start('musicbrainz', at, undefined, 'upstream 503')
        rests.push((service.until('musicbrainz') - at) / 1000)
        at = service.until('musicbrainz') + 59_000
      }

      expect(rests).toEqual([10, 20, 40, 80, 160, 300, 300])
      expect(logged.slice(-1)).toEqual([
        'COOL   musicbrainz rests 300s on every worker (upstream 503)',
      ])
      expect(started('musicbrainz')).toBe(7)
    })

    it('doubles from the longer wait of a rest a short asked wait extended', async (): Promise<void> => {
      const service = worker()
      await service.start('musicbrainz', NOW, undefined, 'upstream 503')
      await service.start('musicbrainz', NOW + 9_000, 3_000, 'upstream 429')
      const extended = service.until('musicbrainz')

      await service.start('musicbrainz', extended + 1_000, undefined, 'upstream 503')

      expect(extended).toBe(NOW + 12_000)
      expect(service.until('musicbrainz')).toBe(extended + 21_000)
    })

    it('starts again at ten seconds after a quiet minute', async (): Promise<void> => {
      const service = worker()
      await service.start('musicbrainz', NOW, undefined, 'upstream 503')
      await service.start('musicbrainz', NOW + 40_000, undefined, 'upstream 503')
      const ended = service.until('musicbrainz')

      await service.start('musicbrainz', ended + 60_000, undefined, 'upstream 503')

      expect(ended).toBe(NOW + 60_000)
      expect(service.until('musicbrainz')).toBe(ended + 70_000)
    })

    it('gives concurrent starts on several workers one rest, logged and counted once', async (): Promise<void> => {
      const [one, two] = [worker(), worker()]

      await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          (index % 2 === 0 ? one : two).start('tidal', NOW, undefined, 'upstream 429'),
        ),
      )

      expect(one.until('tidal')).toBe(NOW + 10_000)
      expect(two.until('tidal')).toBe(NOW + 10_000)
      expect(logged).toEqual(['COOL   tidal rests 10s on every worker (upstream 429)'])
      expect(started('tidal')).toBe(1)
    })

    it('keeps the numbers in the store whole for an asked wait that is not', async (): Promise<void> => {
      const service = worker()

      await service.start('tidal', NOW, 59_873.4, 'upstream 429')

      expect(service.until('tidal')).toBe(NOW + 59_874)
      expect(await redis.get('cooldown:tidal')).toBe(`${NOW + 59_874} 59874`)
    })

    it('rests on this worker alone while the state store is not ready, without backoff', async (): Promise<void> => {
      const service = worker(notReady())

      await expect(service.start('tidal', NOW, undefined, 'upstream 429')).resolves.toBeUndefined()
      const first = service.until('tidal')
      await service.start('tidal', first, undefined, 'upstream 429')

      expect(first).toBe(NOW + 10_000)
      expect(service.until('tidal')).toBe(NOW + 20_000)
      expect(await redis.get('cooldown:tidal')).toBeNull()
      expect(logged).toEqual([
        'COOL   tidal rests 10s on this worker (upstream 429)',
        'COOL   tidal rests 10s on this worker (upstream 429)',
      ])
      expect(started('tidal')).toBe(2)
    })

    it('rests on this worker alone when the state store fails the script', async (): Promise<void> => {
      const client = Object.assign(new RedisMock({ port }), {
        startCoolDown: (): Promise<never> => Promise.reject(new Error('Command timed out')),
      })
      const service = worker(client)

      await expect(service.start('tidal', NOW, 15_000, 'upstream 429')).resolves.toBeUndefined()

      expect(service.until('tidal')).toBe(NOW + 15_000)
      expect(logged).toEqual(['COOL   tidal rests 15s on this worker (upstream 429)'])
      expect(started('tidal')).toBe(1)
    })

    it('neither logs nor counts a start during a rest this worker already keeps to', async (): Promise<void> => {
      const service = worker(notReady())
      await service.start('tidal', NOW, 30_000, 'upstream 429')

      await service.start('tidal', NOW + 1_000, undefined, 'upstream 429')
      await service.start('tidal', NOW + 2_000, 60_000, 'upstream 429')

      expect(service.until('tidal')).toBe(NOW + 62_000)
      expect(logged).toHaveLength(1)
      expect(started('tidal')).toBe(1)
    })
  })

  describe('sync', (): void => {
    it('takes on a rest another worker started', async (): Promise<void> => {
      const [one, two] = [worker(), worker()]
      await one.start('tidal', NOW, 60_000, 'upstream 429')
      const before = two.until('tidal')

      await two.sync()

      expect(before).toBe(0)
      expect(two.until('tidal')).toBe(NOW + 60_000)
      expect(two.until('lrclib')).toBe(0)
    })

    it('never shortens a rest', async (): Promise<void> => {
      const service = worker()
      await service.start('tidal', NOW, 120_000, 'upstream 429')
      await redis.set('cooldown:tidal', `${NOW + 5_000} 5000`)

      await service.sync()

      expect(service.until('tidal')).toBe(NOW + 120_000)
    })

    it('is skipped while the state store is not ready', async (): Promise<void> => {
      const client = notReady('connecting')
      const [one, two] = [worker(), worker(client)]
      await one.start('tidal', NOW, 60_000, 'upstream 429')

      await expect(two.sync()).resolves.toBeUndefined()
      const skipped = two.until('tidal')
      client.status = 'ready'
      await two.sync()

      expect(skipped).toBe(0)
      expect(two.until('tidal')).toBe(NOW + 60_000)
    })

    it('does not reject when the state store fails the read', async (): Promise<void> => {
      const client = Object.assign(new RedisMock({ port }), {
        mget: (): Promise<never> => Promise.reject(new Error('Command timed out')),
      })

      await expect(worker(client).sync()).resolves.toBeUndefined()
    })

    it('reads once while a read is still running', async (): Promise<void> => {
      const client = new RedisMock({ port })
      const read = client.mget.bind(client) as (...keys: string[]) => Promise<(string | null)[]>
      let reads = 0
      const counting = Object.assign(client, {
        mget: (...keys: string[]): Promise<(string | null)[]> => {
          reads += 1
          return read(...keys)
        },
      })
      const service = worker(counting)

      await Promise.all([service.sync(), service.sync()])

      expect(reads).toBe(1)
    })

    it('runs every second from boot until shutdown', async (): Promise<void> => {
      const [one, two] = [worker(), worker()]
      two.onApplicationBootstrap()
      try {
        await one.start('tidal', Date.now(), 60_000, 'upstream 429')
        await eventually((): boolean => two.until('tidal') > 0)
      } finally {
        two.onApplicationShutdown()
      }

      await one.start('lrclib', Date.now(), 60_000, 'upstream 429')
      // Longer than one interval: a timer still running would have read it.
      await new Promise((resolve): void => void setTimeout(resolve, 1_500))

      expect(two.until('lrclib')).toBe(0)
    })
  })
})
