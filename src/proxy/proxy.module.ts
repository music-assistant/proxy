import { Module } from '@nestjs/common'
import { RedisModule } from '../redis/redis.module.js'
import { ProviderConfigService } from '../config/provider-config.js'
import { ProxyController } from './proxy.controller.js'
import { ProxyService } from './proxy.service.js'
import { CacheKeyService } from './cache-key.service.js'
import { SingleFlightService } from './single-flight.service.js'
import { FetchFn, UpstreamClient, UPSTREAM_FETCH } from './upstream-client.js'

@Module({
  imports: [RedisModule],
  controllers: [ProxyController],
  providers: [
    ProxyService,
    CacheKeyService,
    SingleFlightService,
    UpstreamClient,
    ProviderConfigService,
    {
      provide: UPSTREAM_FETCH,
      useFactory: (): FetchFn => (input, init) => fetch(input, init),
    },
  ],
  exports: [ProxyService],
})
export class ProxyModule {}
