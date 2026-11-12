import { Module } from '@nestjs/common'
import { RedisModule } from '../redis/redis.module.js'
import { CredentialsModule } from '../credentials/credentials.module.js'
import { BudgetModule } from '../budget/budget.module.js'
import { ProviderConfigService } from '../config/provider-config.js'
import { ProxyController } from './proxy.controller.js'
import { ProxyService } from './proxy.service.js'
import { CacheKeyService } from './cache-key.service.js'
import { SingleFlightService } from './single-flight.service.js'
import { FetchFn, UpstreamClient, UPSTREAM_FETCH } from './upstream-client.js'

@Module({
  // CredentialsModule is @Global, but is imported here explicitly so the proxy
  // never depends on some other module having pulled it in first.
  imports: [RedisModule, CredentialsModule, BudgetModule],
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
