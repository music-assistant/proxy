import type { INestApplication } from '@nestjs/common'
import type { Request, Response, NextFunction } from 'express'
import { MetricsService } from './metrics.service.js'

function classify(method: string, path: string): string | undefined {
  if (method === 'POST') {
    if (/^\/register\/?$/.test(path)) return 'register'
    if (/^\/token\/?$/.test(path)) return 'token'
  }
  if (method !== 'GET' && method !== 'HEAD') return 'other'
  if (/^\/(metrics|__heartbeat__|__lbheartbeat__|__version__|__exception__)\/?$/.test(path))
    return undefined
  if (/^\/v1\/aggregate\/[^/]+\/?$/.test(path)) return 'aggregate'
  return /^\/v1\/[^/]+\/.+/.test(path) ? 'provider' : 'other'
}

/**
 * Install before Nest initializes parsers, address limits and guards.
 * @param app Worker application.
 */
export function installHttpMetrics(app: INestApplication): void {
  const metrics = app.get(MetricsService)
  app.use((req: Request, res: Response, next: NextFunction): void => {
    const route = classify(req.method, req.path)
    if (route) {
      const stop = metrics.beginHttp(route)
      const finish = (): void => {
        res.off('finish', finish)
        res.off('close', finish)
        stop(res.writableFinished ? Math.floor(res.statusCode / 100) + 'xx' : 'aborted')
      }
      res.once('finish', finish)
      res.once('close', finish)
    }
    next()
  })
}
