import { observeStateCommands } from '../../src/redis/redis.module.js'
import { MetricsService } from '../../src/metrics/metrics.service.js'
import { Redis } from 'ioredis'
import { StateRedisService } from '../../src/redis/state-redis.service.js'
import { REAL_STATE_REDIS_URL } from './setup-real-env.js'

/**
 * Connects a client and waits until it is ready or has failed once.
 * @param url - The connection string.
 * @returns The client.
 */
function connect(url: string): Redis {
  // disconnectTimeout: ioredis waits this long (2 s by default) before it
  // destroys the socket of a client that never connected, and the pending
  // timer keeps the test process alive past the end of the run.
  return new Redis(url, {
    maxRetriesPerRequest: 0,
    retryStrategy: (): null => null,
    disconnectTimeout: 1,
  })
}

describe('StateRedisService against a real Valkey', (): void => {
  it('reports a reachable state store', async (): Promise<void> => {
    const client = connect(REAL_STATE_REDIS_URL)
    try {
      await expect(new StateRedisService(client).ping()).resolves.toBe(true)
    } finally {
      client.disconnect()
    }
  })

  it('runs with noeviction, which the state store requires', async (): Promise<void> => {
    const client = connect(REAL_STATE_REDIS_URL)
    try {
      const [, policy] = (await client.config('GET', 'maxmemory-policy')) as [string, string]
      expect(policy).toBe('noeviction')
    } finally {
      client.disconnect()
    }
  })

  it('reports an unreachable state store as down rather than throwing', async (): Promise<void> => {
    // Port 1 on loopback: nothing listens there.
    const client = connect('redis://127.0.0.1:1')
    const m = new MetricsService()
    observeStateCommands(client, m)
    client.on('error', (): void => undefined)
    try {
      await expect(new StateRedisService(client).ping()).resolves.toBe(false)
      expect(await m.prometheus()).toContain(
        'ma_proxy_store_errors_total{store="state",operation="command"} 1',
      )
    } finally {
      client.disconnect()
    }
  })
})
