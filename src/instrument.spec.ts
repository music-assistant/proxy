import type { Breadcrumb, Event } from '@sentry/nestjs'
import {
  SENTRY_DATA_COLLECTION,
  buildSentryOptions,
  scrubEvent,
  scrubBreadcrumb,
  scrubSecrets,
} from './instrument.js'
import { SECRETS } from './credentials/credential-catalog.js'
import { readDefinedSetting, readSetting } from './early-settings.js'

// test/setup-env.ts seeds every catalogued secret into process.env before any
// spec loads, so this is a live secret value as far as the redactor is concerned.
// Read back from the environment rather than hardcoded: some secrets are pinned
// to specific values there for the integration spec, and a stale literal here
// would assert against a string the redactor has never heard of, which passes
// for the wrong reason.
const SECRET = process.env[SECRETS.acoustid_api_key.envVar] ?? ''

// Guards the above: an unset secret would make every assertion below vacuous.
if (SECRET.length < 8) {
  throw new Error(
    `${SECRETS.acoustid_api_key.envVar} must be seeded for this spec to mean anything`,
  )
}

/**
 * Builds a Sentry event carrying the secret in every field the scrubber covers.
 * @returns A synthetic event ready to be scrubbed.
 */
function eventWithSecretEverywhere(): Event {
  return {
    message: `boom while calling ?api_key=${SECRET}`,
    request: {
      url: `https://ws.audioscrobbler.com/2.0/?api_key=${SECRET}`,
      query_string: `method=artist.getinfo&api_key=${SECRET}`,
      data: { body: `payload carrying ${SECRET}` },
      cookies: { session: 'abc123' },
      headers: {
        'user-agent': 'MusicAssistantProxy/spec',
        authorization: `Bearer ${SECRET}`,
      },
    },
    exception: {
      values: [
        {
          type: 'UpstreamError',
          value: `502 from https://ws.audioscrobbler.com/2.0/?api_key=${SECRET}`,
        },
      ],
    },
    breadcrumbs: [
      {
        category: 'http',
        message: 'GET upstream',
        data: { url: `https://webservice.fanart.tv/v3/?api_key=${SECRET}` },
      },
    ],
    extra: {
      upstream: { attempted: [`https://ws.audioscrobbler.com/2.0/?api_key=${SECRET}`] },
    },
    contexts: {
      upstream: { lastUrl: `https://ws.audioscrobbler.com/2.0/?api_key=${SECRET}` },
    },
    spans: [
      {
        span_id: 'aaaaaaaaaaaaaaaa',
        trace_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        start_timestamp: 0,
        status: 'ok',
        description: `GET /2.0/?api_key=${SECRET}`,
        data: { 'http.url': `https://ws.audioscrobbler.com/2.0/?api_key=${SECRET}` },
      },
    ],
  }
}

