import { canonicalizePath } from '../proxy/cache-key.service.js'
import {
  injectedCredentialNames,
  isPathAllowed,
  isProviderKey,
  PROVIDER_KEYS,
  PROVIDERS,
} from './provider-registry.js'
import { ProviderDefinition, ProviderKey } from './provider.types.js'

/**
 * Every member of the ProviderKey union, spelled out. Typing this as
 * Record<ProviderKey, true> makes the compiler fail the test file if a key is
 * added to the union without being listed here.
 */
const UNION_KEYS: Record<ProviderKey, true> = {
  theaudiodb: true,
  fanarttv: true,
  lrclib: true,
  tunein: true,
  radioparadise: true,
  itunes: true,
  archive: true,
  phishin: true,
  radiobrowser: true,
  applemusic: true,
  lastfm: true,
  acoustid: true,
  qobuz: true,
}

describe('PROVIDERS', (): void => {
  it('has an entry for every ProviderKey and no entry beyond them', (): void => {
    const unionKeys = Object.keys(UNION_KEYS).sort()
    const registryKeys = Object.keys(PROVIDERS).sort()
    expect(registryKeys).toEqual(unionKeys)
  })

  it('exposes the same keys through PROVIDER_KEYS', (): void => {
    expect([...PROVIDER_KEYS].sort()).toEqual(Object.keys(UNION_KEYS).sort())
  })

  it('gives every entry a key matching its registry slot', (): void => {
    for (const [key, definition] of Object.entries(PROVIDERS)) {
      expect(definition.key).toBe(key)
    }
  })

  it('C4 (allowlist oracle): gives every credentialed provider a path allowlist', (): void => {
    // A credentialed provider with no allowlist serves every path on its host,
    // so a garbage path came back with the upstream's own error body while an
    // unknown provider came back with the shared refusal. The difference in
    // those two bodies is a working oracle for which credentials are
    // configured. The registry's type makes this a compile error too; this is
    // the check that survives a cast.
    for (const definition of Object.values(PROVIDERS)) {
      if ((definition.credentials?.length ?? 0) === 0) {
        continue
      }
      expect(definition.allowedPathPrefixes?.length ?? 0).toBeGreaterThan(0)
    }
  })

  it('C4 (allowlist oracle): scopes theaudiodb and fanarttv to their API surfaces', (): void => {
    expect(PROVIDERS.theaudiodb.allowedPathPrefixes).toEqual(['/api/v2/'])
    expect(PROVIDERS.fanarttv.allowedPathPrefixes).toEqual(['/v3/'])
  })

  it('C4 (allowlist oracle): leaves the anonymous providers unconstrained', (): void => {
    // They carry no credential to protect, so an allowlist there would refuse
    // requests for nothing in return.
    for (const definition of Object.values(PROVIDERS)) {
      if ((definition.credentials?.length ?? 0) > 0) {
        continue
      }
      expect(definition.allowedPathPrefixes).toBeUndefined()
    }
  })
})

describe('isProviderKey', (): void => {
  it('accepts a registered provider', (): void => {
    expect(isProviderKey('lrclib')).toBe(true)
    expect(isProviderKey('qobuz')).toBe(true)
  })

  it('rejects an unregistered provider', (): void => {
    expect(isProviderKey('musicbrainz')).toBe(false)
  })

  it('rejects prototype-chain properties', (): void => {
    expect(isProviderKey('__proto__')).toBe(false)
    expect(isProviderKey('constructor')).toBe(false)
    expect(isProviderKey('toString')).toBe(false)
    expect(isProviderKey('hasOwnProperty')).toBe(false)
  })
})

describe('injectedCredentialNames', (): void => {
  it('returns a lower-cased header name', (): void => {
    expect(injectedCredentialNames(PROVIDERS.theaudiodb)).toEqual({
      query: [],
      header: ['x-api-key'],
    })
  })

  it('returns a lower-cased query name', (): void => {
    expect(injectedCredentialNames(PROVIDERS.fanarttv)).toEqual({
      query: ['api_key'],
      header: [],
    })
    expect(injectedCredentialNames(PROVIDERS.acoustid)).toEqual({
      query: ['client'],
      header: [],
    })
  })

  it('lower-cases a mixed-case header name', (): void => {
    expect(injectedCredentialNames(PROVIDERS.qobuz)).toEqual({
      query: [],
      header: ['x-app-id'],
    })
  })

  it('contributes no name for a bearer credential', (): void => {
    // A bearer secret becomes an Authorization header, which is refused from
    // clients wholesale rather than by a provider-specific name.
    expect(PROVIDERS.applemusic.credentials).toEqual([
      { kind: 'bearer', secret: 'apple_music_token' },
    ])
    expect(injectedCredentialNames(PROVIDERS.applemusic)).toEqual({ query: [], header: [] })
  })

  it('returns empty lists for an anonymous provider', (): void => {
    expect(injectedCredentialNames(PROVIDERS.lrclib)).toEqual({ query: [], header: [] })
  })
})

