import type { INestApplication } from '@nestjs/common'
import {
  createHash,
  createHmac,
  createPrivateKey,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
  sign,
} from 'node:crypto'
import request from 'supertest'
import { TEST_AUTH_ISSUER, TEST_AUTH_SIGNING_JWK } from './setup-env.js'

/** The client every default-suite token names. */
export const TEST_CLIENT_ID = 'test-client-thumbprint'

/** The test signing key, imported once. */
const TEST_SIGNING_KEY: KeyObject = createPrivateKey({ key: TEST_AUTH_SIGNING_JWK, format: 'jwk' })

/** What a spec may change about a minted token. */
export interface MintOptions {
  clientId?: string
  /** Epoch seconds; defaults to a key registered long ago (full budget). */
  createdAt?: number
  /** Lifetime from now; negative for an already expired token. */
  expiresInSec?: number
  /** Claims merged over the defaults (`undefined` removes one). */
  claims?: Record<string, unknown>
  /** Header members merged over the defaults (`undefined` removes one). */
  header?: Record<string, unknown>
  /** Another Ed25519 key, to produce a bad signature. */
  key?: KeyObject
  /** Skip signing and send `alg: none` with an empty signature. */
  unsigned?: boolean
  /** Signs HS256 with this secret: the algorithm-confusion attack. */
  hmacSecret?: Buffer
}

/**
 * base64url of a JSON value.
 * @param value - The value.
 * @returns The encoding.
 */
const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')

/**
 * Drops members set to undefined.
 * @param value - The object.
 * @returns A copy without them.
 */
const compact = (value: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).filter(([, member]) => member !== undefined))

/**
 * Mints a proxy token with the checked-in test key.
 *
 * Signed with node:crypto directly rather than jose, so the guard is checked
 * against an independent implementation of the JWS it verifies.
 * @param options - Changes from a valid, long-registered token.
 * @returns The compact JWS.
 */
export function mintTestToken(options: MintOptions = {}): string {
  const now = Math.floor(Date.now() / 1000)
  const clientId = options.clientId ?? TEST_CLIENT_ID
  const header = compact({
    alg: options.unsigned === true ? 'none' : options.hmacSecret !== undefined ? 'HS256' : 'EdDSA',
    typ: 'at+jwt',
    kid: TEST_AUTH_SIGNING_JWK.kid,
    ...options.header,
  })
  const payload = compact({
    iss: TEST_AUTH_ISSUER,
    aud: TEST_AUTH_ISSUER,
    sub: clientId,
    client_id: clientId,
    created_at: options.createdAt ?? now - 30 * 86_400,
    iat: now,
    exp: now + (options.expiresInSec ?? 900),
    jti: randomUUID(),
    ...options.claims,
  })
  const input = `${encode(header)}.${encode(payload)}`
  if (options.unsigned === true) {
    return `${input}.`
  }
  if (options.hmacSecret !== undefined) {
    return `${input}.${createHmac('sha256', options.hmacSecret).update(input).digest('base64url')}`
  }
  const signature = sign(null, Buffer.from(input), options.key ?? TEST_SIGNING_KEY)
  return `${input}.${signature.toString('base64url')}`
}

/**
 * The Authorization header value for a token.
 * @param token - The token; a fresh valid one by default.
 * @returns `Bearer <token>`.
 */
export function bearer(token: string = mintTestToken()): string {
  return `Bearer ${token}`
}

/** Anything supertest-shaped that takes a header. */
interface Settable<T> {
  set(field: string, value: string): T
}

/**
 * Adds a valid proxy token to a supertest request.
 * @param req - The request.
 * @param token - The token; a fresh valid one by default.
 * @returns The same request.
 */
export function authed<T extends Settable<T>>(req: T, token?: string): T {
  return req.set('Authorization', bearer(token))
}

/**
 * supertest bound to an app, with a valid proxy token on every request: the
 * `/v1/**` routes refuse anything without one.
 * @param app - The app under test.
 * @returns `get` and `head` builders.
 */
export function authedRequest(app: INestApplication): {
  get: (url: string) => request.Test
  head: (url: string) => request.Test
} {
  const server = app.getHttpServer() as Parameters<typeof request>[0]
  return {
    get: (url: string): request.Test => authed(request(server).get(url)),
    head: (url: string): request.Test => authed(request(server).head(url)),
  }
}

/** A Music Assistant-style client key pair. */
export interface TestClient {
  /** The public JWK, as registered. */
  publicJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string }
  /** The client id the proxy derives: the key's RFC 7638 thumbprint. */
  clientId: string
  privateKey: KeyObject
}

/**
 * Makes a fresh client key pair.
 * @returns The key pair and its client id.
 */
export function newTestClient(): TestClient {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const { x } = publicKey.export({ format: 'jwk' }) as { x: string }
  const clientId = createHash('sha256')
    .update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x }))
    .digest('base64url')
  return { publicJwk: { kty: 'OKP', crv: 'Ed25519', x }, clientId, privateKey }
}

/** What a spec may change about a client assertion. */
export interface AssertionOptions {
  /** Epoch seconds; defaults to now. */
  iat?: number
  /** Lifetime after iat; defaults to 60 s. */
  lifetimeSec?: number
  /** Claims merged over the defaults (`undefined` removes one). */
  claims?: Record<string, unknown>
  /** Header members merged over the defaults (`undefined` removes one). */
  header?: Record<string, unknown>
  /** Signs with another key than the one in the header. */
  signWith?: KeyObject
  /** Signs HS256 with this secret (and says so in the header). */
  hmacSecret?: Buffer
}

/**
 * Signs an RFC 7523 client assertion the way a client would: EdDSA, its
 * public key in the header, `iss` = `sub` = its thumbprint, audience the
 * proxy's token endpoint.
 * @param client - The client.
 * @param options - Changes from a valid assertion.
 * @returns The compact JWS.
 */
export function mintAssertion(client: TestClient, options: AssertionOptions = {}): string {
  const iat = options.iat ?? Math.floor(Date.now() / 1000)
  const header = compact({
    alg: options.hmacSecret !== undefined ? 'HS256' : 'EdDSA',
    typ: 'JWT',
    jwk: client.publicJwk,
    ...options.header,
  })
  const payload = compact({
    iss: client.clientId,
    sub: client.clientId,
    aud: `${TEST_AUTH_ISSUER}/token`,
    iat,
    exp: iat + (options.lifetimeSec ?? 60),
    jti: randomUUID(),
    ...options.claims,
  })
  const input = `${encode(header)}.${encode(payload)}`
  if (options.hmacSecret !== undefined) {
    return `${input}.${createHmac('sha256', options.hmacSecret).update(input).digest('base64url')}`
  }
  const signature = sign(null, Buffer.from(input), options.signWith ?? client.privateKey)
  return `${input}.${signature.toString('base64url')}`
}

/**
 * The form fields of a client-credentials token request.
 * @param assertion - The client assertion.
 * @returns The fields.
 */
export function tokenForm(assertion: string): Record<string, string> {
  return {
    grant_type: 'client_credentials',
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    client_assertion: assertion,
  }
}
