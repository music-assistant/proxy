import { Global, Inject, Logger, Module, OnApplicationShutdown } from '@nestjs/common'
import { ConfigModule, ConfigService } from '@nestjs/config'
import { Redis } from 'ioredis'
import { RedisCacheService } from './redis-cache.service.js'
import { REDIS_CLIENT, STATE_REDIS_CLIENT } from './redis.constants.js'
import { StateRedisService } from './state-redis.service.js'
import { describeRedisError } from './redis-errors.js'

const logger = new Logger('RedisModule')

/** Deadline for any one state-store command. */
export const STATE_COMMAND_TIMEOUT_MS = 1000

/**
 * Deadline for any one cache command. Generous, because a read may carry a
 * body of MAX_CACHEABLE_BYTES; its job is only to stop a hung server holding
 * requests forever.
 */
export const CACHE_COMMAND_TIMEOUT_MS = 5000

/**
 * Builds an ioredis client with the options both stores share.
 *
 * The `error` listener matters: without one, ioredis prints every connection
 * error straight to the console, outside pino and the redaction policy. While a
 * store is down ioredis keeps retrying and emitting, so only the first error of
 * an outage, and each change of error, is logged; `ready` resets that.
 * @param url - The connection string. Never logged.
 * @param store - Which store this is, for the log.
 * @returns A client that connects immediately.
 */
function createClient(url: string, store: 'cache' | 'state'): Redis {
  // The state store holds small counters and markers, so every command should
  // answer within milliseconds. A deadline turns a hung server (socket open,
  // nothing answering) into a prompt error: callers fall back to their
  // insurance limiters and the heartbeat reports it, instead of waiting forever.
  // maxRetriesPerRequest bounds reconnects only, not a command in flight.
  //
  // The cache gets a deadline too, a longer one: without it a hung cache holds
  // every proxied request in its first read, and each single-flight leader
  // holds its joiners with it. A timed-out read is a cache fault like any
  // other: the request goes on as a miss.
  const client = new Redis(url, {
    lazyConnect: false,
    maxRetriesPerRequest: 2,
    commandTimeout: store === 'state' ? STATE_COMMAND_TIMEOUT_MS : CACHE_COMMAND_TIMEOUT_MS,
  })
  let lastLogged: string | undefined
  client.on('error', (error: unknown): void => {
    const description = describeRedisError(error)
    if (description !== lastLogged) {
      lastLogged = description
      logger.warn(`${store} Redis connection error: ${description}`)
    }
  })
  client.on('ready', (): void => {
    if (lastLogged !== undefined) {
      logger.log(`${store} Redis connection restored`)
      lastLogged = undefined
    }
  })
  return client
}

/** How long a graceful QUIT may take at shutdown before the socket is dropped. */
export const CLOSE_TIMEOUT_MS = 2000

/**
 * Closes a client gracefully, or forcibly when it cannot be closed gracefully:
 * QUIT fails while the server is unreachable, and may not answer in time
 * while it is connected but stalled. Bounded, so one stuck store cannot hold
 * a SIGTERM, and with it a rolling restart, open for long.
 * @param client - The client to close.
 * @param timeoutMs - The deadline for QUIT.
 * @returns Nothing; never rejects.
 */
export async function closeClient(
  client: Pick<Redis, 'quit' | 'disconnect'>,
  timeoutMs: number = CLOSE_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<'timeout'>((resolve): void => {
    timer = setTimeout((): void => resolve('timeout'), timeoutMs)
  })
  try {
    const outcome = await Promise.race([client.quit(), deadline])
    if (outcome === 'timeout') {
      client.disconnect()
    }
  } catch {
    client.disconnect()
  } finally {
    clearTimeout(timer)
  }
}

@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: REDIS_CLIENT,
      inject: [ConfigService],
      useFactory: (configService: ConfigService): Redis =>
        createClient(configService.getOrThrow<string>('REDIS_URL'), 'cache'),
    },
    {
      provide: STATE_REDIS_CLIENT,
      inject: [ConfigService],
      useFactory: (configService: ConfigService): Redis =>
        createClient(configService.getOrThrow<string>('STATE_REDIS_URL'), 'state'),
    },
    RedisCacheService,
    StateRedisService,
  ],
  exports: [REDIS_CLIENT, STATE_REDIS_CLIENT, RedisCacheService, StateRedisService],
})
/** Global module providing the cache and state ioredis clients. */
export class RedisModule implements OnApplicationShutdown {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Inject(STATE_REDIS_CLIENT) private readonly stateRedis: Redis,
  ) {}

  /**
   * Closes both Redis connections, each independently. In
   * `onApplicationShutdown`, not `onModuleDestroy`: that is after the HTTP
   * server has drained (HttpDrainService), so no request finds them closed.
   */
  async onApplicationShutdown(): Promise<void> {
    await Promise.all([closeClient(this.redis), closeClient(this.stateRedis)])
  }
}
