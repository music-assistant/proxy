import { buildOutboundHeaders, filterStoredResponseHeaders } from './header-policy.js'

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

  it('sets the user-agent to the passed value', (): void => {
    const out = buildOutboundHeaders({
      clientHeaders: {},
      userAgent: 'MAP-Test/1.0',
    })
    expect(out['user-agent']).toBe('MAP-Test/1.0')
  })

  it('injects the injectHeader (lowercased name) when provided', (): void => {
    const out = buildOutboundHeaders({
      clientHeaders: {},
      userAgent: 'MAP-Test/1.0',
      injectHeader: { name: 'X-API-KEY', value: 'secret' },
    })
    expect(out['x-api-key']).toBe('secret')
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
})
