import {
  BadRequestException,
  Controller,
  Get,
  Head,
  Logger,
  Param,
  Req,
  Res,
  UnauthorizedException,
  UseFilters,
} from '@nestjs/common'
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger'
import type { Request, Response } from 'express'
import { BudgetExhaustedFilter } from '../budget/budget-exhausted.exception.js'
import { PROXY_TOKEN_SCHEME } from '../swagger.constants.js'
import { ProxyService } from './proxy.service.js'

/** The scheme and authority of an absolute-form request target, if present. */
const ABSOLUTE_FORM_PREFIX = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i

/**
 * Catch-all reverse-proxy controller mounted under /v1/:provider/*.
 * The upstream path and query are derived from the raw request URL rather than
 * the parsed wildcard: the PATH has to arrive at `canonicalizePath` exactly as
 * the client spelled it, because deciding what `%2f` or `..` means is that
 * function's job and no parser upstream of it may pre-empt it. The query is a
 * different matter - it is deliberately re-serialized into one canonical
 * spelling downstream so the fetched URL and the key it is stored under cannot
 * disagree; see `stripCredentialParams`.
 */
@ApiTags('Proxy')
@ApiBearerAuth(PROXY_TOKEN_SCHEME)
@ApiParam({ name: 'provider', description: 'Provider key, e.g. spotify, lastfm, theaudiodb' })
@ApiParam({
  name: 'path',
  description: "The provider's own path, without any credential; the query is passed through",
})
@ApiResponse({
  status: 200,
  description: "The provider's answer; Cache-Control, Age and X-Cache are the proxy's own",
  headers: {
    'X-Cache': { description: 'HIT, MISS, STALE or BYPASS', schema: { type: 'string' } },
    'Cache-Control': {
      description: 'private, max-age=<seconds> on a stored answer; no-store otherwise',
      schema: { type: 'string' },
    },
    Age: {
      description: 'Seconds since the entry was stored (HIT, STALE)',
      schema: { type: 'integer' },
    },
  },
})
@ApiResponse({ status: 400, description: 'A provider credential or a non-proxy bearer was sent' })
@ApiResponse({ status: 401, description: 'Missing, expired or invalid proxy token' })
@ApiResponse({
  status: 404,
  description:
    'Unknown or unconfigured provider, or a path outside its allowlist (one shared body)',
})
@ApiResponse({ status: 429, description: 'Request budget exhausted, with Retry-After' })
@ApiResponse({ status: 502, description: 'Upstream failure or the proxy credential failed' })
@ApiResponse({
  status: 503,
  description: 'Not served: every fetch this request waited on was refused. Retry-After: 1',
})
@Controller('v1')
@UseFilters(BudgetExhaustedFilter)
export class ProxyController {
  private readonly logger = new Logger(ProxyController.name)

  constructor(private readonly proxyService: ProxyService) {}

  /**
   * Handles GET requests for any provider path and streams back the proxied response.
   * @param provider - The provider key from the route.
   * @param req - The incoming Express request.
   * @param res - The Express response to write to.
   */
  @Get(':provider/*path')
  @ApiOperation({ summary: 'Proxy a GET to a provider through the shared cache' })
  async proxyGet(
    @Param('provider') provider: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.proxy(provider, req, res)
  }

  /**
   * Handles HEAD requests for any provider path, returning headers without a body.
   * @param provider - The provider key from the route.
   * @param req - The incoming Express request.
   * @param res - The Express response to write to.
   */
  @Head(':provider/*path')
  @ApiOperation({ summary: 'Proxy a HEAD; answered from the cache when an entry exists' })
  async proxyHead(
    @Param('provider') provider: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.proxy(provider, req, res)
  }

