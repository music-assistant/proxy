import { SingleFlightService } from './single-flight.service.js'

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: Error) => void
} {
  let resolve!: (value: T) => void
  let reject!: (err: Error) => void
  const promise = new Promise<T>((res, rej): void => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('SingleFlightService', (): void => {
  let service: SingleFlightService

  beforeEach((): void => {
    service = new SingleFlightService()
  })

  it('coalesces concurrent runs for the same key into a single loader call', async (): Promise<void> => {
    const gate = deferred<string>()
    let calls = 0
    const loader = (): Promise<string> => {
      calls += 1
      return gate.promise
    }

    const first = service.run('k', loader)
    const second = service.run('k', loader)

    expect(service.inFlightCount()).toBe(1)

    gate.resolve('value')
    const [a, b] = await Promise.all([first, second])

    expect(calls).toBe(1)
    expect(a).toBe('value')
    expect(b).toBe('value')
  })

  it('D6: calls onJoin once per joiner and never for the caller that starts the load', async (): Promise<void> => {
    // A joiner never runs the loader, so anything counted from inside the loader
    // is invisible for every request but the winner: eight coalesced requests
    // produced one upstream fetch and a coalesced count of zero.
    const gate = deferred<string>()
    let loads = 0
    let joins = 0
    const loader = (): Promise<string> => {
      loads += 1
      return gate.promise
    }
    const onJoin = (): void => {
      joins += 1
    }

    const all = Array.from({ length: 8 }, (): Promise<string> => service.run('k', loader, onJoin))

    gate.resolve('value')
    const results = await Promise.all(all)

    expect(loads).toBe(1)
    expect(joins).toBe(7)
    expect(results.every((value): boolean => value === 'value')).toBe(true)
  })

  it('D6: does not call onJoin for a call made after the previous load settles', async (): Promise<void> => {
    let joins = 0
    const onJoin = (): void => {
      joins += 1
    }

    await service.run('k', () => Promise.resolve('a'), onJoin)
    await service.run('k', () => Promise.resolve('b'), onJoin)

    expect(joins).toBe(0)
  })

  it('clears the slot after settle', async (): Promise<void> => {
    await service.run('k', () => Promise.resolve('value'))
    expect(service.inFlightCount()).toBe(0)
  })

  it('re-invokes the loader for a call made after the previous one settles', async (): Promise<void> => {
    let calls = 0
    const loader = (): Promise<number> => {
      calls += 1
      return Promise.resolve(calls)
    }

    const first = await service.run('k', loader)
    const second = await service.run('k', loader)

    expect(first).toBe(1)
    expect(second).toBe(2)
    expect(calls).toBe(2)
  })

  it('rejects all current awaiters and clears the slot on loader failure', async (): Promise<void> => {
    const gate = deferred<string>()
    const loader = (): Promise<string> => gate.promise

    const first = service.run('k', loader)
    const second = service.run('k', loader)

    gate.reject(new Error('boom'))

    await expect(first).rejects.toThrow('boom')
    await expect(second).rejects.toThrow('boom')
    expect(service.inFlightCount()).toBe(0)

    // The slot is clear, so a subsequent call can succeed.
    const next = await service.run('k', () => Promise.resolve('ok'))
    expect(next).toBe('ok')
  })
})
