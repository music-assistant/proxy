import {
  CacheKeyService,
  canonicalize,
  canonicalizePath,
  cacheKeyFromCanon,
  normalizeAccept,
  normalizeAcceptLanguage,
} from './cache-key.service.js'

describe('cache-key canonicalization', (): void => {
  const service = new CacheKeyService()

  it('is independent of query param order', (): void => {
    const a = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'a=1&b=2',
    })
    const b = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'b=2&a=1',
    })
    expect(a.key).toBe(b.key)
    expect(a.canon).toBe(b.canon)
  })

  it('preserves duplicate params (different from single)', (): void => {
    const single = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'tag=a',
    })
    const dup = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'tag=a&tag=b',
    })
    expect(dup.key).not.toBe(single.key)

    // Duplicate ordering should still be stable / order-independent.
    const dupReordered = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'tag=b&tag=a',
    })
    expect(dup.key).toBe(dupReordered.key)
  })

  it('excludes params listed in ignoreParams so the key matches without them', (): void => {
    const withKey = service.build({
      provider: 'fanarttv',
      method: 'GET',
      path: '/v3/music/mbid',
      query: 'foo=bar&api_key=secret',
      ignoreParams: ['api_key'],
    })
    const withoutKey = service.build({
      provider: 'fanarttv',
      method: 'GET',
      path: '/v3/music/mbid',
      query: 'foo=bar',
      ignoreParams: ['api_key'],
    })
    expect(withKey.key).toBe(withoutKey.key)
  })

  it('C1: matches ignoreParams case-insensitively', (): void => {
    // The upstream URL builder writes the injected parameter in its declared
    // case. If the key ignored only that exact case, a client-supplied variant
    // would ride upstream while being invisible to the key: the response would
    // be attacker-influenced and then cached and replayed for everyone.
    const variant = service.build({
      provider: 'fanarttv',
      method: 'GET',
      path: '/v3/music/mbid',
      query: 'foo=bar&API_KEY=attacker',
      ignoreParams: ['api_key'],
    })
    const clean = service.build({
      provider: 'fanarttv',
      method: 'GET',
      path: '/v3/music/mbid',
      query: 'foo=bar',
      ignoreParams: ['api_key'],
    })
    expect(variant.key).toBe(clean.key)
    expect(variant.canon).not.toContain('attacker')
  })

  it('C1: matches ignoreParams case-insensitively in the other direction too', (): void => {
    const declaredUpperCase = service.build({
      provider: 'theaudiodb',
      method: 'GET',
      path: '/api',
      query: 'api_key=attacker',
      ignoreParams: ['API_KEY'],
    })
    const clean = service.build({
      provider: 'theaudiodb',
      method: 'GET',
      path: '/api',
      query: '',
      ignoreParams: ['API_KEY'],
    })
    expect(declaredUpperCase.key).toBe(clean.key)
  })

  it('produces different keys for different accept headers', (): void => {
    // The inputs are the BOUNDED values (see normalizeAccept): two different
    // representations still occupy two entries, which is the behaviour the
    // bounding is not allowed to take away.

    const json = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
      accept: 'application/json',
    })
    const xml = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
      accept: 'application/xml',
    })
    expect(json.key).not.toBe(xml.key)
  })

  it('ignores accept-encoding (not part of canon)', (): void => {
    // canonicalize has no accept-encoding input; identical inputs => identical key.
    const first = canonicalize({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
      accept: 'application/json',
    })
    const second = canonicalize({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
      accept: 'application/json',
    })
    expect(first).toBe(second)
    expect(first).not.toContain('accept-encoding')
  })

  it('treats HEAD and GET as the same key', (): void => {
    const get = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
    })
    const head = service.build({
      provider: 'lrclib',
      method: 'HEAD',
      path: '/api/get',
      query: 'q=1',
    })
    expect(head.key).toBe(get.key)
  })

  it('produces different keys for different providers', (): void => {
    const lrclib = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
    })
    const itunes = service.build({
      provider: 'itunes',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
    })
    expect(lrclib.key).not.toBe(itunes.key)
  })

  it('namespaces the key with the mapx:v3: prefix', (): void => {
    const { key } = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api/get',
      query: 'q=1',
    })
    expect(key.startsWith('mapx:v3:')).toBe(true)
  })

  it('D2: hashes a leading-slash path and its plain form to one key', (): void => {
    // The controller slices after `/v1/<provider>/`, so `/v1/lrclib//api//search`
    // hands over `/api//search` and `/v1/lrclib/api/search` hands over
    // `api/search`. Both fetch the identical upstream URL, so both must land on
    // the identical key - collapsing slashes without dropping the leading one
    // fragmented the cache into two entries for one resource.
    const leading = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: '/api//search',
      query: 'track_name=x',
    })
    const plain = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: 'api/search',
      query: 'track_name=x',
    })
    expect(leading.key).toBe(plain.key)
    expect(leading.canon).toBe(plain.canon)
  })

  it('cacheKeyFromCanon is a stable sha256 over the canon string', (): void => {
    const canon = 'lrclib\nGET\n/api/get\nq=1\naccept=;accept-language='
    const key = cacheKeyFromCanon(canon)
    expect(key).toBe(cacheKeyFromCanon(canon))
    expect(key).toMatch(/^mapx:v3:[0-9a-f]{64}$/)
  })
})

