// Creates the real-service suite's database when it does not exist yet, so
// `mise run test:real` works against the dev compose Postgres, whose only
// database out of the box is the development one (`proxy`).
//
// Usage: node test/real/ensure-test-db.mjs <postgres-url-ending-in-_test>
// Connects to the `postgres` maintenance database on the same server. Applies
// the same rules as test/real/test-database.ts. Prints the database name only,
// never the URL: a URL that does not parse gets a fixed message, because
// Node's own error for it would include the whole string, password and all.
import pg from 'pg'

/**
 * Exits with a message that carries no part of the URL.
 * @param {string} message - What went wrong.
 * @returns {never}
 */
function fail(message) {
  console.error(`ensure-test-db: ${message}`)
  process.exit(1)
}

const url = process.argv[2]
if (!url) {
  fail('pass the test database URL')
}

let target
let name
try {
  target = new URL(url)
  name = decodeURIComponent(target.pathname.replace(/^\//, ''))
} catch {
  fail('the test database URL does not parse')
}
for (const key of target.searchParams.keys()) {
  if (['database', 'dbname'].includes(key.toLowerCase())) {
    fail(`refusing a URL that selects its database with "${key}=", which would override the path`)
  }
}
if (!/^[a-z0-9_]+_test$/.test(name)) {
  fail(`refusing "${name}": the name must end in _test`)
}

const maintenance = new URL(target)
maintenance.pathname = '/postgres'
const client = new pg.Client({ connectionString: maintenance.toString() })
try {
  await client.connect()
  const { rowCount } = await client.query('select 1 from pg_database where datname = $1', [name])
  if (rowCount === 0) {
    // The name is checked against [a-z0-9_] above, so quoting it is enough.
    await client.query(`create database "${name}"`)
    console.log(`ensure-test-db: created ${name}`)
  }
} catch (error) {
  console.error(`ensure-test-db: failed: ${error?.name ?? 'Error'} (${error?.code ?? 'no code'})`)
  process.exitCode = 1
} finally {
  await client.end().catch(() => undefined)
}
