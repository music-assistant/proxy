// Local fixture only. No credentials, stores or outbound provider calls.
import { NestFactory } from '@nestjs/core'
import { MetricsModule } from '../dist/metrics/metrics.module.js'
import { MetricsService } from '../dist/metrics/metrics.service.js'

const app = await NestFactory.create(MetricsModule)
app.enableShutdownHooks(['SIGTERM', 'SIGINT'])
const m = app.get(MetricsService)
let mode = 'idle'
process.on('SIGHUP', () => {
  mode = 'traffic'
})
process.on('SIGUSR2', () => {
  mode = 'outage'
})
m.registerCredentialGauge('appleMusicTokenDaysToExpiry', () => (mode === 'outage' ? 10 : 45))
m.registerProxyGauges(
  () => 0,
  () => (mode === 'outage' ? 5 : 0),
)
m.registerQueues(() => ({ pending: 0, dead: 0 }))
m.rolloutPolicy({ revision: 1, enabled: true, threshold: 1000, rate: 1000, burst: 20 })
setInterval(() => {
  if (mode === 'idle') return
  const down = mode === 'outage'
  m.beginHttp('aggregate')(down ? '5xx' : '2xx')
  m.beginAttempt('musicbrainz')(down ? 429 : 200)
  m.beginWait('musicbrainz')()
  m.beginLookup()()
  m.cacheHit('musicbrainz')
  m.cacheMiss('musicbrainz')
  m.cacheStale('musicbrainz')
  m.aggregate('album', !down)
  m.aggregateAnswer('album', performance.now() - 80, 3, down ? 'upstream' : undefined)
  m.rolloutDecision(down ? 'unavailable' : 'admitted')
  m.tokenIssued(!down)
  if (down) {
    m.failOpenToken()
    m.storeError('cache', 'read')
  }
}, 1000)
await app.listen(3000, '0.0.0.0')