describe('canonicalizePath', (): void => {
  /**
   * Unwraps an accepted canonicalization, failing the test if the path was
   * refused instead.
   * @param path - The raw path to canonicalize.
   * @returns The canonical path.
   */
  const accepted = (path: string): string => {
    const result = canonicalizePath(path)
    if (!result.ok) {
      throw new Error(`expected '${path}' to canonicalize, it was refused: ${result.reason}`)
    }
    return result.path
  }

  /**
   * Reads back why a path was refused, failing the test if it was accepted.
   * @param path - The raw path to canonicalize.
   * @returns The refusal reason.
   */
  const refusal = (path: string): string => {
    const result = canonicalizePath(path)
    if (result.ok) {
      throw new Error(`expected '${path}' to be refused, it canonicalized to '${result.path}'`)
    }
    return result.reason
  }

  it('collapses runs of slashes', (): void => {
    expect(accepted('api//get///x')).toBe('api/get/x')
  })

  it('D2: drops the leading slash so both spellings reduce to one path', (): void => {
    expect(accepted('/api//search')).toBe('api/search')
    expect(accepted('api/search')).toBe('api/search')
    expect(accepted('///api/search')).toBe('api/search')
  })

  it('D2: is idempotent, so re-normalizing a normalized path is a no-op', (): void => {
    // canonicalize() canonicalizes again on a path the proxy already
    // canonicalized; a non-idempotent rule there would move the key on the
    // second pass.
    for (const path of ['//api//get', 'api/pad/../get', 'a%2fb', 'api/get%20x', 'x\\..\\y/z']) {
      const once = accepted(path)
      expect(accepted(once)).toBe(once)
    }
  })

  it('leaves an empty path empty', (): void => {
    expect(accepted('')).toBe('')
    expect(accepted('/')).toBe('')
  })

  it('keeps a trailing slash, which is part of the path', (): void => {
    // `/2.0/` is the Last.fm endpoint and `/2.0` is a redirect to it, so only
    // the first matches the allowlist and only the first is worth fetching.
    expect(accepted('2.0/')).toBe('2.0/')
    expect(accepted('/2.0/')).toBe('2.0/')
    expect(accepted('api/v1/json/KEY/')).toBe('api/v1/json/KEY/')
    // A trailing dot segment implies one, exactly as the URL parser reads it.
    expect(accepted('api/get/..')).toBe('api/')
    expect(accepted('api/get/.')).toBe('api/get/')
  })

  it('C1 (dot segments): resolves a traversal the allowlist never saw', (): void => {
    // Each of these reached the endpoint named on the right with a shared
    // credential attached, because the allowlist read the literal path while
    // the URL parser resolved the dot segment on the wire.
    expect(accepted('api.json/0.2/x/../user/login')).toBe('api.json/0.2/user/login')
    expect(accepted('api.json/0.2/a/b/../../favorite/create')).toBe('api.json/0.2/favorite/create')
    expect(accepted('v1/catalog/../me/recent/played')).toBe('v1/me/recent/played')
    expect(accepted('api/./get')).toBe('api/get')
  })

  it('C1 (dot segments): resolves the encoded spellings the URL parser also resolves', (): void => {
    expect(accepted('api.json/0.2/x/%2e%2e/user/login')).toBe('api.json/0.2/user/login')
    expect(accepted('api.json/0.2/x/.%2E/user/login')).toBe('api.json/0.2/user/login')
    expect(accepted('api.json/0.2/x/%2E./user/login')).toBe('api.json/0.2/user/login')
    expect(accepted('api/%2e/get')).toBe('api/get')
  })

  it('C1 (dot segments): refuses a traversal above the provider base instead of clamping it', (): void => {
    // The URL parser flattens these to a path on the provider host, which is
    // how `/v1/lrclib/../../etc/passwd` became a fetch of /etc/passwd that no
    // allowlist had ever approved. Refused, not clamped.
    expect(refusal('../../etc/passwd')).toBe('traversal')
    expect(refusal('..')).toBe('traversal')
    expect(refusal('a/../../b')).toBe('traversal')
    expect(refusal('%2e%2e/etc/passwd')).toBe('traversal')
  })

  it('C1 (encoded slash): decodes %2f so the guard reads what the upstream routes on', (): void => {
    expect(accepted('api.json/0.2/user%2flogin')).toBe('api.json/0.2/user/login')
    expect(accepted('api.json/0.2/user%2Flogin')).toBe('api.json/0.2/user/login')
  })

  it('C1 (encoded slash): refuses a re-encoded escape rather than decoding twice', (): void => {
    // One decode pass is the contract. `%25` is the only escape that can
    // produce another escape, so refusing it is what makes one pass enough.
    expect(refusal('api.json/0.2/user%252flogin')).toBe('percent-encoding')
    expect(refusal('api.json/0.2/user%252Flogin')).toBe('percent-encoding')
    expect(refusal('api.json/0.2/user%25252flogin')).toBe('percent-encoding')
    // A `%` that begins nothing is refused for the same reason: `%%32f`
    // single-decodes to `%2f` in a parser that scans forward.
    expect(refusal('api.json/0.2/user%%32flogin')).toBe('percent-encoding')
    expect(refusal('api/get%2')).toBe('percent-encoding')
  })

  it('C1 (encoded characters): decodes an escaped unreserved character the upstream decodes', (): void => {
    // RFC 3986 makes `%65` and `e` the same character, so `us%65r/login` is the
    // Qobuz login endpoint to Qobuz and was an unremarkable path to the
    // deny-list. Reserved characters stay encoded: decoding those would change
    // what the path means, not how it is spelled.
    expect(accepted('api.json/0.2/us%65r/login')).toBe('api.json/0.2/user/login')
    expect(accepted('api/v1/json/KEY/search%2Ephp')).toBe('api/v1/json/KEY/search.php')
    expect(accepted('api/get%20x')).toBe('api/get%20x')
    expect(accepted('api/get%3Ax')).toBe('api/get%3Ax')
  })

  it('C1 (encoded slash): folds a backslash, which the URL parser makes a separator', (): void => {
    expect(accepted('api.json/0.2/x\\..\\user/login')).toBe('api.json/0.2/user/login')
    expect(accepted('api.json/0.2/user%5clogin')).toBe('api.json/0.2/user/login')
  })

  it('C1: refuses a fragment marker, which would strip the query off the fetched URL', (): void => {
    expect(refusal('api/get#x')).toBe('malformed')
  })

  it('C1: leaves a host-shaped path on the provider host', (): void => {
    // Neither of these may leave the provider host once the base URL is
    // prepended, and neither is refused - they are just odd paths.
    expect(new URL(`https://lrclib.net/${accepted('https://evil.example.com/x')}`).hostname).toBe(
      'lrclib.net',
    )
    expect(new URL(`https://lrclib.net/${accepted('//evil.example.com/x')}`).hostname).toBe(
      'lrclib.net',
    )
  })

  it('C6 (cache fan-out): hashes dot-segment padding onto the one key it fetches', (): void => {
    // Five spellings of one resource used to be five Redis entries, five TTLs
    // and five upstream fetches, entirely client-driven.
    const service = new CacheKeyService()
    const plain = service.build({
      provider: 'lrclib',
      method: 'GET',
      path: 'api/search',
      query: 'track_name=x',
    })
    for (let pad = 1; pad <= 5; pad += 1) {
      const padded = service.build({
        provider: 'lrclib',
        method: 'GET',
        path: `api/pad${pad}/../search`,
        query: 'track_name=x',
      })
      expect(padded.key).toBe(plain.key)
      expect(padded.canon).toBe(plain.canon)
    }
  })

  it('C1/C6: leaves every accepted path a fixed point of the URL parser', (): void => {
    // The invariant the whole bug class comes down to. If the canonical string
    // is not exactly what `fetch()` will put on the wire, then the allowlist
    // guards one path while another is served, and two spellings of one
    // resource occupy two cache entries.
    const paths = [
      '',
      '/',
      'api/get',
      '/api//get///x/',
      '2.0/',
      'api/pad/../get',
      'a/b/%2e%2e/c',
      'us%65r/login',
      'search%2Ephp',
      'get%20x',
      'get%3Ax',
      'caf%C3%A9',
      'x\\..\\y',
      'a%2fb%2fc',
      'https://evil.example.com/x',
      '//evil.example.com/x',
      'a{b}',
      'a\tb',
      'a+b',
      "a'b",
    ]

    for (const path of paths) {
      const canonical = accepted(path)
      expect(canonicalizePath(canonical)).toEqual({ ok: true, path: canonical })
      const fetched = new URL(`https://lrclib.net/${canonical}`)
      expect(fetched.pathname).toBe(`/${canonical}`)
      expect(fetched.hostname).toBe('lrclib.net')
    }
  })

  it('refuses to build a key for a path it would not serve', (): void => {
    const service = new CacheKeyService()
    expect((): unknown =>
      service.build({ provider: 'lrclib', method: 'GET', path: '../../etc/passwd', query: '' }),
    ).toThrow(/not canonical/)
  })
})

