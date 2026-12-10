import { ConfigService } from '@nestjs/config'
import {
  assertProviderCredentialsAreInjectable,
  credentialsConfigured,
  type CustodyInputs,
  ProviderConfigService,
} from './provider-config.js'
import { SECRETS } from '../credentials/credential-catalog.js'
import { MINTERS } from '../minting/minter-definitions.js'
import { PROVIDERS } from '../providers/provider-registry.js'
import type { CredentialInjection, ProviderDefinition } from '../providers/provider.types.js'
import { CredentialRegistryService } from '../credentials/credential-registry.service.js'
import type { MinterKey, SecretName } from '../credentials/credential.types.js'

function fakeConfig(map: Record<string, string>): ConfigService {
  return {
    get: <T>(key: string): T | undefined => map[key] as unknown as T,
  } as unknown as ConfigService
}

function fakeSecrets(configured: SecretName[]): CredentialRegistryService {
  const present = new Set<SecretName>(configured)
  return {
    has: (name: SecretName): boolean => present.has(name),
  } as unknown as CredentialRegistryService
}

function makeService(
  env: Record<string, string> = {},
  configured: SecretName[] = [],
): ProviderConfigService {
  return new ProviderConfigService(fakeConfig(env), fakeSecrets(configured))
}

describe('assertProviderCredentialsAreInjectable', (): void => {
  const base = (): CustodyInputs => ({
    providers: Object.values(PROVIDERS),
    secrets: { ...SECRETS },
    minters: { ...MINTERS },
  })
  const minted: ProviderDefinition = {
    key: 'itunes',
    baseUrl: 'https://example.test',
    policies: [{ id: 'itunes.default', ttlSec: 60, mode: 'floor', missCost: 1 }],
    errorTtlSec: 60,
    credentials: [{ kind: 'minted-bearer', minter: 'spotify' }],
  }

  it('passes for the shipped registry, catalog and minters', (): void => {
    expect((): void => assertProviderCredentialsAreInjectable()).not.toThrow()
  })

  it('passes a provider whose minted bearer names an existing minter', (): void => {
    const inputs = { ...base(), providers: [...base().providers, minted] }
    expect((): void => assertProviderCredentialsAreInjectable(inputs)).not.toThrow()
  })

  describe('rule 1: static injections take inject secrets only', (): void => {
    it.each([
      ['an exchange secret', 'spotify_client_secret', 'exchange'],
      ['a hold secret', 'deezer_decrypt_key', 'hold'],
    ])('refuses a bearer of %s', (_label, secret, custody): void => {
      const provider: ProviderDefinition = {
        ...minted,
        credentials: [{ kind: 'bearer', secret: secret as SecretName }],
      }
      expect((): void =>
        assertProviderCredentialsAreInjectable({ ...base(), providers: [provider] }),
      ).toThrow(`custody '${custody}'`)
    })

    it('refuses an unknown secret', (): void => {
      const provider: ProviderDefinition = {
        ...minted,
        credentials: [{ kind: 'query', name: 'k', secret: 'nope' as SecretName }],
      }
      expect((): void =>
        assertProviderCredentialsAreInjectable({ ...base(), providers: [provider] }),
      ).toThrow("unknown secret 'nope'")
    })
  })

  describe('rule 2: exchange secrets belong to their minter', (): void => {
    it('refuses a minted bearer from an unknown minter', (): void => {
      const provider: ProviderDefinition = {
        ...minted,
        credentials: [{ kind: 'minted-bearer', minter: 'deezer' as MinterKey }],
      }
      expect((): void =>
        assertProviderCredentialsAreInjectable({ ...base(), providers: [provider] }),
      ).toThrow("unknown minter 'deezer'")
    })

    it("refuses a minter that uses another minter's exchange secret", (): void => {
      const inputs = base()
      inputs.minters = {
        ...inputs.minters,
        tidal: { ...MINTERS.tidal, clientSecret: 'spotify_client_secret' },
      }
      expect((): void => assertProviderCredentialsAreInjectable(inputs)).toThrow(
        "for minter 'spotify'",
      )
    })

    it('refuses a minter that uses an inject secret', (): void => {
      const inputs = base()
      inputs.minters = {
        ...inputs.minters,
        tidal: { ...MINTERS.tidal, clientId: 'lastfm_api_key' },
      }
      expect((): void => assertProviderCredentialsAreInjectable(inputs)).toThrow("custody 'inject'")
    })

    it('refuses an exchange secret naming a minter that does not exist', (): void => {
      const inputs = base()
      inputs.secrets = {
        ...inputs.secrets,
        spotify_client_id: { ...SECRETS.spotify_client_id, exchangedBy: 'deezer' as MinterKey },
      }
      expect((): void => assertProviderCredentialsAreInjectable(inputs)).toThrow()
    })

    it('refuses an exchange secret its named minter does not use', (): void => {
      const inputs = base()
      inputs.providers = []
      inputs.secrets = {
        ...inputs.secrets,
        lastfm_api_key: { ...SECRETS.lastfm_api_key, custody: 'exchange', exchangedBy: 'tidal' },
      }
      expect((): void => assertProviderCredentialsAreInjectable(inputs)).toThrow(
        "names minter 'tidal', which does not use it",
      )
    })
  })

  describe('rule 3: hold secrets are referenced by nothing', (): void => {
    it('refuses a minter that uses a hold secret', (): void => {
      const inputs = base()
      inputs.minters = {
        ...inputs.minters,
        tidal: { ...MINTERS.tidal, clientId: 'tidal_client_id_v2' },
      }
      expect((): void => assertProviderCredentialsAreInjectable(inputs)).toThrow("custody 'hold'")
    })

    it('refuses a hold secret that names a minter', (): void => {
      const inputs = base()
      inputs.secrets = {
        ...inputs.secrets,
        deezer_decrypt_key: { ...SECRETS.deezer_decrypt_key, exchangedBy: 'spotify' },
      }
      expect((): void => assertProviderCredentialsAreInjectable(inputs)).toThrow(
        "custody 'hold' but names minter 'spotify'",
      )
    })
  })
})

