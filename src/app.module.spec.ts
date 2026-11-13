import { readFileSync } from 'node:fs'
import { INestApplication, MiddlewareConsumer, Module, NestModule } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { pinoHttp } from 'pino-http'
import {
  applyGlobalMiddleware,
  AppModule,
  buildHeaderRedactPaths,
  buildPinoHttpOptions,
  buildVersionInfo,
  isRedactedLogHeader,
  readPackageVersion,
  removePoweredByHeader,
  defaultNoStore,
  redactLoggedPathCredentials,
  scrubSerializedRequest,
} from './app.module.js'
import { SECRETS } from './credentials/credential-catalog.js'
import { DENIED_CLIENT_HEADERS } from './credentials/credential-names.js'
import { REDACTED } from './credentials/redaction.js'

// A credential the CALLER supplied. The proxy refuses these with a 400 that
// names the parameter and never echoes the value, so this string must not
// survive anywhere in a log line either.
const CALLER_SECRET = 'SECRETVALUE123'
const CALLER_PASSWORD = 'HUNTER2SECRETPW'

// A configured app secret. test/setup-env.ts seeds every catalogued secret into
// process.env before any spec loads, so this is live as far as the redactor is
// concerned. Read back rather than hardcoded: a stale literal would assert
// against a string the redactor has never heard of, which passes for the wrong
// reason.
const APP_SECRET = process.env[SECRETS.acoustid_api_key.envVar] ?? ''

// Guards the above: an unset secret would make the assertions below vacuous.
if (APP_SECRET.length < 8) {
  throw new Error(
    `${SECRETS.acoustid_api_key.envVar} must be seeded for this spec to mean anything`,
  )
}

describe('scrubSerializedRequest', (): void => {
  it('removes a caller credential from the URL and keeps the parameter name', (): void => {
    const serialized = scrubSerializedRequest({
      url: `/v1/lrclib/api/search?track_name=x&authorization=${CALLER_SECRET}`,
    })

    expect(serialized.url).not.toContain(CALLER_SECRET)
    expect(serialized.url).toBe(`/v1/lrclib/api/search?track_name=x&authorization=${REDACTED}`)
  })

  it('removes a caller credential from the parsed query and keeps the parameter name', (): void => {
    const serialized = scrubSerializedRequest({
      query: { track_name: 'x', authorization: CALLER_SECRET },
    })

    expect(serialized.query).toEqual({ track_name: 'x', authorization: REDACTED })
  })

  it('removes the plaintext password of a refused login attempt', (): void => {
    const serialized = scrubSerializedRequest({
      url: `/v1/qobuz/user/login?username=a&password=${CALLER_PASSWORD}`,
      query: { username: 'a', password: CALLER_PASSWORD },
    })

    expect(JSON.stringify(serialized)).not.toContain(CALLER_PASSWORD)
    expect(serialized.query).toEqual({ username: 'a', password: REDACTED })
  })

  it('masks a configured app secret found in a parameter that is not deny-listed', (): void => {
    const serialized = scrubSerializedRequest({
      query: { track_name: `song ${APP_SECRET}` },
    })

    expect(serialized.query).toEqual({ track_name: `song ${REDACTED}` })
  })

  it('leaves a benign parameter untouched', (): void => {
    const serialized = scrubSerializedRequest({
      url: '/v1/lrclib/api/search?track_name=hello&artist_name=world',
      query: { track_name: 'hello', artist_name: 'world' },
    })

    expect(serialized.url).toBe('/v1/lrclib/api/search?track_name=hello&artist_name=world')
    expect(serialized.query).toEqual({ track_name: 'hello', artist_name: 'world' })
  })

  it('redacts a deny-listed parameter supplied as an array or a nested object', (): void => {
    const serialized = scrubSerializedRequest({
      query: { token: [CALLER_SECRET], outer: { api_key: CALLER_SECRET } },
    })

    expect(JSON.stringify(serialized)).not.toContain(CALLER_SECRET)
    expect(serialized.query).toEqual({ token: REDACTED, outer: { api_key: REDACTED } })
  })

  it('does not mutate the query object the request handlers see', (): void => {
    const query: Record<string, string> = { authorization: CALLER_SECRET }

    scrubSerializedRequest({ query })

    expect(query.authorization).toBe(CALLER_SECRET)
  })

  it('tolerates a request with no url and no query', (): void => {
    expect(scrubSerializedRequest({})).toEqual({})
  })
})

