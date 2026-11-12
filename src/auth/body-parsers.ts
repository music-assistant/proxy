import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { loadExpress } from '../shared/express.js'
import { sendOAuthError } from './oauth-error.js'

/** The largest body either auth endpoint parses. */
export const AUTH_BODY_LIMIT = '8kb'

/**
 * Wraps an Express body parser so every failure is an OAuth error body: a
 * wrong or missing content type and a malformed body are `400
 * invalid_request`, an oversized one is `413`. The parser's own error, which
 * can quote the body, is never passed on.
 * @param type - The one content type accepted.
 * @param parse - The Express parser for it.
 * @returns The middleware.
 */
function strictParser(type: string, parse: RequestHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.is(type) !== type) {
      sendOAuthError(res, 400, 'invalid_request', `The body must be ${type}`)
      return
    }
    parse(req, res, (error?: unknown): void => {
      if (error === undefined) {
        next()
        return
      }
      const status = (error as { status?: unknown }).status
      if (status === 413) {
        sendOAuthError(res, 413, 'invalid_request', `The body must be at most ${AUTH_BODY_LIMIT}`)
        return
      }
      sendOAuthError(res, 400, 'invalid_request', 'The body could not be parsed')
    })
  }
}

/**
 * The JSON parser for `POST /register`.
 * @returns The middleware.
 */
export function registerBodyParser(): RequestHandler {
  const type = 'application/json'
  return strictParser(type, loadExpress().json({ limit: AUTH_BODY_LIMIT, strict: true, type }))
}

/**
 * The form parser for `POST /token`.
 * @returns The middleware.
 */
export function tokenBodyParser(): RequestHandler {
  const type = 'application/x-www-form-urlencoded'
  return strictParser(
    type,
    loadExpress().urlencoded({ extended: false, limit: AUTH_BODY_LIMIT, parameterLimit: 20, type }),
  )
}
