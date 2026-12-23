import { BadRequestException } from '@nestjs/common'
import { CredentialInjection } from '../providers/provider.types.js'
import { isDeniedClientHeader, isDeniedQueryParam } from '../credentials/credential-names.js'
import { injectedCredentialNames, PROVIDERS } from '../providers/provider-registry.js'
import { SecretName } from '../credentials/credential.types.js'
import {
  assertNoClientCredentials,
  assertNoPathCredential,
  findPathCredentials,
  redactCredentialParams,
  REDACTED,
  redactPathCredentials,
  resolveCredentialInjections,
  stripCredentialParams,
  upstreamSecrets,
} from './credential-guard.js'

/** Reader that returns a recognizable value per secret name. */
const readSecret = (name: SecretName): string => `value-of-${name}`

describe('assertNoClientCredentials', (): void => {
  it('accepts a request that carries no credential material', (): void => {
    expect((): void =>
      assertNoClientCredentials(
        { accept: 'application/json', 'accept-language': 'en' },
        'artist=x&track=y',
      ),
    ).not.toThrow()
  })

  it('C2: refuses a deny-listed query parameter even when the provider injects nothing', (): void => {
    // A provider with no credentials of its own used to forward the client's
    // own third-party key verbatim upstream, and cache the response.
    expect((): void => assertNoClientCredentials({}, 'track=x&api_key=CLIENTSECRET')).toThrow(
      BadRequestException,
    )
  })

  it('C1: refuses a case variant of a deny-listed query parameter', (): void => {
    expect((): void => assertNoClientCredentials({}, 'API_KEY=ATTACKER')).toThrow(
      BadRequestException,
    )
    expect((): void => assertNoClientCredentials({}, 'Api_Key=ATTACKER')).toThrow(
      BadRequestException,
    )
  })

  it.each([
    ['trailing space (api_key%20=)', 'api_key%20=BYPASS'],
    ['leading space (%20api_key=)', '%20api_key=BYPASS'],
    ['trailing NUL (api_key%00=)', 'api_key%00=BYPASS'],
    ['array subscript (api_key[]=)', 'api_key[]=BYPASS'],
    ['plus as a space (api+key=)', 'api+key=BYPASS'],
    ['indexed subscript (api_key[0]=)', 'api_key[0]=BYPASS'],
    ['embedded newline (api_key%0a=)', 'api_key%0a=BYPASS'],
    // PHP's $_GET truncates a name at NUL, so this IS api_key to such an
    // upstream. The fold used to delete the NUL and keep the tail: apikeyx.
    ['NUL-terminated (api_key%00x=)', 'api_key%00x=BYPASS'],
    ['NUL-terminated per-user key (client_key%00x=)', 'client_key%00x=BYPASS'],
    ['any control character (foo%01bar=)', 'foo%01bar=BYPASS'],
  ])(
    'D3: refuses a near miss of a deny-listed parameter: %s',
    (_label: string, query: string): void => {
      // Each of these reached a credentialed upstream, entered the cache key and
      // sat in Redis for a week: the deny check was an exact match on a name the
      // client controls the spelling of.
      expect((): void => assertNoClientCredentials({}, query)).toThrow(BadRequestException)
    },
  )

  it.each([
    'track_name',
    'artist_name',
    'album',
    'q',
    'term',
    'entity',
    'limit',
    'format',
    'method',
    'chan',
    'fingerprint',
    'duration',
    'meta',
    'rows',
    'output',
  ])('D3: still accepts the legitimate parameter %s', (name: string): void => {
    // The fold is aggressive on purpose, so this is the half that has to hold:
    // a provider parameter nobody would call a credential must still get through.
    expect((): void => assertNoClientCredentials({}, `${name}=value`)).not.toThrow()
  })

  it('D3: reports a folded near miss under its own name, without the control character', (): void => {
    let message = ''
    try {
      assertNoClientCredentials({}, 'api_key%00=BYPASS')
    } catch (error) {
      message = (error as BadRequestException).message
    }

    expect(message).toContain('api_key')
    expect(message).not.toContain('BYPASS')
    // A control character in the reported name would forge a line in whatever
    // log the message lands in.
    expect(message).not.toMatch(/[\u0000-\u001f\u007f]/)
  })

  it('D3: counts a name and its near miss as the one offending credential', (): void => {
    let message = ''
    try {
      assertNoClientCredentials({}, 'api_key=a&api_key%20=b&api+key=c')
    } catch (error) {
      message = (error as BadRequestException).message
    }

    expect(message.match(/api_key/g)).toHaveLength(1)
  })

  it('D3: refuses a near miss of a provider-injected name too', (): void => {
    // AcoustID injects `client`; a folded variant would otherwise ride upstream
    // beside the value the proxy sets.
    expect((): void =>
      assertNoClientCredentials({}, 'client[]=attacker', { query: ['client'], header: [] }),
    ).toThrow(BadRequestException)
  })

  it('refuses a provider-injected parameter name regardless of the global deny-list', (): void => {
    // AcoustID names its key parameter 'client', which is not credential-shaped
    // on its face; the provider's own declaration is what refuses it.
    expect((): void =>
      assertNoClientCredentials({}, 'CLIENT=attacker', { query: ['client'], header: [] }),
    ).toThrow(BadRequestException)
  })

  it('refuses a provider-injected header name in any casing', (): void => {
    expect((): void =>
      assertNoClientCredentials({ 'X-App-Id': 'attacker' }, '', {
        query: [],
        header: ['x-app-id'],
      }),
    ).toThrow(BadRequestException)
  })

  it('refuses deny-listed request headers', (): void => {
    expect((): void => assertNoClientCredentials({ authorization: 'Bearer nope' }, '')).toThrow(
      BadRequestException,
    )
    expect((): void => assertNoClientCredentials({ 'x-api-key': 'nope' }, '')).toThrow(
      BadRequestException,
    )
  })

  it('names the offending parameter but never echoes its value', (): void => {
    let message = ''
    try {
      assertNoClientCredentials({ authorization: 'Bearer SUPERSECRET' }, 'api_key=ALSOSECRET')
    } catch (error) {
      message = (error as BadRequestException).message
    }

    expect(message).toContain('authorization')
    expect(message).toContain('api_key')
    expect(message).not.toContain('SUPERSECRET')
    expect(message).not.toContain('ALSOSECRET')
  })

  it('reports each offending name once even when repeated', (): void => {
    let message = ''
    try {
      assertNoClientCredentials({}, 'api_key=a&API_KEY=b&api_key=c')
    } catch (error) {
      message = (error as BadRequestException).message
    }

    expect(message.match(/api_key/g)).toHaveLength(1)
  })
})

