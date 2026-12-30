import { NestFactory } from '@nestjs/core'
import type { Request, Response } from 'express'
import request from 'supertest'
import { randomUUID } from 'node:crypto'
import { createTestApp } from '../../test/app-factory.js'
import { authedRequest } from '../../test/auth-helper.js'
import { installHttpMetrics } from './http-metrics.js'
import { MetricsModule } from './metrics.module.js'
import { MetricsService } from './metrics.service.js'

it('finishes once for normal, refused, failed and interrupted responses', async () => {
  const app = await NestFactory.create(MetricsModule, { logger: false })
  installHttpMetrics(app)
  app.use((req: Request, res: Response): void => {
    const status = Number(req.query.status)
    if (!status) res.destroy()
    else res.sendStatus(status)
  })
  await app.init()
  try {
    const server = request(app.getHttpServer())
    for (const status of [200, 401, 404, 429, 503])
      await server.get('/v1/test/id?status=' + status).expect(status)
    await expect(server.get('/v1/test/id')).rejects.toThrow()
    const text = await app.get(MetricsService).prometheus()
    expect(text).toContain('ma_proxy_http_requests_in_flight{route="provider"} 0')
    expect(text).toContain('ma_proxy_http_request_duration_seconds_count{route="provider"} 6')
    for (const [key, count] of Object.entries({ '2xx': 1, '4xx': 3, '5xx': 1, aborted: 1 }))
      expect(text).toContain(
        `ma_proxy_http_requests_total{route="provider",status_class="${key}"} ${count}`,
      )
  } finally {
    await app.close()
  }
})

it('bounds untrusted labels, sees parser errors and tolerates a failed scrape', async () => {
  const { app } = await createTestApp({ upstreamFetch: async () => new Response('{}') })
  try {
    const server = request(app.getHttpServer())
    const secret = randomUUID()
    const inputs = [secret]
    for (let i = 0; i < 20; i++) {
      const provider = randomUUID()
      const query = randomUUID()
      inputs.push(provider, query)
      const path = '/v1/' + provider + '/' + secret + '?q=' + query
      await server
        .get(path)
        .set('Authorization', 'Bearer ' + secret)
        .expect(400)
      await authedRequest(app).get(path).expect(404)
    }
    await server.post('/register').type('json').send('{').expect(400)
    const m = app.get(MetricsService)
    const text = await m.prometheus()
    for (const input of inputs) expect(text).not.toContain(input)
    expect(text).toContain('ma_proxy_rejected_total{reason="unknown"} 20\n')
    expect(text).toContain('ma_proxy_http_requests_total{route="provider",status_class="4xx"} 40')
    expect(text).toContain('ma_proxy_http_requests_total{route="register",status_class="4xx"} 1')
    expect(text.match(/^ma_proxy_http_requests_total\{/gm)).toHaveLength(30)
    expect(text.match(/^ma_proxy_cache_hit_total\{/gm)).toHaveLength(18)
    m.registerAuthGauge('postgresDownSeconds', () => {
      throw new Error('fixture')
    })
    await server.get('/metrics').set('Accept', 'text/plain').expect(500)
    await authedRequest(app).get('/v1/lrclib/api/get?artist=x&track=y').expect(200)
  } finally {
    await app.close()
  }
})

it('counts unmatched methods and casing as other and excludes probe HEADs', async () => {
  const { app } = await createTestApp({ upstreamFetch: async () => new Response('{}') })
  try {
    const api = request(app.getHttpServer())
    await api.head('/metrics').expect(200)
    await api.get('/METRICS').expect(404)
    await api.post('/metrics').expect(404)
    await api.post('/TOKEN').expect(404)
    await api.get('/register').expect(404)
    await api.post('/v1/aggregate/artist').expect(404)
    const text = await app.get(MetricsService).prometheus()
    expect(text).toContain('ma_proxy_http_request_duration_seconds_count{route="other"} 5\n')
  } finally {
    await app.close()
  }
})
