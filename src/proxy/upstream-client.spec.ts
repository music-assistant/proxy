import { MetricsService } from '../metrics/metrics.service.js'
import { Logger } from '@nestjs/common'
import { UpstreamClient } from './upstream-client.js'
import { RedirectRefusedException, UpstreamException } from '../shared/exceptions/app.exceptions.js'

const SECRET_URL = 'https://example.test/path?api_key=realsecret'
const SAFE_URL = 'https://example.test/path?api_key=REDACTED'

function clientReturning(body: BodyInit | null, status = 200): UpstreamClient {
  const fetchFn = async (): Promise<Response> => new Response(body, { status })
  return new UpstreamClient(fetchFn as typeof fetch)
}

type FetchInput = Parameters<UpstreamClient['fetch']>[0]

function baseInput(overrides: Partial<FetchInput> = {}): FetchInput {
  return {
    provider: 'lastfm',
    url: SECRET_URL,
    safeUrl: SAFE_URL,
    method: 'GET' as const,
    headers: {},
    timeoutMs: 1000,
    maxBytes: 1024,
    maxFetchBytes: 4096,
    ...overrides,
  }
}

describe('UpstreamClient', (): void => {
  it('returns the body and lower-cased headers on success', async (): Promise<void> => {
    const client = clientReturning('hello')
    const res = await client.fetch(baseInput())

    expect(res.status).toBe(200)
    expect(res.body.toString()).toBe('hello')
    expect(res.tooLarge).toBe(false)
  })

  it('flags bodies over maxBytes as tooLarge but still returns them', async (): Promise<void> => {
    const client = clientReturning(Buffer.alloc(2048, 0x61))
    const res = await client.fetch(baseInput({ maxBytes: 1024, maxFetchBytes: 4096 }))

    expect(res.tooLarge).toBe(true)
    expect(res.body.length).toBe(2048)
  })

  it('aborts with UpstreamException when the body exceeds maxFetchBytes', async (): Promise<void> => {
    const client = clientReturning(Buffer.alloc(8192, 0x61))

    await expect(client.fetch(baseInput({ maxFetchBytes: 4096 }))).rejects.toThrow(
      UpstreamException,
    )
  })

  it('never exposes the real URL in exceptions - only the safe variant', async (): Promise<void> => {
    const failingFetch = async (): Promise<Response> => {
      throw new Error('connect ECONNREFUSED')
    }
    const client = new UpstreamClient(failingFetch as typeof fetch)

    try {
      await client.fetch(baseInput())
      fail('expected UpstreamException')
    } catch (error) {
      const exception = error as UpstreamException
      expect(exception).toBeInstanceOf(UpstreamException)
      expect(JSON.stringify({ msg: exception.message, ctx: exception.context })).not.toContain(
        'realsecret',
      )
      expect(exception.context?.url).toBe(SAFE_URL)
    }
  })

  it('reports only the safe URL when the body exceeds maxFetchBytes', async (): Promise<void> => {
    const client = clientReturning(Buffer.alloc(8192, 0x61))

    try {
      await client.fetch(baseInput({ maxFetchBytes: 4096 }))
      fail('expected UpstreamException')
    } catch (error) {
      const exception = error as UpstreamException
      expect(exception).toBeInstanceOf(UpstreamException)
      expect(JSON.stringify({ msg: exception.message, ctx: exception.context })).not.toContain(
        'realsecret',
      )
      expect(exception.context?.url).toBe(SAFE_URL)
    }
  })

  it('handles a null body (e.g. 204) as an empty buffer', async (): Promise<void> => {
    const client = clientReturning(null, 204)
    const res = await client.fetch(baseInput())

    expect(res.status).toBe(204)
    expect(res.body.length).toBe(0)
  })
})

interface Seen {
  url: string
  headers: Record<string, string>
  redirect: string | undefined
}

/**
 * A client whose fetch answers from a table keyed by URL and records each call.
 * @param routes - The response for each URL; an unknown URL answers 200 'final'.
 * @returns The client and the calls it made, in order.
 */
function clientRouting(routes: Record<string, () => Response>): {
  client: UpstreamClient
  seen: Seen[]
} {
  const seen: Seen[] = []
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    seen.push({
      url,
      headers: { ...(init?.headers as Record<string, string>) },
      redirect: init?.redirect,
    })
    return routes[url]?.() ?? new Response('final', { status: 200 })
  }
  return { client: new UpstreamClient(fetchFn as typeof fetch), seen }
}

function redirectTo(location: string, status = 302): () => Response {
  return (): Response => new Response(null, { status, headers: { location } })
}

