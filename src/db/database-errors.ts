/**
 * Thrown by the database layer when Postgres cannot be reached: the server is
 * down, refusing connections, shutting down or in recovery.
 *
 * Callers catch this type, and only this type, to fail open on purpose (decision
 * 8: `/token` keeps issuing tokens through a Postgres outage). Every other error,
 * such as a constraint violation or a bug in a query, propagates unchanged, so a
 * fault in our own code is never mistaken for an outage and silently waved
 * through. Overload is a separate type, DatabaseOverloadedError, and does not
 * fail open.
 *
 * The message is fixed and the driver's own message is not kept: `pg` messages
 * can name hosts and databases. Only the error code survives, for the log line.
 */
export class DatabaseUnavailableError extends Error {
  override readonly name: string = 'DatabaseUnavailableError'

  /**
   * @param code - The driver or SQLSTATE code that classified the failure, if any.
   */
  constructor(readonly code?: string) {
    super(`Postgres is unavailable${code === undefined ? '' : ` (${code})`}`)
  }
}

/**
 * Thrown when Postgres is reachable but saturated: every pooled connection was
 * busy for the whole wait, the server refused for too many connections, or a
 * statement hit its timeout.
 *
 * Deliberately NOT a DatabaseUnavailableError. Load is something a caller can
 * produce, and failing open on it would let a burst of `/token` requests mint
 * tokens for keys that were never registered. Callers fail closed on this
 * (`503` + `Retry-After`).
 */
export class DatabaseOverloadedError extends Error {
  override readonly name: string = 'DatabaseOverloadedError'

  /**
   * @param code - The driver or SQLSTATE code that classified the failure, if any.
   */
  constructor(readonly code?: string) {
    super(`Postgres is overloaded${code === undefined ? '' : ` (${code})`}`)
  }
}

/** Node socket error codes that mean the server could not be reached. */
const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
])

/**
 * Postgres SQLSTATE codes that describe the server's availability rather than
 * the query. Class 08 (connection exception) is matched by prefix.
 */
const UNAVAILABLE_SQLSTATES = new Set([
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now (starting up, in recovery)
  '25006', // read_only_sql_transaction: the "primary" is a replica after failover
])

/** SQLSTATE codes that mean "reachable but saturated". */
const OVERLOADED_SQLSTATES = new Set([
  '57014', // query_canceled: our statement_timeout fired
  '53300', // too_many_connections
])

/**
 * `pg` raises these without a code when a connection cannot be opened, drops
 * mid-query, or stops answering on an open socket. (A new connection that
 * times out while connecting is reported as "Connection terminated due to
 * connection timeout".) "Query read timeout" is the client-side query_timeout,
 * set one second past the server statement_timeout: a merely slow statement is
 * cancelled by the server first (57014, overload), so reaching this one means
 * the server or the network went silent.
 */
const UNAVAILABLE_MESSAGES = [
  /^Connection terminated/i,
  /^Client has encountered a connection error/i,
  /^Query read timeout/i,
]

/**
 * pg-pool raises this, without a code, only when every connection in a full
 * pool stayed busy for the whole connection timeout: saturation, not an outage.
 */
const OVERLOADED_MESSAGES = [/^timeout exceeded when trying to connect/i]

/** How a database failure is classified. */
export type DatabaseFailure = 'unavailable' | 'overloaded'

/**
 * Reads an error's `code` property, if it is a string.
 * @param error - Any caught value.
 * @returns The code, or undefined.
 */
function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

/**
 * An error's SQLSTATE, for a log line.
 * @param error - Any caught value.
 * @returns The five-character code, or `unknown` when the error carries none.
 */
export function sqlStateOf(error: unknown): string {
  const code = codeOf(error)
  return code !== undefined && /^[0-9A-Z]{5}$/.test(code) ? code : 'unknown'
}

/**
 * Reads the member errors of an AggregateError-shaped value.
 * @param error - Any caught value.
 * @returns The members, or an empty list.
 */
function membersOf(error: unknown): unknown[] {
  const errors = (error as { errors?: unknown } | null)?.errors
  return Array.isArray(errors) ? errors : []
}

/**
 * Classifies a caught error as an outage, overload, or neither.
 *
 * Duck-typed rather than `instanceof Error`: socket errors are created by
 * Node's core, and in a different realm (a Jest VM context, a worker) they are
 * not instances of the local `Error` even though they are errors.
 * @param error - Any value thrown by `pg` or Kysely.
 * @returns The failure class, or undefined for every other error.
 */
export function classifyDatabaseError(error: unknown): DatabaseFailure | undefined {
  if (error === null || typeof error !== 'object') {
    return undefined
  }
  // Already classified by withAvailability (or the in-memory repository),
  // possibly with no code to classify by.
  if (error instanceof DatabaseUnavailableError) {
    return 'unavailable'
  }
  if (error instanceof DatabaseOverloadedError) {
    return 'overloaded'
  }
  // Connecting to `localhost` tries ::1 and 127.0.0.1; both refusing surfaces
  // as an AggregateError whose members carry the codes.
  if (membersOf(error).some((member) => classifyDatabaseError(member) === 'unavailable')) {
    return 'unavailable'
  }
  const code = codeOf(error)
  if (code !== undefined) {
    if (
      NETWORK_ERROR_CODES.has(code) ||
      UNAVAILABLE_SQLSTATES.has(code) ||
      /^08[0-9A-Z]{3}$/.test(code)
    ) {
      return 'unavailable'
    }
    if (OVERLOADED_SQLSTATES.has(code)) {
      return 'overloaded'
    }
  }
  const message = (error as { message?: unknown }).message
  if (typeof message !== 'string') {
    return undefined
  }
  if (UNAVAILABLE_MESSAGES.some((pattern): boolean => pattern.test(message))) {
    return 'unavailable'
  }
  if (OVERLOADED_MESSAGES.some((pattern): boolean => pattern.test(message))) {
    return 'overloaded'
  }
  return undefined
}

/**
 * Decides whether a caught error means "Postgres cannot be reached".
 * @param error - Any value thrown by `pg` or Kysely.
 * @returns True for connection failures and server-availability states only.
 */
export function isDatabaseUnavailable(error: unknown): boolean {
  return classifyDatabaseError(error) === 'unavailable'
}

/**
 * Runs a database call, turning an outage into DatabaseUnavailableError and
 * saturation into DatabaseOverloadedError, and letting every other error
 * through untouched.
 * @param operation - The database call.
 * @returns Whatever the call resolves to.
 * @throws DatabaseUnavailableError when Postgres is unreachable.
 * @throws DatabaseOverloadedError when Postgres is reachable but saturated.
 */
export async function withAvailability<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    const failure = classifyDatabaseError(error)
    if (failure === undefined) {
      throw error
    }
    const code = codeOf(error) ?? membersOf(error).map(codeOf).find(Boolean)
    throw failure === 'unavailable'
      ? new DatabaseUnavailableError(code)
      : new DatabaseOverloadedError(code)
  }
}
