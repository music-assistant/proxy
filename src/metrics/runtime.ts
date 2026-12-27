import { collectDefaultMetrics, type Metric, Registry } from '@prometheus-io/client'

// The client's GC observer and unref'ed event-loop timer have process lifetime
// and no disposer. Reuse only process collectors across app recreations.
let collectors: Metric<string>[] | undefined

/**
 * Registers process collectors without retaining any worker registry.
 * @param target Worker registry.
 */
export function registerRuntime(target: Registry): void {
  if (!collectors) {
    const runtime = new Registry()
    collectDefaultMetrics({ register: runtime })
    collectors = []
    for (const { name } of runtime.getMetricsAsArray()) {
      const metric = runtime.getSingleMetric(name)
      if (metric) collectors.push(metric)
    }
  }
  for (const metric of collectors) target.registerMetric(metric)
}
