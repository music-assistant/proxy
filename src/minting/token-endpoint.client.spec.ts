import { ConfigService } from '@nestjs/config'
import type { FetchFn } from '../proxy/upstream-client.js'
import { MINTERS } from './minter-definitions.js'
import {
  DEFAULT_TOKEN_LIFETIME_SEC,
  parseTokenResponse,
  TOKEN_RESPONSE_MAX_BYTES,
  TokenEndpointClient,
  TokenEndpointError,
} from './token-endpoint.client.js'

interface Captured {
  url: string
  init: RequestInit
}

const config = (values: Record<string, string> = {}): ConfigService =>
  ({ get: (name: string): string | undefined => values[name] }) as unknown as ConfigService

/**
 * A fetch that records its call and answers with the given response.
 * @param respond - Builds the response.
 * @returns The fetch and what it captured.
 */
function capturing(respond: () => Response | Promise<Response>): {
  fetch: FetchFn
  calls: Captured[]
} {
  const calls: Captured[] = []
  const fetch: FetchFn = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} })
    return respond()
  }
  return { fetch, calls }
}

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })

const TOKEN = { access_token: 'issued-token-value', token_type: 'Bearer', expires_in: 3600 }

describe('TokenEndpointClient', (): void => {
  it('sends Spotify credentials as HTTP Basic, form-encoded first', async (): Promise<void> => {
    const { fetch, calls } = capturing(() => json(TOKEN))
    const client = new TokenEndpointClient(fetch, config({ PROXY_USER_AGENT: 'ua-test' }))

    await expect(client.exchange(MINTERS.spotify, 'id:1', 'se cret')).resolves.toEqual({
      accessToken: 'issued-token-value',
      expiresInSec: 3600,
    })

    expect(calls).toHaveLength(1)
    const { url, init } = calls[0]
    expect(url).toBe('https://accounts.spotify.com/api/token')
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    const headers = init.headers as Record<string, string>
    expect(Buffer.from(headers.authorization.replace(/^Basic /, ''), 'base64').toString()).toBe(
      'id%3A1:se+cret',
    )
    expect(headers['content-type']).toBe('application/x-www-form-urlencoded')
    expect(headers.accept).toBe('application/json')
    expect(headers['user-agent']).toBe('ua-test')
    expect(init.body).toBe('grant_type=client_credentials')
  })

  it.each([
    ['percent, plus and ampersand', 'a%b+c&d', 'a%25b%2Bc%26d'],
    ['non-ASCII', 'clé-ü', 'cl%C3%A9-%C3%BC'],
    ['a colon in the secret', 's:e', 's%3Ae'],
  ])('form-encodes %s before Basic encoding', async (_label, secret, encoded): Promise<void> => {
    const { fetch, calls } = capturing(() => json(TOKEN))
    const client = new TokenEndpointClient(fetch, config())

    await client.exchange(MINTERS.spotify, 'client', secret)

    const authorization = (calls[0].init.headers as Record<string, string>).authorization
    expect(Buffer.from(authorization.replace(/^Basic /, ''), 'base64').toString()).toBe(
      `client:${encoded}`,
    )
  })

  it('does not read the body of a refusal', async (): Promise<void> => {
    let read = false
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller): void {
          read = true
          controller.enqueue(new TextEncoder().encode('{"error":"invalid_client"}'))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    const { fetch } = capturing(() => new Response(body, { status: 400 }))
    const client = new TokenEndpointClient(fetch, config())

    await expect(client.exchange(MINTERS.spotify, 'a', 'b')).rejects.toThrow('answered 400')
    expect(read).toBe(false)
  })

  it('sends Tidal credentials in the form body, with no Authorization header', async (): Promise<void> => {
    const { fetch, calls } = capturing(() => json(TOKEN))
    const client = new TokenEndpointClient(fetch, config())

    await client.exchange(MINTERS.tidal, 'tidal-id', 'tidal-secret')

    const { url, init } = calls[0]
    expect(url).toBe('https://auth.tidal.com/v1/oauth2/token')
    expect((init.headers as Record<string, string>).authorization).toBeUndefined()
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      grant_type: 'client_credentials',
      client_id: 'tidal-id',
      client_secret: 'tidal-secret',
    })
  })

  it('reports a refusal by status only, never quoting the body', async (): Promise<void> => {
    const { fetch } = capturing(() =>
      json({ error: 'invalid_client', error_description: 'client tidal-id unknown' }, 401),
    )
    const client = new TokenEndpointClient(fetch, config())

    const error: unknown = await client
      .exchange(MINTERS.tidal, 'tidal-id', 'tidal-secret')
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(TokenEndpointError)
    expect((error as Error).message).toBe('token endpoint answered 401')
    expect((error as Error).message).not.toContain('tidal-id')
    expect((error as { cause?: unknown }).cause).toBeUndefined()
  })

  it('drops the cause of a network failure, which can carry the request', async (): Promise<void> => {
    const fetch: FetchFn = async () => {
      throw new Error('connect ECONNREFUSED with body client_secret=tidal-secret')
    }
    const client = new TokenEndpointClient(fetch, config())

    const error = (await client
      .exchange(MINTERS.tidal, 'tidal-id', 'tidal-secret')
      .catch((caught: unknown) => caught)) as Error

    expect(error).toBeInstanceOf(TokenEndpointError)
    expect(error.message).toBe('token endpoint unreachable')
    expect((error as { cause?: unknown }).cause).toBeUndefined()
  })

  it('refuses a response larger than the cap', async (): Promise<void> => {
    const { fetch } = capturing(
      () => new Response('x'.repeat(TOKEN_RESPONSE_MAX_BYTES + 1), { status: 200 }),
    )
    const client = new TokenEndpointClient(fetch, config())

    await expect(client.exchange(MINTERS.spotify, 'a', 'b')).rejects.toThrow(
      'token response too large',
    )
  })
})

