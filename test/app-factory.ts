import { installHttpMetrics } from '../src/metrics/http-metrics.js'
import type { INestApplication, Type } from '@nestjs/common'
import { Test, type TestingModule, type TestingModuleBuilder } from '@nestjs/testing'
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
import {
  buildMemoryFleetLimiters,
  FLEET_LIMITERS,
  readFleetCapSettings,
} from '../src/budget/fleet-cap.js'
import { InMemoryRegistrationsRepository } from '../src/db/in-memory-registrations.repository.js'
import { REGISTRATIONS_REPOSITORY } from '../src/db/registrations.repository.js'
import { CoolDownService } from '../src/proxy/cool-down.service.js'
import type { FetchFn } from '../src/proxy/upstream-client.js'
import { UPSTREAM_FETCH } from '../src/proxy/upstream-client.js'
import { buildMemoryPaceLimiters, PACE_LIMITERS } from '../src/proxy/upstream-pacer.js'
import { MINTERS } from '../src/minting/minter-definitions.js'
import { MinterRegistry } from '../src/minting/minter.registry.js'
import { REDIS_CLIENT, STATE_REDIS_CLIENT } from '../src/redis/redis.constants.js'

/** The last ioredis-mock port pair handed out. */
let mockPort = 16_000

/** What a spec may supply in place of the defaults. */
export interface TestAppOptions {
  /** The fake upstream. Required: nothing may reach a real provider. */
  upstreamFetch: FetchFn
  /**
   * The fake token endpoints the minters POST to. Defaults to issuing a token
   * (`fakeTokenEndpoint`) so every minted provider has one.
   */
  tokenFetch?: FetchFn
  /** Extra controllers mounted beside AppModule's, e.g. to probe the global guard. */
  controllers?: Type<unknown>[]
  /**
   * Further overrides on top of the defaults, for a spec that needs to swap one
   * more provider (a minter clock, a provider configuration).
   */
  overrides?: (builder: TestingModuleBuilder) => TestingModuleBuilder
  /**
   * Another app whose stores this one shares, as two workers of one
   * deployment share the cache, the state store and the database. Each app
   * still has its own connections, limiters and in-process state.
   */
  sharedWith?: TestApp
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
  /** The ioredis-mock port of the cache store; the state store is the next one. */
  storePort: number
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
  //
  // An app that shares another's stores takes that app's ports instead, with
  // clients of its own: closing one worker must not close the other's.
  mockPort += 2
  const storePort = options.sharedWith?.storePort ?? mockPort
  const redis = new RedisMock({ port: storePort })
  const stateRedis = new RedisMock({ port: storePort + 1 })
  const registrations = options.sharedWith?.registrations ?? new InMemoryRegistrationsRepository()

  const moduleRef = await applyOverrides(
    options,
    Test.createTestingModule({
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
      .useValue(
        withTokenEndpoints(options.upstreamFetch, options.tokenFetch ?? fakeTokenEndpoint()),
      )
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
      .overrideProvider(FLEET_LIMITERS)
      .useFactory({
        factory: (configService: ConfigService) =>
          buildMemoryFleetLimiters(readFleetCapSettings(configService)),
        inject: [ConfigService],
      })
      .overrideProvider(PACE_LIMITERS)
      .useFactory({ factory: buildMemoryPaceLimiters }),
  ).compile()

  // The production adapter, so specs exercise the routing production runs
  // (case-sensitive), not Express's default.
  const app = moduleRef.createNestApplication(createHttpAdapter(), HTTP_APP_OPTIONS)
  installHttpMetrics(app)
  await app.init()
  // Specs call sync() when they need another worker's cool-downs: a tick
  // racing a spec's reset of the stores could carry a rest into the next test.
  app.get(CoolDownService).onApplicationShutdown()
  await mintersSettled(app.get(MinterRegistry))

  return { app, moduleRef, redis, stateRedis, registrations, storePort }
}

/**
 * Ends every provider's cool-down, in the state store and in this app's own
 * view, so a rest one test started cannot hold back the next.
 * @param app - The app.
 * @returns Nothing.
 */
export async function clearCoolDowns(app: INestApplication): Promise<void> {
  const stateRedis: InstanceType<typeof RedisMock> = app.get(STATE_REDIS_CLIENT)
  const keys = await stateRedis.keys('cooldown:*')
  if (keys.length > 0) {
    await stateRedis.del(...keys)
  }
  ;(app.get(CoolDownService) as unknown as { coolUntil: Map<string, number> }).coolUntil.clear()
}

/** How long createTestApp waits for the boot-time token exchanges. */
const MINTERS_SETTLE_MS = 2000

/**
 * Waits for the boot-time token exchanges, so a spec's first request to spotify
 * or tidal does not race the first token. Bounded by wall-clock time and
 * silent: a spec whose fake token endpoint never answers gets its app after
 * the deadline, and one that fails on purpose settles at once (`no-token`).
 * @param minters - The app's minter registry.
 */
async function mintersSettled(minters: MinterRegistry): Promise<void> {
  const deadline = Date.now() + MINTERS_SETTLE_MS
  while (Object.values(minters.states()).includes('refreshing') && Date.now() < deadline) {
    await new Promise((resolve): void => void setTimeout(resolve, 1))
  }
}

/** The token endpoint URLs the minters POST to. */
const TOKEN_URLS = new Set(Object.values(MINTERS).map((minter): string => minter.tokenUrl))

/**
 * Routes the minters' token requests to `tokenFetch` and everything else to the
 * spec's upstream fake.
 * @param upstreamFetch - The spec's fake for proxied requests.
 * @param tokenFetch - The fake token endpoints.
 * @returns One fetch for UPSTREAM_FETCH.
 */
export function withTokenEndpoints(upstreamFetch: FetchFn, tokenFetch: FetchFn): FetchFn {
  return (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return TOKEN_URLS.has(url) ? tokenFetch(input, init) : upstreamFetch(input, init)
  }
}

/**
 * A token endpoint that issues a fresh token on every exchange.
 * @param options - `expiresIn` for the issued tokens (default 3600); `tokens`
 *   collects every token issued, so a spec can look for it where it must not be.
 * @returns The fake.
 */
export function fakeTokenEndpoint(
  options: { expiresIn?: number; tokens?: string[] } = {},
): FetchFn {
  let issued = 0
  return async (): Promise<Response> => {
    issued += 1
    const token = `test-minted-token-${issued}-${Math.random().toString(36).slice(2)}`
    options.tokens?.push(token)
    return new Response(
      JSON.stringify({
        access_token: token,
        token_type: 'Bearer',
        expires_in: options.expiresIn ?? 3600,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
}

/**
 * Applies a spec's extra overrides, if any.
 * @param options - The spec's options.
 * @param builder - The builder with the defaults applied.
 * @returns The builder.
 */
function applyOverrides(
  options: TestAppOptions,
  builder: TestingModuleBuilder,
): TestingModuleBuilder {
  return options.overrides === undefined ? builder : options.overrides(builder)
}
