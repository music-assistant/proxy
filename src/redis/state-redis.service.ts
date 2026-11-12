import { Inject, Injectable, Logger } from '@nestjs/common'
import { Redis } from 'ioredis'
import { STATE_REDIS_CLIENT } from './redis.constants.js'
import { describeRedisError } from './redis-errors.js'

/**
 * Health view of the state store (see STATE_REDIS_CLIENT).
 *
 * Callers that keep state there talk to the client directly; this service only
 * answers whether it is reachable, for the heartbeat. A state-store outage is
 * reported, never fatal: limiters fall back to their in-memory insurance
 * limiters and auth keeps working.
 */
@Injectable()
export class StateRedisService {
  private readonly logger = new Logger(StateRedisService.name)

  constructor(@Inject(STATE_REDIS_CLIENT) private readonly redis: Redis) {}

  /**
   * Checks that the state store answers.
   * @returns True when PING succeeds, false on any failure.
   */
  async ping(): Promise<boolean> {
    try {
      await this.redis.ping()
      return true
    } catch (error) {
      // Debug only: the client's own error listener already logs the outage once.
      this.logger.debug(`State Redis ping failed: ${describeRedisError(error)}`)
      return false
    }
  }
}
