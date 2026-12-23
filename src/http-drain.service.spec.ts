import http, { type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { INestApplication } from '@nestjs/common'
import type { Redis } from 'ioredis'
import type RedisMock from 'ioredis-mock'
import { createTestApp } from '../test/app-factory.js'
import { authedRequest } from '../test/auth-helper.js'
import { setupTestEnv } from '../test/setup-env.js'
import { drainHttpServer } from './http-drain.service.js'
import { MetricsService } from './metrics/metrics.service.js'
import { CoolDownService } from './proxy/cool-down.service.js'
import type { FetchFn } from './proxy/upstream-client.js'

setupTestEnv()

/** A gate a handler waits at until the test opens it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void
  const wait = new Promise<void>((resolve): void => {
    open = resolve
  })
  return { wait, open }
}

async function listening(handler: http.RequestListener): Promise<{ server: Server; port: number }> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve): void => void server.listen(0, '127.0.0.1', resolve))
  return { server, port: (server.address() as AddressInfo).port }
}

/**
 * One GET over the given agent.
 * @param port - The server's port.
 * @param agent - The agent whose connection is used.
 * @returns The body, or `ERR <code>` when the connection fails.
 */
function get(port: number, agent: http.Agent): Promise<string> {
  return new Promise((resolve): void => {
    http
      .get({ host: '127.0.0.1', port, agent }, (res): void => {
        let body = ''
        res.on('data', (chunk: Buffer): void => void (body += chunk.toString()))
        res.on('end', (): void => resolve(body))
      })
      .on('error', (error: NodeJS.ErrnoException): void => resolve(`ERR ${error.code ?? ''}`))
  })
}

describe('drainHttpServer', (): void => {
  it('lets a request in progress finish, refuses new ones, and does not wait out keep-alive', async (): Promise<void> => {
    const release = gate()
    let started = 0
    const { server, port } = await listening((_req, res): void => {
      started += 1
      void release.wait.then((): void => void res.end('done'))
    })
    const agent = new http.Agent({ keepAlive: true })
    const inFlight = get(port, agent)
    while (started === 0) {
      await new Promise((resolve): void => void setImmediate(resolve))
    }

    const begun = Date.now()
    const drained = drainHttpServer(server, 10_000, 10)
    const late = await get(port, new http.Agent())
    release.open()

    expect(late).toBe('ERR ECONNREFUSED')
    expect(await inFlight).toBe('done')
    expect(await drained).toBe('drained')
    // Node's keep-alive timeout is 5 s; waiting for it would take that long.
    expect(Date.now() - begun).toBeLessThan(2000)
    agent.destroy()
  })

  it('closes what is still in progress at the deadline', async (): Promise<void> => {
    const never = gate()
    let started = 0
    const { server, port } = await listening((_req, res): void => {
      started += 1
      void never.wait.then((): void => void res.end('done'))
    })
    const stuck = get(port, new http.Agent())
    while (started === 0) {
      await new Promise((resolve): void => void setImmediate(resolve))
    }

    const outcome = await drainHttpServer(server, 50, 10)

    expect(outcome).toBe('forced')
    expect(await stuck).toMatch(/^ERR /)
    never.open()
  })

  it('returns at once for a server with nothing open', async (): Promise<void> => {
    const { server } = await listening((_req, res): void => void res.end())

    expect(await drainHttpServer(server, 10_000, 10)).toBe('drained')
    expect(server.listening).toBe(false)
  })
})

describe('application shutdown', (): void => {
  let app: INestApplication
  let redis: InstanceType<typeof RedisMock>
  let stateRedis: InstanceType<typeof RedisMock>
  const release = gate()
  let upstreamCalls = 0
  const upstream: FetchFn = async (): Promise<Response> => {
    upstreamCalls += 1
    await release.wait
    return new Response('{"lyrics":"la"}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  it('serves and stores the request in progress before any store is closed', async (): Promise<void> => {
    ;({ app, redis, stateRedis } = await createTestApp({ upstreamFetch: upstream }))
    await app.listen(0, '127.0.0.1')
    const port = (app.getHttpServer() as Server).address() as AddressInfo
    const events: string[] = []
    let storedWhenCacheClosed = -1
    for (const [name, client] of [
      ['cache', redis],
      ['state', stateRedis],
    ] as const) {
      const quit = client.quit.bind(client)
      client.quit = (async (): Promise<'OK'> => {
        if (name === 'cache') {
          storedWhenCacheClosed = (await redis.keys('mapx:*')).length
        }
        events.push(`${name} closed`)
        return quit()
      }) as typeof client.quit
    }

    // `.then` sends it: a supertest request does nothing until it is awaited.
    const inFlight = authedRequest(app)
      .get('/v1/lrclib/api/get?track=shutdown')
      .then((answered) => answered)
    while (upstreamCalls === 0) {
      await new Promise((resolve): void => void setImmediate(resolve))
    }
    const closing = app.close()
    // Shutdown is under way: the port is closed to new connections...
    const late = await get(port.port, new http.Agent())
    // ...and both stores are still open for the request being served.
    // Read now, asserted after the gate opens: a failure here must not leave
    // the request, and with it the shutdown, waiting.
    const closedWhileServing = [...events]
    release.open()
    const res = await inFlight
    await closing

    expect(late).toBe('ERR ECONNREFUSED')
    expect(closedWhileServing).toEqual([])
    expect(res.status).toBe(200)
    expect(res.headers['x-cache']).toBe('MISS')
    expect(res.body).toEqual({ lyrics: 'la' })
    // The answer was stored before the cache went away.
    expect(storedWhenCacheClosed).toBe(1)
    expect([...events].sort()).toEqual(['cache closed', 'state closed'])
  })

  it('keeps following the rests other workers start while a request is in progress', async (): Promise<void> => {
    const answer = gate()
    let reached = false
    const worker = await createTestApp({
      upstreamFetch: async (): Promise<Response> => {
        reached = true
        await answer.wait
        return new Response('{"lyrics":"la"}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    await worker.app.listen(0, '127.0.0.1')
    const coolDowns = worker.app.get(CoolDownService)
    // createTestApp stops the reads; a worker runs them from boot.
    coolDowns.onApplicationBootstrap()
    const inFlight = authedRequest(worker.app)
      .get('/v1/lrclib/api/get?track=following')
      .then((answered) => answered)
    while (!reached) {
      await new Promise((resolve): void => void setImmediate(resolve))
    }
    const closing = worker.app.close()

    const other = new CoolDownService(worker.stateRedis as unknown as Redis, new MetricsService())
    await other.start('tidal', Date.now(), 60_000, 'upstream 429')
    const deadline = Date.now() + 3000
    while (coolDowns.until('tidal') === 0 && Date.now() < deadline) {
      await new Promise((resolve): void => void setTimeout(resolve, 10))
    }
    const followed = coolDowns.until('tidal') > 0
    answer.open()
    await inFlight
    await closing

    expect(followed).toBe(true)
  })
})