describe('UpstreamClient redirects', (): void => {
  const START = 'https://api.example.test/v2/thing'
  const input = (overrides: Partial<FetchInput> = {}): FetchInput =>
    baseInput({
      url: START,
      safeUrl: START,
      headers: { 'X-API-KEY': 'injected-key', Authorization: 'Bearer minted', accept: 'a/b' },
      credentialHeaders: ['X-API-KEY'],
      ...overrides,
    })

  it('never lets fetch follow a redirect itself', async (): Promise<void> => {
    const { client, seen } = clientRouting({})

    await client.fetch(input())

    expect(seen.map((call) => call.redirect)).toEqual(['manual'])
  })

  it('keeps the credentials on a same-origin redirect', async (): Promise<void> => {
    const { client, seen } = clientRouting({ [START]: redirectTo('/v2/thing/') })

    const res = await client.fetch(input())

    expect(seen.map((call) => call.url)).toEqual([START, 'https://api.example.test/v2/thing/'])
    expect(seen[1].headers).toEqual(seen[0].headers)
    expect(res.crossOrigin).toBe(false)
    expect(res.body.toString()).toBe('final')
  })

  it.each([
    ['another host', 'https://cdn.example.test/thing'],
    ['another port', 'https://api.example.test:8443/thing'],
  ])(
    'leaves every credential behind when redirected to %s',
    async (_label, target): Promise<void> => {
      const { client, seen } = clientRouting({ [START]: redirectTo(target) })

      const res = await client.fetch(input())

      expect(seen[1].url).toBe(target)
      expect(seen[1].headers).toEqual({ accept: 'a/b' })
      expect(res.crossOrigin).toBe(true)
    },
  )

  it('does not give the credentials back when a chain returns to the origin', async (): Promise<void> => {
    const away = 'https://cdn.example.test/hop'
    const back = 'https://api.example.test/v2/other'
    const { client, seen } = clientRouting({ [START]: redirectTo(away), [away]: redirectTo(back) })

    const res = await client.fetch(input())

    expect(seen.map((call) => call.url)).toEqual([START, away, back])
    expect(seen[2].headers).toEqual({ accept: 'a/b' })
    expect(res.crossOrigin).toBe(true)
  })

  it.each([
    ['an internal address', 'https://169.254.169.254/latest/meta-data/', 'internal address'],
    ['loopback', 'https://127.0.0.1:3002/metrics', 'internal address'],
    ['localhost', 'https://localhost/metrics', 'internal address'],
    ['plain http', 'http://api.example.test/v2/thing', 'https to http'],
    ['another scheme', 'ftp://api.example.test/x', 'not http'],
  ])(
    'refuses a redirect to %s without requesting it',
    async (_label, target, reason): Promise<void> => {
      const { client, seen } = clientRouting({ [START]: redirectTo(target) })

      const refused = client.fetch(input())

      await expect(refused).rejects.toThrow(new RegExp(`Upstream redirect refused: .*${reason}`))
      await expect(refused).rejects.toBeInstanceOf(RedirectRefusedException)
      expect(seen).toHaveLength(1)
    },
  )

  it('names neither the target nor a credential when it refuses', async (): Promise<void> => {
    const target = 'http://169.254.169.254/?token=target-secret'
    const { client } = clientRouting({ [START]: redirectTo(target) })

    const error = await client.fetch(input()).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(UpstreamException)
    const text = JSON.stringify(error) + (error as Error).message
    expect(text).not.toContain('169.254')
    expect(text).not.toContain('target-secret')
    expect(text).not.toContain('injected-key')
  })

  it('follows a redirect between internal hosts when it started on one', async (): Promise<void> => {
    const start = 'http://127.0.0.1:4000/a'
    const { client, seen } = clientRouting({ [start]: redirectTo('http://127.0.0.1:4001/b') })

    const res = await client.fetch(input({ url: start, safeUrl: start }))

    expect(seen).toHaveLength(2)
    expect(res.status).toBe(200)
  })

  describe('for an upstream whose redirect can be its answer', (): void => {
    const movedTo =
      (location: string): (() => Response) =>
      (): Response =>
        new Response('{"id":"moved"}', { status: 301, headers: { location } })
    const moved = movedTo('/v2/other?a=1')

    it('returns a redirect within the origin as a 200 with its own body, unfollowed', async (): Promise<void> => {
      const { client, seen } = clientRouting({ [START]: moved })
      const asked: string[] = []
      const redirectIsAnswer = (from: URL, target: URL, body: Buffer): boolean => {
        asked.push(from.href, target.href, body.toString())
        return true
      }

      const res = await client.fetch(input({ redirectIsAnswer }))

      expect(res.status).toBe(200)
      expect(res.body.toString()).toBe('{"id":"moved"}')
      expect(res.headers.location).toBeUndefined()
      expect(asked).toEqual([START, 'https://api.example.test/v2/other?a=1', '{"id":"moved"}'])
      expect(seen).toHaveLength(1)
    })

    it('refuses a redirect within the origin that is not its answer, unfollowed', async (): Promise<void> => {
      const { client, seen } = clientRouting({ [START]: moved })

      const refused = client.fetch(input({ redirectIsAnswer: (): boolean => false }))

      await expect(refused).rejects.toThrow(
        'Upstream redirect refused: it does not carry its answer',
      )
      await expect(refused).rejects.toBeInstanceOf(RedirectRefusedException)
      expect(seen).toHaveLength(1)
    })

    const elsewhere: Array<[string, string]> = [
      ['another host', 'https://mirror.example.test/v2/other?a=1'],
      ['another port', 'https://api.example.test:8443/v2/other?a=1'],
      ['another scheme', 'http://api.example.test/v2/other?a=1'],
    ]

    it.each(elsewhere)(
      'returns a redirect to %s as its answer too, unfollowed',
      async (_label, location): Promise<void> => {
        const { client, seen } = clientRouting({ [START]: movedTo(location) })
        const targets: string[] = []
        const redirectIsAnswer = (_from: URL, target: URL): boolean => {
          targets.push(target.href)
          return true
        }

        const res = await client.fetch(input({ redirectIsAnswer }))

        expect(res).toMatchObject({ status: 200, crossOrigin: false })
        expect(res.body.toString()).toBe('{"id":"moved"}')
        expect(res.headers.location).toBeUndefined()
        expect(targets).toEqual([location])
        expect(seen).toHaveLength(1)
      },
    )

    it.each(elsewhere)(
      'refuses a redirect to %s that is not its answer, unfollowed',
      async (_label, location): Promise<void> => {
        const { client, seen } = clientRouting({ [START]: movedTo(location) })

        await expect(
          client.fetch(input({ redirectIsAnswer: (): boolean => false })),
        ).rejects.toThrow('Upstream redirect refused: it does not carry its answer')
        expect(seen).toHaveLength(1)
      },
    )
  })

  it('gives up on a redirect loop', async (): Promise<void> => {
    const { client, seen } = clientRouting({ [START]: redirectTo(START) })

    await expect(client.fetch(input())).rejects.toThrow(/too many redirects/)
    expect(seen).toHaveLength(21)
  })

  it.each([
    ['a 302 without a Location', 302, undefined],
    ['a 300', 300, 'https://api.example.test/choice'],
    ['a 304', 304, 'https://api.example.test/same'],
  ])('returns %s as it is', async (_label, status, location): Promise<void> => {
    const headers: Record<string, string> = location === undefined ? {} : { location }
    const { client, seen } = clientRouting({
      [START]: (): Response => new Response(null, { status, headers }),
    })

    const res = await client.fetch(input())

    expect(res.status).toBe(status)
    expect(seen).toHaveLength(1)
  })
})

