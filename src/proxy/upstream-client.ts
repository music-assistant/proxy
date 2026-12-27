import { MetricsService } from '../metrics/metrics.service.js'
import { Inject, Injectable, Logger } from '@nestjs/common'
import { scrubText } from '../credentials/redaction.js'
import {
  BodyLimitException,
  DownloadCapacityException,
  RedirectRefusedException,
  UpstreamException,
} from '../shared/exceptions/app.exceptions.js'
import { errorClass } from '../shared/limiter-errors.js'
import { redactUrlForLog } from './log-url.js'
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

/** How often one provider's warning of one kind is logged: once a minute. */
const WARNING_INTERVAL_MS = 60_000

/**
 * Thin wrapper around an injected fetch with timeout, redirect and size guards.
 * Network failures and timeouts are surfaced as UpstreamException.
 */
@Injectable()
export class UpstreamClient {
  private readonly logger = new Logger(UpstreamClient.name)

  /** The clock the warning limit reads; replaceable in specs. */
  now: () => number = (): number => Date.now()

  /** Body bytes held by fetches that have not returned yet, across all requests. */
  private downloading = 0

  /** When each provider's warning of each kind was last logged (epoch ms). */
  private readonly warnedAt = new Map<string, number>()

  constructor(
    @Inject(UPSTREAM_FETCH) private readonly fetchFn: FetchFn,
    private readonly metrics?: MetricsService,
  ) {}

