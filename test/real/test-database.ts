/** A database the real-service suite may wipe: its name must end in `_test`. */
const TEST_DATABASE_NAME = /^[a-z0-9_]+_test$/

/**
 * Query parameters a Postgres driver may read as the database to connect to,
 * overriding the path. Any of them would let a URL whose path says `*_test`
 * connect somewhere else, so they are refused outright.
 */
const DATABASE_OVERRIDE_PARAMS = new Set(['database', 'dbname'])

/**
 * Refuses to hand the destructive real-service suite anything but a test
 * database, so a misconfigured REAL_DATABASE_URL cannot wipe development or
 * production registrations.
 *
 * Every failure message is fixed or names only the database: a URL that does
 * not parse is never echoed, because it carries the password.
 * @param url - The candidate connection string.
 * @returns The same string, when its database name ends in `_test`.
 * @throws Error naming only the database, never the URL, otherwise.
 */
export function assertTestDatabaseUrl(url: string): string {
  let parsed: URL
  let name: string
  try {
    parsed = new URL(url)
    name = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
  } catch {
    throw new Error('Refusing to run the real-service suite: the test database URL does not parse')
  }
  for (const key of parsed.searchParams.keys()) {
    if (DATABASE_OVERRIDE_PARAMS.has(key.toLowerCase())) {
      throw new Error(
        `Refusing to run the real-service suite: the URL selects its database with "${key}=", ` +
          'which would override the path',
      )
    }
  }
  if (!TEST_DATABASE_NAME.test(name)) {
    throw new Error(
      `Refusing to run the real-service suite against database "${name}": ` +
        'it deletes data, so the database name must end in _test',
    )
  }
  return url
}