describe('negotiation header bounding', (): void => {
  it('P6: folds the spellings of one Accept onto one bounded value', (): void => {
    // Each of these used to be its own cache key and its own upstream fetch on
    // the shared credential, and nothing bounded how many a caller could mint:
    // edge rate limiting is keyed on the URL and never sees a header.
    for (const value of [
      'application/json',
      'application/json;q=0.9',
      'APPLICATION/JSON',
      ' application/json , text/html;q=0.8 ',
      `application/json;padding=${'x'.repeat(400)}`,
    ]) {
      expect(normalizeAccept(value)).toBe('application/json')
    }
  })

  it('P6: keeps the media ranges that genuinely select a representation apart', (): void => {
    expect(normalizeAccept('application/xml')).toBe('application/xml')
    expect(normalizeAccept('text/xml')).toBe('text/xml')
    expect(normalizeAccept('text/plain')).toBe('text/plain')
    expect(normalizeAccept('text/html, application/json')).toBe('text/html')
  })

  it('P6: treats an unrecognized or absent Accept as no preference', (): void => {
    // Undefined means "send no Accept at all", which is what an absent header
    // and `*/*` both mean to an upstream - so they share one entry.
    expect(normalizeAccept(undefined)).toBeUndefined()
    expect(normalizeAccept('*/*')).toBeUndefined()
    expect(normalizeAccept('image/avif,image/webp')).toBeUndefined()
    expect(normalizeAccept('x'.repeat(4096))).toBeUndefined()
  })

  it('P6: reduces Accept-Language to its primary subtag', (): void => {
    expect(normalizeAcceptLanguage('en')).toBe('en')
    expect(normalizeAcceptLanguage('en-US')).toBe('en')
    expect(normalizeAcceptLanguage('EN-gb')).toBe('en')
    expect(normalizeAcceptLanguage('en;q=0.5, fr')).toBe('en')
    expect(normalizeAcceptLanguage('en-Latn-US-x-private')).toBe('en')
    expect(normalizeAcceptLanguage('de-DE')).toBe('de')
  })

  it('P6: treats anything outside the two-letter shape as no preference', (): void => {
    expect(normalizeAcceptLanguage(undefined)).toBeUndefined()
    expect(normalizeAcceptLanguage('*')).toBeUndefined()
    expect(normalizeAcceptLanguage('e'.repeat(300))).toBeUndefined()
    expect(normalizeAcceptLanguage('zz9')).toBeUndefined()
  })
})

describe('cache-key variant', (): void => {
  const service = new CacheKeyService()
  const base = {
    provider: 'spotify',
    method: 'GET',
    path: 'v1/playlists/abc/items',
    query: 'offset=0',
  }

  it('leaves the canonical string of an unkeyed request exactly as it was', (): void => {
    expect(canonicalize(base)).toBe(
      'spotify\nGET\nv1/playlists/abc/items\noffset=0\naccept=;accept-language=',
    )
  })

  it('appends the variant to the canonical string, so the key moves with it', (): void => {
    const plain = service.build(base)
    const first = service.build({ ...base, variant: 'AAAA1' })
    const second = service.build({ ...base, variant: 'AAAA2' })

    expect(first.canon).toBe(`${plain.canon}\nvariant=AAAA1`)
    expect(new Set([plain.key, first.key, second.key]).size).toBe(3)
    expect(service.build({ ...base, variant: 'AAAA1' }).key).toBe(first.key)
  })
})