describe('stripCredentialParams', (): void => {
  it('C2: removes deny-listed parameters for every provider', (): void => {
    expect(stripCredentialParams('track=x&api_key=CLIENTSECRET')).toBe('track=x')
  })

  it('C1: removes case variants rather than leaving them to be overwritten', (): void => {
    // The upstream URL builder sets the injected name in its exact case, so a
    // surviving variant would ride along to the upstream while being ignored by
    // the cache key: the client influences the response but not the key.
    const stripped = stripCredentialParams('API_KEY=ATTACKER&foo=bar', ['api_key'])
    expect(stripped).toBe('foo=bar')
    expect(stripped.toLowerCase()).not.toContain('api_key')
  })

  it('D3: removes a near miss of a deny-listed parameter rather than forwarding it', (): void => {
    // assertNoClientCredentials refuses these first, so this is the backstop:
    // nothing credential-shaped may reach the upstream URL or the cache key.
    expect(stripCredentialParams('api_key%20=BYPASS&track_name=x')).toBe('track_name=x')
    expect(stripCredentialParams('api+key=BYPASS&track_name=x')).toBe('track_name=x')
    expect(stripCredentialParams('api_key[]=BYPASS&track_name=x')).toBe('track_name=x')
  })

  it('D3: keeps legitimate parameters that merely resemble a folded name', (): void => {
    expect(stripCredentialParams('track_name=x&artist_name=y&fingerprint=z&duration=1')).toBe(
      'track_name=x&artist_name=y&fingerprint=z&duration=1',
    )
  })

  it('removes provider-specific extra names', (): void => {
    expect(stripCredentialParams('client=attacker&fingerprint=abc', ['client'])).toBe(
      'fingerprint=abc',
    )
  })

  it('preserves ordinary parameters, their duplicates and their values', (): void => {
    expect(stripCredentialParams('tag=a&tag=b&q=hello+world')).toBe('tag=a&tag=b&q=hello+world')
  })

  it('returns an empty string for an empty query', (): void => {
    expect(stripCredentialParams('')).toBe('')
  })
})