describe('scrubEvent', (): void => {
  it('removes the secret from every field it walks', (): void => {
    const scrubbed = scrubEvent(eventWithSecretEverywhere())

    expect(JSON.stringify(scrubbed)).not.toContain(SECRET)
  })

  it('scrubs each individual field rather than dropping the event', (): void => {
    const scrubbed = scrubEvent(eventWithSecretEverywhere())

    expect(scrubbed.request?.url).not.toContain(SECRET)
    expect(scrubbed.request?.query_string).not.toContain(SECRET)
    expect(JSON.stringify(scrubbed.request?.data)).not.toContain(SECRET)
    expect(scrubbed.request?.headers?.authorization).not.toContain(SECRET)
    expect(scrubbed.exception?.values?.[0].value).not.toContain(SECRET)
    expect(JSON.stringify(scrubbed.breadcrumbs)).not.toContain(SECRET)
    expect(JSON.stringify(scrubbed.extra)).not.toContain(SECRET)
    expect(JSON.stringify(scrubbed.contexts)).not.toContain(SECRET)
    expect(JSON.stringify(scrubbed.spans)).not.toContain(SECRET)
    expect(scrubbed.message).not.toContain(SECRET)
    // The event survives: the exception is still reportable, just redacted.
    expect(scrubbed.exception?.values?.[0].type).toBe('UpstreamError')
    expect(scrubbed.request?.headers?.['user-agent']).toBe('MusicAssistantProxy/spec')
  })

  it('drops request cookies entirely', (): void => {
    const scrubbed = scrubEvent(eventWithSecretEverywhere())

    expect(scrubbed.request?.cookies).toBeUndefined()
  })

  it('terminates on a cyclic object and still scrubs its siblings', (): void => {
    const cyclic: Record<string, unknown> = { url: `https://x.test/?api_key=${SECRET}` }
    cyclic.self = cyclic
    cyclic.nested = { parent: cyclic, leaf: `leaf ${SECRET}` }

    const event: Event = { extra: { cyclic } }
    const scrubbed = scrubEvent(event)

    const walked = scrubbed.extra?.cyclic as Record<string, unknown>
    expect(walked.url).not.toContain(SECRET)
    expect((walked.nested as Record<string, unknown>).leaf).not.toContain(SECRET)
    expect(walked.self).toBe(walked)
  })

  it('keeps the event when one field throws while being walked', (): void => {
    const hostile: Record<string, unknown> = {}
    Object.defineProperty(hostile, 'exploding', {
      enumerable: true,
      get(): never {
        throw new Error('boom')
      },
    })

    const event: Event = {
      extra: { hostile },
      request: { url: `https://x.test/?api_key=${SECRET}` },
    }
    const scrubbed = scrubEvent(event)

    expect(scrubbed).toBe(event)
    // The failure is contained to `extra`; the request is still scrubbed.
    expect(scrubbed.request?.url).not.toContain(SECRET)
  })

  it('S3: scrubs captured local variables in stack frames', (): void => {
    // A local at the throw site is where the real upstream URL and the injected
    // headers live. Collection is off, and this is the backstop.
    const event: Event = {
      exception: {
        values: [
          {
            type: 'TypeError',
            value: 'boom',
            stacktrace: {
              frames: [
                {
                  function: 'UpstreamClient.fetch',
                  vars: {
                    url: `https://api.acoustid.org/v2/lookup?client=${SECRET}`,
                    headers: { 'x-api-key': SECRET },
                  },
                },
              ],
            },
          },
        ],
      },
    }

    const scrubbed = scrubEvent(event)

    expect(JSON.stringify(scrubbed)).not.toContain(SECRET)
    expect(scrubbed.exception?.values?.[0].stacktrace?.frames?.[0].function).toBe(
      'UpstreamClient.fetch',
    )
  })

  it('handles an event with no optional fields at all', (): void => {
    const event: Event = {}

    expect(scrubEvent(event)).toBe(event)
  })
})

describe('scrubBreadcrumb', (): void => {
  it('scrubs the message and every string in data', (): void => {
    const breadcrumb: Breadcrumb = {
      message: `fetching ?api_key=${SECRET}`,
      data: {
        url: `https://webservice.fanart.tv/v3/?api_key=${SECRET}`,
        status_code: 502,
      },
    }

    const scrubbed = scrubBreadcrumb(breadcrumb)

    expect(scrubbed).not.toBeNull()
    expect(JSON.stringify(scrubbed)).not.toContain(SECRET)
    expect(scrubbed?.data?.status_code).toBe(502)
  })

  it('drops a breadcrumb it cannot scrub rather than sending it unredacted', (): void => {
    const data: Record<string, unknown> = {}
    Object.defineProperty(data, 'exploding', {
      enumerable: true,
      get(): never {
        throw new Error('boom')
      },
    })

    expect(scrubBreadcrumb({ message: 'GET upstream', data })).toBeNull()
  })
})

