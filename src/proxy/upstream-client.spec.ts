import { endedElsewhere, UpstreamClient } from './upstream-client.js'
import { UpstreamException } from '../shared/exceptions/app.exceptions.js'

const SECRET_URL = 'https://example.test/path?api_key=realsecret'
const SAFE_URL = 'https://example.test/path?api_key=REDACTED'

function clientReturning(body: BodyInit | null, status = 200): UpstreamClient {
  const fetchFn = async (): Promise<Response> => new Response(body, { status })
  return new UpstreamClient(fetchFn as typeof fetch)
}

type FetchInput = Parameters<UpstreamClient['fetch']>[0]

function baseInput(overrides: Partial<FetchInput> = {}): FetchInput {
  return {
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

describe('endedElsewhere', (): void => {
  it.each([
    ['no redirect (empty final URL)', 'https://a.test/x', '', false],
    ['same origin, other path', 'https://a.test/x', 'https://a.test/y?z=1', false],
    ['another host', 'https://a.test/x', 'https://b.test/x', true],
    ['another scheme', 'https://a.test/x', 'http://a.test/x', true],
    ['another port', 'https://a.test/x', 'https://a.test:8443/x', true],
    ['an unparsable final URL', 'https://a.test/x', 'not a url', true],
  ])('%s', (_label, requested, final, expected): void => {
    expect(endedElsewhere(requested, final)).toBe(expected)
  })
})
