/** A database the real-service suite may wipe: its name must end in `_test`. */
const TEST_DATABASE_NAME = /^[a-z0-9_]+_test$/

/**
 * Refuses to hand the destructive real-service suite anything but a test
 * database, so a misconfigured REAL_DATABASE_URL cannot wipe development or
 * production registrations.
 * @param url - The candidate connection string.
 * @returns The same string, when its database name ends in `_test`.
 * @throws Error naming only the database, never the URL, otherwise.
 */
export function assertTestDatabaseUrl(url: string): string {
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''))
  if (!TEST_DATABASE_NAME.test(name)) {
    throw new Error(
      `Refusing to run the real-service suite against database "${name}": ` +
        'it deletes data, so the database name must end in _test',
    )
  }
  return url
}
