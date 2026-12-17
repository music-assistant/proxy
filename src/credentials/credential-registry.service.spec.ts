import { ConfigService } from '@nestjs/config'
import { Logger } from '@nestjs/common'
import { CredentialRegistryService } from './credential-registry.service.js'
import { SECRETS } from './credential-catalog.js'
import { REDACTED, runtimeSecretValues, scrubText } from './redaction.js'
import { MissingSecretException } from '../shared/exceptions/app.exceptions.js'

/**
 * Builds a registry over a fixed set of env values.
 * @param env - Environment variable names mapped to their values.
 * @returns A registry reading from exactly that environment.
 */
function registryFor(env: Record<string, string>): CredentialRegistryService {
  const config = {
    get: (name: string): string | undefined => env[name],
  } as unknown as ConfigService

  return new CredentialRegistryService(config)
}

/**
 * Runs a function with Nest's Logger.log captured rather than printed.
 * Done by prototype swap because the suite runs as ESM, where the `jest` global
 * is not available and no other spec in this repo depends on it.
 * @param run - The function to execute while logging is captured.
 * @returns Every message the function logged, as strings.
 */
function captureLogs(run: () => void): string[] {
  const emitted: string[] = []
  const original = Logger.prototype.log
  Logger.prototype.log = function capture(message: unknown): void {
    emitted.push(String(message))
  }

  try {
    run()
  } finally {
    Logger.prototype.log = original
  }

  return emitted
}

const LASTFM = SECRETS.lastfm_api_key.envVar
const ACOUSTID = SECRETS.acoustid_api_key.envVar

