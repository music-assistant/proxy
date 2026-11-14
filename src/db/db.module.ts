import { Global, Inject, Logger, Module, OnApplicationShutdown } from '@nestjs/common'
import { ConfigModule, ConfigService } from '@nestjs/config'
import type { Kysely } from 'kysely'
import { KYSELY_PRIMARY, KYSELY_REPLICA } from './db.constants.js'
import type { Database } from './database.types.js'
import { createKysely } from './kysely-factory.js'
import { KyselyRegistrationsRepository } from './kysely-registrations.repository.js'
import { REGISTRATIONS_REPOSITORY } from './registrations.repository.js'

const logger = new Logger('DbModule')

/**
 * Describes a pool error by name and code only. That is enough to tell an
 * outage from a bug; pg messages can include host names, so they stay out of
 * the log.
 * @param error - The emitted or caught error.
 * @returns A single line that is safe to log.
 */
function describePoolError(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name
  const code = (error as { code?: unknown } | null)?.code
  return `${typeof name === 'string' ? name : 'Error'}${typeof code === 'string' ? ` (${code})` : ''}`
}

/**
 * Logs an idle-connection error without its message's connection details.
 * @param pool - Which pool reported it.
 * @returns A listener for the pool's `error` event.
 */
function idleErrorLogger(pool: 'primary' | 'replica'): (error: Error) => void {
  return (error: Error): void => {
    logger.warn(`Postgres ${pool} idle connection error: ${describePoolError(error)}`)
  }
}

/**
 * The replica's connection string: DATABASE_REPLICA_URL, or the primary's when
 * it is unset or blank (a single-node deployment, local development).
 * @param configService - The validated configuration.
 * @returns The connection string to read from.
 */
export function replicaConnectionString(
  configService: Pick<ConfigService, 'get' | 'getOrThrow'>,
): string {
  return (
    configService.get<string>('DATABASE_REPLICA_URL') ||
    configService.getOrThrow<string>('DATABASE_URL')
  )
}

@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: KYSELY_PRIMARY,
      inject: [ConfigService],
      useFactory: (configService: ConfigService): Kysely<Database> =>
        createKysely({
          connectionString: configService.getOrThrow<string>('DATABASE_URL'),
          onIdleError: idleErrorLogger('primary'),
        }),
    },
    {
      // Exposed to callers as ReadonlyDatabase, so writes cannot reach it.
      provide: KYSELY_REPLICA,
      inject: [ConfigService],
      useFactory: (configService: ConfigService): Kysely<Database> =>
        createKysely({
          connectionString: replicaConnectionString(configService),
          onIdleError: idleErrorLogger('replica'),
        }),
    },
    { provide: REGISTRATIONS_REPOSITORY, useClass: KyselyRegistrationsRepository },
  ],
  exports: [KYSELY_PRIMARY, KYSELY_REPLICA, REGISTRATIONS_REPOSITORY],
})
/**
 * Global module providing Kysely on the Postgres primary and replica.
 *
 * Both pools are lazy, so the app starts and serves cached traffic with
 * Postgres down; only the auth paths that need a row notice, and they fail
 * open. The app never migrates: `dist/migrate.js` does, as a deploy step.
 */
export class DbModule implements OnApplicationShutdown {
  constructor(
    @Inject(KYSELY_PRIMARY) private readonly primary: Kysely<Database>,
    @Inject(KYSELY_REPLICA) private readonly replica: Kysely<Database>,
  ) {}

  /**
   * Closes both pools. In `onApplicationShutdown`, after the HTTP server has
   * drained (HttpDrainService), so no request in progress loses its pool.
   */
  async onApplicationShutdown(): Promise<void> {
    // Each pool closes independently: one failing must not leave the other open.
    const results = await Promise.allSettled([this.primary.destroy(), this.replica.destroy()])
    for (const result of results) {
      if (result.status === 'rejected') {
        logger.warn(`Postgres pool did not close cleanly: ${describePoolError(result.reason)}`)
      }
    }
  }
}
