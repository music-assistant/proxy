import { Controller, Post, Req, Res, UseFilters } from '@nestjs/common'
import {
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiProduces,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger'
import type { Request, Response } from 'express'
import {
  OAuthErrorModel,
  RegisterRequestModel,
  RegistrationResponseModel,
  TokenRequestModel,
  TokenResponseModel,
} from './auth.models.js'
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
@ApiTags('Auth')
@ApiProduces('application/json')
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
  @ApiOperation({
    summary: 'Register an Ed25519 public key (RFC 7591)',
    description:
      'Idempotent: client_id is the key thumbprint. Address limits apply to all attempts. During rollout only new keys require cohort eligibility and shared capacity.',
  })
  @ApiConsumes('application/json')
  @ApiBody({ type: RegisterRequestModel })
  @ApiResponse({ status: 201, description: 'Registered', type: RegistrationResponseModel })
  @ApiResponse({
    status: 200,
    description: 'Already registered; the stored registration',
    type: RegistrationResponseModel,
  })
  @ApiResponse({
    status: 400,
    description: 'invalid_client_metadata or invalid_request',
    type: OAuthErrorModel,
  })
  @ApiResponse({ status: 429, description: 'slow_down, with Retry-After', type: OAuthErrorModel })
  @ApiResponse({
    status: 503,
    description: 'temporarily_unavailable, with Retry-After',
    type: OAuthErrorModel,
  })
  async register(@Req() req: Request, @Res() res: Response): Promise<void> {
    const result = await this.auth.register(req.body as unknown, this.ipHash.hash(req.ip))
    sendNoStore(res, result.status, result.body)
  }

  /**
   * Issues a proxy token (RFC 6749 §4.4 with an RFC 7523 assertion).
   * @param req - The request; `body` is the parsed form.
   * @param res - The response.
   */
  @Post('token')
  @ApiOperation({
    summary: 'Exchange a signed client assertion for a proxy token',
    description:
      'RFC 6749 §4.4 client credentials with an RFC 7523 §2.2 private_key_jwt assertion. ' +
      'Limited per address (120/hour by default).',
  })
  @ApiConsumes('application/x-www-form-urlencoded')
  @ApiBody({ type: TokenRequestModel })
  @ApiResponse({ status: 200, description: 'The token', type: TokenResponseModel })
  @ApiResponse({
    status: 400,
    description: 'invalid_request, unsupported_grant_type, or invalid_grant (a replayed jti)',
    type: OAuthErrorModel,
  })
  @ApiResponse({
    status: 401,
    description:
      'invalid_client: a bad assertion, an unregistered key (reason not_registered: register ' +
      'again) or a revoked one (reason revoked)',
    type: OAuthErrorModel,
  })
  @ApiResponse({ status: 429, description: 'slow_down, with Retry-After', type: OAuthErrorModel })
  @ApiResponse({
    status: 503,
    description: 'temporarily_unavailable, with Retry-After',
    type: OAuthErrorModel,
  })
  async token(@Req() req: Request, @Res() res: Response): Promise<void> {
    sendNoStore(res, 200, await this.auth.issueToken(req.body as unknown))
  }
}
