import { UnauthorizedException } from '@nestjs/common'
import type { Request, Response } from 'express'
import { ProxyController } from './proxy.controller.js'
import type { ProxyService } from './proxy.service.js'

describe('ProxyController', (): void => {
  it('refuses a request without a verified client instead of proxying it uncharged', async (): Promise<void> => {
    // Only reachable if the route were made @Public() by mistake: the global
    // guard sets proxyClient on every other request.
    let handled = 0
    const service = {
      handle: (): never => {
        handled += 1
        throw new Error('must not be reached')
      },
    } as unknown as ProxyService
    const controller = new ProxyController(service)
    const req = { originalUrl: '/v1/lrclib/api/get', method: 'GET', headers: {} } as Request

    const res = { setHeader: (): undefined => undefined } as unknown as Response
    await expect(controller.proxyGet('lrclib', req, res)).rejects.toBeInstanceOf(
      UnauthorizedException,
    )
    expect(handled).toBe(0)
  })
})
