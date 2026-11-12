import { ConfigService } from '@nestjs/config'
import { calculateJwkThumbprint, decodeProtectedHeader, jwtVerify } from 'jose'
import { generateKeyPairSync } from 'node:crypto'
import { TEST_AUTH_SIGNING_JWK } from '../../test/setup-env.js'
import { AuthKeyConfigError, AuthKeyService, ed25519Thumbprint } from './auth-key.service.js'

/**
 * A fresh Ed25519 key as a private JWK.
 * @returns The JWK members.
 */
function freshPrivateJwk(): { kty: string; crv: string; x: string; d: string } {
  const { privateKey } = generateKeyPairSync('ed25519')
  return privateKey.export({ format: 'jwk' }) as { kty: string; crv: string; x: string; d: string }
}

/**
 * Builds the service over a fake configuration.
 * @param env - The settings.
 * @returns The service.
 */
function build(env: Record<string, string | undefined>): AuthKeyService {
  const values: Record<string, string | undefined> = {
    NODE_ENV: 'test',
    AUTH_ISSUER: 'http://127.0.0.1:3002',
    ...env,
  }
  const config = {
    get: (name: string): string | undefined => values[name],
    getOrThrow: (name: string): string => {
      const value = values[name]
      if (value === undefined) {
        throw new Error(`missing ${name}`)
      }
      return value
    },
  } as unknown as ConfigService
  return new AuthKeyService(config)
}

/**
 * Captures what construction throws.
 * @param env - The settings.
 * @returns The error.
 */
function failure(env: Record<string, string | undefined>): Error {
  try {
    build(env)
  } catch (error) {
    return error as Error
  }
  throw new Error('expected construction to fail')
}