describe('isPathAllowed', (): void => {
  it('allows a path matching an allowed prefix', (): void => {
    expect(isPathAllowed(PROVIDERS.applemusic, '/v1/catalog/us/artists/123')).toBe(true)
    expect(isPathAllowed(PROVIDERS.lastfm, '/2.0/')).toBe(true)
    expect(isPathAllowed(PROVIDERS.acoustid, '/v2/lookup')).toBe(true)
  })

  it('refuses a path missing every allowed prefix', (): void => {
    expect(isPathAllowed(PROVIDERS.applemusic, '/v1/me/library/albums')).toBe(false)
    expect(isPathAllowed(PROVIDERS.lastfm, '/1.0/')).toBe(false)
    expect(isPathAllowed(PROVIDERS.acoustid, '/v2/submit')).toBe(false)
  })

  it('lets a denied prefix beat an allowed prefix', (): void => {
    expect(isPathAllowed(PROVIDERS.qobuz, '/api.json/0.2/user/login')).toBe(false)
    expect(isPathAllowed(PROVIDERS.qobuz, '/api.json/0.2/favorite/create')).toBe(false)
    expect(isPathAllowed(PROVIDERS.qobuz, '/api.json/0.2/track/getFileUrl')).toBe(false)
    expect(isPathAllowed(PROVIDERS.qobuz, '/api.json/0.2/playlist/delete')).toBe(false)
  })

  it('C1 (dot segments): refuses the qobuz mutations once the path is canonical', (): void => {
    // The composition is the fix: the allowlist reads only what
    // canonicalizePath produced, so these three spellings - each of which
    // reached the login and favorite handlers with our X-App-Id attached - are
    // the one denied path by the time this check runs.
    for (const raw of [
      'api.json/0.2/x/../user/login',
      'api.json/0.2/a/b/../../favorite/create',
      'api.json/0.2/user%2flogin',
      'api.json/0.2/us%65r/login',
      'api.json/0.2/x\\..\\user/login',
    ]) {
      const canonical = canonicalizePath(raw)
      if (!canonical.ok) {
        throw new Error(`expected '${raw}' to canonicalize, it was refused: ${canonical.reason}`)
      }
      expect(isPathAllowed(PROVIDERS.qobuz, canonical.path)).toBe(false)
    }
  })

  it.each([
    'playlist/addTracks',
    'playlist/deleteTracks',
    'playlist/update',
    'favorite/toggle',
    'user/logout',
  ])('Q1 (incomplete deny list): refuses the qobuz GET mutation %s', (endpoint: string): void => {
    // Music Assistant's own Qobuz client issues these over GET. addTracks was
    // not denied at all; deleteTracks only by prefix accident.
    expect(isPathAllowed(PROVIDERS.qobuz, `/api.json/0.2/${endpoint}`)).toBe(false)
  })

  it('allows a qobuz read that is not denied', (): void => {
    expect(isPathAllowed(PROVIDERS.qobuz, '/api.json/0.2/album/get')).toBe(true)
    expect(isPathAllowed(PROVIDERS.qobuz, '/api.json/0.2/track/get')).toBe(true)
  })

  it('C4 (allowlist oracle): serves the real theaudiodb and fanarttv paths and nothing else', (): void => {
    expect(isPathAllowed(PROVIDERS.theaudiodb, '/api/v2/json/artist/1')).toBe(true)
    // v1 spells the key in the path. The json shape is refused earlier by the
    // credential-segment check; every other v1 shape (xml, and spellings that
    // check does not cover) carried the caller's key into the shared cache key.
    expect(isPathAllowed(PROVIDERS.theaudiodb, '/api/v1/json/KEY/search.php')).toBe(false)
    expect(isPathAllowed(PROVIDERS.theaudiodb, '/api/v1/xml/KEY/search.php')).toBe(false)
    expect(isPathAllowed(PROVIDERS.theaudiodb, '/nope/here')).toBe(false)
    expect(isPathAllowed(PROVIDERS.theaudiodb, '/api/v3/json/artist/1')).toBe(false)
    expect(isPathAllowed(PROVIDERS.fanarttv, '/v3/music/mbid')).toBe(true)
    expect(isPathAllowed(PROVIDERS.fanarttv, '/nope/here')).toBe(false)
  })

  it('allows anything for a provider with no constraints', (): void => {
    expect(isPathAllowed(PROVIDERS.lrclib, '/api/search')).toBe(true)
    expect(isPathAllowed(PROVIDERS.lrclib, '/anything/at/all')).toBe(true)
    expect(isPathAllowed(PROVIDERS.lrclib, '')).toBe(true)
  })

  it('tolerates a missing leading slash', (): void => {
    expect(isPathAllowed(PROVIDERS.lastfm, '2.0/')).toBe(true)
    expect(isPathAllowed(PROVIDERS.qobuz, 'api.json/0.2/user/login')).toBe(false)
    expect(isPathAllowed(PROVIDERS.applemusic, 'v1/me/library')).toBe(false)
  })

  it('matches prefixes case-insensitively', (): void => {
    expect(isPathAllowed(PROVIDERS.applemusic, '/V1/CATALOG/us/albums/1')).toBe(true)
    expect(isPathAllowed(PROVIDERS.qobuz, '/API.JSON/0.2/USER/LOGIN')).toBe(false)
    expect(isPathAllowed(PROVIDERS.qobuz, '/api.json/0.2/track/GETFILEURL')).toBe(false)
  })

  it('treats an empty allowed list as no constraint', (): void => {
    const definition: ProviderDefinition = {
      ...PROVIDERS.lrclib,
      allowedPathPrefixes: [],
    }
    expect(isPathAllowed(definition, '/whatever')).toBe(true)
  })

  it('applies a denied prefix even without an allowed list', (): void => {
    const definition: ProviderDefinition = {
      ...PROVIDERS.lrclib,
      deniedPathPrefixes: ['/api/admin'],
    }
    expect(isPathAllowed(definition, '/api/admin/purge')).toBe(false)
    expect(isPathAllowed(definition, '/api/search')).toBe(true)
  })
})