describe('redactLoggedPathCredentials', (): void => {
  it('L1 (path key in request log): masks a TheAudioDB v1 key segment', (): void => {
    // Music Assistant still sends its TheAudioDB key here. The guard refuses it
    // with a 400 and masks it in its own log line, but the request log wrote it.
    expect(
      redactLoggedPathCredentials(`/v1/theaudiodb/api/v1/json/${CALLER_SECRET}/search.php?s=cher`),
    ).toBe(`/v1/theaudiodb/api/v1/json/${REDACTED}/search.php?s=cher`)
  })

  it('L1 (path key in request log): masks the key in a spelling only the canonical form reveals', (): void => {
    const logged = redactLoggedPathCredentials(
      `/v1/theaudiodb/api%2Fv1%2FJSON/./${CALLER_SECRET}/search.php`,
    )

    expect(logged).not.toContain(CALLER_SECRET)
  })

  it('L1 (path key in request log): masks a refused provider spelling too', (): void => {
    // Routing answers this with a 404, but the request is still logged.
    expect(
      redactLoggedPathCredentials(`/v1/TheAudioDB/api/v1/json/${CALLER_SECRET}/x.php`),
    ).not.toContain(CALLER_SECRET)
  })

  it('leaves every other path alone', (): void => {
    for (const url of [
      '/v1/theaudiodb/api/v2/json/search/artist/cher',
      '/v1/lrclib/api/v1/json/abc/def',
      '/v1/nope/api/v1/json/abc/def',
      '/__heartbeat__',
    ]) {
      expect(redactLoggedPathCredentials(url)).toBe(url)
    }
  })
})

describe('buildHeaderRedactPaths', (): void => {
  it('covers every refused client header on the request and the response', (): void => {
    const paths = buildHeaderRedactPaths()

    for (const header of DENIED_CLIENT_HEADERS) {
      expect(paths).toContain(`req.headers["${header.toLowerCase()}"]`)
      expect(paths).toContain(`res.headers["${header.toLowerCase()}"]`)
    }
  })

  it('covers cookie and set-cookie, which the guard does not refuse', (): void => {
    const paths = buildHeaderRedactPaths()

    expect(paths).toContain('req.headers["cookie"]')
    expect(paths).toContain('res.headers["set-cookie"]')
  })
})

describe('buildPinoHttpOptions', (): void => {
  it('keeps the configured level, name and auto-logging behaviour', (): void => {
    const options = buildPinoHttpOptions({ autoLogging: false, level: 'warn', name: 'proxy' })

    expect(options.autoLogging).toBe(false)
    expect(options.level).toBe('warn')
    expect(options.name).toBe('proxy')
  })

  it('redacts whether or not auto-logging is on', (): void => {
    for (const autoLogging of [true, false]) {
      const options = buildPinoHttpOptions({ autoLogging, level: 'info', name: 'app' })

      expect(options.redact).toBeDefined()
      expect(options.serializers?.req).toBe(scrubSerializedRequest)
    }
  })
})

/** The subset of a log line this spec inspects. */
interface LoggedRequest {
  req: {
    url: string
    query: Record<string, string>
    headers: Record<string, string>
  }
}

