import { ConfigService } from '@nestjs/config'
import type { INestApplication } from '@nestjs/common'
import * as Sentry from '@sentry/nestjs'
import { PARAMS_PROVIDER_TOKEN, type Params } from 'nestjs-pino'
import type { Options as PinoHttpOptions } from 'pino-http'
import request from 'supertest'
import { createTestApp } from '../test/app-factory.js'
import { bearer, mintTestToken } from '../test/auth-helper.js'
import { setupTestEnv } from '../test/setup-env.js'
import { censorHeader, httpLoggerParams } from './app.module.js'
import { REDACTED, runtimeSecretValues } from './credentials/redaction.js'
import { buildSentryOptions } from './instrument.js'
import type { FetchFn } from './proxy/upstream-client.js'

setupTestEnv()

/** The keys test/setup-env.ts configures. */
const CONFIGURED_KEYS = ['testfanartkey', 'theaudiodbsecretvalue', 'lastfmsecretvalue']

const upstream: FetchFn = async (input): Promise<Response> =>
  new Response('{"ok":true}', {
    status: 200,
    headers: {
      'content-type': 'application/json',
      // An upstream may name the item in its validator and its file name.
      ...(String(input).includes('validators')
        ? { etag: '"folklore-etag"', 'content-disposition': 'attachment; filename="folklore.json"' }
        : {}),
    },
  })

describe('request logging as the app wires it', (): void => {
  // First in the file on purpose: nestjs-pino builds its request logger once
  // per process, from the first app created, and every later app reuses it.
  describe('with request logging on', (): void => {
    let app: INestApplication
    const lines: string[] = []
    const destination = {
      write(line: string): void {
        lines.push(line)
      },
    }

    beforeAll(async (): Promise<void> => {
      ;({ app } = await createTestApp({
        upstreamFetch: upstream,
        // The module's own parameters, with logging switched on and the output
        // captured: every line below went through the real middleware.
        overrides: (builder) =>
          builder.overrideProvider(PARAMS_PROVIDER_TOKEN).useFactory({
            factory: (configService: ConfigService): Params => ({
              pinoHttp: [
                { ...httpLoggerParams(configService).pinoHttp, autoLogging: true, level: 'info' },
                destination,
              ],
            }),
            inject: [ConfigService],
          }),
      }))
    })

    afterAll(async (): Promise<void> => {
      await app?.close()
    })

    it('logs each request without any credential in it', async (): Promise<void> => {
      const token = mintTestToken()
      const server = app.getHttpServer() as Parameters<typeof request>[0]
      const callerSecrets = [
        'callers-query-key-111',
        'callers-header-key-222',
        'CALLERSPATHKEY333',
        'callers-cookie-444',
      ]

      const statuses = [
        await request(server)
          .get('/v1/lrclib/api/get?track=logged')
          .set('Authorization', bearer(token))
          .set('Cookie', `session=${callerSecrets[3]}`),
        await request(server)
          .get(`/v1/lrclib/api/get?track=x&api_key=${callerSecrets[0]}`)
          .set('Authorization', bearer(token)),
        await request(server)
          .get('/v1/lrclib/api/get?track=y')
          .set('Authorization', bearer(token))
          .set('X-Api-Key', callerSecrets[1]),
        await request(server)
          .get(`/v1/theaudiodb/api/v1/json/${callerSecrets[2]}/search.php?s=x`)
          .set('Authorization', bearer(token)),
        // A key of ours, sent back at us by a caller, is masked like any other.
        await request(server)
          .get(`/v1/lrclib/api/get?track=${CONFIGURED_KEYS[2]}`)
          .set('Authorization', bearer(token)),
        await request(server).get('/v1/lrclib/api/get?track=z'),
      ].map((res) => res.status)

      expect(statuses).toEqual([200, 400, 400, 400, 200, 401])
      // One completion line per request, each naming its path.
      expect(lines).toHaveLength(6)
      expect(lines[0]).toContain('/v1/lrclib/api/get?track=<v>')
      const everything = lines.join('\n')
      for (const secret of [token, ...callerSecrets, ...CONFIGURED_KEYS]) {
        expect([secret, everything.includes(secret)]).toEqual([secret, false])
      }
      expect(everything).toContain(REDACTED)
    })

    it('logs and hands nginx each request without its ids, search terms or values', async (): Promise<void> => {
      const token = mintTestToken()
      const server = app.getHttpServer() as Parameters<typeof request>[0]
      const before = lines.length
      const evidence = encodeURIComponent('https://example.com/a?access_token=NESTEDSECRET55')

      const responses = [
        await request(server)
          .get('/v1/lrclib/api/get?track_name=folklore&artist_name=Taylor')
          .set('Authorization', bearer(token)),
        await request(server)
          .get('/v1/theaudiodb/api/v2/json/search/album/folklore')
          .set('Authorization', bearer(token)),
        await request(server).get(`/v1/lrclib/api/get?url=${evidence}`),
      ]

      expect(responses.map((res) => res.status)).toEqual([200, 200, 401])
      const logged = lines.slice(before)
      expect(logged).toHaveLength(3)
      for (const value of ['folklore', 'Taylor', 'NESTEDSECRET55']) {
        expect([value, logged.join('\n').includes(value)]).toEqual([value, false])
      }
      expect(responses.map((res) => res.headers['x-log-path'])).toEqual([
        '/v1/lrclib/api/get?track_name=<v>&artist_name=<v>',
        '/v1/theaudiodb/api/v2/json/search/<id>/<id>',
        '/v1/lrclib/api/get?url=<v>',
      ])
      // The line keeps `req.url`; the header's copy, built without its secret
      // masking, is censored.
      for (const line of logged) {
        const entry = JSON.parse(line) as { res: { headers: Record<string, string> } }
        expect(entry.res.headers['x-log-path']).toBe(REDACTED)
      }
    })

    it('logs no validator or file name an upstream built from the item', async (): Promise<void> => {
      const server = app.getHttpServer() as Parameters<typeof request>[0]
      const before = lines.length

      const res = await request(server)
        .get('/v1/lrclib/api/get?track_name=validators')
        .set('Authorization', bearer(mintTestToken()))
        .set('If-None-Match', '"folklore-earlier"')
        // What a rewriting front proxy adds: the URL it received.
        .set('X-Original-URI', '/v1/lrclib/api/get?track_name=folklore')
        .set('X-Original-URL', 'https://proxy.test/v1/lrclib/api/get?track_name=folklore')
        .set('X-Envoy-Original-Path', '/v1/lrclib/api/get?track_name=folklore')

      // The answer itself keeps them.
      expect(res.headers.etag).toBe('"folklore-etag"')
      expect(res.headers['content-disposition']).toBe('attachment; filename="folklore.json"')
      const logged = lines.slice(before)
      expect(logged).toHaveLength(1)
      expect(logged[0]).not.toContain('folklore')
      const entry = JSON.parse(logged[0]) as {
        req: { headers: Record<string, string> }
        res: { headers: Record<string, string> }
      }
      expect(entry.req.headers['if-none-match']).toBe(REDACTED)
      expect(entry.req.headers['x-original-uri']).toBe(REDACTED)
      expect(entry.req.headers['x-original-url']).toBe(REDACTED)
      expect(entry.req.headers['x-envoy-original-path']).toBe(REDACTED)
      expect(entry.res.headers.etag).toBe(REDACTED)
      expect(entry.res.headers['content-disposition']).toBe(REDACTED)
    })
  })

  it('hands nestjs-pino the redacting options', async (): Promise<void> => {
    const { app } = await createTestApp({ upstreamFetch: upstream })
    try {
      const options = app.get<Params>(PARAMS_PROVIDER_TOKEN).pinoHttp as PinoHttpOptions
      const redact = options.redact as { paths: string[]; censor: typeof censorHeader }

      expect(redact.censor).toBe(censorHeader)
      expect(redact.censor('Bearer x', ['req', 'headers', 'authorization'])).toBe(REDACTED)
      expect(redact.paths).toEqual(
        expect.arrayContaining(['req.headers["authorization"]', 'req.headers["x-api-key"]']),
      )
      expect(typeof options.serializers?.req).toBe('function')
      // Request logging is a development aid: off under test and in production.
      expect(options.autoLogging).toBe(false)
    } finally {
      await app.close()
    }
  })
})

