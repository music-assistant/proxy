import {
  buildBufferRedactor,
  buildRedactor,
  collectSecretValues,
  REDACTED,
  redactQueryParams,
  scrubText,
} from './redaction.js'
import { SECRETS } from './credential-catalog.js'
import { BadRequestException } from '@nestjs/common'
import { isDeniedQueryParam } from './credential-names.js'
import { assertNoClientCredentials } from '../proxy/credential-guard.js'

describe('collectSecretValues', (): void => {
  it('reads configured values and skips blank, absent and too-short ones', (): void => {
    const env: Record<string, string | undefined> = {
      [SECRETS.lastfm_api_key.envVar]: 'lastfm-secret-value',
      [SECRETS.acoustid_api_key.envVar]: '   ',
      [SECRETS.apple_music_token.envVar]: 'abc',
    }

    const values = collectSecretValues(env)

    expect(values).toContain('lastfm-secret-value')
    expect(values).not.toContain('   ')
    expect(values).not.toContain('abc')
  })

  it('deduplicates a value shared by two secrets', (): void => {
    const env: Record<string, string | undefined> = {
      [SECRETS.lastfm_api_key.envVar]: 'same-value-everywhere',
      [SECRETS.acoustid_api_key.envVar]: 'same-value-everywhere',
    }

    expect(collectSecretValues(env)).toEqual(['same-value-everywhere'])
  })

  it("registers the proxy's own signing key, as the raw setting and its private member", (): void => {
    const jwk = JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: 'public-x', d: 'private-d-member' })

    const values = collectSecretValues({ AUTH_SIGNING_JWK: jwk })

    expect(values).toContain(jwk)
    expect(values).toContain('private-d-member')
    expect(values).not.toContain('public-x')
  })

  it('still registers a signing key that is not valid JSON, and does not throw', (): void => {
    expect(collectSecretValues({ AUTH_SIGNING_JWK: '{not json' })).toEqual(['{not json'])
  })

  it('registers the address-hash salt', (): void => {
    expect(collectSecretValues({ IP_HASH_SALT: 'salt-for-addresses' })).toEqual([
      'salt-for-addresses',
    ])
  })

  it.each([
    'REDIS_URL',
    'STATE_REDIS_URL',
    'DATABASE_URL',
    'DATABASE_REPLICA_URL',
    'MIGRATE_DATABASE_URL',
  ])('registers the password embedded in %s, raw and decoded', (setting): void => {
    const values = collectSecretValues({ [setting]: 'postgres://user:p%40ssw0rd-x@host:5432/db' })

    expect(values).toEqual(expect.arrayContaining(['p%40ssw0rd-x', 'p@ssw0rd-x']))
    expect(values).not.toContain('user')
  })

  it('ignores connection URLs without a password and values that are not URLs', (): void => {
    expect(
      collectSecretValues({ REDIS_URL: 'redis://localhost:6379', DATABASE_URL: 'not a url' }),
    ).toEqual([])
  })

  it('masks a configured database password in scrubbed text', (): void => {
    const env = { DATABASE_URL: 'postgres://app:db-secret-pw@db.internal/proxy' }

    expect(scrubText('auth failed with db-secret-pw', env)).toBe(`auth failed with ${REDACTED}`)
  })
})

describe('buildRedactor', (): void => {
  it('masks a value appearing mid-sentence', (): void => {
    const redact = buildRedactor(['topsecret'])
    expect(redact('failed with key topsecret while fetching')).toBe(
      `failed with key ${REDACTED} while fetching`,
    )
  })

  it('treats regex metacharacters in a value literally', (): void => {
    const redact = buildRedactor(['a+b.c*d'])
    expect(redact('key=a+b.c*d')).toBe(`key=${REDACTED}`)
    expect(redact('key=axbXcYd')).toBe('key=axbXcYd')
  })

  it('ignores values under four characters', (): void => {
    const redact = buildRedactor(['ab'])
    expect(redact('a cab in the lab')).toBe('a cab in the lab')
  })

  it('masks the longer of two overlapping values completely', (): void => {
    const redact = buildRedactor(['secret', 'secret-extended-value'])
    expect(redact('token=secret-extended-value')).toBe(`token=${REDACTED}`)
  })

  it('is a no-op when nothing is maskable', (): void => {
    const redact = buildRedactor([])
    expect(redact('nothing to do here')).toBe('nothing to do here')
  })
})

