/**
 * Describes a Redis error by name and code only. ioredis messages carry the
 * host and port, which do not belong in the log.
 * @param error - The emitted or caught error.
 * @returns A single line that is safe to log.
 */
export function describeRedisError(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name
  const code = (error as { code?: unknown } | null)?.code
  return `${typeof name === 'string' ? name : 'Error'}${typeof code === 'string' ? ` (${code})` : ''}`
}
