import { Redis } from 'ioredis'
import { MetricsService } from '../metrics/metrics.service.js'
import { closeClient, observeStateCommands } from './redis.module.js'

/**
 * A client whose QUIT behaves as given.
 * @param quit - The QUIT behaviour.
 * @returns The fake and how often it was disconnected.
 */
function fakeClient(quit: () => Promise<'OK'>): {
  client: Parameters<typeof closeClient>[0]
  disconnects: () => number
} {
  let disconnects = 0
  return {
    client: {
      quit,
      disconnect: (): void => {
        disconnects += 1
      },
    } as Parameters<typeof closeClient>[0],
    disconnects: (): number => disconnects,
  }
}

describe('closeClient', (): void => {
  it('quits gracefully when the server answers', async (): Promise<void> => {
    const fake = fakeClient(async (): Promise<'OK'> => 'OK')

    await closeClient(fake.client, 50)

    expect(fake.disconnects()).toBe(0)
  })

  it('drops the socket when QUIT fails', async (): Promise<void> => {
    const fake = fakeClient(async (): Promise<'OK'> => {
      throw new Error('Connection is closed.')
    })

    await closeClient(fake.client, 50)

    expect(fake.disconnects()).toBe(1)
  })

  it('drops the socket when QUIT never answers, instead of holding shutdown', async (): Promise<void> => {
    const fake = fakeClient((): Promise<'OK'> => new Promise<'OK'>((): void => undefined))

    const started = Date.now()
    await closeClient(fake.client, 50)

    expect(fake.disconnects()).toBe(1)
    expect(Date.now() - started).toBeLessThan(1000)
  })
})

it.each([true, false])(
  'counts one logical script outcome when NOSCRIPT retry succeeds=%s',
  async (success) => {
    const metrics = new MetricsService()
    const client = new Redis({ lazyConnect: true })
    client.defineCommand('testScript', { numberOfKeys: 0, lua: 'return 1' })
    let sends = 0
    client.sendCommand = (command): unknown => {
      if (++sends === 1) command.reject(new Error('NOSCRIPT'))
      else if (success) command.resolve(1)
      else command.reject(new Error('failed write'))
      return command.promise
    }
    observeStateCommands(client, metrics)
    const result = (client as Redis & { testScript: () => Promise<number> }).testScript()
    if (success) await expect(result).resolves.toBe(1)
    else await expect(result).rejects.toThrow('failed write')
    expect(sends).toBe(2)
    expect(await metrics.prometheus()).toContain(
      `ma_proxy_store_errors_total{store="state",operation="command"} ${success ? 0 : 1}\n`,
    )
    client.disconnect()
  },
)