describe('CredentialRegistryService', (): void => {
  describe('has / require', (): void => {
    it('reports a configured secret and returns its value', (): void => {
      const registry = registryFor({ [LASTFM]: 'lastfm-configured-value' })

      expect(registry.has('lastfm_api_key')).toBe(true)
      expect(registry.require('lastfm_api_key')).toBe('lastfm-configured-value')
    })

    it('treats a blank value as unconfigured', (): void => {
      const registry = registryFor({ [LASTFM]: '   ' })

      expect(registry.has('lastfm_api_key')).toBe(false)
    })

    it.each([
      ['a line break', 'lastfm-first-half\nlastfm-second-half'],
      ['a carriage return', 'lastfm-first-half\rlastfm-second-half'],
      ['a NUL', 'lastfm-first-half\u0000lastfm-second-half'],
      ['a tab', 'lastfm-first-half\tlastfm-second-half'],
      ['a DEL', 'lastfm-first-half\u007flastfm-second-half'],
    ])('never hands out a value holding %s, but still masks it', (_label, value): void => {
      // fetch quotes such a value in the error it throws for the header.
      const registry = registryFor({ [LASTFM]: value })

      expect(registry.has('lastfm_api_key')).toBe(false)
      expect((): string => registry.require('lastfm_api_key')).toThrow(MissingSecretException)
      expect(registry.redact(`Headers.append: "${value}" is an invalid header value.`)).toBe(
        `Headers.append: "${REDACTED}" is an invalid header value.`,
      )
    })

    it('reports an unusable value by its setting name only', (): void => {
      const registry = registryFor({ [LASTFM]: 'lastfm-first-half\nlastfm-second-half' })
      const errors: string[] = []
      const original = Logger.prototype.error
      Logger.prototype.error = function capture(message: unknown): void {
        errors.push(String(message))
      }
      let inventory: string[]
      try {
        inventory = captureLogs((): void => registry.onModuleInit())
      } finally {
        Logger.prototype.error = original
      }

      expect(errors).toHaveLength(1)
      expect(errors[0]).toContain(LASTFM)
      expect(errors[0]).toContain('control character')
      expect(inventory.join('\n')).toContain('lastfm_api_key (unusable)')
      expect([...errors, ...inventory].join('\n')).not.toContain('lastfm-first-half')
      expect([...errors, ...inventory].join('\n')).not.toContain('lastfm-second-half')
    })

    it('throws MissingSecretException for an unconfigured secret', (): void => {
      const registry = registryFor({})

      expect((): string => registry.require('lastfm_api_key')).toThrow(MissingSecretException)
    })

    it('names the secret and env var in the exception but carries no value', (): void => {
      const registry = registryFor({})

      try {
        registry.require('acoustid_api_key')
        throw new Error('expected require to throw')
      } catch (error) {
        const message = (error as Error).message
        expect(message).toContain('acoustid_api_key')
        expect(message).toContain(ACOUSTID)
      }
    })
  })

  describe('redact', (): void => {
    it('masks a configured secret value appearing as a bare string', (): void => {
      const registry = registryFor({ [LASTFM]: 'lastfm-configured-value' })

      expect(registry.redact('failed using lastfm-configured-value upstream')).toBe(
        `failed using ${REDACTED} upstream`,
      )
    })

    it('masks a deny-listed query parameter even when its value is not a known secret', (): void => {
      const registry = registryFor({})

      expect(registry.redact('https://x.test/?api_key=SOMEONE_ELSES_KEY')).toBe(
        `https://x.test/?api_key=${REDACTED}`,
      )
    })

    it('returns an empty string unchanged', (): void => {
      expect(registryFor({}).redact('')).toBe('')
    })
  })

  describe('containsSecret', (): void => {
    it('detects a configured value and ignores unrelated text', (): void => {
      const registry = registryFor({ [LASTFM]: 'lastfm-configured-value' })

      expect(registry.containsSecret('body with lastfm-configured-value inside')).toBe(true)
      expect(registry.containsSecret('body with nothing interesting')).toBe(false)
    })
  })

  describe('responseSweep', (): void => {
    it('returns the identical buffer object when no secret is present', (): void => {
      const registry = registryFor({ [LASTFM]: 'lastfm-configured-value' })
      const body = Buffer.from('{"artist":"radiohead"}', 'utf8')

      // Identity, not equality: the proxy replays stored bytes verbatim, so an
      // untouched body must never be reallocated or re-encoded on the way through.
      expect(registry.responseSweep(['lastfm_api_key']).body(body)).toBe(body)
    })

    it('returns a masked buffer when a secret is present', (): void => {
      const registry = registryFor({ [LASTFM]: 'lastfm-configured-value' })
      const body = Buffer.from('{"error":"bad key lastfm-configured-value"}', 'utf8')

      const masked = registry.responseSweep(['lastfm_api_key']).body(body)

      expect(masked).not.toBe(body)
      expect(masked.toString('utf8')).not.toContain('lastfm-configured-value')
      expect(masked.toString('utf8')).toContain(REDACTED)
    })

    it('leaves binary bodies alone', (): void => {
      const registry = registryFor({ [LASTFM]: 'lastfm-configured-value' })
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe])

      expect(registry.responseSweep(['lastfm_api_key']).body(png)).toBe(png)
    })

    it('R1 (binary corruption): masks a secret inside a non-UTF-8 body without touching the other bytes', (): void => {
      const registry = registryFor({ [LASTFM]: 'lastfm-configured-value' })

      // Deliberately NOT decodable as UTF-8: a lone 0xff/0xfe, a bare
      // continuation byte (0x80) and a truncated two-byte sequence (0xc3 0x28).
      // The previous implementation round-tripped the whole body through
      // `toString('utf8')`, which turns every one of these into U+FFFD, and that
      // corrupted copy was what got returned to the client AND cached. The old
      // "leaves binary bodies alone" case never caught it because a body with no
      // secret takes the early return and never reaches the decode.
      const prefix = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0x00])
      const suffix = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x80, 0x81, 0xfd, 0x0a])
      const body = Buffer.concat([prefix, Buffer.from('lastfm-configured-value', 'utf8'), suffix])

      const masked = registry.responseSweep(['lastfm_api_key']).body(body)

      expect(masked).not.toBe(body)
      // The bytes on either side of the match must survive exactly. This is the
      // assertion the old implementation failed: it rewrote them as ef bf bd.
      expect(masked.subarray(0, prefix.length).equals(prefix)).toBe(true)
      expect(masked.subarray(masked.length - suffix.length).equals(suffix)).toBe(true)
      expect(masked.includes('lastfm-configured-value', 0, 'utf8')).toBe(false)
      expect(masked.includes(REDACTED, 0, 'utf8')).toBe(true)
      // Spliced, not padded: the length moves by exactly the difference.
      expect(masked.length).toBe(body.length - 'lastfm-configured-value'.length + REDACTED.length)
      // No replacement character anywhere: nothing was decoded.
      expect(masked.includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false)
    })

    it('R1 (binary corruption): masks every occurrence in a binary body', (): void => {
      const registry = registryFor({ [LASTFM]: 'lastfm-configured-value' })
      const secret = Buffer.from('lastfm-configured-value', 'utf8')
      const noise = Buffer.from([0xff, 0x80, 0xc3])
      const body = Buffer.concat([noise, secret, noise, secret, noise])

      const masked = registry.responseSweep(['lastfm_api_key']).body(body)

      expect(masked.includes(secret)).toBe(false)
      expect(
        masked.equals(
          Buffer.concat([
            noise,
            Buffer.from(REDACTED, 'utf8'),
            noise,
            Buffer.from(REDACTED, 'utf8'),
            noise,
          ]),
        ),
      ).toBe(true)
    })

    it('returns an empty buffer unchanged', (): void => {
      const empty = Buffer.alloc(0)

      const registry = registryFor({ [LASTFM]: 'lastfm-configured-value' })

      expect(registry.responseSweep(['lastfm_api_key']).body(empty)).toBe(empty)
    })

    it("leaves another provider's secret and a held secret alone", (): void => {
      // A response is swept for what its upstream was given. Swept for every
      // secret, it told a client whether text it had made the upstream repeat
      // was one of them.
      const registry = registryFor({
        [LASTFM]: 'lastfm-configured-value',
        [ACOUSTID]: 'acoustid-configured-value',
        [SECRETS.deezer_decrypt_key.envVar]: 'deezer-held-secret-value',
      })
      const body = Buffer.from('{"q":"acoustid-configured-value deezer-held-secret-value"}')
      const sweep = registry.responseSweep(['lastfm_api_key'])

      expect(sweep.body(body)).toBe(body)
      expect(sweep.header('acoustid-configured-value')).toBe('acoustid-configured-value')
      // Still masked where no client reads it.
      expect(registry.redact(body.toString())).toBe(`{"q":"${REDACTED} ${REDACTED}"}`)
    })

    it('masks nothing for a provider that carries no secret', (): void => {
      const registry = registryFor({ [LASTFM]: 'lastfm-configured-value' })
      const body = Buffer.from('lastfm-configured-value')

      expect(registry.responseSweep([]).body(body)).toBe(body)
      expect(registry.responseSweep([]).header('lastfm-configured-value')).toBe(
        'lastfm-configured-value',
      )
    })

    it('does not sweep a response for a value shorter than 16 characters', (): void => {
      // A short key can be guessed through the sweep, and its digits turn up by
      // chance inside ordinary ids, where masking them breaks the body.
      const registry = registryFor({ [SECRETS.theaudiodb_api_key.envVar]: '523532' })
      const body = Buffer.from('{"idArtist":"15235321","strQuery":"523532"}')
      const sweep = registry.responseSweep(['theaudiodb_api_key'])

      expect(sweep.body(body)).toBe(body)
      expect(sweep.header('"523532"')).toBe('"523532"')
      // Logs and audit fields keep the lower floor.
      expect(registry.redact('key 523532')).toBe(`key ${REDACTED}`)
    })

    it('sweeps a value of exactly 16 characters', (): void => {
      const registry = registryFor({ [LASTFM]: '0123456789abcdef' })
      const body = Buffer.from('x0123456789abcdefx')

      expect(registry.responseSweep(['lastfm_api_key']).body(body).toString()).toBe(`x${REDACTED}x`)
    })

    it("does not sweep a minted provider's response for its minter's exchange secrets", (): void => {
      // The client id and secret go to the token endpoint, never to the API
      // whose answer this is. Swept for, an API that repeats a client's text
      // would tell that client whether the text is one of them.
      const registry = registryFor({
        SPOTIFY_CLIENT_ID: 'spotify-client-id-value',
        SPOTIFY_CLIENT_SECRET: 'spotify-client-secret-value',
        TIDAL_APP_CLIENT_SECRET: 'tidal-app-client-secret-value',
      })
      const text =
        'spotify-client-id-value spotify-client-secret-value tidal-app-client-secret-value'
      const body = Buffer.from(text)
      const sweep = registry.responseSweep([], ['spotify'])

      expect(sweep.body(body)).toBe(body)
      expect(sweep.header(text)).toBe(text)
      // Still masked where no client reads it.
      expect(registry.redact(text)).toBe(`${REDACTED} ${REDACTED} ${REDACTED}`)
    })

    it('masks a secret in a header value, and a deny-listed parameter by its name', (): void => {
      const registry = registryFor({ [LASTFM]: 'lastfm-configured-value' })
      const sweep = registry.responseSweep(['lastfm_api_key'])

      expect(sweep.header('attachment; filename="lastfm-configured-value.json"')).toBe(
        `attachment; filename="${REDACTED}.json"`,
      )
      expect(sweep.header('https://x.test/?api_key=SOMEONE_ELSES_KEY')).toBe(
        `https://x.test/?api_key=${REDACTED}`,
      )
      expect(sweep.header('')).toBe('')
    })
  })

  describe("the proxy's own secrets", (): void => {
    const jwk = JSON.stringify({
      kty: 'OKP',
      crv: 'Ed25519',
      x: 'public-x',
      d: 'registry-private-d',
    })

    it.each([
      ['the signing key', { AUTH_SIGNING_JWK: jwk }, jwk],
      ['the private member of the signing key', { AUTH_SIGNING_JWK: jwk }, 'registry-private-d'],
      ['the address-hash salt', { IP_HASH_SALT: 'registry-salt-value' }, 'registry-salt-value'],
      [
        'a database password',
        { DATABASE_URL: 'postgres://app:registry-db-pw@db/proxy' },
        'registry-db-pw',
      ],
      [
        'a state store password',
        { STATE_REDIS_URL: 'redis://:registry-state-pw@state:6379' },
        'registry-state-pw',
      ],
    ])('masks %s in text and containsSecret, not in a response', (_label, env, secret): void => {
      const registry = registryFor({ ...env, [LASTFM]: 'lastfm-configured-value' })
      const text = `upstream echoed ${secret} back`
      const body = Buffer.from(text)

      expect(registry.redact(text)).toBe(`upstream echoed ${REDACTED} back`)
      expect(registry.containsSecret(text)).toBe(true)
      // No upstream is given these, so none can echo them, and sweeping a
      // response for them would only let a client test guesses at them.
      expect(registry.responseSweep(['lastfm_api_key']).body(body)).toBe(body)
      expect(registry.responseSweep([], ['spotify']).body(body)).toBe(body)
    })

    it('leaves the public half of the signing key alone', (): void => {
      expect(registryFor({ AUTH_SIGNING_JWK: jwk }).containsSecret('x is public-x')).toBe(false)
    })
  })

  describe('token-exchange secrets', (): void => {
    it.each(['SPOTIFY_CLIENT_SECRET', 'TIDAL_APP_CLIENT_ID', 'TIDAL_APP_CLIENT_SECRET'])(
      'masks a configured %s',
      (envVar): void => {
        const registry = registryFor({ [envVar]: `${envVar.toLowerCase()}-value` })

        expect(registry.redact(`leak ${envVar.toLowerCase()}-value`)).toBe(`leak ${REDACTED}`)
      },
    )

    it('keeps them in exchange custody, each naming its minter', (): void => {
      expect(SECRETS.spotify_client_id).toMatchObject({
        custody: 'exchange',
        exchangedBy: 'spotify',
      })
      expect(SECRETS.spotify_client_secret).toMatchObject({
        custody: 'exchange',
        exchangedBy: 'spotify',
      })
      expect(SECRETS.tidal_app_client_id).toMatchObject({
        custody: 'exchange',
        exchangedBy: 'tidal',
      })
      expect(SECRETS.tidal_app_client_secret).toMatchObject({
        custody: 'exchange',
        exchangedBy: 'tidal',
      })
    })

    it('still holds the seven secrets this proxy cannot use', (): void => {
      const held = Object.values(SECRETS)
        .filter((secret): boolean => secret.custody === 'hold')
        .map((secret): string => secret.name)
        .sort()
      expect(held).toEqual([
        'deezer_decrypt_key',
        'lastfm_api_secret',
        'qobuz_app_secret',
        'tidal_client_id',
        'tidal_client_id_v2',
        'tidal_client_secret',
        'tidal_client_secret_v2',
      ])
    })
  })

  describe('onModuleInit', (): void => {
    it('logs the inventory without ever emitting a secret value', (): void => {
      const registry = registryFor({ [LASTFM]: 'lastfm-configured-value' })

      const joined = captureLogs((): void => registry.onModuleInit()).join('\n')
      expect(joined).toContain('lastfm_api_key (configured)')
      expect(joined).toContain('acoustid_api_key (not configured)')
      expect(joined).not.toContain('lastfm-configured-value')
      // Not even a length: that is a meaningful hint about a secret.
      expect(joined).not.toContain(String('lastfm-configured-value'.length))
    })

    it('says when an injected secret is too short for the response sweep', (): void => {
      const registry = registryFor({
        [SECRETS.theaudiodb_api_key.envVar]: '523532',
        SPOTIFY_CLIENT_ID: 'short-client-id',
        [SECRETS.deezer_decrypt_key.envVar]: 'short-held',
        [LASTFM]: 'lastfm-configured-value',
      })

      const joined = captureLogs((): void => registry.onModuleInit()).join('\n')
      expect(joined).toContain('theaudiodb_api_key (configured, too short to sweep from responses)')
      expect(joined).toContain('lastfm_api_key (configured)')
      // No response is swept for an exchanged or a held secret, whatever its
      // length: the first goes to a token endpoint only, the second nowhere.
      expect(joined).toContain('spotify_client_id -> spotify minter (configured)')
      expect(joined).toContain('deezer_decrypt_key (configured)')
      expect(joined).not.toContain('523532')
      expect(joined).not.toContain('short-client-id')
    })

    it('separates injected, exchanged and held secrets', (): void => {
      const registry = registryFor({})
      const emitted = captureLogs((): void => registry.onModuleInit())

      const injected = emitted.find((line): boolean => line.includes('inventory - injected:')) ?? ''
      const exchanged =
        emitted.find((line): boolean => line.includes('exchanged for app tokens')) ?? ''
      const held = emitted.find((line): boolean => line.includes('held, never injected')) ?? ''

      expect(injected).toContain('lastfm_api_key')
      expect(injected).not.toContain('deezer_decrypt_key')
      expect(injected).not.toContain('spotify_client_id')
      expect(exchanged).toContain('spotify_client_id -> spotify minter')
      expect(exchanged).toContain('tidal_app_client_secret -> tidal minter')
      expect(held).toContain('deezer_decrypt_key')
      expect(held).not.toContain('spotify_client_id')
    })
  })
})

