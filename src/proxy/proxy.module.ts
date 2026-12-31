import { SpotifyBatch } from './spotify-batch.js'
import { Module } from '@nestjs/common'
import { RedisModule } from '../redis/redis.module.js'
import { CredentialsModule } from '../credentials/credentials.module.js'
import { BudgetModule } from '../budget/budget.module.js'
import { MintingModule } from '../minting/minting.module.js'
import { ProviderConfigService } from '../config/provider-config.js'
import { ProxyController } from './proxy.controller.js'
import { ProxyService } from './proxy.service.js'
import { CacheKeyService } from './cache-key.service.js'
import { CoolDownService } from './cool-down.service.js'
import { SingleFlightService } from './single-flight.service.js'
import { UpstreamClient } from './upstream-client.js'
import { AggregateController } from '../aggregate/aggregate.controller.js'
import { AggregateService } from '../aggregate/aggregate.service.js'
import { paceLimitersProvider, UpstreamPacer } from './upstream-pacer.js'

@Module({
  // CredentialsModule and MintingModule are @Global, but are imported here
  // explicitly so the proxy never depends on some other module having pulled
  // them in first.
  imports: [RedisModule, CredentialsModule, BudgetModule, MintingModule],
  // The aggregate first: its route must be matched before the catch-all
  // `:provider/*path`, and routes are matched in the order they are registered.
  controllers: [AggregateController, ProxyController],
  providers: [
    ProxyService,
    SpotifyBatch,
    AggregateService,
    CacheKeyService,
    CoolDownService,
    SingleFlightService,
    UpstreamClient,
    UpstreamPacer,
    paceLimitersProvider,
    ProviderConfigService,
    // UPSTREAM_FETCH comes from the global MintingModule, shared with the token
    // exchanges.
  ],
  exports: [ProxyService, SpotifyBatch],
})
export class ProxyModule {}