describe('parseTokenResponse', (): void => {
  it.each([
    ['missing', { access_token: 'tok-0123456789abcdef' }],
    ['zero', { access_token: 'tok-0123456789abcdef', expires_in: 0 }],
    ['negative', { access_token: 'tok-0123456789abcdef', expires_in: -5 }],
    ['not a number', { access_token: 'tok-0123456789abcdef', expires_in: 'soon' }],
  ])('treats an expires_in that is %s as the default lifetime', (_label, body): void => {
    expect(parseTokenResponse(JSON.stringify(body)).expiresInSec).toBe(DEFAULT_TOKEN_LIFETIME_SEC)
  })

  it('accepts a numeric string expires_in and any casing of bearer', (): void => {
    expect(
      parseTokenResponse(
        JSON.stringify({
          access_token: 'tok-0123456789abcdef',
          token_type: 'bearer',
          expires_in: '120',
        }),
      ),
    ).toEqual({ accessToken: 'tok-0123456789abcdef', expiresInSec: 120 })
  })

  it.each([
    ['not JSON', 'not json'],
    ['not an object', '"tok"'],
    ['without access_token', '{}'],
    ['with an empty access_token', '{"access_token":""}'],
    ['with a token that would break a header', '{"access_token":"a b\\r\\nX: y"}'],
    ['with another token type', '{"access_token":"tok-0123456789abcdef","token_type":"mac"}'],
    ['with a token too short to mask safely', '{"access_token":"http"}'],
    [
      'with a quote, which JSON would escape',
      JSON.stringify({ access_token: 'abcdefghijklmnop"q' }),
    ],
    [
      'with a backslash, which JSON would escape',
      JSON.stringify({ access_token: 'abcdefghijklmnop\\q' }),
    ],
    ['with an absurdly long token', JSON.stringify({ access_token: 'x'.repeat(4097) })],
  ])('refuses a response %s', (_label, body): void => {
    expect((): unknown => parseTokenResponse(body)).toThrow(TokenEndpointError)
  })
})
