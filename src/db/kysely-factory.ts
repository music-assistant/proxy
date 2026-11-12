import { Kysely, PostgresDialect } from 'kysely'
import { Pool, type PoolClient } from 'pg'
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
    // unlimited (migrations). A client whose query timed out is evicted rather
    // than reused (evictStalledClients). TCP keep-alive, probing after 10 s
    // idle rather than the OS default of hours, lets the OS drop a dead peer.
    query_timeout: statementTimeoutMs > 0 ? statementTimeoutMs + QUERY_READ_GRACE_MS : undefined,
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEPALIVE_INITIAL_DELAY_MS,
  })
  pool.on('error', options.onIdleError)
  evictStalledClients(pool)
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) })
}

/** Clients whose current or last query hit the client-side read timeout. */
const stalledClients = new WeakSet<PoolClient>()

/** Clients whose `query` is already wrapped; the wrapper survives checkouts. */
const watchedClients = new WeakSet<PoolClient>()

/**
 * Makes the pool destroy a client after one of its queries hits the client-side
 * read timeout, instead of handing it out again.
 *
 * Kysely releases every client without an error (`release()`, or
 * `release(false)` since 0.29), so `pg-pool` would
 * keep a client whose timed-out query is still pending on the socket. Every
 * later query on it would queue behind that one and time out too, and TCP
 * keep-alive cannot help when the peer still acknowledges packets but no
 * longer answers queries. Releasing with an error makes `pg-pool` remove the
 * client, and `pg` force-closes a socket with a query still active, so the
 * next checkout opens a fresh connection.
 * @param pool - The pool to watch.
 * @returns Nothing; patches `pool.connect` in place.
 */
export function evictStalledClients(pool: Pool): void {
  const connect = pool.connect.bind(pool) as () => Promise<PoolClient>
  pool.connect = (async (): Promise<PoolClient> => {
    const client = await connect()
    watchQueries(client)
    // pg-pool installs a fresh `release` on every checkout, so wrap it each time.
    const release = client.release.bind(client)
    client.release = (error?: Error | boolean): void => {
      // Kysely 0.29+ passes `false` for a client it has not discarded itself.
      if ((error === undefined || error === false) && stalledClients.has(client)) {
        release(new Error('evicting a client whose query hit the read timeout'))
        return
      }
      release(error)
    }
    return client
  }) as typeof pool.connect
}

/**
 * Marks the client stalled when a query it runs fails with the read timeout.
 * @param client - A checked-out client.
 * @returns Nothing; patches `client.query` once.
 */
function watchQueries(client: PoolClient): void {
  if (watchedClients.has(client)) {
    return
  }
  watchedClients.add(client)
  const query = client.query.bind(client) as (...args: unknown[]) => unknown
  client.query = ((...args: unknown[]): unknown => {
    const result = query(...args)
    // Duck-typed: a promise from another realm is not an instance of the local
    // Promise. The handler is attached before the caller awaits the result, so
    // the client is marked before the caller releases it.
    const thenable = result as { then?: unknown } | null
    if (thenable !== null && typeof thenable.then === 'function') {
      ;(result as Promise<unknown>).then(undefined, (error: unknown): void => {
        const message = (error as { message?: unknown } | null)?.message
        if (typeof message === 'string' && /^Query read timeout/i.test(message)) {
          stalledClients.add(client)
        }
      })
    }
    return result
  }) as typeof client.query
}
