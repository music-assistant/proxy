import net from 'node:net'

/**
 * Forbids real network traffic from the test suite.
 *
 * Specs reach upstreams through the injected UPSTREAM_FETCH and Redis through
 * REDIS_CLIENT, both overridden with fakes. Nothing enforced that, though: a spec
 * that compiled AppModule and forgot an override would quietly call the real
 * provider APIs from CI. This turns that mistake into a loud failure.
 *
 * Loopback stays allowed, because supertest drives the app through an ephemeral
 * server on 127.0.0.1. Everything else is refused at the socket, which covers
 * global fetch (undici), node:http(s), ioredis and the Sentry transport alike.
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1'])

/**
 * Extracts the target host from the overloaded `socket.connect()` arguments.
 * @param args - Whatever was passed to connect: options object, (port, host), or a path.
 * @returns The host, or undefined for an IPC path or an unspecified host (which defaults to localhost).
 */
function targetHost(args: unknown[]): string | undefined {
  // net.connect normalizes into [options, cb] before reaching the prototype method.
  const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0]
  if (first !== null && typeof first === 'object') {
    const options = first as { host?: string; path?: string }
    return options.path !== undefined ? undefined : options.host
  }
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    return typeof args[1] === 'string' ? args[1] : undefined
  }
  return undefined
}

const originalConnect = net.Socket.prototype.connect

net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]): net.Socket {
  const host = targetHost(args)
  if (host !== undefined && !LOOPBACK_HOSTS.has(host.toLowerCase())) {
    throw new Error(
      `Real network access is blocked in tests (attempted connection to ${host}). ` +
        'Override UPSTREAM_FETCH / REDIS_CLIENT with a fake instead.',
    )
  }
  return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args)
} as typeof net.Socket.prototype.connect
