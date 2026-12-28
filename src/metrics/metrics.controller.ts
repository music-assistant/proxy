import { Controller, Get, Header, Req, Res } from '@nestjs/common'
import type { Request, Response } from 'express'
import { MetricsService } from './metrics.service.js'
import { Public } from '../auth/public.decorator.js'

const PROMETHEUS = 'text/plain; version=0.0.4; charset=utf-8'

/** Exposes worker metrics as JSON or Prometheus text. */
// Public: nginx keeps this path off the public hostname.
@Public()
@Controller()
export class MetricsController {
  constructor(private readonly metricsService: MetricsService) {}

  /**
   * Keeps JSON as the default for clients sending no preference or only a wildcard.
   * @param request - Incoming scrape or diagnostic request.
   * @param response - Sets the negotiated exposition format.
   * @returns The worker's current metrics.
   */
  @Get('metrics')
  @Header('Vary', 'Accept')
  @Header('Cache-Control', 'no-store')
  snapshot(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Record<string, unknown> | Promise<string> {
    const format = request.accepts([
      'application/json',
      PROMETHEUS,
      PROMETHEUS + '; escaping=allow-utf-8',
    ])
    if (format && format !== 'application/json') {
      response.setHeader('Content-Type', format)
      return this.metricsService.prometheus()
    }
    return this.metricsService.snapshot()
  }
}
