import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'

const mode = process.argv[2]
const local = JSON.parse(readFileSync(new URL('./grafana/dashboards/proxy.json', import.meta.url)))
assert.equal(local.uid, 'ma-proxy')
assert.deepEqual(
  local.panels.filter((p) => p.type === 'row').map((p) => p.title),
  ['Service', 'Providers', 'Cache', 'Aggregation', 'Infrastructure'],
)
if (mode === 'static') process.exit(0)
assert.ok(['idle', 'outage', 'traffic'].includes(mode))
async function api(path) {
  const response = await fetch('http://127.0.0.1:13000/api/' + path, {
    signal: AbortSignal.timeout(5000),
  })
  assert.ok(response.ok, path + ' returned ' + response.status)
  return response.json()
}
async function query(expr) {
  const result = await api(
    'datasources/proxy/uid/ma-proxy-prom/api/v1/query?query=' + encodeURIComponent(expr),
  )
  assert.equal(result.status, 'success', expr)
  return result.data.result
}
async function checkRecovery() {
  // Worker A starts idle, then returns only 5xx until recovery. Compare
  // consecutive raw scrapes so the five-minute rate window cannot mask it.
  const series = await query(
    'ma_proxy_http_requests_total{job="ma-proxy",instance="worker-a:3000",route="aggregate",status_class=~"2xx|5xx"}[30s]',
  )
  const counts = (status) => {
    const samples = series.find((r) => r.metric.status_class === status)?.values
    assert.ok(samples?.length >= 2, 'waiting for two worker A scrapes')
    return samples.slice(-2).map(([, value]) => Number(value))
  }
  const [previousOk, ok] = counts('2xx')
  const [previousErrors, errors] = counts('5xx')
  assert.ok(ok > previousOk, 'worker A has not resumed successful requests')
  assert.ok(errors > 0 && errors === previousErrors, 'worker A errors have not stabilized')
}
async function check() {
  const { dashboard } = await api('dashboards/uid/ma-proxy')
  assert.equal(dashboard.uid, local.uid)
  assert.equal((await api('datasources/uid/ma-proxy-prom')).type, 'prometheus')
  assert.equal((await query('up{job="ma-proxy"} == 1')).length, 2)
  const alert = await query('ALERTS{alertname="ProxyAppleExpiry",alertstate="firing"}')
  assert.equal(alert.length, mode === 'outage' ? 1 : 0, 'Apple expiry alert')
  if (mode === 'traffic') await checkRecovery()
  let count = 0
  for (const panel of dashboard.panels) {
    for (const target of panel.targets ?? []) {
      assert.equal(target.datasource.uid, 'ma-proxy-prom')
      const expr = target.expr.replace(/\$(worker|kind|provider)/g, '.*')
      const results = await query(expr)
      if (mode === 'outage')
        assert.ok(
          results.some((r) => Number.isFinite(Number(r.value[1]))),
          expr,
        )
      if (mode === 'idle' && ['Completion share', 'Cache answer shares'].includes(panel.title))
        assert.equal(results.length, 0)
      if (mode === 'idle' && panel.title === 'Request throughput')
        assert.ok(results.length && results.every((r) => Number(r.value[1]) === 0))
      if (mode === 'outage' && panel.title === 'Throttled attempts')
        assert.ok(results.some((r) => Number(r.value[1]) > 0))
      count++
    }
  }
  assert.equal(count, local.panels.flatMap((p) => p.targets ?? []).length)
  console.log(mode, count, 'queries checked, Apple expiry alerts', alert.length)
}
for (let tries = 0; ; tries++) {
  try {
    await check()
    break
  } catch (error) {
    if (tries === 45) throw error
    await wait(2000)
  }
}
