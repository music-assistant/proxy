import type { INestApplication, Type } from '@nestjs/common'
import { Test, type TestingModule } from '@nestjs/testing'
import RedisMock from 'ioredis-mock'
import { AppModule, createHttpAdapter, HTTP_APP_OPTIONS } from '../src/app.module.js'
import {
  buildMemoryIpLimiters,
  IP_LIMITERS,
  readIpLimitSettings,
} from '../src/auth/ip-limiter.service.js'
import { ConfigService } from '@nestjs/config'
import {
  BUDGET_LIMITERS,
  buildMemoryBudgetLimiters,
  readBudgetSettings,
} from '../src/budget/budget-limiters.js'
import { InMemoryRegistrationsRepository } from '../src/db/in-memory-registrations.repository.js'
import { REGISTRATIONS_REPOSITORY } from '../src/db/registrations.repository.js'
import type { FetchFn } from '../src/proxy/upstream-client.js'
import { UPSTREAM_FETCH } from '../src/proxy/upstream-client.js'
import { REDIS_CLIENT, STATE_REDIS_CLIENT } from '../src/redis/redis.constants.js'

/** The last ioredis-mock port pair handed out. */
let mockPort = 16_000

/** What a spec may supply in place of the defaults. */
export interface TestAppOptions {
  /** The fake upstream. Required: nothing may reach a real provider. */
  upstreamFetch: FetchFn
  /** Extra controllers mounted beside AppModule's, e.g. to probe the global guard. */
  controllers?: Type<unknown>[]
}

/** A running app on fakes, plus handles to every fake. */
export interface TestApp {
  app: INestApplication
  moduleRef: TestingModule
  /** The cache store. */
  redis: InstanceType<typeof RedisMock>
  /** The state store; a separate keyspace from the cache, as in production. */
  stateRedis: InstanceType<typeof RedisMock>
  /** The registrations table; set `failure` to simulate an outage or overload. */
  registrations: InMemoryRegistrationsRepository
}

/**
 * Compiles the full AppModule with every external dependency replaced by a fake.
 *
 * The one place the default suite's overrides live, so a dependency added to the
 * app is added here once instead of in every spec that boots it. A missed
 * override does not go unnoticed: test/block-network.ts refuses everything but
 * loopback, and test/setup-env.ts points the real clients at loopback ports that
 * nothing in the default suite listens on.
 *
 * ioredis-mock instances share one keyspace per host and port, so the state
 * store gets its own port to keep the two stores apart.
 * @param options - The fake upstream.
 * @returns The initialised app and its fakes; close `app` in afterAll.
 */
export async function createTestApp(options: TestAppOptions): Promise<TestApp> {
  // A port pair of its own per app: ioredis-mock shares one keyspace per
  // host:port, so two apps in one file would otherwise share jti, queue and
  // revoked state without anyone noticing.
  mockPort += 2
  const redis = new RedisMock({ port: mockPort })
  const stateRedis = new RedisMock({ port: mockPort + 1 })
  const registrations = new InMemoryRegistrationsRepository()

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
    controllers: options.controllers ?? [],
  })
    .overrideProvider(REDIS_CLIENT)
    .useValue(redis)
    .overrideProvider(STATE_REDIS_CLIENT)
    .useValue(stateRedis)
    .overrideProvider(REGISTRATIONS_REPOSITORY)
    .useValue(registrations)
    .overrideProvider(UPSTREAM_FETCH)
    .useValue(options.upstreamFetch)
    // The same limits, in process memory: the state store here is ioredis-mock.
    .overrideProvider(IP_LIMITERS)
    .useFactory({
      factory: (configService: ConfigService) =>
        buildMemoryIpLimiters(readIpLimitSettings(configService)),
      inject: [ConfigService],
    })
    .overrideProvider(BUDGET_LIMITERS)
    .useFactory({
      factory: (configService: ConfigService) =>
        buildMemoryBudgetLimiters(readBudgetSettings(configService)),
      inject: [ConfigService],
    })
    .compile()

  // The production adapter, so specs exercise the routing production runs
  // (case-sensitive), not Express's default.
  const app = moduleRef.createNestApplication(createHttpAdapter(), HTTP_APP_OPTIONS)
  await app.init()

  return { app, moduleRef, redis, stateRedis, registrations }
}
