import { SpotifyBatch } from './proxy/spotify-batch.js'
import type { Server } from 'node:http'
import { BeforeApplicationShutdown, Injectable, Logger } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'

/**
 * How long requests in progress get to finish once shutdown starts. Past it
 * their connections are closed. A proxied request is bounded by the upstream
 * timeout, so this is reached only by a request that is stuck.
 */
export const DRAIN_DEADLINE_MS = 30_000

/** How often idle connections are closed while draining. */
const DRAIN_POLL_MS = 100

/**
 * Stops a server accepting connections and waits for the requests in
 * progress to finish.
 *
 * `server.close()` alone is not enough: a keep-alive connection that finishes
 * its request after close() was called goes idle rather than closing, and
 * holds the server open until its keep-alive timeout. So idle connections are
 * closed repeatedly until none is left.
 * @param server - The listening server.
 * @param deadlineMs - How long to wait before closing whatever is left.
 * @param pollMs - How often to close idle connections.
 * @returns `drained` when every request finished, `forced` when the deadline
 * closed the rest.
 */
export async function drainHttpServer(
  server: Server,
  deadlineMs: number = DRAIN_DEADLINE_MS,
  pollMs: number = DRAIN_POLL_MS,
): Promise<'drained' | 'forced'> {
  let outcome: 'drained' | 'forced' = 'drained'
  const closed = new Promise<void>((resolve): void => {
    // The callback's error (not running) means the same thing here: closed.
    server.close((): void => resolve())
  })
  const poll = setInterval((): void => server.closeIdleConnections(), pollMs)
  const deadline = setTimeout((): void => {
    outcome = 'forced'
    server.closeAllConnections()
  }, deadlineMs)
  try {
    await closed
  } finally {
    clearInterval(poll)
    clearTimeout(deadline)
  }
  return outcome
}

/**
 * Drains the HTTP server before anything it depends on is closed.
 *
 * Nest's own shutdown closes the server after the destroy hooks, so a store
 * closed in `onModuleDestroy` would be gone while requests were still being
 * accepted and served. This runs `beforeApplicationShutdown`, ahead of Nest's
 * server close, and the stores close in `onApplicationShutdown`, after it.
 */
@Injectable()
export class HttpDrainService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(HttpDrainService.name)

  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly spotify: SpotifyBatch,
  ) {}

  /** Stops accepting requests and waits for those in progress. */
  async beforeApplicationShutdown(): Promise<void> {
    const server = this.adapterHost.httpAdapter?.getHttpServer() as Server | undefined
    // Not listening: an application context, or a test driving the app
    // without a port. Nothing to drain.
    if (server === undefined || !server.listening) {
      return this.spotify.sealAndDrain()
    }
    const outcome = await drainHttpServer(server)
    await this.spotify.sealAndDrain()
    if (outcome === 'forced') {
      this.logger.warn(
        `Requests still in progress after ${DRAIN_DEADLINE_MS} ms of shutdown were cut off`,
      )
    }
  }
}
