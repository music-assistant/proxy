import {
  exitAfterDeadline,
  listenHost,
  nestLogLevels,
  swaggerEnabled,
} from './bootstrap-options.js'

describe('nestLogLevels', (): void => {
  it('keeps warn and log in production, where the runbook signals live', (): void => {
    expect(nestLogLevels('production')).toEqual(['fatal', 'error', 'warn', 'log'])
  })

  it('logs everything elsewhere', (): void => {
    for (const env of ['development', 'test', undefined]) {
      expect(nestLogLevels(env)).toEqual(
        expect.arrayContaining(['error', 'warn', 'log', 'debug', 'verbose']),
      )
    }
  })
})

describe('swaggerEnabled', (): void => {
  it('serves the docs outside production', (): void => {
    expect(swaggerEnabled('development', undefined)).toBe(true)
    expect(swaggerEnabled('test', 'false')).toBe(true)
    expect(swaggerEnabled(undefined, undefined)).toBe(true)
  })

  it('serves them in production only when SWAGGER_ENABLED is exactly true', (): void => {
    expect(swaggerEnabled('production', 'true')).toBe(true)
    for (const flag of [undefined, '', 'false', 'TRUE', '1', 'yes']) {
      expect(swaggerEnabled('production', flag)).toBe(false)
    }
  })
})

describe('listenHost', (): void => {
  it('binds every interface when unset or blank', (): void => {
    expect(listenHost(undefined)).toBeUndefined()
    expect(listenHost('')).toBeUndefined()
    expect(listenHost('  ')).toBeUndefined()
  })

  it('binds the configured address', (): void => {
    expect(listenHost('127.0.0.1')).toBe('127.0.0.1')
    expect(listenHost('::1')).toBe('::1')
  })
})

describe('exitAfterDeadline', (): void => {
  /** A stand-in for `process` that records the handlers and fires them on demand. */
  function fakeProcess(): {
    target: Pick<NodeJS.Process, 'once'>
    signal: (name: string) => void
    names: string[]
  } {
    const handlers = new Map<string, () => void>()
    const target = {
      once(name: string, handler: () => void): unknown {
        handlers.set(name, handler)
        return target
      },
    } as unknown as Pick<NodeJS.Process, 'once'>
    return {
      target,
      signal: (name: string): void => handlers.get(name)?.(),
      names: [...handlers.keys()],
    }
  }
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

  it('does nothing until a signal arrives', async (): Promise<void> => {
    const fake = fakeProcess()
    let exits = 0
    exitAfterDeadline(fake.target, 5, (): void => void (exits += 1))

    await wait(30)

    expect(exits).toBe(0)
  })

  it.each(['SIGTERM', 'SIGINT'])(
    'exits once the deadline after %s has passed',
    async (name): Promise<void> => {
      const fake = fakeProcess()
      let exits = 0
      exitAfterDeadline(fake.target, 20, (): void => void (exits += 1))

      fake.signal(name)
      expect(exits).toBe(0)
      await wait(60)

      expect(exits).toBe(1)
    },
  )

  it('arms one timer however many signals arrive', async (): Promise<void> => {
    const fake = fakeProcess()
    let exits = 0
    exitAfterDeadline(fake.target, 10, (): void => void (exits += 1))

    fake.signal('SIGTERM')
    fake.signal('SIGINT')
    fake.signal('SIGTERM')
    await wait(50)

    expect(exits).toBe(1)
  })
})
