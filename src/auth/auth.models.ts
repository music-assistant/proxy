import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { JWT_BEARER_ASSERTION_TYPE } from './auth.service.js'

/** Printable ASCII, as RegisterRequestDto enforces. */
const PRINTABLE = '^[\\x20-\\x7e]*$'

/*
 * Swagger shapes for the auth endpoints, used only to document them. The
 * request bodies are validated by RegisterRequestDto and AuthService, never
 * through these classes.
 */

/** One Ed25519 public key in JWK form. */
export class Ed25519PublicJwkModel {
  @ApiProperty({ enum: ['OKP'] })
  kty!: 'OKP'

  @ApiProperty({ enum: ['Ed25519'] })
  crv!: 'Ed25519'

  @ApiProperty({
    description: 'The public key: canonical unpadded base64url of 32 bytes',
    // A placeholder, deliberately not a real key: a published test key would
    // be pre-filled by Swagger UI, and everyone registering it would share
    // one client.
    example: '<43 characters of base64url>',
  })
  x!: string
}

/** A key set holding exactly one public key. */
export class Ed25519JwksModel {
  @ApiProperty({ type: [Ed25519PublicJwkModel], minItems: 1, maxItems: 1 })
  keys!: Ed25519PublicJwkModel[]
}

/** `POST /register` body (RFC 7591). */
export class RegisterRequestModel {
  @ApiProperty({ type: Ed25519JwksModel, description: 'Exactly one Ed25519 public key, no `d`' })
  jwks!: Ed25519JwksModel

  @ApiProperty({ enum: ['private_key_jwt'] })
  token_endpoint_auth_method!: 'private_key_jwt'

  @ApiPropertyOptional({
    type: [String],
    enum: ['client_credentials'],
    minItems: 1,
    maxItems: 1,
  })
  grant_types?: ['client_credentials']

  @ApiPropertyOptional({ maxLength: 128, pattern: PRINTABLE, example: 'music-assistant' })
  software_id?: string

  @ApiPropertyOptional({ maxLength: 64, pattern: PRINTABLE, example: '2.6.0' })
  software_version?: string

  @ApiPropertyOptional({
    maxLength: 128,
    pattern: PRINTABLE,
    description: 'Accepted, not stored or echoed',
  })
  client_name?: string
}

/** `POST /register` answer: what was stored for this key. */
export class RegistrationResponseModel {
  @ApiProperty({ description: "The key's RFC 7638 thumbprint" })
  client_id!: string

  @ApiProperty({ description: 'Epoch seconds of the first registration' })
  client_id_issued_at!: number

  @ApiProperty({ type: Ed25519JwksModel })
  jwks!: Ed25519JwksModel

  @ApiProperty({ enum: ['private_key_jwt'] })
  token_endpoint_auth_method!: 'private_key_jwt'

  @ApiProperty({ type: [String], enum: ['client_credentials'] })
  grant_types!: ['client_credentials']

  @ApiPropertyOptional()
  software_id?: string

  @ApiPropertyOptional()
  software_version?: string
}

/** `POST /token` form (RFC 6749 §4.4 with an RFC 7523 §2.2 assertion). */
export class TokenRequestModel {
  @ApiProperty({ enum: ['client_credentials'] })
  grant_type!: 'client_credentials'

  @ApiProperty({ enum: [JWT_BEARER_ASSERTION_TYPE] })
  client_assertion_type!: string

  @ApiProperty({
    maxLength: 4096,
    description:
      'Compact JWS, alg EdDSA, the registered public key as header `jwk`; ' +
      '`iss` = `sub` = client_id, `aud` = the issuer or its /token URL, ' +
      'integer `iat` and `exp` at most 300 s apart, a fresh `jti`',
  })
  client_assertion!: string
}

/** `POST /token` answer. */
export class TokenResponseModel {
  @ApiProperty({ description: 'The proxy access token (EdDSA JWT, typ at+jwt); opaque to clients' })
  access_token!: string

  @ApiProperty({ enum: ['Bearer'] })
  token_type!: 'Bearer'

  @ApiProperty({ example: 900 })
  expires_in!: number
}

/** An OAuth error body (RFC 6749 §5.2, RFC 7591 §3.2.2). */
export class OAuthErrorModel {
  @ApiProperty({
    enum: [
      'invalid_request',
      'invalid_client',
      'invalid_grant',
      'unsupported_grant_type',
      'invalid_client_metadata',
      'slow_down',
      'temporarily_unavailable',
    ],
  })
  error!: string

  @ApiProperty({ description: 'Fixed text for people; never echoes the request' })
  error_description!: string

  @ApiPropertyOptional({
    enum: ['not_registered', 'revoked', 'rollout_paused', 'rollout_cohort', 'rollout_capacity'],
    description: 'Client refusal or registration rollout reason',
  })
  reason?: string
}
