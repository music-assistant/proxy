// Creates the real-service suite's database when it does not exist yet, so
// `mise run test:real` works against the dev compose Postgres, whose only
// database out of the box is the development one (`proxy`).
//
// Usage: node test/real/ensure-test-db.mjs <postgres-url-ending-in-_test>
// Connects to the `postgres` maintenance database on the same server. Prints
// the database name only, never the URL.
import pg from 'pg'

const url = process.argv[2]
if (!url) {
  console.error('ensure-test-db: pass the test database URL')
  process.exit(1)
}
const target = new URL(url)
const name = decodeURIComponent(target.pathname.replace(/^\//, ''))
if (!/^[a-z0-9_]+_test$/.test(name)) {
  console.error(`ensure-test-db: refusing "${name}": the name must end in _test`)
  process.exit(1)
}

const maintenance = new URL(url)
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
