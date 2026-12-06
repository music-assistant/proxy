import type { OpenAPIObject } from '@nestjs/swagger'
import { createTestApp, type TestApp } from '../test/app-factory.js'
import type { FetchFn } from './proxy/upstream-client.js'
import { buildSwaggerDocument } from './swagger.js'
import { PROXY_TOKEN_SCHEME } from './swagger.constants.js'

/** A fake upstream that fails the spec if anything is fetched. */
const noUpstream: FetchFn = async (): Promise<Response> => {
  throw new Error('no upstream call expected in this spec')
}

type Operation = {
  security?: Array<Record<string, string[]>>
  requestBody?: { content: Record<string, unknown> }
  responses: Record<string, unknown>
}

describe('OpenAPI document', (): void => {
  let testApp: TestApp
  let document: OpenAPIObject

  beforeAll(async (): Promise<void> => {
    testApp = await createTestApp({ upstreamFetch: noUpstream })
    document = buildSwaggerDocument(testApp.app)
  })

  afterAll(async (): Promise<void> => {
    await testApp?.app.close()
  })

  const operation = (path: string, method: string): Operation => {
    const item = document.paths[path] as Record<string, Operation> | undefined
    const op = item?.[method]
    if (op === undefined) {
      throw new Error(
        `no ${method.toUpperCase()} ${path} in ${Object.keys(document.paths).join(', ')}`,
      )
    }
    return op
  }

  it('declares the proxy token as an HTTP bearer scheme', (): void => {
    expect(document.components?.securitySchemes?.[PROXY_TOKEN_SCHEME]).toMatchObject({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    })
  })

  it('documents /register with a JSON body and its answers, without a token', (): void => {
    const register = operation('/register', 'post')

    expect(Object.keys(register.requestBody?.content ?? {})).toEqual(['application/json'])
    expect(Object.keys(register.responses)).toEqual(
      expect.arrayContaining(['200', '201', '400', '429', '503']),
    )
    expect(register.security).toBeUndefined()
  })

  it('documents /token with a form body and its answers, without a token', (): void => {
    const token = operation('/token', 'post')

    expect(Object.keys(token.requestBody?.content ?? {})).toEqual([
      'application/x-www-form-urlencoded',
    ])
    expect(Object.keys(token.responses)).toEqual(
      expect.arrayContaining(['200', '400', '401', '429', '503']),
    )
    expect(token.security).toBeUndefined()
  })

  it('describes the registration body the DTO accepts', (): void => {
    const schema = document.components?.schemas?.RegisterRequestModel as
      { required?: string[]; properties?: Record<string, unknown> } | undefined

    expect(schema?.required?.sort()).toEqual(['jwks', 'token_endpoint_auth_method'])
    expect(Object.keys(schema?.properties ?? {}).sort()).toEqual([
      'client_name',
      'grant_types',
      'jwks',
      'software_id',
      'software_version',
      'token_endpoint_auth_method',
    ])
  })

  it('puts the proxy route behind the bearer scheme', (): void => {
    const proxyPaths = Object.keys(document.paths).filter((path) => path.startsWith('/v1/'))

    expect(proxyPaths).toEqual(['/v1/aggregate/{kind}', '/v1/{provider}/{path}'])
    for (const method of ['get', 'head']) {
      const op = operation('/v1/{provider}/{path}', method)
      expect(op.security).toEqual([{ [PROXY_TOKEN_SCHEME]: [] }])
      expect(Object.keys(op.responses)).toEqual(
        expect.arrayContaining(['200', '400', '401', '404', '429', '502']),
      )
    }
  })

  it('puts the aggregate route behind the bearer scheme', (): void => {
    const op = operation('/v1/aggregate/{kind}', 'get')

    expect(op.security).toEqual([{ [PROXY_TOKEN_SCHEME]: [] }])
    expect(Object.keys(op.responses)).toEqual(expect.arrayContaining(['200', '400', '401', '404']))
  })

  it('leaves the operational endpoints public', (): void => {
    expect(operation('/__heartbeat__', 'get').security).toBeUndefined()
  })
})
