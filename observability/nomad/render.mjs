// Offline only. The desired slots come from the Ansible-owned Nomad job,
// never from the list of currently healthy allocations.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
const heartbeat = 'prometheus_process_start_time_seconds'
const job = 'ma-proxy'
const validName = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/

export function render({ environment, hosts, folderUID, namespace, datasourceUid }) {
  for (const name of [environment, folderUID, namespace, datasourceUid])
    assert.ok(typeof name === 'string' && validName.test(name))
  const uid = job + '-' + environment
  const scope = `job="${job}",environment="${environment}"`
  const inputs = new Map()
  const missing = []
  for (const [host, slots] of Object.entries(hosts)) {
    assert.ok(validName.test(host) && Object.keys(slots).length)
    const ports = new Set()
    const entries = []
    for (const [slot, port] of Object.entries(slots)) {
      assert.ok(
        validName.test(slot) &&
          Number.isInteger(port) &&
          port > 0 &&
          port <= 65535 &&
          !ports.has(port),
        'Expected a unique loopback port per slot on ' + host,
      )
      ports.add(port)
      const instance = host + ':' + slot
      entries.push({
        urls: [`http://127.0.0.1:${port}/metrics`],
        interval: '15s',
        timeout: '5s',
        metric_version: 2,
        headers: { Accept: 'text/plain; version=0.0.4' },
        tags: { job, environment, instance },
      })
      missing.push(
        `absent_over_time(${heartbeat}{${scope},host="${host}",instance="${instance}"}[60s])`,
      )
    }
    inputs.set(host, entries)
  }
  assert.ok(missing.length, 'Expected at least one Nomad slot')
  const absent = missing.join(' or ')
  const selected = scope + ',host=~"$host",instance=~"$worker"'
  function adapt(expr, selector) {
    return expr
      .replace(/\b(ma_proxy_|nodejs_|process_)/g, 'prometheus_$1')
      .replaceAll('job="ma-proxy",instance=~"$worker"', 'job="ma-proxy"')
      .replaceAll('job="ma-proxy"', selector)
      .replace(
        /prometheus_ma_proxy_(?:registration_queue_depth|credentials_apple_music_token_days_to_expiry)\{[^}]+\}/g,
        'last_over_time($&[60s])',
      )
  }
  const spec = JSON.parse(
    read('../grafana/dashboards/proxy.json').replaceAll(
      '"ma-proxy-prom"',
      JSON.stringify(datasourceUid),
    ),
  )
  delete spec.uid
  spec.title += ' · ' + environment
  const vars = spec.templating.list
  vars.unshift({ ...structuredClone(vars[0]), name: 'host', label: 'Host' })
  for (const v of vars) {
    const filter = v.name === 'host' ? scope : scope + ',host=~"$host"'
    v.definition = v.query =
      v.name === 'host' || v.name === 'worker'
        ? `label_values(${heartbeat}{${filter}}, ${v.name === 'host' ? 'host' : 'instance'})`
        : adapt(v.query, selected)
  }
  for (const panel of spec.panels)
    for (const target of panel.targets ?? []) {
      if (target.expr.startsWith('up{')) {
        panel.description =
          'One means a sample arrived within 60 seconds. Zero means the expected slot is missing.'
        target.expr = `max by (job,environment,host,instance) (present_over_time(${heartbeat}{${selected}}[60s])) or label_match(label_match((${absent}) * 0, "host", "$host"), "instance", "$worker")`
      } else target.expr = adapt(target.expr, selected)
    }
  const dashboard = {
    apiVersion: 'dashboard.grafana.app/v1',
    kind: 'Dashboard',
    metadata: {
      annotations: { 'grafana.app/folder': folderUID },
      labels: {},
      name: uid,
      namespace,
    },
    spec,
  }
  const rules = parse(read('../prometheus/rules.yml')).groups[0].rules.map((rule) => {
    const down = rule.alert === 'ProxyWorkerDown'
    // PromQL comparisons filter, returning original values (even negative days).
    // Convert matches to 1 for Grafana's threshold. Empty means healthy.
    const expr = down ? absent : `(${adapt(rule.expr, scope)}) * 0 + 1`
    const id = uid + '-' + rule.alert.slice('Proxy'.length).toLowerCase()
    assert.ok(id.length <= 40, 'Environment name makes the Grafana UID too long')
    const expression = (refId, model) => ({
      refId,
      queryType: '',
      relativeTimeRange: { from: 0, to: 0 },
      datasourceUid: '__expr__',
      model: { refId, datasource: { type: '__expr__', uid: '__expr__' }, ...model },
    })
    return {
      uid: id,
      title: spec.title + ' · ' + rule.alert,
      ruleGroup: uid,
      folderUID,
      isPaused: true,
      for: down ? '0s' : (rule.for ?? '0s'),
      noDataState: 'OK',
      execErrState: 'Error',
      condition: 'C',
      data: [
        {
          refId: 'A',
          queryType: '',
          relativeTimeRange: { from: 600, to: 0 },
          datasourceUid,
          model: {
            refId: 'A',
            expr,
            instant: true,
            range: false,
            intervalMs: 15000,
            maxDataPoints: 43200,
          },
        },
        expression('B', { type: 'reduce', reducer: 'last', expression: 'A' }),
        expression('C', {
          type: 'threshold',
          expression: 'B',
          conditions: [{ evaluator: { type: 'gt', params: [0] } }],
        }),
      ],
      labels: { ...rule.labels, environment, component: job, dashboard: uid },
      annotations: {
        ...rule.annotations,
        dashboard_url: 'https://openhomefoundation.grafana.net/d/' + uid,
      },
    }
  })
  return { inputs, dashboard, rules }
}

if (import.meta.main) {
  const [config, out] = process.argv.slice(2)
  const { inputs, dashboard, rules } = render(JSON.parse(readFileSync(config, 'utf8')))
  function write(dir, name, value) {
    mkdirSync(join(out, dir), { recursive: true })
    writeFileSync(join(out, dir, name + '.json'), JSON.stringify(value, null, 2) + '\n', {
      flag: 'wx',
    })
  }
  mkdirSync(out)
  for (const [host, entries] of inputs)
    write('host_vars', host, { ma_proxy_prometheus_inputs: entries })
  write('dashboards.v1.dashboard.grafana.app', dashboard.metadata.name, dashboard)
  // OHF discovers [0-9][0-9]-*.json. Keep the numeric prefix out of Grafana UIDs.
  for (const [index, rule] of rules.entries())
    write('resources/alertrules', 40 + index + '-' + rule.uid, rule)
}
