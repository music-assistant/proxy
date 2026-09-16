import {
  buildOutboundHeaders,
  filterStoredResponseHeaders,
  normalizeHeaderValue,
} from './header-policy.js'

describe('buildOutboundHeaders', (): void => {
  it('forwards the safe client header subset', (): void => {
    const out = buildOutboundHeaders({
      clientHeaders: {
        accept: 'application/json',
        'accept-language': 'en-US',
        range: 'bytes=0-99',
      },
      userAgent: 'MAP-Test/1.0',
    })
    expect(out['accept']).toBe('application/json')
    expect(out['accept-language']).toBe('en-US')
    expect(out['range']).toBe('bytes=0-99')
  })

  it('strips cookie, authorization, x-forwarded-for and hop-by-hop headers', (): void => {
    const out = buildOutboundHeaders({
      clientHeaders: {
        cookie: 'session=abc',
        authorization: 'Bearer token',
        'x-forwarded-for': '1.2.3.4',
        connection: 'keep-alive',
        accept: 'application/json',
      },
      userAgent: 'MAP-Test/1.0',
    })
    expect(out['cookie']).toBeUndefined()
    expect(out['authorization']).toBeUndefined()
    expect(out['x-forwarded-for']).toBeUndefined()
    expect(out['connection']).toBeUndefined()
    expect(out['accept']).toBe('application/json')
  })

  it('sends a normal accept-encoding (not bot-like identity), ignoring the client value', (): void => {
    const out = buildOutboundHeaders({
      clientHeaders: { 'accept-encoding': 'gzip, br' },
      userAgent: 'MAP-Test/1.0',
    })
    expect(out['accept-encoding']).toBe('gzip, deflate, br')
  })

  it('D5: asks for identity encoding when a Range header is forwarded', (): void => {
    // Byte offsets are relative to the representation the upstream sends. Asking
    // for a range of a COMPRESSED representation hands fetch a truncated gzip
    // member, which it decodes to nothing: a 206 with an empty body.
    const out = buildOutboundHeaders({
      clientHeaders: { range: 'bytes=0-99' },
      userAgent: 'MAP-Test/1.0',
    })
    expect(out['range']).toBe('bytes=0-99')
    expect(out['accept-encoding']).toBe('identity')
  })

  it('D5: keeps the normal accept-encoding when no Range is forwarded', (): void => {
    // identity is a bot-like signal some WAFs answer with 426, so the exception
    // must not leak onto the normal path.
    const out = buildOutboundHeaders({
      clientHeaders: { accept: 'application/json' },
      userAgent: 'MAP-Test/1.0',
    })
    expect(out['accept-encoding']).toBe('gzip, deflate, br')
  })

  it('sets the user-agent to the passed value', (): void => {
    const out = buildOutboundHeaders({
      clientHeaders: {},
      userAgent: 'MAP-Test/1.0',
    })
    expect(out['user-agent']).toBe('MAP-Test/1.0')
  })

  it('injects each injected header with a lower-cased name', (): void => {
    const out = buildOutboundHeaders({
      clientHeaders: {},
      userAgent: 'MAP-Test/1.0',
      injectHeaders: [
        { name: 'X-API-KEY', value: 'secret' },
        { name: 'X-App-Id', value: 'appid' },
      ],
    })
    expect(out['x-api-key']).toBe('secret')
    expect(out['x-app-id']).toBe('appid')
  })

  it('supports a bearer credential as an authorization header', (): void => {
    const out = buildOutboundHeaders({
      clientHeaders: {},
      userAgent: 'MAP-Test/1.0',
      injectHeaders: [{ name: 'authorization', value: 'Bearer token' }],
    })
    expect(out['authorization']).toBe('Bearer token')
  })

  it('lets an injected header win over anything forwarded from the client', (): void => {
    const out = buildOutboundHeaders({
      // `accept` is forwarded; prove the injection is applied last regardless.
      clientHeaders: { accept: 'application/json', 'x-api-key': 'client-supplied' },
      userAgent: 'MAP-Test/1.0',
      injectHeaders: [{ name: 'X-API-KEY', value: 'ours' }],
    })
    expect(out['x-api-key']).toBe('ours')
    expect(out['accept']).toBe('application/json')
  })

  it('L21: collapses a multi-valued header the same way the cache key does', (): void => {
    const multi = ['application/json', 'text/plain']
    const out = buildOutboundHeaders({
      clientHeaders: { accept: multi },
      userAgent: 'MAP-Test/1.0',
    })
    // One shared normalization: a first-value rule here and a joined rule in
    // the key would let the fetched request diverge from the key it is under.
    expect(out['accept']).toBe(normalizeHeaderValue(multi))
    expect(out['accept']).toBe('application/json, text/plain')
  })
})

describe('normalizeHeaderValue', (): void => {
  it('passes a single value through', (): void => {
    expect(normalizeHeaderValue('en-US')).toBe('en-US')
  })

  it('joins a multi-valued header', (): void => {
    expect(normalizeHeaderValue(['en-US', 'fr'])).toBe('en-US, fr')
  })

  it('returns undefined for an absent header', (): void => {
    expect(normalizeHeaderValue(undefined)).toBeUndefined()
  })
})

describe('filterStoredResponseHeaders', (): void => {
  it('keeps content-type, etag and last-modified', (): void => {
    const out = filterStoredResponseHeaders({
      'content-type': 'application/json',
      etag: '"abc"',
      'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT',
    })
    expect(out['content-type']).toBe('application/json')
    expect(out['etag']).toBe('"abc"')
    expect(out['last-modified']).toBe('Wed, 21 Oct 2015 07:28:00 GMT')
  })

  it('drops set-cookie, content-encoding, cache-control and age', (): void => {
    const out = filterStoredResponseHeaders({
      'set-cookie': 'session=abc',
      'content-encoding': 'gzip',
      'cache-control': 'max-age=60',
      age: '5',
      'content-type': 'image/png',
    })
    expect(out['set-cookie']).toBeUndefined()
    expect(out['content-encoding']).toBeUndefined()
    expect(out['cache-control']).toBeUndefined()
    expect(out['age']).toBeUndefined()
    expect(out['content-type']).toBe('image/png')
  })

  it('drops every header that reports on the credential we used', (): void => {
    const out = filterStoredResponseHeaders({
      'www-authenticate': 'Bearer realm="api"',
      'x-ratelimit-remaining': '3',
      'x-ratelimit-limit': '100',
      'retry-after': '30',
      location: 'https://elsewhere.test/?api_key=leak',
      'content-type': 'application/json',
    })
    expect(out['www-authenticate']).toBeUndefined()
    expect(out['x-ratelimit-remaining']).toBeUndefined()
    expect(out['x-ratelimit-limit']).toBeUndefined()
    expect(out['retry-after']).toBeUndefined()
    expect(out['location']).toBeUndefined()
    expect(out['content-type']).toBe('application/json')
  })
})
