import { Global, Inject, Module, OnModuleDestroy } from '@nestjs/common'
import { ConfigModule, ConfigService } from '@nestjs/config'
import { Redis } from 'ioredis'
import { RedisCacheService } from './redis-cache.service.js'
import { REDIS_CLIENT } from './redis.constants.js'

@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: REDIS_CLIENT,
      inject: [ConfigService],
      useFactory: (configService: ConfigService): Redis => {
        const url = configService.getOrThrow<string>('REDIS_URL')
        return new Redis(url, {
          lazyConnect: false,
          maxRetriesPerRequest: 2,
        })
      },
    },
    RedisCacheService,
  ],
  exports: [REDIS_CLIENT, RedisCacheService],
})
/** Global module providing the shared ioredis client and cache service. */
export class RedisModule implements OnModuleDestroy {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** Closes the Redis connection gracefully on application shutdown. */
  async onModuleDestroy(): Promise<void> {
    await this.redis.quit()
  }
}