describe('buildSentryOptions', (): void => {
  /**
   * A transaction as the SDK's undici instrumentation builds it for one
   * outbound AcoustID lookup: the REAL upstream URL in the span attributes.
   * Sentry's own key-name filter masks `api_key` but not `client`, so this is
   * the shape that reached Sentry in clear.
   * @returns A synthetic transaction event.
   */
  function acoustidTransaction(): Event {
    const url = `https://api.acoustid.org/v2/lookup?meta=recordings&client=${SECRET}`
    return {
      type: 'transaction',
      transaction: 'GET /v1/:provider/*path',
      spans: [
        {
          span_id: 'cccccccccccccccc',
          trace_id: 'dddddddddddddddddddddddddddddddd',
          start_timestamp: 0,
          status: 'ok',
          description: `GET ${url}`,
          data: {
            'url.full': url,
            'url.query': `?meta=recordings&client=${SECRET}`,
            'http.query': `meta=recordings&client=${SECRET}`,
          },
        },
      ],
    }
  }

  it('S1 (transactions skipped the scrubber): scrubs a transaction event', (): void => {
    // `beforeSend` only ever sees error events; the SDK hands transactions to
    // `beforeSendTransaction`. Wiring the scrubber to the first alone left every
    // sampled outbound span carrying the live AcoustID key.
    const options = buildSentryOptions()
    expect(options.beforeSendTransaction).toBeInstanceOf(Function)

    const sent = options.beforeSendTransaction?.(acoustidTransaction() as never, {})

    expect(JSON.stringify(sent)).not.toContain(SECRET)
    expect(sent).not.toBeNull()
  })

  it('S1 (transactions skipped the scrubber): still scrubs error events', (): void => {
    const sent = buildSentryOptions().beforeSend?.(eventWithSecretEverywhere() as never, {})

    expect(JSON.stringify(sent)).not.toContain(SECRET)
  })

  it('S4 (v11 span streaming): keeps spans inside transaction events', (): void => {
    // Under v11's default 'stream' lifecycle the SDK ignores
    // beforeSendTransaction, so the scrubber above would never see a span.
    expect(buildSentryOptions().traceLifecycle).toBe('static')
  })

  it('S2 (DSN key sent upstream): propagates trace headers to no host', (): void => {
    // Left unset, the SDK adds `sentry-trace` and `baggage` (DSN public key, org
    // id) to every outbound fetch. An empty list matches no URL.
    expect(buildSentryOptions().tracePropagationTargets).toEqual([])
  })

  it('S3 (IP addresses under v11): pins data collection instead of inheriting the SDK default', (): void => {
    // v10 derived the default from sendDefaultPii (off); v11 defaults to
    // collecting everything, which sent every caller's IP with each error.
    expect(buildSentryOptions().dataCollection).toBe(SENTRY_DATA_COLLECTION)
  })

  it('S3 (IP addresses under v11): collects no user info, bodies or frame variables', (): void => {
    expect(SENTRY_DATA_COLLECTION.userInfo).toBe(false)
    expect(SENTRY_DATA_COLLECTION.cookies).toBe(false)
    expect(SENTRY_DATA_COLLECTION.httpBodies).toEqual([])
    expect(SENTRY_DATA_COLLECTION.httpHeaders.response).toBe(false)
    expect(SENTRY_DATA_COLLECTION.stackFrameVariables).toBe(false)
  })

  it.each([
    'cf-connecting-ip',
    'x-forwarded-for',
    'x-real-ip',
    'true-client-ip',
    'forwarded',
    'x-app-id',
  ])('S3 (IP addresses under v11): denies the request header %s', (header: string): void => {
    // Sentry matches deny terms as substrings of the lower-cased name.
    const { deny } = SENTRY_DATA_COLLECTION.httpHeaders.request
    expect(deny.some((term: string): boolean => header.includes(term))).toBe(true)
  })

  it('never reports from the test suite', (): void => {
    expect(buildSentryOptions().enabled).toBe(false)
  })
})

describe('scrubSecrets', (): void => {
  it('still redacts a credential-bearing query parameter', (): void => {
    expect(scrubSecrets(`https://x.test/?api_key=${SECRET}`)).not.toContain(SECRET)
  })
})