describe('buildBufferRedactor', (): void => {
  it('R1 (binary corruption): returns the identical buffer when nothing matched', (): void => {
    const redact = buildBufferRedactor(['topsecret'])
    const body = Buffer.from([0x00, 0xff, 0xfe, 0x80])

    // Identity is what the proxy uses to prove a body was passed through.
    expect(redact(body)).toBe(body)
  })

  it('R1 (binary corruption): replaces bytes, never a decoded string', (): void => {
    const redact = buildBufferRedactor(['topsecret'])
    // 0x80 alone and 0xc3 0x28 are both invalid UTF-8.
    const body = Buffer.concat([
      Buffer.from([0x80, 0xc3, 0x28]),
      Buffer.from('topsecret', 'utf8'),
      Buffer.from([0xff, 0xfe]),
    ])

    const masked = redact(body)

    expect(masked.subarray(0, 3).equals(Buffer.from([0x80, 0xc3, 0x28]))).toBe(true)
    expect(masked.subarray(masked.length - 2).equals(Buffer.from([0xff, 0xfe]))).toBe(true)
    expect(masked.includes('topsecret', 0, 'utf8')).toBe(false)
  })

  it('R1 (binary corruption): masks the longer of two overlapping values completely', (): void => {
    const redact = buildBufferRedactor(['secret', 'secret-extended-value'])

    const masked = redact(Buffer.from('token=secret-extended-value', 'utf8'))

    expect(masked.toString('utf8')).toBe(`token=${REDACTED}`)
  })

  it('R1 (binary corruption): masks a value at the very start and very end', (): void => {
    const redact = buildBufferRedactor(['topsecret'])

    expect(redact(Buffer.from('topsecret', 'utf8')).toString('utf8')).toBe(REDACTED)
    expect(redact(Buffer.from('a topsecret', 'utf8')).toString('utf8')).toBe(`a ${REDACTED}`)
    expect(redact(Buffer.from('topsecret b', 'utf8')).toString('utf8')).toBe(`${REDACTED} b`)
  })

  it('R1 (binary corruption): is a no-op when nothing is maskable', (): void => {
    const body = Buffer.from('nothing to do here', 'utf8')

    expect(buildBufferRedactor([])(body)).toBe(body)
  })
})

