import type { MetricsService } from '../src/metrics/metrics.service.js'

/**
 * Reads one sample, treating a never-observed event as zero.
 * @param metrics Worker.
 * @param key Sample with exact labels.
 * @returns Counter or histogram value.
 */
export async function metricValue(metrics: MetricsService, key: string): Promise<number> {
  const line = (await metrics.prometheus())
    .split('\n')
    .find((sample) => sample.startsWith('ma_proxy_' + key + ' '))
  return line ? Number(line.split(' ')[1]) : 0
}