describe('readSetting', (): void => {
  const DSN = 'https://abc123@o1.ingest.sentry.io/42'

  it('R2 (sentry dead in a .env deployment): reads a setting configured only in the env file', (): void => {
    // The defect. This module is preloaded with `node --import` so that the
    // OpenTelemetry instrumentation can patch the graph before it is linked,
    // which puts it BEFORE ConfigModule copies `.env` into the environment.
    // Reading process.env alone therefore saw nothing in any deployment that
    // configures through the file, Sentry.init got `dsn: undefined`, and every
    // scrubber in this file was dead code.
    expect(readSetting('SENTRY_DSN', {}, { SENTRY_DSN: DSN })).toBe(DSN)
  })

  it('R2 (sentry dead in a .env deployment): lets a real environment variable win over the file', (): void => {
    // Matches ConfigModule, which validates `{ ...envFile, ...process.env }` and
    // then assigns back only the keys not already present. Reading the file
    // early is only safe while the precedence is identical.
    expect(
      readSetting('SENTRY_DSN', { SENTRY_DSN: 'https://real@env/1' }, { SENTRY_DSN: DSN }),
    ).toBe('https://real@env/1')
  })

  it('R2 (sentry dead in a .env deployment): treats a blank environment value as unset', (): void => {
    // A compose file rendering `SENTRY_DSN: ${SENTRY_DSN:-}` puts an empty
    // string in the container environment. Letting that shadow a configured file
    // value would reintroduce the same silence this fixes.
    expect(readSetting('SENTRY_DSN', { SENTRY_DSN: '' }, { SENTRY_DSN: DSN })).toBe(DSN)
  })

  it('R2 (sentry dead in a .env deployment): reports undefined when configured nowhere', (): void => {
    // Sentry stays disabled, exactly as before, rather than being handed junk.
    expect(readSetting('SENTRY_DSN', {}, {})).toBeUndefined()
  })

  it.each(['NODE_ENV', 'SWAGGER_ENABLED', 'TRUST_PROXY'])(
    'finds %s when it is set only in the env file',
    (name): void => {
      // main.ts and the HTTP adapter read these before ConfigModule has loaded
      // the file; missing them means development defaults in production.
      expect(readSetting(name, { PATH: '/usr/bin' }, { [name]: 'from-file' })).toBe('from-file')
    },
  )

  it('readDefinedSetting keeps a blank environment value, as ConfigModule does', (): void => {
    // TRUST_PROXY= in the environment means loopback only; a wider list in
    // the env file must not replace it.
    const file = { TRUST_PROXY: 'loopback, uniquelocal', NODE_ENV: 'production' }

    expect(readDefinedSetting('TRUST_PROXY', { TRUST_PROXY: '' }, file)).toBe('')
    expect(readDefinedSetting('TRUST_PROXY', { TRUST_PROXY: 'loopback' }, file)).toBe('loopback')
    expect(readDefinedSetting('TRUST_PROXY', {}, file)).toBe('loopback, uniquelocal')
    expect(readDefinedSetting('NODE_ENV', { PATH: '/usr/bin' }, file)).toBe('production')
    expect(readDefinedSetting('SWAGGER_ENABLED', {}, file)).toBeUndefined()
    // readSetting, for the Sentry preload, deliberately treats blank as unset.
    expect(readSetting('TRUST_PROXY', { TRUST_PROXY: '' }, file)).toBe('loopback, uniquelocal')
  })

  it('reads nothing from the file for a setting the file does not hold', (): void => {
    expect(readSetting('NODE_ENV', {}, { TRUST_PROXY: 'loopback' })).toBeUndefined()
    expect(readSetting('SENTRY_DSN', { SENTRY_DSN: '' }, { SENTRY_DSN: '' })).toBeUndefined()
  })

  it('R2 (sentry dead in a .env deployment): reads the real env file without throwing when there is none', (): void => {
    // The default file argument is evaluated here. A deployment that configures
    // through the real environment has no `.env` at all, and a missing or
    // unparsable file must never be able to fail a boot: this only configures
    // error reporting. Under NODE_ENV=test the file is skipped outright, which
    // is what keeps the suite off the developer's real `.env`.
    expect((): string | undefined => readSetting('SENTRY_DSN')).not.toThrow()
    expect(process.env.NODE_ENV).toBe('test')
  })
})
