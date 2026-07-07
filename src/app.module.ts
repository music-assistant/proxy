import { Module } from '@nestjs/common'
import { APP_FILTER } from '@nestjs/core'
import { ConfigModule, ConfigService } from '@nestjs/config'
import { SentryModule, SentryGlobalFilter } from '@sentry/nestjs/setup'
import { LoggerModule } from 'nestjs-pino'
import { validate } from './config/config-validation.js'
import { RedisModule } from './redis/redis.module.js'
import { RedisCacheService } from './redis/redis-cache.service.js'
import { ProxyModule } from './proxy/proxy.module.js'
import { MetricsModule } from './metrics/metrics.module.js'
import { HealthControllerConfigParams, HealthModule } from './health/health.module.js'

@Module({
  imports: [
    // Must come first so Sentry wraps everything else.
    SentryModule.forRoot(),
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      cache: true, // Cache the configuration for better performance
      validate, // Validate environment variables using class-validator
    }),
    LoggerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: async (configService: ConfigService) => ({
        pinoHttp: {
          autoLogging: configService.get<string>('NODE_ENV') === 'development',
          level: configService.get<string>('LOG_LEVEL') || 'error',
          name: configService.get<string>('LOG_NAME') || 'app',
        },
      }),
    }),
    RedisModule,
    ProxyModule,
    MetricsModule,
    HealthModule.forRootAsync({
      imports: [RedisModule],
      inject: [RedisCacheService],
      useFactory: (redis: RedisCacheService): HealthControllerConfigParams => ({
        version: { version: '0.1.0', commit: 'dev' },
        extraHealthData: async (): Promise<Record<string, string>> => ({
          redis: (await redis.ping()) ? 'ok' : 'down',
        }),
      }),
    }),
  ],
  providers: [
    {
      // Reports unhandled exceptions to Sentry, then delegates to the default
      // Nest exception handling (clients still get the generic 500 body).
      provide: APP_FILTER,
      useClass: SentryGlobalFilter,
    },
  ],
})
export class AppModule {}
