import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { render } from './render.mjs'

const config = {
  environment: 'test',
  hosts: { a: { 0: 3000 }, b: { 0: 3000 } },
  folderUID: 'local',
  datasourceUid: 'local-vm',
  namespace: 'default',
}
const { inputs, dashboard, rules } = render(config)
const targets = dashboard.spec.panels.flatMap((p) => p.targets ?? [])
const alert = (name) => rules.find((r) => r.uid === 'ma-proxy-test-' + name).data[0].model.expr

test('desired slots are distinct across hosts, scale with inventory and reject duplicate listeners', () => {
  assert.deepEqual(inputs.get('a'), [
    {
      urls: ['http://127.0.0.1:3000/metrics'],
      interval: '15s',
      timeout: '5s',
      metric_version: 2,
      headers: { Accept: 'text/plain; version=0.0.4' },
      tags: { job: 'ma-proxy', instance: 'a:0', environment: 'test' },
    },
  ])
  assert.equal(inputs.get('b')[0].tags.instance, 'b:0')
  const scaled = render({ ...config, hosts: { a: { 0: 3000, 1: 3001, 2: 3002, 3: 3003 } } })
  assert.equal(scaled.inputs.get('a').length, 4)
  assert.equal(scaled.rules[0].data[0].model.expr.match(/absent_over_time/g).length, 4)
  for (const hosts of [
    {},
    { a: {} },
    { a: { 0: 3000, 1: 3000 } },
    { a: { 0: 65536 } },
    { a: { 0: 'dynamic' } },
  ])
    assert.throws(() => render({ ...config, hosts }))
})

test('scope every panel and paused alert to one queue domain', () => {
  assert.equal(targets.length, 30)
  assert.equal(rules.length, 13)
  assert.equal(new Set(rules.map((r) => r.uid)).size, 13)
  for (const { expr } of targets) {
    assert.match(expr, /job="ma-proxy",environment="test"/)
    assert.ok(expr.includes('$worker') && expr.includes('$host'))
  }
  for (const rule of rules) {
    assert.equal(rule.isPaused, true)
    assert.equal(rule.execErrState, 'Error')
    assert.equal(rule.noDataState, 'OK')
    assert.ok(
      rule.annotations.runbook_url.endsWith('#' + rule.title.split(' ').at(-1).toLowerCase()),
    )
    assert.match(rule.data[0].model.expr, /job="ma-proxy",environment="test"/)
  }
})

test(
  'VictoriaMetrics evaluates all queries and detects one absent slot, recovery and startup events',
  { skip: process.env.TEST_VM !== '1' },
  async (t) => {
    const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
    const id = docker(
      'run',
      '--rm',
      '-d',
      '-p',
      '127.0.0.1::8428',
      'victoriametrics/victoria-metrics:v1.126.0@sha256:26dfc4ab90cf6fedc8115269adc22d300bcd5eab82ea1ebed3c8e22b49886ce1',
      '-search.latencyOffset=0s',
    )
    t.after(() => docker('rm', '-f', id))
    const base = 'http://' + docker('port', id, '8428')
    for (let n = 0; n < 50; n++) {
      if (
        await fetch(base + '/health')
          .then((r) => r.ok)
          .catch(() => false)
      )
        break
      await delay(100)
    }
    const now = Math.floor(Date.now() / 1000) - 300
    const lines = []
    function sample(
      host,
      name,
      value,
      offset,
      labels = '',
      job = 'ma-proxy',
      environment = 'test',
    ) {
      lines.push(
        `prometheus_${name}{job="${job}",environment="${environment}",host="${host}",instance="${host}:0"${labels}} ${value} ${(now + offset) * 1000}`,
      )
    }
    for (const offset of [-90, 0, 30]) {
      sample('a', 'process_start_time_seconds', now - 100, offset)
      if (offset !== 0) sample('b', 'process_start_time_seconds', now - 100, offset)
    }
    sample('a', 'ma_proxy_secret_echo_total', 1, 0)
    sample('a', 'ma_proxy_credentials_apple_music_token_days_to_expiry', -1, 0)
    sample('a', 'ma_proxy_minter_refresh_failed_total', 1, 30, ',minter="spotify"')
    sample('b', 'ma_proxy_minter_refresh_failed_total', 2, 30, ',minter="spotify"')
    for (const [offset, value] of [
      [-45, 90],
      [-30, 110],
      [-15, 0],
      [0, 15],
    ]) {
      sample(
        'a',
        'ma_proxy_http_requests_total',
        value,
        offset,
        ',status_class="2xx",route="aggregate"',
      )
      sample(
        'a',
        'ma_proxy_http_requests_total',
        0,
        offset,
        ',status_class="5xx",route="aggregate"',
      )
    }
    for (const suffix of ['hit', 'miss', 'stale'])
      for (const offset of [-30, 0])
        sample('a', 'ma_proxy_cache_' + suffix + '_total', 0, offset, ',provider="musicbrainz"')
    sample('a', 'ma_proxy_registration_queue_depth', 4, 0, ',queue="pending"')
    sample('b', 'ma_proxy_registration_queue_depth', 4, 0, ',queue="pending"')
    // The runbook must count new registrations across this fleet only.
    for (const offset of [-3600, -30, 0]) {
      const active = offset === 0
      sample('a', 'ma_proxy_registrations_total', active ? 3 : 0, offset, ',outcome="new"')
      sample('b', 'ma_proxy_registrations_total', active ? 2 : 0, offset, ',outcome="new"')
      sample('a', 'ma_proxy_registrations_total', active ? 9 : 0, offset, ',outcome="queued"')
      sample('a', 'ma_proxy_registrations_total', active ? 8 : 0, offset, ',outcome="existing"')
      sample('a', 'ma_proxy_registrations_total', active ? 7 : 0, offset, ',outcome="new"', 'other')
      sample(
        'a',
        'ma_proxy_registrations_total',
        active ? 6 : 0,
        offset,
        ',outcome="new"',
        'ma-proxy',
        'other',
      )
    }
    const response = await fetch(base + '/api/v1/import/prometheus', {
      method: 'POST',
      body: lines.join('\n') + '\n',
    })
    assert.ok(response.ok)
    await fetch(base + '/internal/force_flush')
    async function query(expr, offset = 0) {
      const params = new URLSearchParams({
        query: expr.replaceAll(/\$\w+/g, '.*'),
        time: now + offset,
        nocache: 1,
      })
      const r = await fetch(base + '/api/v1/query?' + params)
      assert.ok(r.ok, expr)
      return (await r.json()).data.result.map((x) => [x.metric.instance, x.value[1]]).sort()
    }
    const runbook = readFileSync(new URL('../../docs/RUNBOOK.md', import.meta.url), 'utf8')
    const onboarding = runbook
      .split('\n')
      .find((line) => line.startsWith('sum(increase(prometheus_ma_proxy_registrations_total'))
    assert.ok(onboarding)
    assert.deepEqual(
      await query(onboarding.replace('environment="staging"', 'environment="test"')),
      [[undefined, '5']],
    )
    for (const { expr } of targets) await query(expr)
    for (const r of rules) await query(r.data[0].model.expr)
    assert.deepEqual(await query(alert('workerdown')), [['b:0', '1']])
    assert.deepEqual(await query(targets.find((t) => t.expr.includes('present_over_time')).expr), [
      ['a:0', '1'],
      ['b:0', '0'],
    ])
    assert.deepEqual(await query(alert('workerdown'), 30), [])
    assert.deepEqual(await query(alert('secretecho')), [['a:0', '1']])
    assert.deepEqual(await query(alert('appleexpiry')), [['a:0', '1']])
    assert.deepEqual(await query(alert('appleexpiry'), 90), [])
    assert.equal((await query(alert('mintfailures'), 30)).length, 1)
    assert.deepEqual(await query(targets.find((t) => t.expr.includes('cache_hit_total')).expr), [])
    const queue = targets.find((t) => t.expr.includes('registration_queue_depth')).expr
    assert.deepEqual(await query(queue), [[undefined, '4']])
    assert.deepEqual(await query(queue, 90), [])
    const rate = await query(targets[0].expr)
    assert.ok(Number(rate[0][1]) > 0 && Number(rate[0][1]) < 2)
    assert.deepEqual(await query(alert('httperrors')), [])
  },
)

