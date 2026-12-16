import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common'
import type { Response } from 'express'

/** The OAuth error codes the auth endpoints answer with. */
export type OAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'unsupported_grant_type'
  | 'invalid_client_metadata'
  | 'slow_down'
  | 'temporarily_unavailable'

/**
 * Says which `invalid_client` refusal it is, where the client acts on it:
 * `not_registered` (register the key again) or `revoked` (stop asking).
 */
export type OAuthRefusalReason = 'not_registered' | 'revoked'

/**
 * An error answered as an OAuth error body (`{ error, error_description }`,
 * RFC 6749 §5.2 / RFC 7591 §3.2.2, plus `reason` when one is given), with
 * `Cache-Control: no-store` and any extra headers (`Retry-After`).
 *
 * The description is fixed text chosen by the caller. Nothing the client sent
 * is ever put in it.
 */
export class OAuthError extends HttpException {
  constructor(
    status: number,
    readonly error: OAuthErrorCode,
    readonly description: string,
    readonly headers: Record<string, string> = {},
    readonly reason?: OAuthRefusalReason,
  ) {
    super({ error, error_description: description, reason }, status)
  }
}

/**
 * Writes an OAuth error body for the auth endpoints.
 * @param res - The response.
 * @param status - The HTTP status.
 * @param error - The OAuth error code.
 * @param description - Fixed human-readable text.
 * @param headers - Extra headers.
 * @param reason - Which refusal it is, when the client acts on it.
 */
export function sendOAuthError(
  res: Response,
  status: number,
  error: OAuthErrorCode,
  description: string,
  headers: Record<string, string> = {},
  reason?: OAuthRefusalReason,
): void {
  res.status(status)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Pragma', 'no-cache')
  for (const [name, value] of Object.entries(headers)) {
    res.setHeader(name, value)
  }
  res.json({ error, error_description: description, reason })
}

/** Renders OAuthError for the controllers that opt in with `@UseFilters`. */
@Catch(OAuthError)
export class OAuthErrorFilter implements ExceptionFilter {
  /**
   * Writes the error.
   * @param exception - The OAuth error.
   * @param host - The request context.
   */
  catch(exception: OAuthError, host: ArgumentsHost): void {
    sendOAuthError(
      host.switchToHttp().getResponse<Response>(),
      exception.getStatus(),
      exception.error,
      exception.description,
      exception.headers,
      exception.reason,
    )
  }
}
