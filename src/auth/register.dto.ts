import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator'

/** Printable ASCII only, so stored metadata cannot carry control characters. */
const PRINTABLE = /^[\x20-\x7e]*$/

/**
 * The RFC 7591 registration request this proxy accepts. The key set itself is
 * checked separately (exactly one Ed25519 public key), because its rules are
 * about key material rather than shape.
 */
export class RegisterRequestDto {
  @IsObject()
  jwks!: { keys?: unknown }

  @IsIn(['private_key_jwt'])
  token_endpoint_auth_method!: string

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1)
  @IsIn(['client_credentials'], { each: true })
  grant_types?: string[]

  @IsOptional()
  @IsString()
  @MaxLength(128)
  @Matches(PRINTABLE)
  software_id?: string

  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(PRINTABLE)
  software_version?: string

  @IsOptional()
  @IsString()
  @MaxLength(128)
  @Matches(PRINTABLE)
  client_name?: string
}