function discoverRules(t) {
  const dir = mkdtempSync(join(tmpdir(), 'proxy-rules-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const input = join(dir, 'slots.json')
  const out = join(dir, 'out')
  writeFileSync(input, JSON.stringify(config))
  execFileSync(process.execPath, [
    fileURLToPath(new URL('./render.mjs', import.meta.url)),
    input,
    out,
  ])
  const cwd = join(out, 'resources', 'alertrules')
  return globSync('[0-9][0-9]-*.json', { cwd })
    .sort()
    .map((file) => JSON.parse(readFileSync(join(cwd, file), 'utf8')))
}

test('OHF filename glob discovers all 13 paused rules with unchanged UIDs', (t) => {
  assert.deepEqual(discoverRules(t), rules)
})

test(
  'Grafana creates and updates each discovered rule without unpausing it',
  { skip: process.env.TEST_GRAFANA !== '1' },
  async (t) => {
    const discovered = discoverRules(t)
    assert.equal(discovered.length, 13)
    const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
    const id = docker(
      'run',
      '--rm',
      '-d',
      '-p',
      '127.0.0.1::3000',
      '-e',
      'GF_PLUGINS_PREINSTALL_DISABLED=true',
      '-e',
      'GF_ANALYTICS_REPORTING_ENABLED=false',
      'grafana/grafana:12.1.1@sha256:a1701c2180249361737a99a01bc770db39381640e4d631825d38ff4535efa47d',
    )
    t.after(() => docker('rm', '-f', id))
    const base = 'http://' + docker('port', id, '3000') + '/api'
    for (let n = 0; n < 120; n++) {
      if (
        await fetch(base + '/health', { signal: AbortSignal.timeout(1000) })
          .then((r) => r.ok)
          .catch(() => false)
      )
        break
      await delay(250)
    }
    async function request(method, path, body, expected = 200) {
      const response = await fetch(base + path, {
        method,
        headers: {
          Authorization: 'Basic ' + Buffer.from('admin:admin').toString('base64'),
          'Content-Type': 'application/json',
          'X-Disable-Provenance': 'true',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      })
      const text = await response.text()
      assert.equal(response.status, expected, method + ' ' + path + ' ' + text)
      if (method === 'GET' && response.ok) return JSON.parse(text)
    }
    await request('POST', '/folders', { uid: config.folderUID, title: 'Test' })
    await request('POST', '/datasources', {
      uid: config.datasourceUid,
      name: 'Test',
      type: 'prometheus',
      access: 'proxy',
      url: 'http://localhost:8428',
    })
    const collection = '/v1/provisioning/alert-rules'
    for (const rule of discovered) {
      const path = collection + '/' + rule.uid
      await request('GET', path, undefined, 404)
      await request('POST', collection, rule, 201)
      const created = await request('GET', path)
      assert.equal(created.isPaused, true)
      const title = rule.title + ' updated'
      await request('PUT', path, { ...rule, title })
      const updated = await request('GET', path)
      assert.equal(updated.title, title)
      assert.equal(updated.isPaused, true)
    }
  },
)
