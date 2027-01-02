import { Controller, Get, Header, Inject, Injectable, Logger, UseFilters } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ApiOkResponse, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger'
import type { Redis } from 'ioredis'
import { randomInt, randomUUID } from 'node:crypto'
import { STATE_REDIS_CLIENT } from '../redis/redis.constants.js'
import { MetricsService } from '../metrics/metrics.service.js'
import { OAuthError, OAuthErrorFilter } from './oauth-error.js'
import { Public } from './public.decorator.js'
import { finishRegistration, policyCommand, reserveRegistration } from './rollout-store.js'

export function rolloutUnavailable(): OAuthError {
  return new OAuthError(503, 'temporarily_unavailable', 'Registration is temporarily unavailable', {
    'Retry-After': '30',
  })
}

const paused = { version: 1, enabled: false, admission_threshold: 0, check_interval_seconds: 3600 }

@Injectable()
export class RegistrationRollout {
  private readonly logger = new Logger(RegistrationRollout.name)
  readonly enforced: boolean
  constructor(
    config: ConfigService,
    @Inject(STATE_REDIS_CLIENT) private readonly redis: Redis,
    private readonly metrics: MetricsService,
  ) {
    this.enforced = config.get('REGISTER_ROLLOUT_ENFORCE') === 'true'
  }

  private discoveryRead?: Promise<typeof paused>
  private validUntil = 0
  randomSeconds: (min: number, exclusiveMax: number) => number = randomInt
  now = (): number => performance.now()

  discovery(): Promise<typeof paused> {
    if (!this.enforced) return Promise.resolve(paused)
    // Share a single in-flight read, then retain either outcome for one second.
    // Admission never consults this snapshot.
    if (!this.discoveryRead || this.now() >= this.validUntil) {
      this.validUntil = Infinity
      this.discoveryRead = this.readDiscovery().finally(() => {
        this.validUntil = this.now() + 1000
      })
    }
    return this.discoveryRead
  }

  private async readDiscovery(): Promise<typeof paused> {
    try {
      const policy = await policyCommand(this.redis, ['read'])
      this.metrics.rolloutPolicy(policy)
      return { ...paused, enabled: policy.enabled, admission_threshold: policy.threshold }
    } catch {
      throw rolloutUnavailable()
    }
  }

  async admit<T extends { created: boolean }>(
    id: string,
    write: () => Promise<T>,
    replay?: () => Promise<T | undefined>,
  ): Promise<T> {
    const owner = randomUUID()
    const { decision, policy } = await reserveRegistration(this.redis, id, owner).catch(() => {
      throw rolloutUnavailable()
    })
    this.metrics.rolloutPolicy(policy)
    if (decision !== 'admitted') {
      // A winner can commit after our primary miss, even while its lease is busy.
      const winner = await replay?.()
      if (winner) return winner
    }
    if (decision === 'paused' || decision === 'cohort' || decision === 'capacity') {
      throw new OAuthError(
        429,
        'slow_down',
        'Registration deferred during rollout',
        {
          'Retry-After':
            decision === 'capacity' ? '21600' : String(this.randomSeconds(21_600, 43_200 + 1)),
        },
        `rollout_${decision}`,
      )
    }
    if (decision !== 'admitted') throw rolloutUnavailable()
    let duplicate = false
    try {
      const result = await write()
      duplicate = !result.created
      return result
    } finally {
      // An uncertain write burns its credit. The lease expires even if cleanup fails.
      try {
        await finishRegistration(this.redis, id, owner, duplicate)
      } catch {
        this.logger.warn('Registration lease cleanup failed')
      }
    }
  }
}

@ApiTags('Auth')
@Public()
@UseFilters(OAuthErrorFilter)
@Controller('.well-known')
export class RegistrationDiscoveryController {
  constructor(private readonly rollout: RegistrationRollout) {}
  @Get('ma-proxy-rollout')
  @Header('Cache-Control', 'public, max-age=60, s-maxage=60')
  @ApiServiceUnavailableResponse({ description: 'Policy unavailable. Respect Retry-After.' })
  @ApiOkResponse({
    schema: {
      type: 'object',
      required: Object.keys(paused),
      properties: {
        version: { type: 'integer', enum: [1] },
        enabled: { type: 'boolean' },
        admission_threshold: { type: 'integer', minimum: 0, maximum: 1000000 },
        check_interval_seconds: { type: 'integer', minimum: 300, maximum: 86400 },
      },
      example: paused,
    },
  })
  discover(): Promise<typeof paused> {
    return this.rollout.discovery()
  }
}