describe('credentialsConfigured', (): void => {
  const minted: CredentialInjection[] = [{ kind: 'minted-bearer', minter: 'spotify' }]

  it('counts a minted bearer as configured when both exchange secrets are set', (): void => {
    const has = (name: SecretName): boolean =>
      name === 'spotify_client_id' || name === 'spotify_client_secret'
    expect(credentialsConfigured(minted, has)).toBe(true)
  })

  it('counts it unconfigured when either exchange secret is missing', (): void => {
    expect(credentialsConfigured(minted, (name) => name === 'spotify_client_id')).toBe(false)
  })

  it('does not ask about the other minter', (): void => {
    const asked: SecretName[] = []
    credentialsConfigured(minted, (name): boolean => {
      asked.push(name)
      return true
    })
    expect(asked.sort()).toEqual(['spotify_client_id', 'spotify_client_secret'])
  })
})

describe('ProviderConfigService', (): void => {
  describe('get', (): void => {
    it('resolves an anonymous provider with its default policy', (): void => {
      const resolved = makeService().get('lrclib')
      expect(resolved).toBeDefined()
      expect(resolved?.key).toBe('lrclib')
      expect(resolved?.policies.slice(-1)[0]?.ttlSec).toBe(1209600)
    })

    it('lets a TTL_FLOOR_<PROVIDER> override set the default row', (): void => {
      const resolved = makeService({ TTL_FLOOR_LRCLIB: '42' }).get('lrclib')
      expect(resolved?.policies.slice(-1)[0]?.ttlSec).toBe(42)
    })

    it('applies a TTL_FLOOR_<PROVIDER> override to the default row only', (): void => {
      const resolved = makeService({ TTL_FLOOR_APPLEMUSIC: '42' }, ['apple_music_token']).get(
        'applemusic',
      )
      const policies = resolved?.policies ?? []
      expect(policies.slice(-1)[0]?.ttlSec).toBe(42)
      expect(policies.slice(0, -1).map((row) => row.ttlSec)).toEqual(
        PROVIDERS.applemusic.policies.slice(0, -1).map((row) => row.ttlSec),
      )
      // The shared registry is not modified.
      expect(PROVIDERS.applemusic.policies.slice(-1)[0]?.ttlSec).toBe(86400)
    })

    it('falls back to the default row for an empty override', (): void => {
      const resolved = makeService({ TTL_FLOOR_LRCLIB: '' }).get('lrclib')
      expect(resolved?.policies.slice(-1)[0]?.ttlSec).toBe(1209600)
    })

    it('returns undefined for a disallowed provider', (): void => {
      expect(makeService().get('evil')).toBeUndefined()
    })

    it('resolves a credentialed provider when its secret is configured', (): void => {
      const resolved = makeService({}, ['fanarttv_api_key']).get('fanarttv')
      expect(resolved).toBeDefined()
      expect(resolved?.credentials).toEqual([
        { kind: 'query', name: 'api_key', secret: 'fanarttv_api_key' },
      ])
    })

    it('carries no secret value on the resolved provider', (): void => {
      const resolved = makeService({}, ['fanarttv_api_key']).get('fanarttv')
      // The definition fields, and nothing else: plaintext
      // must never ride along in a per-request object.
      expect(Object.keys(resolved ?? {}).sort()).toEqual([
        'allowedPathPrefixes',
        'baseUrl',
        'credentials',
        'errorTtlSec',
        'key',
        'noDataBodies',
        'policies',
      ])
    })

    it('fails closed when a declared query secret is unconfigured', (): void => {
      // Forwarding anyway would send the client's own api_key upstream and
      // cache the response fleet-wide.
      expect(makeService().get('fanarttv')).toBeUndefined()
    })

    it('fails closed when a declared bearer secret is unconfigured', (): void => {
      expect(makeService().get('applemusic')).toBeUndefined()
      expect(makeService({}, ['apple_music_token']).get('applemusic')).toBeDefined()
    })

    it('fails closed when a declared header secret is unconfigured', (): void => {
      expect(makeService().get('theaudiodb')).toBeUndefined()
      expect(makeService({}, ['theaudiodb_api_key']).get('theaudiodb')).toBeDefined()
    })

    it('ignores an unrelated configured secret', (): void => {
      expect(makeService({}, ['lastfm_api_key']).get('fanarttv')).toBeUndefined()
    })

    describe('TIDAL_PLAYLISTS_ENABLED', (): void => {
      const tidalSecrets: SecretName[] = ['tidal_app_client_id', 'tidal_app_client_secret']

      it.each([[{}], [{ TIDAL_PLAYLISTS_ENABLED: 'false' }]])(
        'leaves playlists off the allowlist with %j',
        (env: Record<string, string>): void => {
          const resolved = makeService(env, tidalSecrets).get('tidal')
          expect(resolved?.allowedPathPrefixes).not.toContain('/v2/playlists')
          expect(resolved?.policies.map((row) => row.id)).not.toContain('tidal.playlist')
        },
      )

      it('adds the playlist path and row when on', (): void => {
        const resolved = makeService({ TIDAL_PLAYLISTS_ENABLED: 'true' }, tidalSecrets).get('tidal')
        expect(resolved?.allowedPathPrefixes).toContain('/v2/playlists')
        expect(resolved?.policies.map((row) => row.id)).toEqual([
          'tidal.search',
          'tidal.lookup.code',
          'tidal.album',
          'tidal.track',
          'tidal.artist',
          'tidal.playlist',
          'tidal.catalog',
        ])
      })

      it('still applies TTL_FLOOR_TIDAL to the default row only', (): void => {
        const resolved = makeService(
          { TIDAL_PLAYLISTS_ENABLED: 'true', TTL_FLOOR_TIDAL: '42' },
          tidalSecrets,
        ).get('tidal')
        expect(resolved?.policies.map((row) => row.ttlSec)).toEqual([
          21600, 604800, 2592000, 2592000, 1209600, 3600, 42,
        ])
      })

      it('does not resolve tidal without its secrets, flag or not', (): void => {
        expect(makeService({ TIDAL_PLAYLISTS_ENABLED: 'true' }).get('tidal')).toBeUndefined()
      })

      it('touches no other provider', (): void => {
        const resolved = makeService({ TIDAL_PLAYLISTS_ENABLED: 'true' }, [
          'spotify_client_id',
          'spotify_client_secret',
        ]).get('spotify')
        expect(resolved).toBe(PROVIDERS.spotify)
      })
    })
  })

  describe('MUSICBRAINZ_BASE_URL', (): void => {
    it('points the mirror at the configured base URL', (): void => {
      const resolved = makeService({ MUSICBRAINZ_BASE_URL: 'http://mirror.internal:5000' }).get(
        'musicbrainz',
      )
      expect(resolved).toEqual({ ...PROVIDERS.musicbrainz, baseUrl: 'http://mirror.internal:5000' })
    })

    it.each([[{}], [{ MUSICBRAINZ_BASE_URL: '' }]])(
      'keeps the OHF mirror with %j',
      (env: Record<string, string>): void => {
        expect(makeService(env).get('musicbrainz')).toBe(PROVIDERS.musicbrainz)
      },
    )

    it('touches no other provider', (): void => {
      expect(makeService({ MUSICBRAINZ_BASE_URL: 'http://mirror.internal' }).get('lrclib')).toBe(
        PROVIDERS.lrclib,
      )
    })
  })

  describe('rejectionReason', (): void => {
    it('reports unknown for an unregistered key', (): void => {
      expect(makeService().rejectionReason('evil')).toBe('unknown')
      expect(makeService().rejectionReason('__proto__')).toBe('unknown')
    })

    it('reports unconfigured for a registered provider with a missing secret', (): void => {
      expect(makeService().rejectionReason('fanarttv')).toBe('unconfigured')
      expect(makeService().rejectionReason('qobuz')).toBe('unconfigured')
    })

    it('reports nothing for a provider that resolves', (): void => {
      expect(makeService().rejectionReason('lrclib')).toBeUndefined()
      expect(makeService({}, ['qobuz_app_id']).rejectionReason('qobuz')).toBeUndefined()
    })
  })
})