describe('redactCredentialParams', (): void => {
  it('C4: redacts the injected parameter', (): void => {
    expect(redactCredentialParams('api_key=realsecret&artist=x', ['api_key'])).toBe(
      `api_key=${REDACTED}&artist=x`,
    )
  })

  it('C4: redacts every deny-listed name, not only the injected one', (): void => {
    const redacted = redactCredentialParams('client=realsecret&api_key=other', ['client'])
    expect(redacted).not.toContain('realsecret')
    expect(redacted).not.toContain('other')
  })

  it('leaves ordinary parameters untouched so the URL stays debuggable', (): void => {
    expect(redactCredentialParams('artist=x&track=y')).toBe('artist=x&track=y')
  })
})

describe('resolveCredentialInjections', (): void => {
  it('returns nothing for a provider with no credentials', (): void => {
    expect(resolveCredentialInjections(undefined, readSecret)).toEqual({ query: [], headers: [] })
    expect(resolveCredentialInjections([], readSecret)).toEqual({ query: [], headers: [] })
  })

  it('resolves a query credential to its exact declared name', (): void => {
    const credentials: CredentialInjection[] = [
      { kind: 'query', name: 'api_key', secret: 'fanarttv_api_key' },
    ]
    expect(resolveCredentialInjections(credentials, readSecret)).toEqual({
      query: [{ name: 'api_key', value: 'value-of-fanarttv_api_key' }],
      headers: [],
    })
  })

  it('lower-cases a header credential name', (): void => {
    const credentials: CredentialInjection[] = [
      { kind: 'header', name: 'X-API-KEY', secret: 'theaudiodb_api_key' },
    ]
    expect(resolveCredentialInjections(credentials, readSecret)).toEqual({
      query: [],
      headers: [{ name: 'x-api-key', value: 'value-of-theaudiodb_api_key' }],
    })
  })

  it('expands a bearer credential into an Authorization header', (): void => {
    const credentials: CredentialInjection[] = [{ kind: 'bearer', secret: 'apple_music_token' }]
    expect(resolveCredentialInjections(credentials, readSecret)).toEqual({
      query: [],
      headers: [{ name: 'authorization', value: 'Bearer value-of-apple_music_token' }],
    })
  })

  it('resolves several credentials at once', (): void => {
    const credentials: CredentialInjection[] = [
      { kind: 'query', name: 'api_key', secret: 'lastfm_api_key' },
      { kind: 'header', name: 'X-App-Id', secret: 'qobuz_app_id' },
    ]
    const resolved = resolveCredentialInjections(credentials, readSecret)
    expect(resolved.query).toHaveLength(1)
    expect(resolved.headers).toHaveLength(1)
  })

  it('propagates the reader failure for an unconfigured secret', (): void => {
    const throwing = (): string => {
      throw new Error('unconfigured')
    }
    expect((): unknown =>
      resolveCredentialInjections([{ kind: 'bearer', secret: 'apple_music_token' }], throwing),
    ).toThrow('unconfigured')
  })
})

