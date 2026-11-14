import {
  BadRequestException,
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { Reflector } from '@nestjs/core'
import type { Request, Response } from 'express'
import { decodeJwt, type JWTHeaderParameters, jwtVerify, type KeyObject } from 'jose'
import { AuthKeyService, PROXY_TOKEN_ALG, PROXY_TOKEN_TYP } from './auth-key.service.js'
import { MetricsService } from '../metrics/metrics.service.js'
import type { ProxyClient } from './auth.types.js'
import { IS_PUBLIC_KEY } from './public.decorator.js'

/** RFC 6750 §2.1 `b64token`, behind the scheme. */
const BEARER = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i

/** Clock skew allowed on a proxy token's `exp`, `nbf` and `iat`. */
export const PROXY_TOKEN_CLOCK_TOLERANCE_SEC = 30

/**
 * The refusal body for an `Authorization` header that is not this proxy's
 * token. Same shape and wording pattern as the credential refusals (it names
 * the offender and never echoes the value), because the usual cause is the
 * same: a client forwarded a user's provider token.
 * @param reason - Why the header was refused.
 * @returns The exception.
 */
function refuseHeader(reason: string): BadRequestException {
  return new BadRequestException(
    `This proxy accepts only its own access token as "Authorization: Bearer <token>" (${reason}). ` +
      `Remove: header 'authorization'`,
  )
}

/**
 * Reads a token's issuer WITHOUT verifying anything. Used only to choose
 * between 400 (not our token at all) and 401 (our token, but not valid).
 * @param token - The bearer value.
 * @returns The unverified `iss`, or undefined when it cannot be read.
 */
function unverifiedIssuer(token: string): string | undefined {
  try {
    const iss = decodeJwt(token).iss
    return typeof iss === 'string' ? iss : undefined
  } catch {
    return undefined
  }
}

/**
 * The global guard: every route needs a valid proxy token unless it is
 * marked `@Public()`.
 *
 * It touches neither Redis nor Postgres; verification is a signature check
 * against keys held in memory. The failure classes are told apart (DESIGN.md,
 * "The guard"): no header is 401, a header that is not a proxy token is 400
 * naming the header, and a proxy token that fails verification is 401
 * `invalid_token`. The unverified issuer only chooses between those answers;
 * access is granted only after full verification.
 *
 * On success the `Authorization` header is consumed: removed from the request,
 * so it never reaches the credential refusals or the upstream request.
 */
@Injectable()
export class ProxyTokenGuard implements CanActivate {
  private readonly issuer: string
  private readonly maxTokenAgeSec: number

  constructor(
    private readonly reflector: Reflector,
    private readonly keys: AuthKeyService,
    configService: ConfigService,
    private readonly metrics: MetricsService,
  ) {
    this.issuer = configService.getOrThrow<string>('AUTH_ISSUER')
    // A token is never older than its lifetime, so an `iat` further back, or
    // in the future beyond the tolerance, was not minted by this proxy as is.
    this.maxTokenAgeSec = Number(configService.getOrThrow<string>('AUTH_TOKEN_TTL_SECONDS'))
  }

  /**
   * Admits or refuses the request.
   * @param context - The execution context.
   * @returns True when admitted; throws otherwise.
   */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ])
    if (isPublic === true) {
      return true
    }

    const http = context.switchToHttp()
    const req = http.getRequest<Request>()
    const res = http.getResponse<Response>()

    const raw = req.headers.authorization
    if (raw === undefined) {
      res.setHeader('WWW-Authenticate', 'Bearer')
      throw new UnauthorizedException('A proxy access token is required')
    }

    const token = BEARER.exec(raw)?.[1]
    if (token === undefined) {
      throw refuseHeader('the header is not a well-formed Bearer token')
    }

    if (unverifiedIssuer(token) !== this.issuer) {
      throw refuseHeader("a provider token or another issuer's token was sent")
    }

    const client = await this.verify(token)
    if (client === undefined) {
      // Counted, not logged: anyone can send a bad token as often as they like.
      this.metrics.proxyTokenRejected()
      res.setHeader('WWW-Authenticate', 'Bearer error="invalid_token"')
      throw new UnauthorizedException('The access token is invalid or expired')
    }

    req.proxyClient = client
    delete req.headers.authorization
    return true
  }

  /**
   * Fully verifies a token that claims this proxy as its issuer.
   * @param token - The bearer value.
   * @returns The client, or undefined on any verification failure.
   */
  private async verify(token: string): Promise<ProxyClient | undefined> {
    try {
      const { payload } = await jwtVerify(
        token,
        (header: JWTHeaderParameters): KeyObject => {
          const key = this.keys.verificationKey(header.kid)
          if (key === undefined) {
            throw new Error('unknown kid')
          }
          return key
        },
        {
          issuer: this.issuer,
          audience: this.issuer,
          algorithms: [PROXY_TOKEN_ALG],
          typ: PROXY_TOKEN_TYP,
          clockTolerance: PROXY_TOKEN_CLOCK_TOLERANCE_SEC,
          maxTokenAge: this.maxTokenAgeSec,
          requiredClaims: ['exp', 'iat', 'sub'],
        },
      )
      const clientId = payload.client_id
      if (typeof clientId !== 'string' || clientId === '' || clientId !== payload.sub) {
        return undefined
      }
      const createdAt = payload.created_at
      return {
        clientId,
        createdAt:
          typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : undefined,
      }
    } catch {
      return undefined
    }
  }
}