describe('UpstreamClient log lines', (): void => {
  it('masks a configured secret that fetch quotes in its error', async (): Promise<void> => {
    // What fetch throws for a header value holding a line break.
    const secret = 'configured-secret-with\nline-break'
    const previous = process.env.THEAUDIODB_API_KEY
    process.env.THEAUDIODB_API_KEY = secret
    const lines: string[] = []
    const original = Logger.prototype.warn
    Logger.prototype.warn = function (message: unknown): void {
      lines.push(String(message))
    }
    const fetchFn = async (): Promise<Response> => {
      throw new TypeError(`Headers.append: "${secret}" is an invalid header value.`)
    }
    try {
      const client = new UpstreamClient(fetchFn as unknown as typeof fetch)

      const error = await client.fetch(baseInput()).catch((caught: unknown) => caught)

      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('Upstream fetch failed')
      expect(lines[0]).not.toContain('configured-secret')
      expect(lines[0]).not.toContain('line-break')
      expect((error as Error).message).not.toContain('configured-secret')
    } finally {
      Logger.prototype.warn = original
      if (previous === undefined) {
        delete process.env.THEAUDIODB_API_KEY
      } else {
        process.env.THEAUDIODB_API_KEY = previous
      }
    }
  })

  describe('upstream warnings', (): void => {
    const lines: string[] = []
    const original = Logger.prototype.warn

    beforeEach((): void => {
      lines.length = 0
      Logger.prototype.warn = function (message: unknown): void {
        lines.push(String(message))
      }
    })

    afterEach((): void => {
      Logger.prototype.warn = original
    })

    /**
     * A client whose every fetch fails the way an unreachable upstream does.
     * @returns The client.
     */
    function failingClient(): UpstreamClient {
      const fetchFn = async (): Promise<Response> => {
        throw new TypeError('fetch failed')
      }
      return new UpstreamClient(fetchFn as unknown as typeof fetch)
    }

    it('names the provider and the endpoint, and no id or query value', async (): Promise<void> => {
      const evidence = encodeURIComponent('https://open.spotify.com/album/x?access_token=NESTED777')
      const safeUrl = `https://mirror.example/ws/2/url?resource=${evidence}&inc=artist-rels`
      const lookup = 'https://api.example.test/v1/albums/4aawyAB9vmqN3uQ7FjRGTy?market=NL'

      await failingClient()
        .fetch(baseInput({ provider: 'musicbrainz', url: safeUrl, safeUrl }))
        .catch((): void => {})
      await failingClient()
        .fetch(baseInput({ provider: 'spotify', url: lookup, safeUrl: lookup }))
        .catch((): void => {})

      expect(lines).toEqual([
        'Upstream fetch failed for musicbrainz https://mirror.example/ws/2/url?resource=<v>&inc=<v>: ' +
          'TypeError (logged at most once a minute per provider)',
        'Upstream fetch failed for spotify https://api.example.test/v1/albums/<id>?market=<v>: ' +
          'TypeError (logged at most once a minute per provider)',
      ])
      for (const value of ['NESTED777', 'open.spotify', 'artist-rels', '4aawyAB9vmqN3uQ7FjRGTy']) {
        expect([value, lines.join('\n').includes(value)]).toEqual([value, false])
      }
    })

    it('names a failed fetch in fixed words, never its message', async (): Promise<void> => {
      // fetch can quote the URL, the request or the peer in its message.
      const refused = Object.assign(new Error('connect ECONNREFUSED 192.0.2.7:443'), {
        code: 'ECONNREFUSED',
      })
      const fetchFn = async (): Promise<Response> => {
        throw Object.assign(
          new TypeError('fetch failed for https://lrclib.net/api/get?track_name=folklore'),
          { cause: refused },
        )
      }

      await new UpstreamClient(fetchFn as unknown as typeof fetch)
        .fetch(baseInput())
        .catch((): void => {})

      expect(lines).toEqual([
        'Upstream fetch failed for lastfm https://example.test/<id>?api_key=<v>: ' +
          'TypeError (ECONNREFUSED) (logged at most once a minute per provider)',
      ])
    })

    it('calls a fetch its deadline aborted a timeout', async (): Promise<void> => {
      const fetchFn = (_url: string, init?: RequestInit): Promise<Response> =>
        new Promise((_resolve, reject): void => {
          init?.signal?.addEventListener('abort', (): void =>
            reject(new DOMException('This operation was aborted', 'AbortError')),
          )
        })

      await new UpstreamClient(fetchFn as unknown as typeof fetch)
        .fetch(baseInput({ timeoutMs: 5 }))
        .catch((): void => {})

      expect(lines).toEqual([
        'Upstream fetch failed for lastfm https://example.test/<id>?api_key=<v>: ' +
          'timeout (logged at most once a minute per provider)',
      ])
    })

    it('logs one warning a minute per provider and kind', async (): Promise<void> => {
      const client = failingClient()
      let now = 1_000_000
      client.now = (): number => now
      const fail = async (overrides: Partial<FetchInput>): Promise<void> => {
        await client.fetch(baseInput(overrides)).catch((): void => {})
      }

      await fail({ provider: 'lastfm' })
      await fail({ provider: 'lastfm' })
      now += 59_999
      await fail({ provider: 'lastfm' })
      expect(lines).toHaveLength(1)

      // Another provider has a minute of its own.
      await fail({ provider: 'fanarttv' })
      expect(lines).toHaveLength(2)

      now += 1
      await fail({ provider: 'lastfm' })
      expect(lines).toHaveLength(3)
      expect(lines.map((line): string => line.split(' ')[4])).toEqual([
        'lastfm',
        'fanarttv',
        'lastfm',
      ])
    })

    it('gives each kind of warning a minute of its own', async (): Promise<void> => {
      let calls = 0
      const fetchFn = async (): Promise<Response> => {
        calls += 1
        if (calls % 2 === 0) {
          throw new TypeError('fetch failed')
        }
        return new Response(Buffer.alloc(8192, 0x61))
      }
      const client = new UpstreamClient(fetchFn as unknown as typeof fetch)

      for (let attempt = 0; attempt < 4; attempt += 1) {
        await client.fetch(baseInput({ maxFetchBytes: 4096 })).catch((): void => {})
      }

      expect(lines).toEqual([
        'Upstream body too large for lastfm https://example.test/<id>?api_key=<v>: ' +
          'exceeded MAX_FETCH_BYTES (4096) (logged at most once a minute per provider)',
        'Upstream fetch failed for lastfm https://example.test/<id>?api_key=<v>: ' +
          'TypeError (logged at most once a minute per provider)',
      ])
    })
  })
})

