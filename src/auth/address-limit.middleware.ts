import { Injectable, type NestMiddleware } from '@nestjs/common'
import type { NextFunction, Request, Response } from 'express'
import { IpHashService } from './ip-hash.service.js'
import { IpLimiterService } from './ip-limiter.service.js'
import { OAuthError, sendOAuthError } from './oauth-error.js'

/**
 * Runs a limiter charge and answers its 429 directly. Middleware errors do not
 * pass through the controller's OAuth filter, so the body is written here.
 * @param charge - The limiter call.
 * @param res - The response.
 * @param next - Continues to the body parser.
 */
async function chargeThenContinue(
  charge: () => Promise<void>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    await charge()
  } catch (error) {
    if (error instanceof OAuthError) {
      sendOAuthError(res, error.getStatus(), error.error, error.description, error.headers)
      return
    }
    next(error)
    return
  }
  next()
}

/**
 * Charges the `/register` address limits BEFORE the body is parsed, so a
 * request the parser refuses (wrong type, malformed, oversized) is counted
 * like any other, and a caller over its limit gets no more parsing.
 */
@Injectable()
export class RegisterAddressLimitMiddleware implements NestMiddleware {
  constructor(
    private readonly ipHash: IpHashService,
    private readonly limiter: IpLimiterService,
  ) {}

  /**
   * Charges one registration attempt.
   * @param req - The request.
   * @param res - The response.
   * @param next - The body parser.
   */
  use(req: Request, res: Response, next: NextFunction): void {
    void chargeThenContinue(
      () => this.limiter.consumeRegister(this.ipHash.hashes(req.ip)),
      res,
      next,
    )
  }
}

/** Charges the `/token` address limits before the body is parsed. */
@Injectable()
export class TokenAddressLimitMiddleware implements NestMiddleware {
  constructor(
    private readonly ipHash: IpHashService,
    private readonly limiter: IpLimiterService,
  ) {}

  /**
   * Charges one token request.
   * @param req - The request.
   * @param res - The response.
   * @param next - The body parser.
   */
  use(req: Request, res: Response, next: NextFunction): void {
    void chargeThenContinue(() => this.limiter.consumeToken(this.ipHash.hashes(req.ip)), res, next)
  }
}
