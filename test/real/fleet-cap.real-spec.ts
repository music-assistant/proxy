import { Redis } from 'ioredis'
import { buildRedisFleetLimiters, FleetCapService } from '../../src/budget/fleet-cap.js'
import { MetricsService } from '../../src/metrics/metrics.service.js'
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
 * The fleet cap on rate-limiter-flexible and the real state Valkey: one cap
 * shared by every worker, with its background share.
 */
describe('fleet cap against a real Valkey', (): void => {
  const clients: Redis[] = []

  /**
   * One worker's fleet cap: its own connection, the shared store.
   * @returns The service.
   */
  const worker = async (): Promise<FleetCapService> => {
    const redis = new Redis(REAL_STATE_REDIS_URL, { maxRetriesPerRequest: 0 })
    clients.push(redis)
    await ready(redis)
    return new FleetCapService(
      buildRedisFleetLimiters(redis, { musicbrainz: { perMinute: 5, backgroundPerMinute: 3 } }, 4),
      new MetricsService(),
    )
  }

  afterEach(async (): Promise<void> => {
    const cleanup = clients[0]
    if (cleanup !== undefined) {
      const keys = await cleanup.keys('fleet:*')
      if (keys.length > 0) {
        await cleanup.del(...keys)
      }
    }
    for (const client of clients.splice(0)) {
      client.disconnect()
    }
  })

  it('shares one cap and one background share between workers', async (): Promise<void> => {
    const [one, two] = [await worker(), await worker()]

    const background = [
      await one.admit('musicbrainz', true),
      await two.admit('musicbrainz', true),
      await one.admit('musicbrainz', true),
      await two.admit('musicbrainz', true),
    ]
    const interactive = [
      await two.admit('musicbrainz', false),
      await one.admit('musicbrainz', false),
      await two.admit('musicbrainz', false),
    ]

    expect(background.map((ticket) => ticket !== undefined)).toEqual([true, true, true, false])
    expect(interactive.map((ticket) => ticket !== undefined)).toEqual([true, true, false])
    const keys = (await clients[0].keys('fleet:*')).sort()
    expect(keys).toHaveLength(2)
    expect(keys[0]).toMatch(/^fleet:musicbrainz:\d+$/)
    expect(keys[1]).toBe(keys[0].replace('fleet:musicbrainz:', 'fleet:musicbrainz:background:'))
  })

  it('gives a released point back to every worker', async (): Promise<void> => {
    const [one, two] = [await worker(), await worker()]
    const tickets = []
    for (let count = 0; count < 5; count += 1) {
      tickets.push(await one.admit('musicbrainz', false))
    }
    expect(await two.admit('musicbrainz', false)).toBeUndefined()

    await tickets[0]?.release()
    // The refused attempt above counted in the window too, so give one more back.
    await tickets[1]?.release()

    expect(await two.admit('musicbrainz', false)).toBeDefined()
  })
})
