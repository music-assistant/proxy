/**
 * Applies pending database migrations, then exits: `node dist/migrate.js`.
 *
 * A deploy step, not part of the app. The app never migrates, so its database
 * role needs no schema-change rights, and workers never block on a migration at
 * startup (and start fine with Postgres down). This entry point connects with
 * MIGRATE_DATABASE_URL, the schema-change role, falling back to DATABASE_URL for
 * local development.
 *
 * It deliberately does not import AppModule: running a migration must not need
 * the provider secrets, Redis, or anything else the app validates at boot.
 *
 * Exit status: 0 when every migration applied (or none was pending), 1
 * otherwise. The connection string is never printed.
 *
 * `pnpm migrate` adds `--env-file-if-exists=.env` for local use; a deploy runs
 * `node dist/migrate.js` with the environment it is given.
 */
import { Logger } from '@nestjs/common'
import { createKysely } from './db/kysely-factory.js'
import { describeMigrationError, describeMigrationResult, migrateToLatest } from './db/migrator.js'

const logger = new Logger('migrate')

/** Connecting may wait behind a database that is still starting up. */
const MIGRATE_CONNECTION_TIMEOUT_MS = 30_000

/**
 * Runs the migrations and reports the outcome.
 * @returns The process exit code.
 */
async function main(): Promise<number> {
  const connectionString = process.env.MIGRATE_DATABASE_URL || process.env.DATABASE_URL
  if (!connectionString) {
    logger.error('set MIGRATE_DATABASE_URL (or DATABASE_URL)')
    return 1
  }

  const db = createKysely<unknown>({
    connectionString,
    max: 1,
    connectionTimeoutMs: MIGRATE_CONNECTION_TIMEOUT_MS,
    // No statement timeout: a migration may legitimately run long, and a
    // second runner waits on Kysely's advisory lock for as long as the first
    // one holds it. The request-path 3 s cap would cancel both.
    statementTimeoutMs: 0,
    onIdleError: (error): void =>
      logger.error(`idle connection error: ${describeMigrationError(error)}`),
  })
  try {
    const { results, error } = await migrateToLatest(db)
    for (const result of results) {
      logger.log(describeMigrationResult(result))
    }
    if (error !== undefined) {
      logger.error(`failed: ${describeMigrationError(error)}`)
      return 1
    }
    if (results.length === 0) {
      logger.log('nothing to apply')
    }
    return 0
  } catch (error) {
    logger.error(`failed: ${describeMigrationError(error)}`)
    return 1
  } finally {
    await db.destroy()
  }
}

process.exitCode = await main()
