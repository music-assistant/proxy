import { CacheWriter } from './cache-writer.js'
import { MetricsService } from '../metrics/metrics.service.js'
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

/**
 * Observe each state command once, including commands re-sent after reconnect.
 * @param client Worker state connection.
 * @param metrics Worker registry owner.
 */
export function observeStateCommands(client: Redis, metrics: MetricsService): void {
  const send = client.sendCommand.bind(client)
  const watched = new WeakSet<object>()
  client.sendCommand = (command, stream): unknown => {
    if (!watched.has(command)) {
      watched.add(command)
      // A defined script adopts the retry's promise on NOSCRIPT. The retry
      // passes through sendCommand itself, so only count its own failure.
      let cacheMiss: Error | undefined
      if (command.name === 'evalsha') {
        const reject = command.reject
        command.reject = (error: Error): void => {
          if (error.message.includes('NOSCRIPT')) cacheMiss = error
          reject.call(command, error)
        }
      }
      void command.promise.catch((error: unknown): void => {
        if (!cacheMiss || cacheMiss === error) metrics.storeError('state', 'command')
      })
    }
    return send(command, stream)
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
      inject: [ConfigService, MetricsService],
      useFactory: (configService: ConfigService, metrics: MetricsService): Redis => {
        const client = createClient(configService.getOrThrow<string>('STATE_REDIS_URL'), 'state')
        observeStateCommands(client, metrics)
        return client
      },
    },
    RedisCacheService,
    CacheWriter,
    StateRedisService,
  ],
  exports: [CacheWriter, REDIS_CLIENT, STATE_REDIS_CLIENT, RedisCacheService, StateRedisService],
})
/** Global module providing the cache and state ioredis clients. */
export class RedisModule implements OnApplicationShutdown {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Inject(STATE_REDIS_CLIENT) private readonly stateRedis: Redis,
    private readonly writer: CacheWriter,
  ) {}

  /**
   * Closes both Redis connections, each independently. In
   * `onApplicationShutdown`, not `onModuleDestroy`: that is after the HTTP
   * server has drained (HttpDrainService), so no request finds them closed.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.writer.sealAndDrain()
    await Promise.all([closeClient(this.redis), closeClient(this.stateRedis)])
  }
}
