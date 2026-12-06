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
  censorHeader,
  buildVersionInfo,
  isRedactedLogHeader,
  readPackageVersion,
  removePoweredByHeader,
  defaultNoStore,
  scrubSerializedRequest,
  setLogPathHeader,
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
    expect(serialized.url).toBe(`/v1/lrclib/api/search?track_name=<v>&authorization=${REDACTED}`)
  })

  it('drops the parsed query, which repeats the URL', (): void => {
    const serialized = scrubSerializedRequest({
      query: { track_name: 'x', authorization: CALLER_SECRET },
    })

    expect(serialized.query).toBeUndefined()
  })

  it('removes the plaintext password of a refused login attempt', (): void => {
    const serialized = scrubSerializedRequest({
      url: `/v1/qobuz/user/login?username=a&password=${CALLER_PASSWORD}`,
      query: { username: 'a', password: CALLER_PASSWORD },
    })

    expect(JSON.stringify(serialized)).not.toContain(CALLER_PASSWORD)
    expect(serialized.url).toBe(`/v1/qobuz/<id>/<id>?<v>&password=${REDACTED}`)
  })

  it('drops a parameter name it does not know, such as a configured secret', (): void => {
    const serialized = scrubSerializedRequest({
      url: `/v1/lrclib/api/get?${APP_SECRET}=1&track_name=song%20${APP_SECRET}`,
    })

    expect(serialized.url).toBe('/v1/lrclib/api/get?<v>&track_name=<v>')
  })

  it('keeps the endpoint words and parameter names, and drops ids, search terms and values', (): void => {
    for (const [url, logged] of [
      [
        '/v1/spotify/v1/albums/4aawyAB9vmqN3uQ7FjRGTy/tracks?market=NL&limit=50',
        '/v1/spotify/v1/albums/<id>/tracks?market=<v>&limit=<v>',
      ],
      [
        '/v1/theaudiodb/api/v2/json/search/album/folklore',
        '/v1/theaudiodb/api/v2/json/search/<id>/<id>',
      ],
      [
        '/v1/lastfm/2.0/?method=artist.getInfo&artist=Cher&format=json',
        '/v1/lastfm/2.0/?method=<v>&artist=<v>&format=<v>',
      ],
    ]) {
      expect(scrubSerializedRequest({ url }).url).toBe(logged)
    }
  })

  it('drops a credential nested in a percent-encoded query value', (): void => {
    const nested = encodeURIComponent(`https://example.com/a?access_token=${CALLER_SECRET}`)

    const serialized = scrubSerializedRequest({
      url: `/v1/aggregate/artist?url=${nested}`,
      query: { url: `https://example.com/a?access_token=${CALLER_SECRET}` },
    })

    expect(JSON.stringify(serialized)).not.toContain(CALLER_SECRET)
    expect(serialized.url).toBe('/v1/aggregate/artist?url=<v>')
  })

  it('L1 (path key in request log): drops a TheAudioDB v1 key segment in any spelling', (): void => {
    // Music Assistant still sends its TheAudioDB key here. The guard refuses it
    // with a 400 and masks it in its own log line, but the request log wrote it.
    for (const url of [
      `/v1/theaudiodb/api/v1/json/${CALLER_SECRET}/search.php?s=cher`,
      `/v1/theaudiodb/api%2Fv1%2FJSON/./${CALLER_SECRET}/search.php`,
      // Routing answers this spelling with a 404, but the request is still logged.
      `/v1/TheAudioDB/api/v1/json/${CALLER_SECRET}/x.php`,
    ]) {
      expect(scrubSerializedRequest({ url }).url).not.toContain(CALLER_SECRET)
    }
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

  it("covers the response's X-Log-Path, which repeats the request URL unmasked", (): void => {
    expect(buildHeaderRedactPaths()).toContain('res.headers["x-log-path"]')
  })

  it('covers the validators and the file name an upstream may build from the item', (): void => {
    const paths = buildHeaderRedactPaths()

    expect(paths).toContain('res.headers["etag"]')
    expect(paths).toContain('res.headers["content-disposition"]')
    expect(paths).toContain('req.headers["if-none-match"]')
    expect(paths).toContain('req.headers["if-modified-since"]')
    expect(paths).toContain('req.headers["if-unmodified-since"]')
  })

  it('keeps the media type of a Content-Type and drops its parameters', (): void => {
    expect(buildHeaderRedactPaths()).toContain('res.headers["content-type"]')

    const path = ['res', 'headers', 'content-type']
    expect(censorHeader('application/octet-stream; name="folklore.mp3"', path)).toBe(
      'application/octet-stream',
    )
    expect(censorHeader('Application/JSON; charset=utf-8', path)).toBe('application/json')
    expect(censorHeader('folklore.mp3', path)).toBe(REDACTED)
    expect(censorHeader('text/html folklore', path)).toBe(REDACTED)
    expect(censorHeader(['text/html', 'folklore'], path)).toBe(REDACTED)
    expect(censorHeader('W/"folklore"', ['res', 'headers', 'etag'])).toBe(REDACTED)

    const serialized = scrubSerializedRequest({
      url: '/v1/lrclib/api/get',
      headers: { 'content-type': 'text/plain; name="folklore.txt"' },
    })
    expect(serialized.headers).toEqual({ 'content-type': 'text/plain' })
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
    query?: Record<string, string>
    headers: Record<string, string>
    remoteAddress?: string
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
    expect(entry.req.url).toBe(`/v1/lrclib/api/search?track_name=<v>&authorization=${REDACTED}`)
    expect(entry.req.query).toBeUndefined()
    expect(entry.req.headers.authorization).toBe(REDACTED)
    expect(entry.req.headers['x-api-key']).toBe(REDACTED)
    expect(entry.req.headers.cookie).toBe(REDACTED)
    // Over-redaction would make the log useless; only credentials go.
    expect(entry.req.headers['user-agent']).toBe('MusicAssistant/2.0')
    // pino restores what it censored, so the live request is unchanged.
    expect(headers.authorization).toBe(`Bearer ${CALLER_SECRET}`)
  })

  it('writes no id, search term or query value, and keeps the client address', (): void => {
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
    const lookedUp = ['4aawyAB9vmqN3uQ7FjRGTy', 'folklore', 'Taylor', 'NESTEDSECRET77']
    const evidence = encodeURIComponent(
      'https://open.spotify.com/album/x?access_token=NESTEDSECRET77',
    )

    for (const originalUrl of [
      '/v1/spotify/v1/albums/4aawyAB9vmqN3uQ7FjRGTy?market=NL',
      '/v1/theaudiodb/api/v2/json/search/album/folklore',
      `/v1/aggregate/album?artist=Taylor&url=${evidence}`,
    ]) {
      logger.info(
        {
          req: {
            id: 1,
            method: 'GET',
            originalUrl,
            query: Object.fromEntries(new URLSearchParams(originalUrl.split('?')[1] ?? '')),
            headers: {},
            socket: { remoteAddress: '192.0.2.10', remotePort: 51234 },
          },
        },
        'request completed',
      )
    }

    expect(lines).toHaveLength(3)
    const everything = lines.join('\n')
    for (const value of lookedUp) {
      expect([value, everything.includes(value)]).toEqual([value, false])
    }
    const entries = lines.map((line): LoggedRequest => JSON.parse(line) as LoggedRequest)
    expect(entries.map((entry): string => entry.req.url)).toEqual([
      '/v1/spotify/v1/albums/<id>?market=<v>',
      '/v1/theaudiodb/api/v2/json/search/<id>/<id>',
      '/v1/aggregate/album?artist=<v>&url=<v>',
    ])
    // Who sent it is still logged, as before: only what was looked up goes.
    expect(entries[0].req.remoteAddress).toBe('192.0.2.10')
  })

  it('writes no referer, which can hold the URL of an earlier lookup', (): void => {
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
    const headers = {
      referer: 'https://ma.example/v1/theaudiodb/api/v2/json/search/album/folklore?artist=Taylor',
      'user-agent': 'MusicAssistant/2.0',
    }

    logger.info(
      { req: { id: 1, method: 'GET', originalUrl: '/v1/lrclib/api/get', headers } },
      'done',
    )

    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain('folklore')
    expect(lines[0]).not.toContain('Taylor')
    expect((JSON.parse(lines[0]) as LoggedRequest).req.headers.referer).toBe(REDACTED)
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
    expect(entry.req.url).toBe(`/v1/theaudiodb/api/v1/json/${REDACTED}/<id>?<v>`)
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

  it('covers the referer, which can hold the URL of what the caller looked up', (): void => {
    expect(isRedactedLogHeader('referer')).toBe(true)
    expect(isRedactedLogHeader('Referer')).toBe(true)
  })

  it('covers the validators that repeat an ETag', (): void => {
    expect(isRedactedLogHeader('If-None-Match')).toBe(true)
    expect(isRedactedLogHeader('if-range')).toBe(true)
  })

  it('covers the headers a rewriting front proxy repeats the request target in', (): void => {
    for (const name of [
      'x-original-uri',
      'X-Original-URL',
      'x-envoy-original-path',
      'x-forwarded-uri',
      'x-forwarded-path',
      'x-rewrite-url',
      'x-replaced-path',
      'x_original_uri',
    ]) {
      expect([name, isRedactedLogHeader(name)]).toEqual([name, true])
    }
    // Forwarding headers that hold no target stay readable.
    for (const name of [
      'x-forwarded-for',
      'x-forwarded-proto',
      'x-forwarded-host',
      'x-request-id',
    ]) {
      expect([name, isRedactedLogHeader(name)]).toEqual([name, false])
    }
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
    expect(applied).toContain(setLogPathHeader)
  })
})

describe('setLogPathHeader', (): void => {
  it('hands nginx the request URL as a log line may show it, and continues the chain', (): void => {
    const headers: Record<string, string> = {}
    let advanced = false

    setLogPathHeader(
      {
        originalUrl: `/v1/spotify/v1/albums/4aawyAB9vmqN3uQ7FjRGTy?market=NL&api_key=${CALLER_SECRET}`,
      } as unknown as Parameters<typeof setLogPathHeader>[0],
      {
        setHeader(name: string, value: string): void {
          headers[name] = value
        },
      } as unknown as Parameters<typeof setLogPathHeader>[1],
      (): void => {
        advanced = true
      },
    )

    expect(headers).toEqual({ 'X-Log-Path': '/v1/spotify/v1/albums/<id>?market=<v>&api_key=<v>' })
    expect(advanced).toBe(true)
  })

  it('depends on the request alone, never on our secrets', (): void => {
    // A client without nginx in front sees the header, so it must read the same
    // for a configured secret as for any other guess.
    const headerFor = (originalUrl: string): string => {
      const headers: Record<string, string> = {}
      setLogPathHeader(
        { originalUrl } as unknown as Parameters<typeof setLogPathHeader>[0],
        {
          setHeader(name: string, value: string): void {
            headers[name] = value
          },
        } as unknown as Parameters<typeof setLogPathHeader>[1],
        (): void => {},
      )
      return headers['X-Log-Path']
    }

    expect(headerFor(`/v1/lrclib/api/get?${APP_SECRET}=1`)).toBe('/v1/lrclib/api/get?<v>')
    expect(headerFor('/v1/lrclib/api/get?notasecret99=1')).toBe('/v1/lrclib/api/get?<v>')
    // The host of an absolute-form target is the caller's text too.
    expect(headerFor('http://CALLERSECRET.invalid/v1/lrclib/api/get')).toBe('/v1/lrclib/api/get')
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

describe('x-log-path', (): void => {
  let app: INestApplication

  beforeAll(async (): Promise<void> => {
    const moduleRef = await Test.createTestingModule({ imports: [PoweredByProbeModule] }).compile()
    app = moduleRef.createNestApplication()
    await app.init()
  })

  afterAll(async (): Promise<void> => {
    await app.close()
  })

  it('is on a real response, even one no route answers', async (): Promise<void> => {
    const response = await request(app.getHttpServer()).get(
      '/v1/theaudiodb/api/v2/json/search/album/folklore?page=2',
    )

    expect(response.status).toBe(404)
    expect(response.headers['x-log-path']).toBe(
      '/v1/theaudiodb/api/v2/json/search/<id>/<id>?page=<v>',
    )
  })

  it('holds only what Node can send, whatever a parameter name decodes to', async (): Promise<void> => {
    // The Kelvin sign lower-cases to `k`; echoed as sent, it made the header
    // invalid and the answer a 500.
    const response = await request(app.getHttpServer()).get('/v1/lrclib/api/get?mar%E2%84%AAet=NL')

    expect(response.status).toBe(404)
    expect(response.headers['x-log-path']).toBe('/v1/lrclib/api/get?<v>')
  })

  it('masks a key the provider spells into its path, even one spelled like an endpoint word', async (): Promise<void> => {
    const response = await request(app.getHttpServer()).get(
      '/v1/theaudiodb/api/v1/json/2/search.php?s=cher',
    )

    expect(response.headers['x-log-path']).toBe(`/v1/theaudiodb/api/v1/json/${REDACTED}/<id>?<v>`)
  })

  it('stays small for a request that would grow it past what nginx buffers', async (): Promise<void> => {
    // Each empty pair grows to `<v>`: 6 kB of them was a 12 kB header, more
    // than nginx's default 4 or 8 kB response header buffer, so nginx answered
    // 502 instead of the app.
    const response = await request(app.getHttpServer()).get(
      `/v1/lrclib/api/get?${'a=&'.repeat(2000)}`,
    )

    expect(response.status).toBe(404)
    expect(response.headers['x-log-path'].length).toBeLessThanOrEqual(512)
    expect(response.headers['x-log-path']).toMatch(/^\/v1\/lrclib\/api\/get\?(?:<v>&)+<cut>$/)
  })
})
