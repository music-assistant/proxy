import { assertTestDatabaseUrl } from './test-database.js'

describe('assertTestDatabaseUrl', (): void => {
  it('accepts a database whose name ends in _test', (): void => {
    const url = 'postgres://proxy:pw@127.0.0.1:5432/proxy_test'

    expect(assertTestDatabaseUrl(url)).toBe(url)
  })

  it.each(['proxy', 'proxy_testing', 'test', 'production'])(
    'refuses the database "%s" without echoing the URL',
    (name): void => {
      expect(() => assertTestDatabaseUrl(`postgres://proxy:guard-pw@127.0.0.1/${name}`)).toThrow(
        new RegExp(`database "${name}"`),
      )
      expect(() =>
        assertTestDatabaseUrl(`postgres://proxy:guard-pw@127.0.0.1/${name}`),
      ).not.toThrow(/guard-pw/)
    },
  )
})
