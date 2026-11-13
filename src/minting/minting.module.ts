import { Global, Module } from '@nestjs/common'
import type { MinterKey } from '../credentials/credential.types.js'
import { type FetchFn, UPSTREAM_FETCH } from '../proxy/upstream-client.js'
import { SYSTEM_CLOCK } from './client-credentials.minter.js'
import { MINTER_CLOCK, MINTERS_IN_USE, MinterRegistry, mintersInUse } from './minter.registry.js'
import { PROVIDERS } from '../providers/provider-registry.js'
import { TokenEndpointClient } from './token-endpoint.client.js'

/**
 * The proxy's own upstream app tokens, and the one fetch every upstream call
 * goes through. UPSTREAM_FETCH lives here, globally, so the proxied requests
 * and the token exchanges share it, and a spec that overrides it fakes both.
 */
@Global()
@Module({
  providers: [
    TokenEndpointClient,
    MinterRegistry,
    { provide: MINTER_CLOCK, useValue: SYSTEM_CLOCK },
    {
      provide: MINTERS_IN_USE,
      useFactory: (): MinterKey[] => mintersInUse(Object.values(PROVIDERS)),
    },
    {
      provide: UPSTREAM_FETCH,
      useFactory: (): FetchFn => (input, init) => fetch(input, init),
    },
  ],
  exports: [MinterRegistry, UPSTREAM_FETCH],
})
export class MintingModule {}
