import { Kysely, PostgresDialect } from 'kysely'
import { Pool } from 'pg'
import type { Database } from './database.types.js'

/** Options for one Postgres connection pool. */
export interface KyselyPoolOptions {
  /** A `postgres://` connection string. Never logged. */
  connectionString: string
  /** Maximum open connections in this pool. */
  max?: number
  /**
   * How long to wait for a connection, in ms. Covers both opening a new one and
   * waiting for a free one in a full pool. Defaults to the request-path value.
   */
  connectionTimeoutMs?: number
  /**
   * Server-side cap on any one statement, in ms; 0 turns it off. Defaults to the
   * request-path value. Postgres applies it to lock waits too.
   */
  statementTimeoutMs?: number
  /**
   * Called when an idle pooled connection errors (the server went away, a
   * network blip). Without a listener, `pg` re-emits that as an unhandled
   * `error` event and the whole process exits, which would turn a Postgres
   * outage into a worker crash loop instead of the fail-open path.
   */
  onIdleError: (error: Error) => void
}

/**
 * Request-path connection timeout. Short on purpose: callers fail open on an
 * outage, and a slow failure holds the request that much longer.
 */
export const REQUEST_CONNECTION_TIMEOUT_MS = 2000

/** Request-path cap on any one statement. */
export const REQUEST_STATEMENT_TIMEOUT_MS = 3000

/** How long past the server statement timeout the client waits for any answer. */
export const QUERY_READ_GRACE_MS = 1000

/** Idle time before TCP keep-alive probes start on a pooled connection. */
const KEEPALIVE_INITIAL_DELAY_MS = 10_000

/** Default pool size per worker. */
const DEFAULT_POOL_MAX = 10

/**
 * Builds a Kysely instance over its own `pg` pool.
 *
 * The pool connects lazily, on the first query, so a worker starts with
 * Postgres down. The timeout defaults suit the request path; `migrate.ts`
 * overrides them, because a migration and a wait on the migration lock can
 * both legitimately take longer. Kept free of Nest so `migrate.ts` can use it
 * without the app module graph.
 * @param options - Connection string, pool size, timeouts and the idle-error listener.
 * @returns A Kysely instance; call `destroy()` to close its pool.
 */
export function createKysely<DB = Database>(options: KyselyPoolOptions): Kysely<DB> {
  const statementTimeoutMs = options.statementTimeoutMs ?? REQUEST_STATEMENT_TIMEOUT_MS
  const pool = new Pool({
    connectionString: options.connectionString,
    max: options.max ?? DEFAULT_POOL_MAX,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? REQUEST_CONNECTION_TIMEOUT_MS,
    statement_timeout: statementTimeoutMs,
    // statement_timeout is enforced by the server, so it cannot fire when the
    // server or the network stops answering on an open connection. The client
    // side read timeout covers that: one second past the server deadline, so a
    // slow statement is still reported by the server (overload) and only a
    // silent connection trips this one (outage). Off when statements are
    // unlimited (migrations). Kysely returns a timed-out client to the pool with
    // its query still pending, so later queries on it queue and time out too:
    // bounded, and classified as an outage. TCP keep-alive, probing after 10 s
    // idle rather than the OS default of hours, lets the OS drop a dead peer so
    // the pool replaces the connection.
    query_timeout: statementTimeoutMs > 0 ? statementTimeoutMs + QUERY_READ_GRACE_MS : undefined,
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEPALIVE_INITIAL_DELAY_MS,
  })
  pool.on('error', options.onIdleError)
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) })
}
