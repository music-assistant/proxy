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
 * Whether the Swagger UI is mounted at `/api`.
 *
 * On outside production, where it is a development aid; in production only
 * when SWAGGER_ENABLED is exactly `true`. It mounts outside the Nest route
 * pipeline, so the token guard does not cover it: the nginx reference denies
 * `/api` at the edge either way.
 * @param nodeEnv - NODE_ENV.
 * @param flag - SWAGGER_ENABLED.
 * @returns True when the docs are served.
 */
export function swaggerEnabled(nodeEnv: string | undefined, flag: string | undefined): boolean {
  return nodeEnv !== 'production' || flag === 'true'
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
