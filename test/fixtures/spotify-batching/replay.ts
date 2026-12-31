import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import type { TestApp } from '../../app-factory.js'
import { MetricsService } from '../../../src/metrics/metrics.service.js'
import { CacheWriter } from '../../../src/redis/cache-writer.js'
import { RedisCacheService, type WriteOutcome } from '../../../src/redis/redis-cache.service.js'
import type { ProxyResult } from '../../../src/proxy/proxy.models.js'

/** Controlled, synthetic load. Delays stand in for the cache round trip only. */
export async function replay(
  worker: TestApp,
  request: (index: number, client: string) => Promise<ProxyResult>,
  points: (client: string) => Promise<number>,
  failing: boolean,
): Promise<Record<string, number>> {
  const cache = worker.app.get(RedisCacheService)
  const metrics = worker.app.get(MetricsService)
  const queued = metrics.writerPending.bind(metrics)
  let peakJobs = 0,
    peakBytes = 0,
    pipelines = 0
  metrics.writerPending = (jobs, bytes): void => {
    peakJobs = Math.max(peakJobs, jobs)
    peakBytes = Math.max(peakBytes, bytes)
    queued(jobs, bytes)
  }
  const set = cache.set.bind(cache)
  cache.set = async (...args): Promise<boolean> => {
    pipelines++
    await delay(15)
    return failing ? false : set(...args)
  }
  const many = cache.setMany.bind(cache)
  cache.setMany = async (writes): Promise<WriteOutcome[]> => {
    pipelines++
    await delay(15)
    return failing ? writes.map(() => 'failed' as const) : many(writes)
  }
  const lag = monitorEventLoopDelay({ resolution: 1 })
  const latency: number[] = []
  let charged = 0
  let rss = process.memoryUsage.rss()
  lag.enable()
  try {
    for (let burst = 0; burst < 10; burst++) {
      const client = 'burst' + burst
      await Promise.all(
        Array.from({ length: 20 }, async (_, i) => {
          const begin = performance.now()
          const response = await request(burst * 10 + (i % 10), client)
          latency.push(performance.now() - begin)
          expect(response.status).toBe(200)
        }),
      )
      charged += await points(client)
      rss = Math.max(process.memoryUsage.rss(), rss)
    }
  } finally {
    await worker.app.get(CacheWriter).sealAndDrain()
    lag.disable()
  }
  latency.sort((x, y) => x - y)
  const percentile = (n: number): number =>
    Number(latency[Math.ceil((latency.length * n) / 100) - 1].toFixed(2))
  return {
    p50: percentile(50),
    p95: percentile(95),
    p99: percentile(99),
    charged,
    pipelines,
    peakJobs,
    peakBytes,
    rss,
    lagP99ms: lag.percentile(99) / 1e6,
  }
}