describe('assertNoPathCredential', (): void => {
  // TheAudioDB v1: `/api/v1/json/<key>/<endpoint>`.
  const prefixes = ['/api/v1/json/']

  it('P1: refuses a credential the caller spelled as a path segment', (): void => {
    // The path was forwarded verbatim, so this spent the caller's quota, was
    // canonicalized into the SHARED cache key and was written to `canon`.
    expect((): void =>
      assertNoPathCredential('api/v1/json/CALLERKEY/search.php', prefixes),
    ).toThrow(BadRequestException)
  })

  it('P1: names the position and never the value', (): void => {
    expect((): void =>
      assertNoPathCredential('api/v1/json/CALLERKEY/search.php', prefixes),
    ).toThrow(/path segment after '\/api\/v1\/json\/'/)
    expect((): void =>
      assertNoPathCredential('api/v1/json/CALLERKEY/search.php', prefixes),
    ).not.toThrow(/CALLERKEY/)
  })

  it('P1: matches the segment case-insensitively and with or without a leading slash', (): void => {
    expect((): void => assertNoPathCredential('/API/V1/JSON/KEY/search.php', prefixes)).toThrow(
      BadRequestException,
    )
  })

  it('P1: accepts a path that does not reach the declared position', (): void => {
    for (const path of [
      'api/v2/json/artist/112024',
      'api/v1/json/',
      'api/v1/json',
      'api/v1',
      'api/v1x/json/KEY/search.php',
    ]) {
      expect((): void => assertNoPathCredential(path, prefixes)).not.toThrow()
    }
  })

  it('P1: leaves every provider that declares no position alone', (): void => {
    // Deliberately not a global entropy heuristic: an MBID, an Apple catalog id
    // and an archive.org identifier are all opaque, high-entropy segments that
    // are ordinary traffic here.
    for (const path of [
      'v3/music/ba853904-ae25-4ebb-89d6-c44cfbd71bd2',
      'v1/catalog/us/artists/178834',
      'metadata/gd1977-05-08.sbd.hicks.4982.sbeok.shnf',
    ]) {
      expect((): void => assertNoPathCredential(path)).not.toThrow()
      expect(findPathCredentials(path)).toEqual([])
    }
  })
})

describe('redactPathCredentials', (): void => {
  const prefixes = ['/api/v1/json/']

  it('P1: masks the refused segment so the refusal itself does not log it', (): void => {
    expect(redactPathCredentials('api/v1/json/CALLERKEY/search.php', prefixes)).toBe(
      `api/v1/json/${REDACTED}/search.php`,
    )
  })

  it('P1: leaves a path with nothing at the declared position untouched', (): void => {
    expect(redactPathCredentials('api/v2/json/artist/112024', prefixes)).toBe(
      'api/v2/json/artist/112024',
    )
    expect(redactPathCredentials('v3/music/mbid')).toBe('v3/music/mbid')
  })
})

describe('the global deny-list against the registry', (): void => {
  it('P2: covers every name a registered provider injects', (): void => {
    // The credential guard runs BEFORE the provider resolves, so that a
    // configured, an unconfigured and an unknown provider answer a
    // client-supplied credential identically. It knows the provider-specific
    // names only for a key the registry names; while every injected name is
    // also on the global list, the refusal does not depend on that lookup at
    // all. A future provider whose injected name is NOT here would still be
    // refused under its own key, but a client naming no provider would get the
    // 404 instead - add the name here rather than relying on that.
    for (const definition of Object.values(PROVIDERS)) {
      const injected = injectedCredentialNames(definition)
      for (const name of injected.query) {
        expect(isDeniedQueryParam(name)).toBe(true)
      }
      for (const name of injected.header) {
        expect(isDeniedClientHeader(name)).toBe(true)
      }
    }
  })
})

describe('upstreamSecrets', (): void => {
  it('names the static secrets and the minters a provider sends, and reads no value', (): void => {
    const credentials: CredentialInjection[] = [
      { kind: 'query', name: 'api_key', secret: 'lastfm_api_key' },
      { kind: 'header', name: 'X-App-Id', secret: 'qobuz_app_id' },
      { kind: 'bearer', secret: 'apple_music_token' },
      { kind: 'minted-bearer', minter: 'spotify' },
    ]

    expect(upstreamSecrets(credentials)).toEqual({
      secrets: ['lastfm_api_key', 'qobuz_app_id', 'apple_music_token'],
      minters: ['spotify'],
    })
  })

  it('names nothing for an anonymous provider', (): void => {
    expect(upstreamSecrets(undefined)).toEqual({ secrets: [], minters: [] })
    expect(upstreamSecrets([])).toEqual({ secrets: [], minters: [] })
  })

  it('agrees with what resolveCredentialInjections attaches, for every provider', (): void => {
    // A credential that is sent but not swept for is the gap this guards.
    for (const definition of Object.values(PROVIDERS)) {
      const read: SecretName[] = []
      const minted: string[] = []
      resolveCredentialInjections(
        definition.credentials,
        (name): string => {
          read.push(name)
          return readSecret(name)
        },
        (minter): string => {
          minted.push(minter)
          return 'minted-token-value'
        },
      )

      expect(upstreamSecrets(definition.credentials)).toEqual({ secrets: read, minters: minted })
    }
  })
})
