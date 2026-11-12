import { Injectable } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { type JWTPayload, SignJWT } from 'jose'
import { createHash, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto'

/** The JWS algorithm of every proxy token. */
export const PROXY_TOKEN_ALG = 'EdDSA'

/** The `typ` header of every proxy token (RFC 9068 access token). */
export const PROXY_TOKEN_TYP = 'at+jwt'

/**
 * Public `x` of the checked-in test signing key (test/setup-env.ts). The key is
 * public by design, so it must never sign tokens anywhere but the test suite.
 * Compared exactly: `x` must be canonical base64url, so there is no second
 * spelling of these bytes that could slip past the comparison.
 */
const TEST_SIGNING_KEY_X = 'RX-KCb82G0Pf9x7OUEkohMWh0k7Bo8HR0VOddhUS0cY'

/** Hosts an issuer may name for the test key to be accepted. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** Raised when a configured key cannot be used. The message never holds key material. */
export class AuthKeyConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AuthKeyConfigError'
  }
}

/** An Ed25519 public JWK. */
export interface Ed25519PublicJwk {
  kty: 'OKP'
  crv: 'Ed25519'
  x: string
  kid?: string
}

/** An Ed25519 private JWK. */
interface Ed25519PrivateJwk extends Ed25519PublicJwk {
  d: string
}

/** Length of a raw Ed25519 key, public or private. */
const ED25519_KEY_BYTES = 32

/**
 * Checks that a value is the canonical unpadded base64url encoding of exactly
 * `bytes` bytes.
 *
 * Canonical matters: 32 bytes take 43 characters, which carry 258 bits, and a
 * decoder ignores the 2 spare bits. Four spellings would then decode to one
 * key, each with its own RFC 7638 thumbprint, so one key could register under
 * four client ids (and a revoked one come back under another).
 * @param value - The candidate.
 * @param bytes - The required decoded length.
 * @returns True when canonical and the right length.
 */
export function isCanonicalBase64url(value: unknown, bytes: number): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return false
  }
  const decoded = Buffer.from(value, 'base64url')
  return decoded.length === bytes && decoded.toString('base64url') === value
}

/**
 * The shape both key kinds share: OKP / Ed25519, a canonical 32-byte `x`, and
 * an optional non-empty `kid`.
 * @param value - The parsed JSON.
 * @returns The value as a record, or undefined when the shape is wrong.
 */
function okpShape(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined
  }
  const jwk = value as Record<string, unknown>
  const ok =
    jwk.kty === 'OKP' &&
    jwk.crv === 'Ed25519' &&
    isCanonicalBase64url(jwk.x, ED25519_KEY_BYTES) &&
    (jwk.kid === undefined || (typeof jwk.kid === 'string' && jwk.kid !== ''))
  return ok ? jwk : undefined
}

/**
 * Checks that a value is an Ed25519 PUBLIC key: the right shape, and no
 * private `d` member at all.
 * @param value - The parsed JSON.
 * @returns True when it is a well-formed public key.
 */
export function isEd25519PublicJwk(value: unknown): value is Ed25519PublicJwk {
  const jwk = okpShape(value)
  return jwk !== undefined && jwk.d === undefined
}

/**
 * Checks that a value is an Ed25519 PRIVATE key with a canonical 32-byte `d`.
 * @param value - The parsed JSON.
 * @returns True when it is a well-formed private key.
 */
function isEd25519PrivateJwk(value: unknown): value is Ed25519PrivateJwk {
  const jwk = okpShape(value)
  return jwk !== undefined && isCanonicalBase64url(jwk.d, ED25519_KEY_BYTES)
}

/**
 * Whether an issuer URL names this host, the only place the test key may sign.
 * @param issuer - `AUTH_ISSUER`.
 * @returns True for a loopback host.
 */
function isLoopbackIssuer(issuer: string | undefined): boolean {
  try {
    return issuer !== undefined && LOOPBACK_HOSTS.has(new URL(issuer).hostname)
  } catch {
    return false
  }
}

