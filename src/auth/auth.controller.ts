import { Controller, Post, Req, Res, UseFilters } from '@nestjs/common'
import { ApiExcludeController } from '@nestjs/swagger'
import type { Request, Response } from 'express'
import { AuthService } from './auth.service.js'
import { IpHashService } from './ip-hash.service.js'
import { OAuthErrorFilter } from './oauth-error.js'
import { Public } from './public.decorator.js'

/**
 * Writes a JSON body that must never be cached.
 * @param res - The response.
 * @param status - The status.
 * @param body - The body.
 */
function sendNoStore(res: Response, status: number, body: unknown): void {
  res.status(status)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Pragma', 'no-cache')
  res.json(body)
}

/**
 * `POST /register` and `POST /token`. Public: they are how a client gets a
 * token in the first place. Bodies are parsed by the route-scoped parsers in
 * AuthModule and never logged.
 */
@ApiExcludeController()
@Public()
@UseFilters(OAuthErrorFilter)
@Controller()
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly ipHash: IpHashService,
  ) {}

  /**
   * Registers a public key (RFC 7591).
   * @param req - The request; `body` is the parsed JSON.
   * @param res - The response.
   */
  @Post('register')
  async register(@Req() req: Request, @Res() res: Response): Promise<void> {
    const result = await this.auth.register(req.body as unknown, this.ipHash.hashes(req.ip))
    sendNoStore(res, result.status, result.body)
  }

  /**
   * Issues a proxy token (RFC 6749 §4.4 with an RFC 7523 assertion).
   * @param req - The request; `body` is the parsed form.
   * @param res - The response.
   */
  @Post('token')
  async token(@Req() req: Request, @Res() res: Response): Promise<void> {
    sendNoStore(
      res,
      200,
      await this.auth.issueToken(req.body as unknown, this.ipHash.hashes(req.ip)),
    )
  }
}