describe('runtime secret values (minted tokens)', (): void => {
  // The set is process-wide and append-only, as in production: each test adds
  // a value of its own.
  const unique = (label: string): string => `minted-${label}-${Math.random().toString(36).slice(2)}`

  it('masks a value added after the registry was built, in text and bytes', (): void => {
    const registry = registryFor({})
    const token = unique('late')
    const body = Buffer.from(`{"t":"${token}"}`)
    expect(registry.redact(`Bearer ${token}`)).toBe(`Bearer ${token}`)
    // Built now, before the token exists, and rebuilt once it does.
    expect(registry.responseSweep([], ['spotify']).body(body)).toBe(body)

    runtimeSecretValues.add(token, 'spotify')

    expect(registry.redact(`Bearer ${token}`)).toBe(`Bearer ${REDACTED}`)
    expect(registry.responseSweep([], ['spotify']).body(body).toString()).toBe(
      `{"t":"${REDACTED}"}`,
    )
    expect(registry.containsSecret(`x${token}x`)).toBe(true)
  })

  it('is swept only from the response of a provider that sends a minted token', (): void => {
    const registry = registryFor({ [LASTFM]: 'lastfm-configured-value' })
    const token = unique('scoped')
    runtimeSecretValues.add(token, 'tidal')
    const body = Buffer.from(`{"t":"${token}"}`)

    expect(registry.responseSweep(['lastfm_api_key']).body(body)).toBe(body)
    expect(registry.responseSweep([], ['tidal']).body(body).toString()).toBe(`{"t":"${REDACTED}"}`)
  })

  it("is swept from its own minter's responses and left alone in another minter's", (): void => {
    // Spotify is never sent Tidal's token, so it cannot give it away. Swept for
    // it anyway, a Spotify response would tell a client whether text it had
    // Spotify repeat is Tidal's token.
    const registry = registryFor({})
    const spotify = unique('spotify')
    const tidal = unique('tidal')
    runtimeSecretValues.pin('spotify', spotify)
    runtimeSecretValues.pin('tidal', tidal)
    // The current token of a minter is also matched in escaped spellings.
    const escaped = (token: string): string => token.replace('-', '%2D')
    const text = `{"s":"${spotify}","se":"${escaped(spotify)}","t":"${tidal}","te":"${escaped(tidal)}"}`
    const body = Buffer.from(text)

    const forSpotify = registry.responseSweep([], ['spotify'])
    const forTidal = registry.responseSweep([], ['tidal'])

    expect(forSpotify.body(body).toString()).toBe(
      `{"s":"${REDACTED}","se":"${REDACTED}","t":"${tidal}","te":"${escaped(tidal)}"}`,
    )
    expect(forTidal.body(body).toString()).toBe(
      `{"s":"${spotify}","se":"${escaped(spotify)}","t":"${REDACTED}","te":"${REDACTED}"}`,
    )
    expect(forSpotify.header(`attachment; filename="${spotify}-${tidal}"`)).toBe(
      `attachment; filename="${REDACTED}-${tidal}"`,
    )
    expect(forTidal.header(`attachment; filename="${spotify}-${escaped(tidal)}"`)).toBe(
      `attachment; filename="${spotify}-${REDACTED}"`,
    )
    // A provider that sent both would be swept for both.
    expect(registry.responseSweep([], ['spotify', 'tidal']).body(body).toString()).toBe(
      `{"s":"${REDACTED}","se":"${REDACTED}","t":"${REDACTED}","te":"${REDACTED}"}`,
    )
    // Still masked for both where no client reads it.
    expect(registry.redact(text)).toBe(
      `{"s":"${REDACTED}","se":"${REDACTED}","t":"${REDACTED}","te":"${REDACTED}"}`,
    )
  })

  it("keeps a minter's retired and in-flight tokens out of another minter's sweep", (): void => {
    const registry = registryFor({})
    const retired = unique('tidal-retired')
    const inFlight = unique('tidal-in-flight')
    runtimeSecretValues.pin('tidal', retired)
    runtimeSecretValues.pin('tidal', unique('tidal-current'))
    // Held by a Tidal request that is still in flight, past any rotation.
    const release = runtimeSecretValues.hold(inFlight, 'tidal')
    const body = Buffer.from(`{"r":"${retired}","f":"${inFlight.replace('-', '\\u002d')}"}`)

    expect(registry.responseSweep([], ['spotify']).body(body)).toBe(body)
    expect(registry.responseSweep([], ['tidal']).body(body).toString()).toBe(
      `{"r":"${REDACTED}","f":"${REDACTED}"}`,
    )
    release()
  })

  it('masks it in scrubText, the logger and Sentry path, without a registry', (): void => {
    const token = unique('scrub')
    expect(scrubText(`token ${token}`, {})).toBe(`token ${token}`)

    runtimeSecretValues.add(token, 'spotify')

    expect(scrubText(`token ${token}`, {})).toBe(`token ${REDACTED}`)
  })

  it('keeps masking a superseded value', (): void => {
    const registry = registryFor({})
    const first = unique('first')
    const second = unique('second')
    runtimeSecretValues.add(first, 'spotify')
    runtimeSecretValues.add(second, 'tidal')

    expect(registry.redact(`${first} ${second}`)).toBe(`${REDACTED} ${REDACTED}`)
  })

  it('ignores a value too short to mask safely', (): void => {
    const before = runtimeSecretValues.version
    expect(runtimeSecretValues.add('abc', 'spotify')).toBe(false)
    expect(runtimeSecretValues.version).toBe(before)
  })

  it('does not rebuild when nothing was added', (): void => {
    const token = unique('stable')
    runtimeSecretValues.add(token, 'spotify')
    const before = runtimeSecretValues.version

    expect(runtimeSecretValues.add(token, 'spotify')).toBe(true)
    expect(runtimeSecretValues.version).toBe(before)
  })
})