/**
 * Parses a JSON setting without letting the parser's message (which can quote
 * the input) escape.
 * @param raw - The setting.
 * @param setting - The setting's name, for the error.
 * @returns The parsed value.
 */
function parseSetting(raw: string, setting: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    throw new AuthKeyConfigError(`${setting} is not valid JSON`)
  }
}

/**
 * Imports a JWK as a KeyObject, keeping node's message (which can describe the
 * key) out of the error.
 * @param jwk - The key.
 * @param setting - The setting's name, for the error.
 * @returns The key: private when `jwk` carries `d`, public otherwise.
 */
function importKey(jwk: Ed25519PublicJwk | Ed25519PrivateJwk, setting: string): KeyObject {
  try {
    const material = { kty: jwk.kty, crv: jwk.crv, x: jwk.x }
    return 'd' in jwk
      ? createPrivateKey({ key: { ...material, d: jwk.d }, format: 'jwk' })
      : createPublicKey({ key: material, format: 'jwk' })
  } catch {
    throw new AuthKeyConfigError(`${setting} holds an Ed25519 key that cannot be imported`)
  }
}

/** One verification key, with the `x` it was loaded from to detect kid clashes. */
interface VerificationKey {
  key: KeyObject
  x: string
}

/**
 * Holds the proxy's token keys: the one private key that signs, and every
 * public key that verifies (the signing key's own, plus any listed in
 * `AUTH_VERIFICATION_JWKS` during a rotation).
 *
 * Keys are loaded once, synchronously, when the service is built, so a bad
 * key fails boot. No error raised here quotes key material. The setting and
 * its `d` are masked everywhere by the redactor (`collectProxyOwnSecretValues`).
 */
@Injectable()
export class AuthKeyService {
  /** The `kid` stamped on every token this proxy signs. */
  readonly signingKid: string

  private readonly signingKey: KeyObject
  private readonly verificationKeys = new Map<string, VerificationKey>()

  constructor(configService: ConfigService) {
    // The checked-in test key is public: it may sign OR verify only in the test
    // suite (NODE_ENV=test with a loopback issuer). Accepting it as a rotation
    // key would let anyone mint tokens just as surely as signing with it.
    const testKeyAllowed =
      configService.get<string>('NODE_ENV') === 'test' &&
      isLoopbackIssuer(configService.get<string>('AUTH_ISSUER'))
    const signing = AuthKeyService.parseSigningKey(
      configService.getOrThrow<string>('AUTH_SIGNING_JWK'),
      testKeyAllowed,
    )
    this.signingKey = importKey(signing.jwk, 'AUTH_SIGNING_JWK')
    this.signingKid = signing.kid
    this.addVerificationKey(
      signing.kid,
      { kty: 'OKP', crv: 'Ed25519', x: signing.jwk.x },
      'AUTH_SIGNING_JWK',
    )

    const extra = configService.get<string>('AUTH_VERIFICATION_JWKS')
    if (extra !== undefined && extra.trim() !== '') {
      for (const { kid, jwk } of AuthKeyService.parseVerificationKeys(extra, testKeyAllowed)) {
        this.addVerificationKey(kid, jwk, 'AUTH_VERIFICATION_JWKS')
      }
    }
  }

  /**
   * Adds a verification key. The same key listed twice is fine; one `kid`
   * naming two different keys refuses boot, because which one verifies would
   * otherwise depend on list order.
   * @param kid - The key id.
   * @param jwk - The public key.
   * @param setting - The setting it came from, for the error.
   */
  private addVerificationKey(kid: string, jwk: Ed25519PublicJwk, setting: string): void {
    const existing = this.verificationKeys.get(kid)
    if (existing !== undefined) {
      if (existing.x !== jwk.x) {
        throw new AuthKeyConfigError(`${setting} reuses a kid for a different key`)
      }
      return
    }
    this.verificationKeys.set(kid, { key: importKey(jwk, setting), x: jwk.x })
  }