  /**
   * Performs the upstream request with an abort-based timeout, lower-casing
   * response headers and flagging bodies that exceed maxBytes as too large.
   * The body is read incrementally and the fetch is aborted outright once it
   * exceeds maxFetchBytes, or once every download in progress together would
   * exceed maxDownloadingBytes, so neither one huge response nor many large
   * ones at once can exhaust memory.
   *
   * Redirects are followed here rather than by fetch (see followRedirects).
   * With redirectIsAnswer, no redirect is followed: it is returned as a 200
   * with the redirect's own body when that says the body is the answer, and
   * refused otherwise.
   *
   * Only `safeUrl` (never the real, possibly secret-bearing `url`) appears in
   * exceptions, and in warnings only with its ids and query values removed. It
   * is required rather than defaulted to `url`: a caller that forgets it must
   * not silently start leaking the real URL into every log line, exception and
   * error report. Each kind of warning is logged at most once a minute per
   * provider.
   * @param input - The provider, the URL, its loggable variant, method, headers
   * and limits.
   * @returns The upstream status, lower-cased headers, body buffer and tooLarge flag.
   * @throws UpstreamException on network failure, timeout or an oversized
   * body; RedirectRefusedException for a refused redirect;
   * DownloadCapacityException when the downloads in progress are what dropped
   * the body.
   */
  async fetch(input: {
    /** The provider key, named in the warnings. */
    provider: string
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
    /** Whether a redirect already is the answer; no redirect is followed when given. */
    redirectIsAnswer?: (from: URL, target: URL, body: Buffer) => boolean
  }): Promise<UpstreamResponse> {
    const safeUrl = input.safeUrl
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), input.timeoutMs)
    const held = { bytes: 0 }
    let finish: ReturnType<MetricsService['beginAttempt']> | undefined
    const begin = (): void => {
      finish = this.metrics?.beginAttempt(input.provider)
    }
    const complete = (status: number): void => {
      finish?.(status)
      finish = undefined
    }

    try {
      const { res, crossOrigin, unfollowed } = await this.followRedirects(
        input,
        controller.signal,
        begin,
        complete,
      )

      const headers: Record<string, string> = {}
      res.headers.forEach((value, name) => {
        headers[name.toLowerCase()] = value
      })

      const body = await this.readBody(res, input, held)
      complete(res.status)
      if (unfollowed !== undefined) {
        if (input.redirectIsAnswer?.(new URL(input.url), unfollowed, body) !== true) {
          const refusal = 'it does not carry its answer'
          this.warnOncePerMinute(input.provider, 'redirect refused', safeUrl, refusal)
          throw new RedirectRefusedException(
            safeUrl,
            undefined,
            `Upstream redirect refused: ${refusal}`,
          )
        }
        delete headers.location
      }
      const tooLarge = body.length > input.maxBytes
      const status = unfollowed === undefined ? res.status : 200

      return { status, headers, body, tooLarge, crossOrigin }
    } catch (error) {
      finish?.(
        controller.signal.aborted
          ? 'timeout'
          : error instanceof UpstreamException || errorClass(error) === 'AbortError'
            ? 'cancelled'
            : 'network_error',
      )
      if (error instanceof UpstreamException) {
        throw error
      }
      // Scrubbed for the exception: fetch quotes a header value it refuses
      // ("... is an invalid header value"), and the headers here carry injected
      // credentials. The warning gets no message at all, since fetch may quote
      // the URL too, only fixed words for what failed.
      const message = scrubText(error instanceof Error ? error.message : String(error))
      this.warnOncePerMinute(input.provider, 'fetch failed', safeUrl, fetchFailure(error))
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
   * @param input - The provider, the URL, its loggable variant, method, headers
   * and the names of the injected credential headers.
   * @param input.provider - The provider key, named in the warning.
   * @param input.url - The URL to request.
   * @param input.safeUrl - Its loggable variant.
   * @param input.method - The request method.
   * @param input.headers - The outbound headers.
   * @param input.credentialHeaders - Header names carrying an injected credential.
   * @param input.maxRedirects - How many redirects to follow; MAX_REDIRECTS when absent.
   * @param input.redirectIsAnswer - When given, a redirect is returned, not
   * followed.
   * @param begin Start a network hop.
   * @param complete Finish a followed redirect.
   * @param signal - Aborts the whole chain at the request's deadline.
   * @returns The final response, whether it came from another origin, and the
   * target of a redirect that was returned instead of followed.
   * @throws RedirectRefusedException for a refused redirect or too many of them.
   */
  private async followRedirects(
    input: {
      provider: string
      url: string
      safeUrl: string
      method: 'GET' | 'HEAD'
      headers: Record<string, string>
      credentialHeaders?: readonly string[]
      maxRedirects?: number
      redirectIsAnswer?: (from: URL, target: URL, body: Buffer) => boolean
    },
    signal: AbortSignal,
    begin: () => void,
    complete: (status: number) => void,
  ): Promise<{ res: Response; crossOrigin: boolean; unfollowed?: URL }> {
    const original = new URL(input.url)
    let url = input.url
    let headers = input.headers
    let crossOrigin = false

    for (let hops = 0; ; hops += 1) {
      begin()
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
      if (input.redirectIsAnswer !== undefined) {
        return { res, crossOrigin, unfollowed: target }
      }
      // The redirect's own body is not used; release the connection.
      await res.body?.cancel()
      complete(res.status)

      // Reasons are fixed text: the target itself may carry anything.
      const refusal =
        hops >= (input.maxRedirects ?? MAX_REDIRECTS)
          ? 'too many redirects'
          : redirectRefusal(original, target)
      if (refusal !== undefined) {
        this.warnOncePerMinute(input.provider, 'redirect refused', input.safeUrl, refusal)
        throw new RedirectRefusedException(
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
   * @param limits - The provider, the loggable URL and the two caps.
   * @param limits.provider - The provider key, named in the warning.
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
    limits: {
      provider: string
      safeUrl: string
      maxFetchBytes: number
      maxDownloadingBytes?: number
    },
    held: { bytes: number },
  ): Promise<Buffer> {
    if (res.body === null) {
      return Buffer.alloc(0)
    }

    const { provider, safeUrl, maxFetchBytes } = limits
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
        this.warnOncePerMinute(
          provider,
          'body too large',
          safeUrl,
          `exceeded MAX_FETCH_BYTES (${maxFetchBytes})`,
        )
        throw new BodyLimitException(
          safeUrl,
          undefined,
          `Upstream response exceeded the ${maxFetchBytes}-byte fetch limit`,
        )
      }
      held.bytes += value.length
      this.downloading += value.length
      if (this.downloading > maxDownloading) {
        await reader.cancel()
        this.warnOncePerMinute(
          provider,
          'body dropped',
          safeUrl,
          `downloads in progress exceeded MAX_DOWNLOADING_BYTES (${maxDownloading})`,
        )
        throw new DownloadCapacityException(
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

  /**
   * Logs a warning about an upstream request at most once a minute per provider
   * and kind, with the URL's ids and query values removed.
   * @param provider - The provider key.
   * @param kind - What went wrong, in fixed words.
   * @param safeUrl - The URL the request went to.
   * @param detail - The cause, free of secrets.
   * @returns Nothing.
   */
  private warnOncePerMinute(provider: string, kind: string, safeUrl: string, detail: string): void {
    const key = `${provider} ${kind}`
    const now = this.now()
    const warnedAt = this.warnedAt.get(key)
    if (warnedAt !== undefined && now - warnedAt < WARNING_INTERVAL_MS) {
      return
    }
    this.warnedAt.set(key, now)
    this.logger.warn(
      `Upstream ${kind} for ${provider} ${redactUrlForLog(safeUrl)}: ${detail} ` +
        '(logged at most once a minute per provider)',
    )
  }
}

/**
 * Names a failed fetch in fixed words: `timeout` when the deadline aborted it,
 * else its error class with the system error code of its cause, such as
 * `TypeError (ECONNREFUSED)`.
 * @param error - What the fetch threw.
 * @returns The failure, never the error's message.
 */
function fetchFailure(error: unknown): string {
  const kind = errorClass(error)
  if (kind === 'AbortError') {
    return 'timeout'
  }
  const code = (error as { cause?: { code?: unknown } } | null | undefined)?.cause?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)
    ? `${kind} (${code})`
    : kind
}