describe('UpstreamClient download cap', (): void => {
  /**
   * A response whose body is released chunk by chunk by the test.
   * @returns The response and a function sending one chunk of the given size.
   */
  function drip(): { response: Response; send: (bytes: number) => void; end: () => void } {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(c): void {
        controller = c
      },
    })
    return {
      response: new Response(stream, { status: 200 }),
      send: (bytes: number): void => controller.enqueue(new Uint8Array(bytes)),
      end: (): void => controller.close(),
    }
  }

  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

  it('aborts the download that takes all downloads in progress over the cap', async (): Promise<void> => {
    const first = drip()
    const second = drip()
    const queue = [first.response, second.response]
    const client = new UpstreamClient(
      (async (): Promise<Response> => queue.shift() as Response) as typeof fetch,
    )
    const limits = { maxBytes: 10_000, maxFetchBytes: 10_000, maxDownloadingBytes: 1_000 }

    const a = client.fetch(baseInput(limits))
    const b = client.fetch(baseInput(limits)).catch((caught: unknown) => caught)
    await settle()
    first.send(600)
    await settle()
    expect(client.downloadingBytes()).toBe(600)
    second.send(600)
    await settle()

    const refused = await b
    expect(refused).toBeInstanceOf(UpstreamException)
    expect((refused as Error).message).toContain('memory limit')
    // The refused download gave its bytes back; the first is unaffected.
    expect(client.downloadingBytes()).toBe(600)
    first.end()
    expect((await a).body.length).toBe(600)
    expect(client.downloadingBytes()).toBe(0)
  })

  it('gives the bytes back when a download fails', async (): Promise<void> => {
    const one = drip()
    const client = new UpstreamClient((async (): Promise<Response> => one.response) as typeof fetch)

    const pending = client.fetch(baseInput({ maxFetchBytes: 100, maxDownloadingBytes: 10_000 }))
    const failed = pending.catch((caught: unknown) => caught)
    await settle()
    one.send(80)
    await settle()
    expect(client.downloadingBytes()).toBe(80)
    one.send(80)

    expect(await failed).toBeInstanceOf(UpstreamException)
    expect(client.downloadingBytes()).toBe(0)
  })

  it('has no cap when none is given', async (): Promise<void> => {
    const client = clientReturning(Buffer.alloc(3000, 0x61))

    const res = await client.fetch(baseInput({ maxFetchBytes: 4096 }))

    expect(res.body.length).toBe(3000)
  })
})

it('observes redirects, body cancellation, network errors and deadline aborts once', async () => {
  const m = new MetricsService()
  let hop = 0
  const client = new UpstreamClient(async (_url, init) => {
    switch (++hop) {
      case 1:
        return new Response(null, { status: 302, headers: { location: '/other' } })
      case 2:
        return new Response(null, { status: 429 })
      case 3:
        return new Response('large')
      case 4:
        throw new Error('offline')
      default:
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new Error('timeout'))),
        )
    }
  }, m)
  await client.fetch(baseInput())
  await expect(client.fetch(baseInput({ maxFetchBytes: 2 }))).rejects.toThrow()
  await expect(client.fetch(baseInput())).rejects.toThrow()
  await expect(client.fetch(baseInput({ timeoutMs: 5 }))).rejects.toThrow()
  const text = await m.prometheus()
  for (const outcome of ['3xx', '429', 'cancelled', 'network_error', 'timeout'])
    expect(text).toContain(
      `ma_proxy_upstream_requests_total{provider="lastfm",outcome="${outcome}"} 1`,
    )
  expect(text).toContain('ma_proxy_upstream_request_duration_seconds_count{provider="lastfm"} 5')
})
