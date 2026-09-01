import { Controller, Get, Head, Logger, Param, Req, Res } from '@nestjs/common'
import type { Request, Response } from 'express'
import { ProxyService } from './proxy.service.js'

/**
 * Catch-all reverse-proxy controller mounted under /v1/:provider/*.
 * The upstream path and query are derived from the raw request URL rather
 * than the parsed wildcard to preserve exact encoding.
 */
@Controller('v1')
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
  async proxyHead(
    @Param('provider') provider: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.proxy(provider, req, res)
  }

  /**
   * Shared request handler: delegates to ProxyService and writes the status,
   * headers and cache metadata (X-Cache, Age) onto the Express response.
   * @param provider - The provider key from the route.
   * @param req - The incoming Express request.
   * @param res - The Express response to write to.
   */
  private async proxy(provider: string, req: Request, res: Response): Promise<void> {
    const { path, query } = this.splitRemainder(req.originalUrl, provider)

    const result = await this.proxyService.handle({
      provider,
      path,
      query,
      method: req.method as 'GET' | 'HEAD',
      headers: req.headers,
    })

    res.status(result.status)
    for (const [name, value] of Object.entries(result.headers)) {
      res.setHeader(name, value)
    }
    res.setHeader('Content-Length', result.body.length)
    res.setHeader('X-Cache', result.cache)
    if (result.cache === 'HIT') {
      res.setHeader('Age', String(result.ageSec))
    }

    if (req.method === 'HEAD') {
      res.end()
      return
    }

    res.send(result.body)
  }

  /**
   * Splits the raw request URL after the `/v1/:provider/` marker into the
   * upstream path and query string, preserving the original encoding.
   * @param originalUrl - The raw request URL (req.originalUrl).
   * @param provider - The provider key used to locate the split marker.
   * @returns The upstream `path` and `query` (each empty if absent).
   */
  private splitRemainder(originalUrl: string, provider: string): { path: string; query: string } {
    const marker = `/v1/${provider}/`
    const markerIndex = originalUrl.indexOf(marker)
    const remainder = markerIndex === -1 ? '' : originalUrl.slice(markerIndex + marker.length)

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