describe('pino request logging', (): void => {
  it('writes no credential value to the log line', (): void => {
    const lines: string[] = []
    const destination = {
      /**
       * Collects one serialized log line.
       * @param message - The JSON line pino emitted.
       * @returns Nothing.
       */
      write(message: string): void {
        lines.push(message)
      },
    }
    const logger = pinoHttp(
      buildPinoHttpOptions({ autoLogging: true, level: 'info', name: 'app' }),
      destination,
    ).logger

    const headers: Record<string, string> = {
      authorization: `Bearer ${CALLER_SECRET}`,
      'x-api-key': CALLER_SECRET,
      cookie: `sessionid=${CALLER_SECRET}`,
      'user-agent': 'MusicAssistant/2.0',
    }
    logger.info(
      {
        req: {
          id: 1,
          method: 'GET',
          originalUrl: `/v1/lrclib/api/search?track_name=x&authorization=${CALLER_SECRET}`,
          query: { track_name: 'x', authorization: CALLER_SECRET },
          params: {},
          headers,
          socket: { remoteAddress: '127.0.0.1', remotePort: 51234 },
        },
      },
      'request completed',
    )

    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain(CALLER_SECRET)

    const entry = JSON.parse(lines[0]) as LoggedRequest
    expect(entry.req.url).toBe(`/v1/lrclib/api/search?track_name=x&authorization=${REDACTED}`)
    expect(entry.req.query).toEqual({ track_name: 'x', authorization: REDACTED })
    expect(entry.req.headers.authorization).toBe(REDACTED)
    expect(entry.req.headers['x-api-key']).toBe(REDACTED)
    expect(entry.req.headers.cookie).toBe(REDACTED)
    // Over-redaction would make the log useless; only credentials go.
    expect(entry.req.headers['user-agent']).toBe('MusicAssistant/2.0')
    // pino restores what it censored, so the live request is unchanged.
    expect(headers.authorization).toBe(`Bearer ${CALLER_SECRET}`)
  })

  it('L1 (path key in request log): writes neither the URL nor the route params with the key', (): void => {
    const lines: string[] = []
    const destination = {
      /**
       * Collects one serialized log line.
       * @param message - The JSON line pino emitted.
       * @returns Nothing.
       */
      write(message: string): void {
        lines.push(message)
      },
    }
    const logger = pinoHttp(
      buildPinoHttpOptions({ autoLogging: true, level: 'info', name: 'app' }),
      destination,
    ).logger

    const path = `api/v1/json/${CALLER_SECRET}/search.php`
    const params = { provider: 'theaudiodb', path: path.split('/') }
    logger.info(
      {
        req: {
          id: 1,
          method: 'GET',
          originalUrl: `/v1/theaudiodb/${path}?s=cher`,
          params,
          headers: {},
        },
      },
      'request completed',
    )

    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain(CALLER_SECRET)
    const entry = JSON.parse(lines[0]) as LoggedRequest & { req: { params?: unknown } }
    expect(entry.req.url).toBe(`/v1/theaudiodb/api/v1/json/${REDACTED}/search.php?s=cher`)
    expect(entry.req.params).toBeUndefined()
    // The live request's params are not the logger's to change.
    expect(params.path).toContain(CALLER_SECRET)
  })

  it('R4 (header folding): writes no credential value for a header spelled with an underscore', (): void => {
    const lines: string[] = []
    const destination = {
      /**
       * Collects one serialized log line.
       * @param message - The JSON line pino emitted.
       * @returns Nothing.
       */
      write(message: string): void {
        lines.push(message)
      },
    }
    const logger = pinoHttp(
      buildPinoHttpOptions({ autoLogging: true, level: 'info', name: 'app' }),
      destination,
    ).logger

    // `redact.paths` are literal, so none of these had a path covering them and
    // every one was written to the log verbatim, value and all.
    const headers: Record<string, string> = {
      api_key: CALLER_SECRET,
      x_auth_token: CALLER_SECRET,
      'user-agent': 'MusicAssistant/2.0',
    }
    logger.info({ req: { id: 1, method: 'GET', originalUrl: '/v1/lastfm/2.0/', headers } }, 'done')

    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain(CALLER_SECRET)

    const entry = JSON.parse(lines[0]) as LoggedRequest
    expect(entry.req.headers.api_key).toBe(REDACTED)
    expect(entry.req.headers.x_auth_token).toBe(REDACTED)
    expect(entry.req.headers['user-agent']).toBe('MusicAssistant/2.0')
    // The logger must not have touched the request the handlers still read.
    expect(headers.api_key).toBe(CALLER_SECRET)
  })
})

describe('buildVersionInfo', (): void => {
  it('reports the version from package.json rather than a hardcoded string', (): void => {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version: string }

    expect(readPackageVersion()).toBe(manifest.version)
    expect(buildVersionInfo().version).toBe(manifest.version)
  })

  it('reports the commit the deployment stamped into GIT_COMMIT', (): void => {
    expect(buildVersionInfo('abc123def456').commit).toBe('abc123def456')
  })

  it('falls back to dev when no commit is configured', (): void => {
    expect(buildVersionInfo(undefined).commit).toBe('dev')
    expect(buildVersionInfo('   ').commit).toBe('dev')
  })
})

