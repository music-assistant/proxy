import { Redis } from 'ioredis'
import { MetricsService } from '../../src/metrics/metrics.service.js'
import { CoolDownService } from '../../src/proxy/cool-down.service.js'
import { REAL_STATE_REDIS_URL } from './setup-real-env.js'

/**
 * Waits until the client is connected.
 * @param client - The client.
 * @returns Nothing.
 */
async function ready(client: Redis): Promise<void> {
  if (client.status !== 'ready') {
    await new Promise<void>((resolve): void => void client.once('ready', resolve))
  }
}

/**
 * Deletes every cool-down key, on a client of its own.
 * @returns Nothing.
 */
async function clearCoolDownKeys(): Promise<void> {
  const client = new Redis(REAL_STATE_REDIS_URL, { maxRetriesPerRequest: 0 })
  try {
    const keys = await client.keys('cooldown:*')
    if (keys.length > 0) {
      await client.del(...keys)
    }
  } finally {
    client.disconnect()
  }
}

/**
 * The cool-down on the real state Valkey: the start script on Valkey's own
 * Lua, and one rest shared by workers on connections of their own.
 */
describe('cool-down against a real Valkey', (): void => {
  const clients: Redis[] = []
  let metrics: MetricsService

  beforeEach(async (): Promise<void> => {
    metrics = new MetricsService()
    await clearCoolDownKeys()
  })

  afterEach(async (): Promise<void> => {
    for (const client of clients.splice(0)) {
      client.disconnect()
    }
    await clearCoolDownKeys()
  })

  /**
   * One worker's cool-downs: its own connection, the shared store.
   * @returns The service.
   */
  const worker = async (): Promise<CoolDownService> => {
    const redis = new Redis(REAL_STATE_REDIS_URL, { maxRetriesPerRequest: 0 })
    clients.push(redis)
    await ready(redis)
    return new CoolDownService(redis, metrics)
  }

  /**
   * How many rests the workers counted as started for a provider.
   * @param provider - The provider key.
   * @returns The count.
   */
  const started = (provider: string): number =>
    (
      metrics.snapshot() as {
        providers: Record<string, { coolDownStarted: number } | undefined>
      }
    ).providers[provider]?.coolDownStarted ?? 0

  it('shares a rest with the other worker on its next sync', async (): Promise<void> => {
    const [one, two] = [await worker(), await worker()]
    const now = Date.now()

    await one.start('tidal', now, 30_000, 'upstream 429')
    await two.sync()

    expect(two.until('tidal')).toBe(now + 30_000)
  })

  it('gives ten concurrent starts one ten-second rest, started once', async (): Promise<void> => {
    const [one, two] = [await worker(), await worker()]
    const now = Date.now()

    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        (index % 2 === 0 ? one : two).start('musicbrainz', now, undefined, 'upstream 503'),
      ),
    )

    expect(one.until('musicbrainz')).toBe(now + 10_000)
    expect(two.until('musicbrainz')).toBe(now + 10_000)
    expect(started('musicbrainz')).toBe(1)
  })

  it('doubles the rest for each start within a minute of the last ending, then starts again', async (): Promise<void> => {
    const service = await worker()
    const rests: number[] = []
    let at = Date.now()

    for (let attempt = 0; attempt < 7; attempt += 1) {
      await service.start('musicbrainz', at, undefined, 'upstream 503')
      rests.push((service.until('musicbrainz') - at) / 1000)
      at = service.until('musicbrainz') + 59_000
    }
    const quiet = service.until('musicbrainz') + 60_000
    await service.start('musicbrainz', quiet, undefined, 'upstream 503')

    expect(rests).toEqual([10, 20, 40, 80, 160, 300, 300])
    expect(service.until('musicbrainz')).toBe(quiet + 10_000)
  })

  it('extends a rest only for a longer asked wait', async (): Promise<void> => {
    const service = await worker()
    const now = Date.now()
    await service.start('tidal', now, 30_000, 'upstream 429')

    await service.start('tidal', now + 1_000, 10_000, 'upstream 429')
    const shorter = service.until('tidal')
    await service.start('tidal', now + 1_000, 120_000, 'upstream 429')

    expect(shorter).toBe(now + 30_000)
    expect(service.until('tidal')).toBe(now + 121_000)
    expect(started('tidal')).toBe(1)
  })

  it('writes plain integers and keeps the key a minute past the rest', async (): Promise<void> => {
    const service = await worker()
    const now = Date.now()

    await service.start('tidal', now, 15_000, 'upstream 429')

    expect(await clients[0].get('cooldown:tidal')).toBe(`${now + 15_000} 15000`)
    const ttl = await clients[0].pttl('cooldown:tidal')
    expect(ttl).toBeGreaterThan(74_000)
    expect(ttl).toBeLessThanOrEqual(75_000)
  })
})