describe('redactQueryParams', (): void => {
  it('masks a deny-listed parameter value', (): void => {
    expect(redactQueryParams('https://x.test/v3?api_key=REALKEY')).toBe(
      `https://x.test/v3?api_key=${REDACTED}`,
    )
  })

  it('matches the parameter name case-insensitively', (): void => {
    // The gap this closes: an upstream reads ?API_KEY= and ?api_key= as the
    // same parameter, so a case-sensitive redactor lets one through intact.
    expect(redactQueryParams('https://x.test/v3?API_KEY=REALKEY')).toBe(
      `https://x.test/v3?API_KEY=${REDACTED}`,
    )
    expect(redactQueryParams('https://x.test/v3?Api-Key=REALKEY')).toBe(
      `https://x.test/v3?Api-Key=${REDACTED}`,
    )
  })

  it('masks a parameter that is not first in the query', (): void => {
    expect(redactQueryParams('https://x.test/v3?mbid=abc&api_key=REALKEY&format=json')).toBe(
      `https://x.test/v3?mbid=abc&api_key=${REDACTED}&format=json`,
    )
  })

  it('masks several deny-listed parameters at once', (): void => {
    expect(redactQueryParams('?client=CID&api_sig=SIG&track=song')).toBe(
      `?client=${REDACTED}&api_sig=${REDACTED}&track=song`,
    )
  })

  it('works on a bare query string with no leading marker', (): void => {
    expect(redactQueryParams('api_key=REALKEY&q=x')).toBe(`api_key=${REDACTED}&q=x`)
  })

  it('leaves non-credential parameters untouched', (): void => {
    expect(redactQueryParams('?artist=radiohead&album=kid+a')).toBe('?artist=radiohead&album=kid+a')
  })

  it('does not match a parameter whose name merely contains a denied name', (): void => {
    expect(redactQueryParams('?public_key_id=abc123')).toBe('?public_key_id=abc123')
  })

  it('returns an empty string unchanged', (): void => {
    expect(redactQueryParams('')).toBe('')
  })

  it('C3 (redaction drift): masks every near miss the guard refuses', (): void => {
    // The guard folded the name and refused these with a 400; the redactor
    // matched literal names and missed all five, so the refused value was
    // written verbatim into the request log line for that very refusal.
    for (const name of ['api_key%20', '%20api_key', 'api+key', 'api_key[]', 'api_key[0]']) {
      const text = `https://x.test/2.0/?artist=cher&${name}=LEAKTOKEN_AAA`
      expect(isDeniedQueryParam(name)).toBe(true)
      expect(redactQueryParams(text)).not.toContain('LEAKTOKEN_AAA')
      expect(redactQueryParams(text)).toContain(`${name}=${REDACTED}`)
    }
  })

  it('C3 (redaction drift): masks the folded spellings too, so one matcher serves both', (): void => {
    for (const name of ['api.key', 'api%2Ekey', 'api_key[0][1]', 'token[0][0]', 'api_key%2520']) {
      const text = `?method=artist.getinfo&${name}=FINALTOKEN_DOT&format=json`
      expect(isDeniedQueryParam(name)).toBe(true)
      expect(redactQueryParams(text)).not.toContain('FINALTOKEN_DOT')
    }
  })

  it.each([
    ['no-break space suffix', 'api_key%C2%A0'],
    ['ideographic space suffix', 'api_key%E3%80%80'],
    ['no-break space prefix', '%C2%A0api_key'],
    ['four-times-encoded name', '%25252561pi_key'],
    ['NUL-terminated name', 'api_key%00x'],
  ])(
    'C3 (redaction drift): masks what the guard refuses after its own decode: %s',
    (_label: string, name: string): void => {
      // The guard sees a name only after URLSearchParams decoded it as UTF-8;
      // the redactor reads it raw out of the URL and decoded it bytewise. Each
      // of these was refused with a 400 and then logged, value and all.
      const query = `artist=cher&${name}=DRIFTTOKEN_X`
      expect((): void => assertNoClientCredentials({}, query)).toThrow(BadRequestException)
      expect(redactQueryParams(`/v1/lastfm/2.0/?${query}`)).not.toContain('DRIFTTOKEN_X')
    },
  )

  it('C3 (redaction drift): leaves the parameter names the guard serves alone', (): void => {
    const text = '?track_name=a&artist_name=b&album=c&q=d&format=json&public_key_id=e'
    expect(redactQueryParams(text)).toBe(text)
  })
})

