import type { RateLimiterRes } from 'rate-limiter-flexible'

/** Error classes that mean a bug in this code, not a store that is down. */
const PROGRAMMING_ERRORS = new Set(['TypeError', 'RangeError', 'ReferenceError', 'SyntaxError'])

/**
 * Whether a limiter failed because of a bug rather than an unreachable store.
 *
 * The limiters fail open when the state store cannot answer: they are abuse
 * control, not access control. A bug must not ride that path, or a limiter
 * that is broken for every request looks like a store outage and limits
 * nothing. Compared by name, because an error from another realm (Node core
 * under Jest's ESM loader) fails `instanceof`.
 * @param error - What the limiter rejected with.
 * @returns True for a TypeError, RangeError, ReferenceError or SyntaxError.
 */
export function isProgrammingError(error: unknown): boolean {
  return PROGRAMMING_ERRORS.has(errorClass(error))
}

/**
 * The class of a rejection, for a log line. Never its message: a store error
 * message can carry a connection string.
 * @param error - What was thrown.
 * @returns The error's name, or the type of a value that is not an error.
 */
export function errorClass(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const name = (error as { name?: unknown }).name
    if (typeof name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name)) {
      return name
    }
    return 'object'
  }
  return typeof error
}

/**
 * Reads a limiter rejection as a "limit reached" answer (a RateLimiterRes,
 * which carries `msBeforeNext`) rather than an error. Duck-typed: the class
 * can come from another module instance, where `instanceof` fails.
 * @param value - A rejection.
 * @returns True for a limit-reached answer, false for an error.
 */
export function isLimiterRes(value: unknown): value is RateLimiterRes {
  return (
    typeof value === 'object' &&
    value !== null &&
    !(value instanceof Error) &&
    typeof (value as { msBeforeNext?: unknown }).msBeforeNext === 'number'
  )
}
