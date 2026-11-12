import { type Kysely, sql } from 'kysely'
import { NO_MIGRATIONS } from 'kysely/migration'
import { createKysely } from '../../src/db/kysely-factory.js'
import { createMigrator, migrateToLatest } from '../../src/db/migrator.js'
import { MIGRATIONS } from '../../src/db/migrations/index.js'
import { REAL_DATABASE_URL } from './setup-real-env.js'

/**
 * Lists the tables in the public schema.
 * @param db - Kysely on the test database.
 * @returns Table names, sorted.
 */
async function publicTables(db: Kysely<unknown>): Promise<string[]> {
  const { rows } = await sql<{ table_name: string }>`
    select table_name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE'
      and table_name not like 'kysely_%'
    order by table_name
  `.execute(db)
  return rows.map((row): string => row.table_name)
}

describe('migrations against real Postgres', (): void => {
  let db: Kysely<unknown>

  beforeAll((): void => {
    db = createKysely<unknown>({
      connectionString: REAL_DATABASE_URL,
      max: 2,
      // As migrate.ts does: a run waiting on the advisory lock must not time out.
      statementTimeoutMs: 0,
      onIdleError: (): void => undefined,
    })
  })

  afterAll(async (): Promise<void> => {
    // Leave the database migrated for the specs that follow.
    await migrateToLatest(db)
    await db.destroy()
  })

  it('migrates down to nothing, up to latest, down and up again', async (): Promise<void> => {
    const migrator = createMigrator(db)

    const down = await migrator.migrateTo(NO_MIGRATIONS)
    expect(down.error).toBeUndefined()
    expect(await publicTables(db)).toEqual([])

    const up = await migrateToLatest(db)
    expect(up.error).toBeUndefined()
    expect(up.results.map((result) => [result.migrationName, result.status])).toEqual(
      Object.keys(MIGRATIONS).map((name) => [name, 'Success']),
    )
    expect(await publicTables(db)).toEqual(['registrations'])

    expect((await migrator.migrateTo(NO_MIGRATIONS)).error).toBeUndefined()
    expect(await publicTables(db)).toEqual([])
    expect((await migrateToLatest(db)).error).toBeUndefined()
    expect(await publicTables(db)).toEqual(['registrations'])
  })

  it('is a no-op when run again at latest', async (): Promise<void> => {
    await migrateToLatest(db)
    const again = await migrateToLatest(db)

    expect(again.error).toBeUndefined()
    expect(again.results).toEqual([])
  })

  it('runs concurrent migrations one after another under the advisory lock', async (): Promise<void> => {
    expect((await createMigrator(db).migrateTo(NO_MIGRATIONS)).error).toBeUndefined()
    expect(await publicTables(db)).toEqual([])
    const other = createKysely<unknown>({
      connectionString: REAL_DATABASE_URL,
      max: 2,
      // As migrate.ts does: a run waiting on the advisory lock must not time out.
      statementTimeoutMs: 0,
      onIdleError: (): void => undefined,
    })
    try {
      const [first, second] = await Promise.all([migrateToLatest(db), migrateToLatest(other)])

      expect(first.error).toBeUndefined()
      expect(second.error).toBeUndefined()
      // Exactly one run applied each migration; the other found nothing left to do.
      const applied = [...first.results, ...second.results]
      expect(applied.map((result) => [result.migrationName, result.status])).toEqual(
        Object.keys(MIGRATIONS).map((name) => [name, 'Success']),
      )
      expect(await publicTables(db)).toEqual(['registrations'])
    } finally {
      await other.destroy()
    }
  })

  it('creates the registrations columns the repository relies on', async (): Promise<void> => {
    const { rows } = await sql<{ column_name: string; data_type: string; is_nullable: string }>`
      select column_name, data_type, is_nullable from information_schema.columns
      where table_name = 'registrations' order by ordinal_position
    `.execute(db)

    expect(rows).toEqual([
      { column_name: 'client_id', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'public_jwk', data_type: 'jsonb', is_nullable: 'NO' },
      { column_name: 'software_id', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'software_version', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'created_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
      { column_name: 'revoked_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
      { column_name: 'last_seen_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
      { column_name: 'ip_hash', data_type: 'text', is_nullable: 'YES' },
    ])
  })
})
