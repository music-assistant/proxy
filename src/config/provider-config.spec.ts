import { ConfigService } from '@nestjs/config'
import { ProviderConfigService } from './provider-config.js'

function fakeConfig(map: Record<string, string>): ConfigService {
  return {
    get: <T>(key: string): T | undefined => map[key] as unknown as T,
  } as unknown as ConfigService
}

describe('ProviderConfigService', (): void => {
  describe('isAllowed', (): void => {
    it('allows a registered provider', (): void => {
      const service = new ProviderConfigService(fakeConfig({}))
      expect(service.isAllowed('lrclib')).toBe(true)
    })

    it('rejects an unregistered well-known provider', (): void => {
      const service = new ProviderConfigService(fakeConfig({}))
      expect(service.isAllowed('musicbrainz')).toBe(false)
    })

    it('rejects an arbitrary host', (): void => {
      const service = new ProviderConfigService(fakeConfig({}))
      expect(service.isAllowed('evil')).toBe(false)
    })
  })

  describe('get', (): void => {
    it('resolves a provider with its default ttl floor', (): void => {
      const service = new ProviderConfigService(fakeConfig({}))
      const resolved = service.get('lrclib')
      expect(resolved).toBeDefined()
      expect(resolved?.key).toBe('lrclib')
      // lrclib default floor is 1209600 (see provider-registry).
      expect(resolved?.ttlFloorSec).toBe(1209600)
    })

    it('returns undefined for a disallowed provider', (): void => {
      const service = new ProviderConfigService(fakeConfig({}))
      expect(service.get('evil')).toBeUndefined()
    })

    it('lets a TTL_FLOOR_<PROVIDER> override win', (): void => {
      const service = new ProviderConfigService(fakeConfig({ TTL_FLOOR_LRCLIB: '42' }))
      const resolved = service.get('lrclib')
      expect(resolved?.ttlFloorSec).toBe(42)
    })

    it('resolves injectedKeyValue for fanarttv from FANARTTV_API_KEY', (): void => {
      const service = new ProviderConfigService(fakeConfig({ FANARTTV_API_KEY: 'testfanartkey' }))
      const resolved = service.get('fanarttv')
      expect(resolved?.injectedKeyValue).toBe('testfanartkey')
      expect(resolved?.keyInjection).toEqual({
        in: 'query',
        name: 'api_key',
        envVar: 'FANARTTV_API_KEY',
      })
    })

    it('leaves injectedKeyValue undefined when the env var is empty', (): void => {
      const service = new ProviderConfigService(fakeConfig({ FANARTTV_API_KEY: '' }))
      const resolved = service.get('fanarttv')
      expect(resolved?.injectedKeyValue).toBeUndefined()
    })
  })
})
