import { listenHost, nestLogLevels } from './bootstrap-options.js'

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
