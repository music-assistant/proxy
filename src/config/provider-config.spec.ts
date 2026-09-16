import { ConfigService } from '@nestjs/config'
import { assertProviderCredentialsAreInjectable, ProviderConfigService } from './provider-config.js'
import { CredentialRegistryService } from '../credentials/credential-registry.service.js'
import { SecretName } from '../credentials/credential.types.js'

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
  it('passes for the shipped registry', (): void => {
    expect((): void => assertProviderCredentialsAreInjectable()).not.toThrow()
  })
})

describe('ProviderConfigService', (): void => {
  describe('isAllowed', (): void => {
    it('allows a registered provider', (): void => {
      expect(makeService().isAllowed('lrclib')).toBe(true)
    })

    it('allows a registered provider even when its secret is missing', (): void => {
      // Allow-listing is about the key; configuration is get()'s problem.
      expect(makeService().isAllowed('fanarttv')).toBe(true)
    })

    it('rejects an unregistered well-known provider', (): void => {
      expect(makeService().isAllowed('musicbrainz')).toBe(false)
    })

    it('rejects an arbitrary host', (): void => {
      expect(makeService().isAllowed('evil')).toBe(false)
    })
  })

  describe('get', (): void => {
    it('resolves an anonymous provider with its default ttl floor', (): void => {
      const resolved = makeService().get('lrclib')
      expect(resolved).toBeDefined()
      expect(resolved?.key).toBe('lrclib')
      // lrclib default floor is 1209600 (see provider-registry).
      expect(resolved?.ttlFloorSec).toBe(1209600)
    })

    it('lets a TTL_FLOOR_<PROVIDER> override win', (): void => {
      const resolved = makeService({ TTL_FLOOR_LRCLIB: '42' }).get('lrclib')
      expect(resolved?.ttlFloorSec).toBe(42)
    })

    it('falls back to the default floor for an empty override', (): void => {
      const resolved = makeService({ TTL_FLOOR_LRCLIB: '' }).get('lrclib')
      expect(resolved?.ttlFloorSec).toBe(1209600)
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
      // The definition fields plus ttlFloorSec, and nothing else: plaintext
      // must never ride along in a per-request object.
      expect(Object.keys(resolved ?? {}).sort()).toEqual([
        'allowedPathPrefixes',
        'baseUrl',
        'credentials',
        'defaultTtlFloorSec',
        'errorTtlSec',
        'key',
        'ttlFloorSec',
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