describe('escaped echoes of an active minted token', (): void => {
  // A b64token with the characters encoders like to escape: `~`, `/` and `=`.
  const token = `echo-${Math.random().toString(36).slice(2)}~a/b=`
  const escapeAll = (value: string, as: (code: string) => string): string =>
    [...value].map((char) => as(char.charCodeAt(0).toString(16).padStart(2, '0'))).join('')

  beforeAll((): void => {
    runtimeSecretValues.pin('spotify', token)
  })

  it.each([
    ['JSON \\u escape of =', token.replace('=', '\\u003d')],
    ['JSON \\u escape in upper case', token.replace('=', '\\u003D')],
    ['form encoding of ~', token.replace('~', '%7E')],
    ['lower-case percent escape', token.replace('~', '%7e')],
    ['JSON escaped slash', token.replace('/', '\\/')],
    ['every character \\u-escaped', escapeAll(token, (hex) => `\\u00${hex}`)],
    ['every character percent-escaped', escapeAll(token, (hex) => `%${hex}`)],
    ['a mix', token.replace('~', '%7E').replace('/', '\\/').replace('=', '\\u003d')],
  ])('masks it written with %s', (_label, spelling): void => {
    const registry = registryFor({})

    expect(registry.redact(`{"t":"${spelling}"}`)).toBe(`{"t":"${REDACTED}"}`)
    expect(registry.containsSecret(`x${spelling}x`)).toBe(true)
    expect(scrubText(`token ${spelling}`, {})).toBe(`token ${REDACTED}`)
  })

  it('masks it in a binary body without touching any other byte', (): void => {
    const registry = registryFor({})
    const before = Buffer.from([0xff, 0x00, 0xc3, 0x28])
    const after = Buffer.from([0x80, 0xfe])
    const body = Buffer.concat([before, Buffer.from(token.replace('=', '\\u003d')), after])

    const out = registry.responseSweep([], ['spotify']).body(body)

    expect(out).toEqual(Buffer.concat([before, Buffer.from(REDACTED), after]))
  })

  it('hands back the very same buffer when nothing matched', (): void => {
    const registry = registryFor({})
    const body = Buffer.from([0xff, 0x00, 0x41, 0x42, 0x43, 0x44])

    expect(registry.responseSweep([], ['spotify']).body(body)).toBe(body)
  })
})