describe('AuthKeyService', (): void => {
  it('signs EdDSA at+jwt tokens with the configured kid that its own key verifies', async (): Promise<void> => {
    const service = build({ AUTH_SIGNING_JWK: JSON.stringify(TEST_AUTH_SIGNING_JWK) })

    const token = await service.sign({ sub: 'c', iss: 'i', aud: 'i' })

    expect(decodeProtectedHeader(token)).toEqual({
      alg: 'EdDSA',
      typ: 'at+jwt',
      kid: TEST_AUTH_SIGNING_JWK.kid,
    })
    const key = service.verificationKey(TEST_AUTH_SIGNING_JWK.kid)
    expect(key).toBeDefined()
    await expect(jwtVerify(token, key!)).resolves.toBeDefined()
  })

  it('defaults the kid to the RFC 7638 thumbprint', (): void => {
    const jwk = freshPrivateJwk()

    const service = build({ AUTH_SIGNING_JWK: JSON.stringify(jwk) })

    expect(service.signingKid).toBe(ed25519Thumbprint(jwk.x))
  })

  it('computes the same thumbprint as jose', async (): Promise<void> => {
    const { x } = freshPrivateJwk()

    expect(ed25519Thumbprint(x)).toBe(
      await calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x }, 'sha256'),
    )
  })

  it('accepts rotation keys from AUTH_VERIFICATION_JWKS', (): void => {
    const old = freshPrivateJwk()
    const service = build({
      AUTH_SIGNING_JWK: JSON.stringify(TEST_AUTH_SIGNING_JWK),
      AUTH_VERIFICATION_JWKS: JSON.stringify({
        keys: [{ kty: old.kty, crv: old.crv, x: old.x, kid: 'old' }],
      }),
    })

    expect(service.verificationKey('old')).toBeDefined()
    expect(service.verificationKey('unknown')).toBeUndefined()
    expect(service.verificationKey(undefined)).toBeUndefined()
  })

  it.each([
    ['not JSON', '{"kty":', /not valid JSON/],
    ['not Ed25519', JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'a', d: 'b' }), /Ed25519/],
    ['a short x', JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: 'AAAA', d: 'AAAA' }), /Ed25519/],
    [
      'a public key',
      JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: TEST_AUTH_SIGNING_JWK.x }),
      /private key/,
    ],
  ])('refuses to boot on %s, without echoing the value', (_case, raw, message): void => {
    const error = failure({ AUTH_SIGNING_JWK: raw })

    expect(error).toBeInstanceOf(AuthKeyConfigError)
    expect(error.message).toMatch(message)
    expect(error.message).not.toContain(raw)
    expect(error.message).not.toContain(TEST_AUTH_SIGNING_JWK.d)
  })

  it('refuses the checked-in test key outside the test environment', (): void => {
    const error = failure({
      AUTH_SIGNING_JWK: JSON.stringify(TEST_AUTH_SIGNING_JWK),
      NODE_ENV: 'production',
    })

    expect(error.message).toMatch(/public test key/)
    expect(error.message).not.toContain(TEST_AUTH_SIGNING_JWK.d)
  })

  it('refuses the test key under NODE_ENV=test when the issuer is not loopback', (): void => {
    const error = failure({
      AUTH_SIGNING_JWK: JSON.stringify(TEST_AUTH_SIGNING_JWK),
      AUTH_ISSUER: 'https://proxy.example.com',
    })

    expect(error.message).toMatch(/public test key/)
  })

  it('refuses a key whose x is not canonical base64url', (): void => {
    // The last character carries two spare bits: Y and Z decode to the same
    // 32 bytes, so accepting both would give one key two thumbprints.
    const aliased = { ...TEST_AUTH_SIGNING_JWK, x: TEST_AUTH_SIGNING_JWK.x.replace(/Y$/, 'Z') }
    expect(Buffer.from(aliased.x, 'base64url')).toEqual(
      Buffer.from(TEST_AUTH_SIGNING_JWK.x, 'base64url'),
    )

    expect(failure({ AUTH_SIGNING_JWK: JSON.stringify(aliased) }).message).toMatch(/Ed25519/)
  })

  it('refuses the test key as a rotation key outside the test suite', (): void => {
    const { kty, crv, x } = TEST_AUTH_SIGNING_JWK

    const error = failure({
      AUTH_SIGNING_JWK: JSON.stringify(freshPrivateJwk()),
      AUTH_VERIFICATION_JWKS: JSON.stringify({ keys: [{ kty, crv, x, kid: 'old' }] }),
      AUTH_ISSUER: 'https://proxy.example.com',
      NODE_ENV: 'production',
    })

    expect(error.message).toMatch(/public test key/)
  })

  it('refuses one kid naming two different keys', (): void => {
    const other = freshPrivateJwk()

    const error = failure({
      AUTH_SIGNING_JWK: JSON.stringify(TEST_AUTH_SIGNING_JWK),
      AUTH_VERIFICATION_JWKS: JSON.stringify({
        keys: [{ kty: other.kty, crv: other.crv, x: other.x, kid: TEST_AUTH_SIGNING_JWK.kid }],
      }),
    })

    expect(error.message).toMatch(/reuses a kid/)
  })

  it('accepts the signing key listed again among the verification keys', (): void => {
    const { kty, crv, x, kid } = TEST_AUTH_SIGNING_JWK

    expect((): unknown =>
      build({
        AUTH_SIGNING_JWK: JSON.stringify(TEST_AUTH_SIGNING_JWK),
        AUTH_VERIFICATION_JWKS: JSON.stringify({ keys: [{ kty, crv, x, kid }] }),
      }),
    ).not.toThrow()
  })

  it.each([
    ['not JSON', '{"keys":', /not valid JSON/],
    ['not a JWKS', '[]', /JWKS document/],
    [
      'an EC key',
      JSON.stringify({ keys: [{ kty: 'EC', crv: 'P-256', x: 'a', y: 'b' }] }),
      /Ed25519/,
    ],
  ])('refuses verification keys that are %s', (_case, raw, message): void => {
    const error = failure({
      AUTH_SIGNING_JWK: JSON.stringify(TEST_AUTH_SIGNING_JWK),
      AUTH_VERIFICATION_JWKS: raw,
    })

    expect(error.message).toMatch(message)
  })

  it('refuses a private key among the verification keys', (): void => {
    const leaked = freshPrivateJwk()

    const error = failure({
      AUTH_SIGNING_JWK: JSON.stringify(TEST_AUTH_SIGNING_JWK),
      AUTH_VERIFICATION_JWKS: JSON.stringify({ keys: [leaked] }),
    })

    expect(error.message).toMatch(/must not contain a private key/)
    expect(error.message).not.toContain(leaked.d)
  })
})
