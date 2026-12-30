import { Inject, Injectable } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { MIN_RESPONSE_SWEEP_LENGTH } from '../credentials/redaction.js'
import { type FetchFn, UPSTREAM_FETCH } from '../proxy/upstream-client.js'
import { upstreamUserAgent } from '../shared/user-agent.js'
import type { MinterDefinition } from './minter-definitions.js'

/** The most a token response may be; a real one is a few hundred bytes. */
export const TOKEN_RESPONSE_MAX_BYTES = 64 * 1024

/** Assumed lifetime when the response states none, or a nonsensical one. */
export const DEFAULT_TOKEN_LIFETIME_SEC = 300

const DEFAULT_TIMEOUT_MS = 10_000

/** A token as the endpoint issued it. */
export interface IssuedToken {
  accessToken: string
  expiresInSec: number
}

/**
 * A failed exchange. The message is fixed text and the status, nothing more:
 * a token endpoint's error body can echo the client id, and its success body is
 * the token itself, so neither is ever put in an error.
 */
export class TokenEndpointError extends Error {
  override readonly name: string = 'TokenEndpointError'

  /**
   * @param reason - Fixed text describing the failure.
   */
  constructor(reason: string) {
    super(reason)
  }
}

/**
 * RFC 6750 b64token: what a bearer token may contain. Narrower than visible
 * ASCII on purpose: a quote or backslash would be escaped when an upstream
 * echoes the token inside JSON, and the redactor, which matches the literal
 * bytes, would then miss the echo.
 */
const TOKEN_CHARS = /^[A-Za-z0-9\-._~+/]+=*$/

/**
 * The token length believed. Real app tokens are a few hundred characters. A
 * very short one would also be masked everywhere it occurs as ordinary text
 * (the redaction set matches values anywhere), and a very long one is not a
 * token. The lower bound is the response sweep's floor, by definition: a
 * shorter token would be sent to its upstream and then not swept from what that
 * upstream answers.
 */
export const MIN_TOKEN_LENGTH = MIN_RESPONSE_SWEEP_LENGTH
export const MAX_TOKEN_LENGTH = 4096

/**
 * POSTs an OAuth client-credentials grant (RFC 6749 §4.4) to a minter's token
 * endpoint.
 *
 * The only non-GET request this service sends. It goes through the injected
 * UPSTREAM_FETCH, like every upstream call, but not through UpstreamClient,
 * which stays GET/HEAD. Redirects are refused (a token endpoint that redirects
 * is misconfigured or hijacked, and following one would re-send the
 * credentials), the response is capped, and the body is parsed and dropped:
 * it is never logged, cached or put in an exception.
 */
@Injectable()
export class TokenEndpointClient {
  constructor(
    @Inject(UPSTREAM_FETCH) private readonly fetchFn: FetchFn,
    private readonly config: ConfigService,
  ) {}

  /**
   * Exchanges client credentials for an app token.
   * @param minter - The minter, which names the endpoint and where credentials go.
   * @param clientId - The client id.
   * @param clientSecret - The client secret.
   * @returns The token and its lifetime.
   * @throws TokenEndpointError on any failure, network errors included.
   */
  async exchange(
    minter: MinterDefinition,
    clientId: string,
    clientSecret: string,
  ): Promise<IssuedToken> {
    const form = new URLSearchParams({ grant_type: 'client_credentials' })
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': upstreamUserAgent(this.config.get<string>('PROXY_USER_AGENT')),
    }
    if (minter.credentialsIn === 'basic') {
      // RFC 6749 §2.3.1: each half form-urlencoded, then joined and base64'd.
      const pair = `${formEncode(clientId)}:${formEncode(clientSecret)}`
      headers.authorization = `Basic ${Buffer.from(pair, 'utf8').toString('base64')}`
    } else {
      form.set('client_id', clientId)
      form.set('client_secret', clientSecret)
    }

    let response: Response
    try {
      response = await this.fetchFn(minter.tokenUrl, {
        method: 'POST',
        headers,
        body: form.toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs()),
      })
    } catch {
      // The cause can carry the request (and its credentials) in some fetch
      // implementations, so it is dropped rather than chained.
      throw new TokenEndpointError('token endpoint unreachable')
    }

    if (!response.ok) {
      // The body of a refusal is never read: it can quote the client id.
      await response.body?.cancel().catch((): undefined => undefined)
      throw new TokenEndpointError(`token endpoint answered ${response.status}`)
    }
    return parseTokenResponse(await readCapped(response))
  }

  /**
   * The timeout for one exchange.
   * @returns Milliseconds.
   */
  private timeoutMs(): number {
    const configured = Number(this.config.get('UPSTREAM_TIMEOUT_MS'))
    return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_TIMEOUT_MS
  }
}

/**
 * Form-urlencodes one credential half (`application/x-www-form-urlencoded`).
 * @param value - The value.
 * @returns The encoding.
 */
function formEncode(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2)
}

/**
 * Reads a response body up to TOKEN_RESPONSE_MAX_BYTES.
 * @param response - The response.
 * @returns The body text.
 * @throws TokenEndpointError when the body is larger or cannot be read.
 */
async function readCapped(response: Response): Promise<string> {
  if (response.body === null) {
    return ''
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      total += value.byteLength
      if (total > TOKEN_RESPONSE_MAX_BYTES) {
        await reader.cancel().catch((): undefined => undefined)
        throw new TokenEndpointError('token response too large')
      }
      chunks.push(value)
    }
  } catch (error) {
    if (error instanceof TokenEndpointError) {
      throw error
    }
    throw new TokenEndpointError('token response unreadable')
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Parses a token response (RFC 6749 §5.1).
 * @param body - The response body.
 * @returns The token and its lifetime; a missing or non-positive `expires_in`
 * counts as DEFAULT_TOKEN_LIFETIME_SEC.
 * @throws TokenEndpointError when there is no usable bearer token.
 */
export function parseTokenResponse(body: string): IssuedToken {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new TokenEndpointError('token response is not JSON')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new TokenEndpointError('token response is not an object')
  }
  const fields = parsed as { access_token?: unknown; token_type?: unknown; expires_in?: unknown }
  if (
    typeof fields.access_token !== 'string' ||
    fields.access_token.length < MIN_TOKEN_LENGTH ||
    fields.access_token.length > MAX_TOKEN_LENGTH ||
    !TOKEN_CHARS.test(fields.access_token)
  ) {
    throw new TokenEndpointError('token response has no usable access_token')
  }
  if (
    fields.token_type !== undefined &&
    (typeof fields.token_type !== 'string' || fields.token_type.toLowerCase() !== 'bearer')
  ) {
    throw new TokenEndpointError('token response is not a bearer token')
  }
  const expiresIn = Number(fields.expires_in)
  return {
    accessToken: fields.access_token,
    expiresInSec:
      Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_TOKEN_LIFETIME_SEC,
  }
}
