import type { LogLevel } from '@nestjs/common'

/**
 * The Nest logger levels for a process.
 *
 * Development logs everything. Production keeps `fatal`, `error`, `warn` and
 * `log`: the operational signals the runbook points at ("Postgres reachable
 * again", a full registration queue, a skipped replay check, the Apple Music
 * token warning) are `warn` and `log` lines, and none of them is per request.
 * `debug` and `verbose`, which carry per-request detail, stay off.
 * @param nodeEnv - NODE_ENV.
 * @returns The levels to enable.
 */
export function nestLogLevels(nodeEnv: string | undefined): LogLevel[] {
  return nodeEnv === 'production'
    ? ['fatal', 'error', 'warn', 'log']
    : ['fatal', 'error', 'warn', 'log', 'debug', 'verbose']
}

/**
 * The address the HTTP server binds to.
 * @param value - LISTEN_HOST, validated as an IP literal by the config schema.
 * @returns The address, or undefined for every interface (Node's default),
 *   which a container needs.
 */
export function listenHost(value: string | undefined): string | undefined {
  const host = value?.trim()
  return host === undefined || host === '' ? undefined : host
}
