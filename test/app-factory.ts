import type { INestApplication } from '@nestjs/common'
import { Test, type TestingModule } from '@nestjs/testing'
import RedisMock from 'ioredis-mock'
import { AppModule, createHttpAdapter } from '../src/app.module.js'
import { InMemoryRegistrationsRepository } from '../src/db/in-memory-registrations.repository.js'
import { REGISTRATIONS_REPOSITORY } from '../src/db/registrations.repository.js'
import type { FetchFn } from '../src/proxy/upstream-client.js'
import { UPSTREAM_FETCH } from '../src/proxy/upstream-client.js'
import { REDIS_CLIENT, STATE_REDIS_CLIENT } from '../src/redis/redis.constants.js'

/** What a spec may supply in place of the defaults. */
export interface TestAppOptions {
  /** The fake upstream. Required: nothing may reach a real provider. */
  upstreamFetch: FetchFn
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
  const redis = new RedisMock()
  const stateRedis = new RedisMock({ port: 6380 })
  const registrations = new InMemoryRegistrationsRepository()

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(REDIS_CLIENT)
    .useValue(redis)
    .overrideProvider(STATE_REDIS_CLIENT)
    .useValue(stateRedis)
    .overrideProvider(REGISTRATIONS_REPOSITORY)
    .useValue(registrations)
    .overrideProvider(UPSTREAM_FETCH)
    .useValue(options.upstreamFetch)
    .compile()

  // The production adapter, so specs exercise the routing production runs
  // (case-sensitive), not Express's default.
  const app = moduleRef.createNestApplication(createHttpAdapter())
  await app.init()

  return { app, moduleRef, redis, stateRedis, registrations }
}
