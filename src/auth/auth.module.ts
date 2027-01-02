import {
  Global,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  RequestMethod,
} from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import {
  RegisterAddressLimitMiddleware,
  TokenAddressLimitMiddleware,
} from './address-limit.middleware.js'
import { AuthKeyService } from './auth-key.service.js'
import { AuthStateService } from './auth-state.service.js'
import { AuthController } from './auth.controller.js'
import { AuthService } from './auth.service.js'
import { registerBodyParser, tokenBodyParser } from './body-parsers.js'
import { IpHashService } from './ip-hash.service.js'
import { IpLimiterService, ipLimitersProvider } from './ip-limiter.service.js'
import { ProxyTokenGuard } from './proxy-token.guard.js'
import { RegistrationRollout, RegistrationDiscoveryController } from './registration-rollout.js'

/**
 * Registration, token issue and the global token guard. Global so the auth
 * state (outage clock) is reachable from the heartbeat.
 */
@Global()
@Module({
  controllers: [AuthController, RegistrationDiscoveryController],
  providers: [
    RegistrationRollout,
    AuthKeyService,
    AuthService,
    AuthStateService,
    IpHashService,
    IpLimiterService,
    ipLimitersProvider,
    // Deny by default: every route needs a proxy token unless it is @Public().
    { provide: APP_GUARD, useClass: ProxyTokenGuard },
  ],
  exports: [AuthKeyService, AuthStateService],
})
export class AuthModule implements NestModule {
  /**
   * Mounts the only body parsers in the app, each on its one route. The app
   * is created with `bodyParser: false`, so nothing else parses a body.
   * @param consumer - Nest's middleware consumer.
   */
  configure(consumer: MiddlewareConsumer): void {
    // The address limit is charged first, so a body the parser refuses still
    // counts, and a caller over its limit costs no parsing at all.
    consumer
      .apply(RegisterAddressLimitMiddleware, registerBodyParser())
      .forRoutes({ path: 'register', method: RequestMethod.POST })
    consumer
      .apply(TokenAddressLimitMiddleware, tokenBodyParser())
      .forRoutes({ path: 'token', method: RequestMethod.POST })
  }
}