  /**
   * Validates the signing key setting.
   * @param raw - `AUTH_SIGNING_JWK`.
   * @param testKeyAllowed - Whether the checked-in test key may be used:
   *   `NODE_ENV=test` AND a loopback issuer, so a production deployment that
   *   mistakenly sets `NODE_ENV=test` still refuses it.
   * @returns The key and its `kid`.
   */
  private static parseSigningKey(
    raw: string,
    testKeyAllowed: boolean,
  ): { jwk: Ed25519PrivateJwk; kid: string } {
    const jwk = parseSetting(raw, 'AUTH_SIGNING_JWK')
    if (okpShape(jwk) === undefined) {
      throw new AuthKeyConfigError('AUTH_SIGNING_JWK must be an Ed25519 OKP JWK')
    }
    if (!isEd25519PrivateJwk(jwk)) {
      throw new AuthKeyConfigError('AUTH_SIGNING_JWK must be a private key (with "d")')
    }
    if (jwk.x === TEST_SIGNING_KEY_X && !testKeyAllowed) {
      throw new AuthKeyConfigError(
        'AUTH_SIGNING_JWK is the public test key; generate a key for this deployment (script/setup)',
      )
    }
    return { jwk, kid: jwk.kid ?? ed25519Thumbprint(jwk.x) }
  }

  /**
   * Validates the rotation key set.
   * @param raw - `AUTH_VERIFICATION_JWKS`, a JWKS document.
   * @param testKeyAllowed - Whether the checked-in test key may be listed.
   * @returns Each key with its `kid`.
   */
  private static parseVerificationKeys(
    raw: string,
    testKeyAllowed: boolean,
  ): Array<{ jwk: Ed25519PublicJwk; kid: string }> {
    const doc = parseSetting(raw, 'AUTH_VERIFICATION_JWKS') as { keys?: unknown } | null
    if (typeof doc !== 'object' || doc === null || !Array.isArray(doc.keys)) {
      throw new AuthKeyConfigError(
        'AUTH_VERIFICATION_JWKS must be a JWKS document ({"keys": [...]})',
      )
    }
    return doc.keys.map((key: unknown): { jwk: Ed25519PublicJwk; kid: string } => {
      if (okpShape(key) === undefined) {
        throw new AuthKeyConfigError('AUTH_VERIFICATION_JWKS may only list Ed25519 OKP public keys')
      }
      if (!isEd25519PublicJwk(key)) {
        throw new AuthKeyConfigError('AUTH_VERIFICATION_JWKS must not contain a private key')
      }
      if (key.x === TEST_SIGNING_KEY_X && !testKeyAllowed) {
        throw new AuthKeyConfigError(
          'AUTH_VERIFICATION_JWKS lists the public test key; anyone could sign tokens it accepts',
        )
      }
      return { jwk: key, kid: key.kid ?? ed25519Thumbprint(key.x) }
    })
  }

  /**
   * Signs a proxy token.
   * @param claims - The payload.
   * @returns The compact JWS.
   */
  async sign(claims: JWTPayload): Promise<string> {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: PROXY_TOKEN_ALG, typ: PROXY_TOKEN_TYP, kid: this.signingKid })
      .sign(this.signingKey)
  }

  /**
   * Finds the public key for a token's `kid`.
   * @param kid - The header's `kid`.
   * @returns The key, or undefined for an unknown or missing `kid`.
   */
  verificationKey(kid: string | undefined): KeyObject | undefined {
    return kid === undefined ? undefined : this.verificationKeys.get(kid)?.key
  }
}

/**
 * The RFC 7638 thumbprint of an Ed25519 public key: SHA-256 over the required
 * members in lexicographic order, base64url. It is a registration's
 * `client_id` and the signing key's default `kid`. Synchronous so the key
 * service can be built in its constructor; the spec checks it against jose's
 * `calculateJwkThumbprint`.
 * @param x - The public key, base64url.
 * @returns The thumbprint.
 */
export function ed25519Thumbprint(x: string): string {
  const canonical = JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x })
  return createHash('sha256').update(canonical).digest('base64url')
}
