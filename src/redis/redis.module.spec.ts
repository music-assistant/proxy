import { closeClient } from './redis.module.js'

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
