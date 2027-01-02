import { PROVIDERS } from '../providers/provider-registry.js'
import type { Deferral } from './metrics.service.js'
import { MetricsService } from './metrics.service.js'

function samples(text: string): Map<string, number> {
  return new Map(
    text
      .split('\n')
      .filter((line) => line.startsWith('ma_proxy_'))
      .map((line) => {
        const [key, value] = line.split(' ')
        return [key, Number(value)]
      }),
  )
}

it('keeps provider refusals independent from resolution reasons', async () => {
  const metrics = new MetricsService()
  for (let count = 1; count <= 3; count++) {
    if (count === 2) metrics.rejected('unknown')
    metrics.credentialRejected('unknown')
    metrics.pathRejected('unknown')
    const values = samples(await metrics.prometheus())
    expect(metrics.snapshot()).toMatchObject({
      providers: {
        unknown: { credentialRejected: count, pathRejected: count, rejected: count === 1 ? 0 : 1 },
      },
    })
    for (const key of ['credential', 'path'])
      expect(values.get(`ma_proxy_${key}_rejected_total{provider="unknown"}`)).toBe(count)
    if (count > 1) expect(values.get('ma_proxy_rejected_total{reason="unknown"}')).toBe(1)
  }
  metrics.rejected('unconfigured')
  expect(await metrics.prometheus()).not.toContain('provider="unconfigured"')
})

it('initializes each worker independently and removes unknown expiry', async () => {
  const first = new MetricsService()
  const second = new MetricsService()
  let days: number | null = -2
  first.registerCredentialGauge('appleMusicTokenDaysToExpiry', () => days)
  const expiry = 'ma_proxy_credentials_apple_music_token_days_to_expiry'
  const echo = 'ma_proxy_secret_echo_total{provider="spotify"}'
  const refusal = 'ma_proxy_fleet_refused_total{provider="spotify",priority="interactive"}'
  const before = samples(await first.prometheus())
  expect(before.get(expiry)).toBe(-2)
  expect(before.get(echo)).toBe(0)
  expect(before.get(refusal)).toBe(0)
  first.secretEcho('spotify')
  first.fleetRefused('spotify', 'interactive')
  days = null
  for (let i = 0; i < 2; i++) {
    const after = samples(await first.prometheus())
    expect(after.has(expiry)).toBe(false)
    expect(after.get(echo)).toBe(1)
    expect(after.get(refusal)).toBe(1)
  }
  expect(samples(await second.prometheus()).get(echo)).toBe(0)
  expect(second.snapshot()).toMatchObject({ providers: {}, fleet: { refused: {} } })
})

it('bounds a fully populated application scrape and observes live state', async () => {
  const m = new MetricsService()
  m.registerCredentialGauge('appleMusicTokenDaysToExpiry', () => 0)
  let rest = 4
  m.registerProxyGauges(
    () => 1,
    () => rest,
  )
  m.registerQueues(() => ({ pending: 0, dead: 1 }))
  const before = samples(await m.prometheus())
  const alertSeries = [...before.keys()].filter(
    (key) => key.startsWith('ma_proxy_store_errors_total{') || key.endsWith('outcome="429"}'),
  )
  expect(alertSeries).toHaveLength(Object.keys(PROVIDERS).length + 8)
  for (const key of alertSeries) expect(before.get(key)).toBe(0)
  m.credentialRejected('unknown')
  m.pathRejected('unknown')
  for (const route of ['register', 'token', 'aggregate', 'provider', 'other'])
    m.beginHttp(route)('2xx')
  for (const provider of Object.keys(PROVIDERS)) {
    for (const result of [
      101,
      200,
      302,
      401,
      429,
      500,
      'cancelled',
      'network_error',
      'timeout',
    ] as const)
      m.beginAttempt(provider)(result)
    m.beginWait(provider)()
  }
  const reasons: Deferral[] = [
    'budget',
    'fleet',
    'points',
    'cool_down',
    'deadline',
    'aggregate_size',
    'body_size',
    'upstream',
    'worker_memory',
    'other',
  ]
  for (const kind of ['artist', 'album', 'track'])
    for (const reason of reasons) m.aggregateAnswer(kind, performance.now(), 1, reason)
  for (const op of ['read', 'write', 'ping'] as const)
    for (const store of ['postgres', 'cache'] as const) m.storeError(store, op)
  m.storeError('cache', 'delete')
  m.storeError('state', 'command')
  m.rolloutPolicy({ revision: 1, threshold: 1000, enabled: false, rate: 1000, burst: 20 })
  m.writerPending(1, 123)
  m.writerPipeline(3, 0.01)
  for (const event of ['saturated', 'skipped', 'conflict', 'drain_timeout', 'reuse'] as const)
    m.writerEvent(event)
  for (const kind of ['artists', 'albums', 'tracks']) {
    m.spotifyBatch(kind, 2, 0.005)
    m.spotifyBatchFailures(kind, 1)
  }
  const text = await m.prometheus()
  const after = samples(text)
  expect(after.size).toBe(1559)
  for (const key of alertSeries) expect(after.get(key)).toBe(1)
  expect(text).toContain('ma_proxy_cool_down_remaining_seconds{provider="tidal"} 4')
  rest = -1
  expect(await m.prometheus()).toContain('ma_proxy_cool_down_remaining_seconds{provider="tidal"} 0')
  for (const name of [
    'process_cpu_seconds_total',
    'process_start_time_seconds',
    'process_resident_memory_bytes',
    'nodejs_heap_size_used_bytes',
    'nodejs_eventloop_lag_seconds',
    'nodejs_gc_duration_seconds',
  ])
    expect(text).toContain('# TYPE ' + name + ' ')
})
