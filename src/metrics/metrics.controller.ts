import { Controller, Get } from '@nestjs/common'
import { MetricsService } from './metrics.service.js'
import { Public } from '../auth/public.decorator.js'

/** Exposes the in-memory proxy counters as a JSON snapshot at GET /metrics. */
// Public: nginx keeps this path off the public hostname.
@Public()
@Controller()
export class MetricsController {
  constructor(private readonly metricsService: MetricsService) {}

  /**
   * Serves the metrics snapshot.
   * @returns The current per-provider counters and aggregated totals.
   */
  @Get('metrics')
  snapshot(): Record<string, unknown> {
    return this.metricsService.snapshot()
  }
}