describe('scrubText', (): void => {
  it('removes both the injected secret value and a client-supplied credential param', (): void => {
    const env: Record<string, string | undefined> = {
      [SECRETS.fanarttv_api_key.envVar]: 'injected-fanart-key',
    }
    const url =
      'http://webservice.fanart.tv/v3/music/MBID?api_key=injected-fanart-key&api_sig=CLIENTSIG'

    const scrubbed = scrubText(url, env)

    expect(scrubbed).not.toContain('injected-fanart-key')
    expect(scrubbed).not.toContain('CLIENTSIG')
    expect(scrubbed).toContain('/v3/music/MBID')
  })

  it('removes a secret value from a path segment, not just a query parameter', (): void => {
    const env: Record<string, string | undefined> = {
      [SECRETS.theaudiodb_api_key.envVar]: 'pathkey123456',
    }

    const scrubbed = scrubText(
      'https://www.theaudiodb.com/api/v1/json/pathkey123456/search.php',
      env,
    )

    expect(scrubbed).not.toContain('pathkey123456')
  })

  it('returns an empty string unchanged', (): void => {
    expect(scrubText('', {})).toBe('')
  })

  it('R5 (redactor cache): keeps each environment separate across alternating calls', (): void => {
    // The redactor is memoized, so the risk is a cached pattern answering for an
    // environment it was not built from. Alternating proves the cache keys on
    // the values rather than simply holding the first one it ever saw.
    const first: Record<string, string | undefined> = {
      [SECRETS.lastfm_api_key.envVar]: 'first-env-secret-value',
    }
    const second: Record<string, string | undefined> = {
      [SECRETS.lastfm_api_key.envVar]: 'second-env-secret-value',
    }

    for (let round = 0; round < 3; round += 1) {
      expect(scrubText('saw first-env-secret-value here', first)).toBe(`saw ${REDACTED} here`)
      expect(scrubText('saw first-env-secret-value here', second)).toBe(
        'saw first-env-secret-value here',
      )
      expect(scrubText('saw second-env-secret-value here', second)).toBe(`saw ${REDACTED} here`)
    }
  })

  it('R5 (redactor cache): picks up a secret added to the same env object after the first call', (): void => {
    // This is the case a cache keyed on nothing would get wrong forever, and it
    // is not hypothetical: ConfigModule copies `.env` into process.env during
    // boot, AFTER the preloaded Sentry instrumentation has already had a chance
    // to call scrubText through its scrubbers.
    const env: Record<string, string | undefined> = {}

    expect(scrubText('later-configured-secret in a log line', env)).toBe(
      'later-configured-secret in a log line',
    )

    env[SECRETS.lastfm_api_key.envVar] = 'later-configured-secret'

    expect(scrubText('later-configured-secret in a log line', env)).toBe(
      `${REDACTED} in a log line`,
    )
  })

  it('R5 (redactor cache): notices a secret removed from the environment', (): void => {
    const env: Record<string, string | undefined> = {
      [SECRETS.lastfm_api_key.envVar]: 'temporarily-configured-value',
    }

    expect(scrubText('holds temporarily-configured-value', env)).toBe(`holds ${REDACTED}`)

    delete env[SECRETS.lastfm_api_key.envVar]

    expect(scrubText('holds temporarily-configured-value', env)).toBe(
      'holds temporarily-configured-value',
    )
  })
})

describe('reserved token-exchange secrets', (): void => {
  it.each(['SPOTIFY_CLIENT_SECRET', 'TIDAL_APP_CLIENT_ID', 'TIDAL_APP_CLIENT_SECRET'])(
    'are collected for the log redactor when %s is set',
    (envVar): void => {
      expect(collectSecretValues({ [envVar]: 'reserved-secret-value' })).toEqual([
        'reserved-secret-value',
      ])
      expect(
        scrubText('log line reserved-secret-value', { [envVar]: 'reserved-secret-value' }),
      ).toBe(`log line ${REDACTED}`)
    },
  )
})

describe('connection URL passwords', (): void => {
  it('collects a password given in the query string', (): void => {
    const values = collectSecretValues({
      DATABASE_URL: 'postgres://app@db:5432/proxy?sslmode=verify-full&password=q%40ery-pw',
    })

    expect(values).toEqual(expect.arrayContaining(['q%40ery-pw', 'q@ery-pw']))
  })

  it('collects both when the query password overrides the userinfo one', (): void => {
    const values = collectSecretValues({
      DATABASE_URL: 'postgres://app:userinfo-pw@db/proxy?password=override-pw',
    })

    expect(values).toEqual(expect.arrayContaining(['userinfo-pw', 'override-pw']))
  })

  it('masks a query-string password in scrubbed text', (): void => {
    const env = { DATABASE_REPLICA_URL: 'postgresql://app@replica/proxy?password=replica-pw' }

    expect(scrubText('auth failed: replica-pw', env)).toBe(`auth failed: ${REDACTED}`)
  })

  it('does not treat other query parameters as passwords', (): void => {
    expect(
      collectSecretValues({ DATABASE_URL: 'postgres://app@db/proxy?sslmode=require&user=app' }),
    ).toEqual([])
  })

  it('collects a query password whose parameter name is percent-encoded', (): void => {
    const values = collectSecretValues({
      DATABASE_URL: 'postgres://app@db/proxy?%70assword=encoded-name-pw',
    })

    expect(values).toContain('encoded-name-pw')
  })
})
