import { Inject, Injectable, Logger } from '@nestjs/common'
import { UpstreamException } from '../shared/exceptions/app.exceptions.js'
import { UpstreamResponse } from './proxy.models.js'

/** Injectable fetch implementation. Defaults to global fetch; overridden in tests. */
export type FetchFn = typeof fetch
export const UPSTREAM_FETCH = Symbol('UPSTREAM_FETCH')

/**
 * Whether a fetch ended on another origin than the one requested, after
 * following redirects. An empty final URL (a constructed Response, as in
 * tests) means no redirect was followed.
 * @param requested - The URL asked for.
 * @param final - `Response.url`.
 * @returns True when the origins differ.
 */
export function endedElsewhere(requested: string, final: string): boolean {
  if (final === '') {
    return false
  }
  try {
    return new URL(final).origin !== new URL(requested).origin
  } catch {
    return true
  }
}

/**
 * Thin wrapper around an injected fetch with timeout and response size guards.
 * Network failures and timeouts are surfaced as UpstreamException.
 */
@Injectable()
export class UpstreamClient {
  private readonly logger = new Logger(UpstreamClient.name)

  constructor(@Inject(UPSTREAM_FETCH) private readonly fetchFn: FetchFn) {}

  /**
   * Performs the upstream request with an abort-based timeout, lower-casing
   * response headers and flagging bodies that exceed maxBytes as too large.
   * The body is read incrementally and the fetch is aborted outright once it
   * exceeds maxFetchBytes, so a huge upstream response cannot exhaust memory.
   * Only `safeUrl` (never the real, possibly secret-bearing `url`) appears in
   * logs and exceptions. It is required rather than defaulted to `url`: a
   * caller that forgets it must not silently start leaking the real URL into
   * every log line, exception and error report.
   * @param input - The URL, its loggable variant, method, headers and limits.
   * @returns The upstream status, lower-cased headers, body buffer and tooLarge flag.
   * @throws UpstreamException on network failure, timeout or an oversized body.
   */
  async fetch(input: {
    url: string
    safeUrl: string
    method: 'GET' | 'HEAD'
    headers: Record<string, string>
    timeoutMs: number
    maxBytes: number
    maxFetchBytes: number
  }): Promise<UpstreamResponse> {
    const safeUrl = input.safeUrl
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), input.timeoutMs)

    try {
      const res = await this.fetchFn(input.url, {
        method: input.method,
        headers: input.headers,
        signal: controller.signal,
        redirect: 'follow',
      })

      const headers: Record<string, string> = {}
      res.headers.forEach((value, name) => {
        headers[name.toLowerCase()] = value
      })

      const body = await this.readBody(res, input.maxFetchBytes, safeUrl)
      const tooLarge = body.length > input.maxBytes

      return {
        status: res.status,
        headers,
        body,
        tooLarge,
        crossOrigin: endedElsewhere(input.url, res.url),
      }
    } catch (error) {
      if (error instanceof UpstreamException) {
        throw error
      }
      const message = error instanceof Error ? error.message : String(error)
      this.logger.warn(`Upstream fetch failed for ${safeUrl}: ${message}`)
      throw new UpstreamException(safeUrl, undefined, `Upstream request failed: ${message}`)
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Reads the response body incrementally, aborting once maxFetchBytes is
   * exceeded rather than buffering an unbounded payload in memory.
   * @param res - The fetch response whose body to consume.
   * @param maxFetchBytes - The hard cap on downloaded bytes.
   * @param safeUrl - The loggable URL used in the exception on overflow.
   * @returns The full body as a Buffer.
   * @throws UpstreamException when the body exceeds maxFetchBytes.
   */
  private async readBody(res: Response, maxFetchBytes: number, safeUrl: string): Promise<Buffer> {
    if (res.body === null) {
      return Buffer.alloc(0)
    }

    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0

    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      total += value.length
      if (total > maxFetchBytes) {
        await reader.cancel()
        this.logger.warn(`Upstream body for ${safeUrl} exceeded MAX_FETCH_BYTES (${maxFetchBytes})`)
        throw new UpstreamException(
          safeUrl,
          undefined,
          `Upstream response exceeded the ${maxFetchBytes}-byte fetch limit`,
        )
      }
      chunks.push(value)
    }

    return Buffer.concat(chunks)
  }
}
