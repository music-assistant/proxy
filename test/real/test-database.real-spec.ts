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

describe('assertTestDatabaseUrl overrides and parse failures', (): void => {
  it.each(['database', 'dbname', 'DATABASE'])(
    'refuses a %s= query override of the path',
    (key): void => {
      expect(() =>
        assertTestDatabaseUrl(`postgres://proxy@127.0.0.1/proxy_test?${key}=proxy`),
      ).toThrow(/would override the path/)
    },
  )

  it('allows unrelated query parameters', (): void => {
    const url = 'postgres://proxy@127.0.0.1/proxy_test?sslmode=disable'

    expect(assertTestDatabaseUrl(url)).toBe(url)
  })

  it('refuses an unparsable URL with a fixed message that carries no part of it', (): void => {
    const url = 'postgres://proxy:parse-guard-pw@127.0.0.1:54x32/proxy_test'

    expect(() => assertTestDatabaseUrl(url)).toThrow('the test database URL does not parse')
    expect(() => assertTestDatabaseUrl(url)).not.toThrow(/parse-guard-pw/)
  })
})
