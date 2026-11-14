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

/**
 * How long a shutdown may take before the process exits regardless: the drain
 * deadline (30 s, see HttpDrainService) plus room for the stores to close.
 */
export const SHUTDOWN_HARD_DEADLINE_MS = 40_000

/**
 * Arms a last-resort exit for a shutdown that hangs.
 *
 * The first SIGTERM or SIGINT starts a timer; if the process is still alive
 * when it fires, `exit` is called. The timer is unref'd, so it never keeps a
 * process alive that would otherwise have ended.
 * @param target - The process (or a stand-in) to listen on.
 * @param deadlineMs - How long the shutdown gets.
 * @param exit - Called when the deadline passes.
 */
export function exitAfterDeadline(
  target: Pick<NodeJS.Process, 'once'>,
  deadlineMs: number,
  exit: () => void,
): void {
  let armed = false
  const arm = (): void => {
    if (armed) {
      return
    }
    armed = true
    setTimeout(exit, deadlineMs).unref()
  }
  target.once('SIGTERM', arm)
  target.once('SIGINT', arm)
}
