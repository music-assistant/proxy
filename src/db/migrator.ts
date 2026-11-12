import type { Kysely } from 'kysely'
import { type MigrationResult, Migrator } from 'kysely/migration'
import { MIGRATIONS } from './migrations/index.js'

/** What a migration run did, in a shape that is safe to print. */
export interface MigrationRunReport {
  results: MigrationResult[]
  /** The error that stopped the run, if any. */
  error?: unknown
}

/**
 * Builds a Migrator over the static migration list.
 * @param db - Kysely on the migration connection (the schema-change role).
 * @returns The migrator.
 */
export function createMigrator(db: Kysely<unknown>): Migrator {
  return new Migrator({
    db,
    provider: { getMigrations: async () => MIGRATIONS },
  })
}

/**
 * Applies every pending migration. Kysely's Postgres adapter holds a session
 * advisory lock for the run, so concurrent runs execute one after another.
 * @param db - Kysely on the migration connection.
 * @returns What ran, and the error that stopped the run, if any.
 */
export async function migrateToLatest(db: Kysely<unknown>): Promise<MigrationRunReport> {
  const { results, error } = await createMigrator(db).migrateToLatest()
  return { results: results ?? [], error }
}

/**
 * Renders one migration result as a log line.
 * @param result - A result from a migration run.
 * @returns The line.
 */
export function describeMigrationResult(result: MigrationResult): string {
  const outcome =
    result.status === 'Success'
      ? 'applied'
      : result.status === 'Error'
        ? 'FAILED'
        : 'not run (an earlier migration failed)'
  return `migration ${result.migrationName} (${result.direction.toLowerCase()}): ${outcome}`
}

/**
 * SQLSTATE classes whose server message describes the statement, not the
 * connection: data exceptions (22), integrity violations (23) and syntax or
 * access-rule errors (42). Those messages are what an operator needs to fix a
 * migration and carry no host, role or database name.
 */
const STATEMENT_ERROR_CLASSES = new Set(['22', '23', '42'])

/**
 * Describes a migration failure for the log.
 *
 * Only a statement error keeps its server message. Everything else - a
 * connection failure, an authentication failure (class 28: "no pg_hba.conf
 * entry for host ...", "password authentication failed for user ..."), a
 * missing database (3D000) - is reduced to its name and code, because those
 * messages name hosts, roles and databases. Duck-typed, like the rest of the
 * database error handling.
 * @param error - The caught value.
 * @returns A single line that is safe to log.
 */
export function describeMigrationError(error: unknown): string {
  if (error === null || typeof error !== 'object') {
    return 'unknown error'
  }
  const rawName = (error as { name?: unknown }).name
  const name = typeof rawName === 'string' ? rawName : 'Error'
  const code = (error as { code?: unknown }).code
  if (typeof code !== 'string') {
    return name
  }
  const message = (error as { message?: unknown }).message
  if (
    /^[0-9A-Z]{5}$/.test(code) &&
    STATEMENT_ERROR_CLASSES.has(code.slice(0, 2)) &&
    typeof message === 'string'
  ) {
    return `${name} (${code}): ${message}`
  }
  return `${name} (${code})`
}