  /**
   * Shared request handler: delegates to ProxyService and writes the status,
   * headers and cache metadata (X-Cache, Age) onto the Express response. A HEAD
   * served from the cache ends without a body but carries the same length and
   * validators as the equivalent GET; a HEAD miss describes nothing it did not
   * receive.
   * @param provider - The provider key from the route.
   * @param req - The incoming Express request.
   * @param res - The Express response to write to.
   * @throws BadRequestException if the upstream path cannot be recovered from
   * the raw request URL.
   */
  private async proxy(provider: string, req: Request, res: Response): Promise<void> {
    // Set first, so an error answered by an exception filter is not cacheable
    // either; a successful answer replaces it below.
    res.setHeader('Cache-Control', 'no-store')
    // Set by the global ProxyTokenGuard on every route that is not @Public().
    // Absent only if this route were made public by mistake: refuse rather
    // than proxy a miss that nobody can be charged for.
    const client = req.proxyClient
    if (client === undefined) {
      throw new UnauthorizedException()
    }
    const { path, query } = this.splitRemainder(req.originalUrl, provider)

    const result = await this.proxyService.handle({
      provider,
      path,
      query,
      method: req.method as 'GET' | 'HEAD',
      headers: req.headers,
      client,
    })

    res.status(result.status)
    for (const [name, value] of Object.entries(result.headers)) {
      res.setHeader(name, value)
    }
    res.setHeader('X-Cache', result.cache)
    // The proxy's own caching headers, never the upstream's (they are not
    // stored): a stored entry advertises its freshness lifetime, `private`
    // because each answer goes to one registered client; anything not stored
    // is `no-store`. `Age` on a HIT and on a STALE answer, where it exceeds
    // `max-age` as RFC 9111 requires; on a MISS only when an older cached answer
    // vouches for it (a playlist page behind a cached snapshot), whose age the
    // client must count against `max-age`. A plain MISS is new and has none.
    res.setHeader(
      'Cache-Control',
      result.maxAgeSec === undefined ? 'no-store' : `private, max-age=${result.maxAgeSec}`,
    )
    if (result.maxAgeSec !== undefined) {
      // The cache key includes the bounded Accept and Accept-Language, so a
      // client cache reusing this answer must key on them too.
      res.setHeader('Vary', 'Accept, Accept-Language')
    }
    if (result.cache === 'HIT' || result.cache === 'STALE' || result.ageSec > 0) {
      res.setHeader('Age', String(result.ageSec))
    }

    if (req.method === 'HEAD') {
      // A HEAD is answered from the cache when there is an entry and from a
      // real upstream HEAD when there is not, and an upstream HEAD returns no
      // body by design - the miss is deliberately not upgraded to a GET. So
      // only a stored entry (HIT or STALE) has the bytes of the representation
      // behind it, and only it may describe them: on a miss, `Content-Length: 0`
      // and a generated ETag are both claims about a resource this response
      // never saw.
      if (result.cache === 'HIT' || result.cache === 'STALE') {
        res.setHeader('Content-Length', result.body.length)
        this.setGeneratedEtag(req, res, result.body)
      }
      res.end()
      return
    }

    res.setHeader('Content-Length', result.body.length)
    res.send(result.body)
  }

  /**
   * Applies the ETag that Express would have generated for the equivalent GET.
   *
   * The HEAD path ends via `res.end()`, which skips the ETag generation
   * `res.send()` performs, so a conditional-request client saw a validator on
   * the GET and none on the HEAD for the same resource. Generating it from the
   * same body through the app's own `etag fn` keeps the two byte-identical.
   *
   * Express only generates an ETag when the response does not already carry
   * one, so an upstream ETag replayed from the cache entry still wins; this
   * mirrors that. Last-Modified needs no such treatment - it comes from the
   * stored headers and is already set on both paths.
   *
   * Call this only where the body IS the representation. Running it on a HEAD
   * miss, whose body is zero bytes by design, handed the client
   * `W/"0-47DEQpj..."` - a perfectly well-formed validator for a resource that
   * is neither empty nor that ETag, which a conditional GET would then act on.
   * @param req - The incoming request, used to reach the app's etag function.
   * @param res - The response to set the header on.
   * @param body - The body the equivalent GET would have sent.
   */
  private setGeneratedEtag(req: Request, res: Response, body: Buffer): void {
    if (res.getHeader('ETag') !== undefined) {
      return
    }

    const etagFn: unknown = req.app.get('etag fn')
    if (typeof etagFn !== 'function') {
      return
    }

    const generated = (etagFn as (chunk: Buffer, encoding?: string) => string | undefined)(body)
    if (generated !== undefined) {
      res.setHeader('ETag', generated)
    }
  }

  /**
   * Splits the raw request URL after the `/v1/:provider/` marker into the
   * upstream path and query string, preserving the original encoding.
   *
   * A miss is a hard error rather than an empty remainder: `provider` arrives
   * URL-decoded while `originalUrl` does not, so a percent-encoded provider
   * segment (`/v1/lrc%6cib/...`) makes the marker unfindable. Failing open
   * there dropped both the path AND the query and fetched the provider's bare
   * base URL, which is exactly the request nobody asked for.
   *
   * The marker must OPEN the path, exactly as written. It used to be searched
   * for anywhere in the URL, query string included, so with a route matched on
   * a differently spelled prefix the remainder came from wherever the client
   * planted a second copy: `/V1/archive/x?/v1/archive/download/...` fetched a
   * path that appeared only in the query, while every path-keyed rule at the
   * edge and the log's path both saw `/V1/archive/x`. An absolute-form request
   * target (`http://host/v1/...`) is still accepted: its scheme and authority
   * are set aside before the check.
   * @param originalUrl - The raw request URL (req.originalUrl).
   * @param provider - The provider key used to locate the split marker.
   * @returns The upstream `path` and `query` (query empty if absent).
   * @throws BadRequestException when the raw URL does not begin with the marker.
   */
  private splitRemainder(originalUrl: string, provider: string): { path: string; query: string } {
    const marker = `/v1/${provider}/`
    const target = originalUrl.replace(ABSOLUTE_FORM_PREFIX, '')
    if (!target.startsWith(marker)) {
      // The raw URL is client-controlled, so it is deliberately not logged.
      this.logger.warn('The raw request URL does not begin with the /v1/:provider/ marker')
      throw new BadRequestException('Malformed request URL')
    }
    const remainder = target.slice(marker.length)

    const queryIndex = remainder.indexOf('?')
    if (queryIndex === -1) {
      return { path: remainder, query: '' }
    }

    return {
      path: remainder.slice(0, queryIndex),
      query: remainder.slice(queryIndex + 1),
    }
  }
}