describe('overlapping matches', (): void => {
  // A configured secret that happens to occur inside an active token. Run one
  // after the other, the literal pass would mask it first, break the token's
  // escaped spelling, and let the rest of the token through.
  const inner = `INNER-SECRET-${Math.random().toString(36).slice(2, 10).toUpperCase()}`
  const token = `ovl-${Math.random().toString(36).slice(2)}-${inner}-tail0123456789`
  const echoed = `%${'o'.charCodeAt(0).toString(16)}${token.slice(1)}`

  beforeAll((): void => {
    runtimeSecretValues.pin('tidal', token)
  })

  it('masks the whole token in text', (): void => {
    const registry = registryFor({ [LASTFM]: inner })

    const out = registry.redact(`{"t":"${echoed}"}`)

    expect(out).toBe(`{"t":"${REDACTED}"}`)
  })

  it('masks the whole token in bytes', (): void => {
    const registry = registryFor({ [LASTFM]: inner })

    const out = registry
      .responseSweep(['lastfm_api_key'], ['tidal'])
      .body(Buffer.from(`{"t":"${echoed}"}`))

    expect(out.toString()).toBe(`{"t":"${REDACTED}"}`)
  })

  it('masks the whole token in scrubText', (): void => {
    expect(scrubText(`t=${echoed}`, { [LASTFM]: inner })).toBe(`t=${REDACTED}`)
  })

  it('still masks a non-ASCII configured secret inside a binary body', (): void => {
    const registry = registryFor({ [LASTFM]: 'clé-secrète-ü-longue' })
    const body = Buffer.concat([
      Buffer.from([0xff, 0x00]),
      Buffer.from('clé-secrète-ü-longue', 'utf8'),
      Buffer.from([0xfe]),
    ])

    expect(registry.responseSweep(['lastfm_api_key']).body(body)).toEqual(
      Buffer.concat([Buffer.from([0xff, 0x00]), Buffer.from(REDACTED), Buffer.from([0xfe])]),
    )
  })
})
