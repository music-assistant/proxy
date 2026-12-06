import { Inject, Injectable, Logger } from '@nestjs/common'
import { scrubText } from '../credentials/redaction.js'
import { UpstreamException } from '../shared/exceptions/app.exceptions.js'
import { UpstreamResponse } from './proxy.models.js'
import {
  MAX_REDIRECTS,
  redirectRefusal,
  redirectTarget,
  withoutCredentials,
} from './redirect-policy.js'

/** Injectable fetch implementation. Defaults to global fetch; overridden in tests. */
export type FetchFn = typeof fetch
export const UPSTREAM_FETCH = Symbol('UPSTREAM_FETCH')

/**
 * Thin wrapper around an injected fetch with timeout, redirect and size guards.
 * Network failures and timeouts are surfaced as UpstreamException.
 */
@Injectable()
export class UpstreamClient {
  private readonly logger = new Logger(UpstreamClient.name)

  /** Body bytes held by fetches that have not returned yet, across all requests. */
  private downloading = 0

  constructor(@Inject(UPSTREAM_FETCH) private readonly fetchFn: FetchFn) {}

  /**
   * Performs the upstream request with an abort-based timeout, lower-casing
   * response headers and flagging bodies that exceed maxBytes as too large.
   * The body is read incrementally and the fetch is aborted outright once it
   * exceeds maxFetchBytes, or once every download in progress together would
   * exceed maxDownloadingBytes, so neither one huge response nor many large
   * ones at once can exhaust memory.
   *
   * Redirects are followed here rather than by fetch (see followRedirects).
   *
   * Only `safeUrl` (never the real, possibly secret-bearing `url`) appears in
   * logs and exceptions. It is required rather than defaulted to `url`: a
   * caller that forgets it must not silently start leaking the real URL into
   * every log line, exception and error report.
   * @param input - The URL, its loggable variant, method, headers and limits.
   * @returns The upstream status, lower-cased headers, body buffer and tooLarge flag.
   * @throws UpstreamException on network failure, timeout, a refused redirect
   * or an oversized body.
   */
  async fetch(input: {
    url: string
    safeUrl: string
    method: 'GET' | 'HEAD'
    headers: Record<string, string>
    /** Header names the proxy injected a credential under. */
    credentialHeaders?: readonly string[]
    timeoutMs: number
    maxBytes: number
    maxFetchBytes: number
    /** Cap on body bytes held by all fetches in progress. Unlimited when absent. */
    maxDownloadingBytes?: number
    /** How many redirects to follow; MAX_REDIRECTS when absent. */
    maxRedirects?: number
  }): Promise<UpstreamResponse> {
    const safeUrl = input.safeUrl
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), input.timeoutMs)
    const held = { bytes: 0 }

    try {
      const { res, crossOrigin } = await this.followRedirects(input, controller.signal)

      const headers: Record<string, string> = {}
      res.headers.forEach((value, name) => {
        headers[name.toLowerCase()] = value
      })

      const body = await this.readBody(res, input, held)
      const tooLarge = body.length > input.maxBytes

      return { status: res.status, headers, body, tooLarge, crossOrigin }
    } catch (error) {
      if (error instanceof UpstreamException) {
        throw error
      }
      // Scrubbed before it is logged, not only inside the exception: fetch
      // quotes a header value it refuses ("... is an invalid header value"),
      // and the headers here carry injected credentials.
      const message = scrubText(error instanceof Error ? error.message : String(error))
      this.logger.warn(`Upstream fetch failed for ${safeUrl}: ${message}`)
      throw new UpstreamException(safeUrl, undefined, `Upstream request failed: ${message}`)
    } finally {
      clearTimeout(timer)
      this.downloading -= held.bytes
    }
  }

  /**
   * Requests the URL and follows its redirects one hop at a time.
   *
   * fetch's own `redirect: 'follow'` re-sends every header but Authorization and
   * Cookie to whatever origin the redirect names, and goes wherever it is
   * pointed. Here each target is checked first (redirectRefusal), and once a
   * hop leaves the original origin the injected credentials stay behind for
   * the rest of the chain.
   * @param input - The URL, its loggable variant, method, headers and the
   * names of the injected credential headers.
   * @param input.url - The URL to request.
   * @param input.safeUrl - Its loggable variant.
   * @param input.method - The request method.
   * @param input.headers - The outbound headers.
   * @param input.credentialHeaders - Header names carrying an injected credential.
   * @param input.maxRedirects - How many redirects to follow; MAX_REDIRECTS when absent.
   * @param signal - Aborts the whole chain at the request's deadline.
   * @returns The final response, and whether it came from another origin.
   * @throws UpstreamException for a refused redirect or too many of them.
   */
  private async followRedirects(
    input: {
      url: string
      safeUrl: string
      method: 'GET' | 'HEAD'
      headers: Record<string, string>
      credentialHeaders?: readonly string[]
      maxRedirects?: number
    },
    signal: AbortSignal,
  ): Promise<{ res: Response; crossOrigin: boolean }> {
    const original = new URL(input.url)
    let url = input.url
    let headers = input.headers
    let crossOrigin = false

    for (let hops = 0; ; hops += 1) {
      const res = await this.fetchFn(url, {
        method: input.method,
        headers,
        signal,
        redirect: 'manual',
      })
      const target = redirectTarget(res.status, res.headers.get('location'), url)
      if (target === undefined) {
        return { res, crossOrigin }
      }
      // The redirect's own body is never used; release the connection.
      await res.body?.cancel()

      // Reasons are fixed text: the target itself may carry anything.
      const refusal =
        hops >= (input.maxRedirects ?? MAX_REDIRECTS)
          ? 'too many redirects'
          : redirectRefusal(original, target)
      if (refusal !== undefined) {
        this.logger.warn(`Upstream redirect refused for ${input.safeUrl}: ${refusal}`)
        throw new UpstreamException(
          input.safeUrl,
          undefined,
          `Upstream redirect refused: ${refusal}`,
        )
      }
      if (!crossOrigin && target.origin !== original.origin) {
        crossOrigin = true
        headers = withoutCredentials(headers, input.credentialHeaders ?? [])
      }
      url = target.href
    }
  }

  /**
   * Reads the response body incrementally, aborting once maxFetchBytes is
   * exceeded, or once the bytes held by every download in progress exceed
   * maxDownloadingBytes, rather than buffering an unbounded payload in memory.
   * @param res - The fetch response whose body to consume.
   * @param limits - The loggable URL and the two caps.
   * @param limits.safeUrl - The loggable URL used in the exception on overflow.
   * @param limits.maxFetchBytes - The hard cap on this response's bytes.
   * @param limits.maxDownloadingBytes - The cap on bytes held by all downloads.
   * @param held - Counts this request's share of `downloading`; the caller
   * gives it back when the fetch returns or fails.
   * @param held.bytes - The bytes counted so far.
   * @returns The full body as a Buffer.
   * @throws UpstreamException when either cap is exceeded.
   */
  private async readBody(
    res: Response,
    limits: { safeUrl: string; maxFetchBytes: number; maxDownloadingBytes?: number },
    held: { bytes: number },
  ): Promise<Buffer> {
    if (res.body === null) {
      return Buffer.alloc(0)
    }

    const { safeUrl, maxFetchBytes } = limits
    const maxDownloading = limits.maxDownloadingBytes ?? Number.POSITIVE_INFINITY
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
      held.bytes += value.length
      this.downloading += value.length
      if (this.downloading > maxDownloading) {
        await reader.cancel()
        this.logger.warn(
          `Upstream body for ${safeUrl} dropped: downloads in progress exceeded MAX_DOWNLOADING_BYTES (${maxDownloading})`,
        )
        throw new UpstreamException(
          safeUrl,
          undefined,
          'Downloads in progress exceeded the memory limit',
        )
      }
      chunks.push(value)
    }

    return Buffer.concat(chunks)
  }

  /**
   * Body bytes held by fetches in progress.
   * @returns The count; 0 when nothing is downloading.
   */
  downloadingBytes(): number {
    return this.downloading
  }
}