describe('error reports as Sentry sends them', (): void => {
  /** Every envelope the SDK handed to its transport, serialized. */
  const sent: string[] = []
  const mintedToken = 'minted-token-for-the-sentry-spec-0123456789'

  beforeAll((): void => {
    runtimeSecretValues.pin('sentry-spec', mintedToken)
    Sentry.init({
      ...buildSentryOptions(),
      // The suite never reports: this client sends to the array above.
      dsn: 'https://public@sentry.invalid/1',
      enabled: true,
      transport: () => ({
        send: async (envelope: unknown): Promise<Record<string, never>> => {
          sent.push(JSON.stringify(envelope))
          return {}
        },
        flush: async (): Promise<boolean> => true,
      }),
    })
  })

  afterAll(async (): Promise<void> => {
    await Sentry.close()
  })

  it('masks configured keys and minted tokens in the event that leaves the process', async (): Promise<void> => {
    const cause = new Error(
      `GET https://ws.audioscrobbler.com/2.0/?api_key=${CONFIGURED_KEYS[2]} failed`,
    )
    const error = Object.assign(
      new Error(`upstream refused Bearer ${mintedToken} and quoted ${CONFIGURED_KEYS[0]}`),
      { cause },
    )
    Sentry.addBreadcrumb({
      category: 'http',
      message: `GET https://www.theaudiodb.com/?k=${CONFIGURED_KEYS[1]}`,
      data: { url: `https://api.spotify.com/v1/x?access_token=${mintedToken}` },
    })

    Sentry.captureException(error)
    Sentry.captureMessage(`Postgres down; last token ${mintedToken}`)
    await Sentry.flush(2000)

    const everything = sent.join('\n')
    // Both events left, with their text intact apart from the secrets.
    expect(sent.length).toBeGreaterThanOrEqual(2)
    expect(everything).toContain('upstream refused Bearer')
    expect(everything).toContain('Postgres down; last token')
    expect(everything).toContain(REDACTED)
    for (const secret of [mintedToken, ...CONFIGURED_KEYS]) {
      expect([secret, everything.includes(secret)]).toEqual([secret, false])
    }
  })
})
