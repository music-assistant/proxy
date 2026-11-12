import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common'
import type { Response } from 'express'

/**
 * The body of a budget refusal. It names the budget, never the provider: the
 * refusal is about the caller's spending, and naming the provider would make a
 * proxy-owned `429` look like the upstream's.
 */
export const BUDGET_EXHAUSTED_MESSAGE = 'Request budget exhausted'

/**
 * Thrown when a client's budget cannot cover an upstream miss. Answered as
 * `429` with the proxy's own `Retry-After` (BudgetExhaustedFilter).
 */
export class BudgetExhaustedException extends HttpException {
  /**
   * @param retryAfterSec - Whole seconds until the budget can cover a miss again; at least 1.
   */
  constructor(readonly retryAfterSec: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        error: 'Too Many Requests',
        message: BUDGET_EXHAUSTED_MESSAGE,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    )
  }
}

/**
 * Writes a budget refusal with its `Retry-After`. Nest's default handler would
 * send the body but has no way to set the header. `no-store`, because the
 * answer is about this caller at this moment and must not be cached by
 * anything between the proxy and the client.
 */
@Catch(BudgetExhaustedException)
export class BudgetExhaustedFilter implements ExceptionFilter {
  /**
   * Writes the refusal.
   * @param exception - The refusal.
   * @param host - The request context.
   */
  catch(exception: BudgetExhaustedException, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>()
    res.status(exception.getStatus())
    res.setHeader('Retry-After', String(exception.retryAfterSec))
    res.setHeader('Cache-Control', 'no-store')
    res.json(exception.getResponse())
  }
}