describe('isRedactedLogHeader', (): void => {
  it('R4 (header folding): covers the separator spellings a literal redact path misses', (): void => {
    // pino's `redact.paths` are literal strings, so `req.headers["api-key"]`
    // does not cover `api_key`. Node lower-cases an inbound header name but
    // leaves `_` and `-` alone, so the two arrive as genuinely different keys
    // and the folding has to happen in the serializer instead.
    for (const name of ['api_key', 'Api_Key', 'x_api_key', 'proxy_authorization', 'client_key']) {
      expect(isRedactedLogHeader(name)).toBe(true)
    }
  })

  it('R4 (header folding): still covers cookie and set-cookie, which the guard does not refuse', (): void => {
    expect(isRedactedLogHeader('cookie')).toBe(true)
    expect(isRedactedLogHeader('set-cookie')).toBe(true)
    expect(isRedactedLogHeader('set_cookie')).toBe(true)
  })

  it('R4 (header folding): leaves the headers a real client sends alone', (): void => {
    for (const name of [
      'accept',
      'accept-language',
      'range',
      'user-agent',
      'host',
      'connection',
      'content-type',
    ]) {
      expect(isRedactedLogHeader(name)).toBe(false)
    }
  })
})

describe('scrubSerializedRequest headers', (): void => {
  it('R4 (header folding): removes the value of a folded credential header', (): void => {
    const serialized = scrubSerializedRequest({
      headers: { api_key: CALLER_SECRET, 'user-agent': 'MusicAssistant/2.0' },
    })

    expect(JSON.stringify(serialized)).not.toContain(CALLER_SECRET)
    expect(serialized.headers).toEqual({ api_key: REDACTED, 'user-agent': 'MusicAssistant/2.0' })
  })

  it('R4 (header folding): does not mutate the headers the request handlers see', (): void => {
    // pino-http's standard serializer reuses the live request's headers object,
    // so rewriting it in place would blank a header the proxy still reads.
    const headers: Record<string, string> = { x_auth_token: CALLER_SECRET }

    scrubSerializedRequest({ headers })

    expect(headers.x_auth_token).toBe(CALLER_SECRET)
  })

  it('tolerates a request with no headers', (): void => {
    expect(scrubSerializedRequest({})).toEqual({})
  })
})

describe('removePoweredByHeader', (): void => {
  it('removes the header and continues the chain', (): void => {
    const removed: string[] = []
    let advanced = false

    removePoweredByHeader(
      {} as unknown as Parameters<typeof removePoweredByHeader>[0],
      {
        removeHeader(name: string): void {
          removed.push(name)
        },
      } as unknown as Parameters<typeof removePoweredByHeader>[1],
      (): void => {
        advanced = true
      },
    )

    expect(removed).toEqual(['X-Powered-By'])
    expect(advanced).toBe(true)
  })

  it('is the middleware AppModule registers', (): void => {
    // Guards the wiring rather than the function: this is the half that used to
    // live in bootstrap(), where no spec could reach it.
    const applied: unknown[] = []
    const consumer = {
      apply(...middleware: unknown[]): { forRoutes: (...routes: unknown[]) => void } {
        applied.push(...middleware)
        return { forRoutes: (): void => {} }
      },
    } as unknown as MiddlewareConsumer

    new AppModule().configure(consumer)

    expect(applied).toContain(removePoweredByHeader)
    expect(applied).toContain(defaultNoStore)
  })
})

/** A throwaway module carrying the exact global middleware wiring AppModule uses. */
@Module({})
class PoweredByProbeModule implements NestModule {
  /**
   * Applies the shared global middleware.
   * @param consumer - Nest's middleware consumer.
   * @returns Nothing.
   */
  configure(consumer: MiddlewareConsumer): void {
    applyGlobalMiddleware(consumer)
  }
}

describe('x-powered-by', (): void => {
  let app: INestApplication

  beforeAll(async (): Promise<void> => {
    const moduleRef = await Test.createTestingModule({ imports: [PoweredByProbeModule] }).compile()
    app = moduleRef.createNestApplication()
    await app.init()
  })

  afterAll(async (): Promise<void> => {
    await app.close()
  })

  it('is absent from a real response, so the setting has a regression test at last', async (): Promise<void> => {
    // This used to be `app.disable('x-powered-by')` inside bootstrap(), which no
    // spec runs. Asserting on a live response proves both that the wildcard
    // route matcher is valid under Nest 11 and that Express's own init
    // middleware has already set the header by the time ours removes it.
    const response = await request(app.getHttpServer()).get('/anything-at-all')

    expect(response.headers['x-powered-by']).toBeUndefined()
  })
})
