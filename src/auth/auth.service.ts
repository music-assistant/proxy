import { Inject, Injectable, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { plainToInstance } from 'class-transformer'
import { validateSync } from 'class-validator'
import type { Redis } from 'ioredis'
import { decodeProtectedHeader, jwtVerify } from 'jose'
import { createPublicKey, randomUUID } from 'node:crypto'
import { RateLimiterMemory } from 'rate-limiter-flexible'
import { classifyDatabaseError } from '../db/database-errors.js'
import type { PublicJwk } from '../db/database.types.js'
import {
  type Registration,
  REGISTRATIONS_REPOSITORY,
  type RegistrationsRepository,
} from '../db/registrations.repository.js'
import { MetricsService } from '../metrics/metrics.service.js'
import { STATE_REDIS_CLIENT } from '../redis/redis.constants.js'
import { describeRedisError } from '../redis/redis-errors.js'
import { AuthKeyService, ed25519Thumbprint, isEd25519PublicJwk } from './auth-key.service.js'
import {
  AuthStateService,
  PendingQueueFullError,
  type PendingRegistration,
} from './auth-state.service.js'
import { OAuthError } from './oauth-error.js'
import { RegistrationRollout, rolloutUnavailable } from './registration-rollout.js'
import { RegisterRequestDto } from './register.dto.js'

/** RFC 7523 §2.2 assertion type. */
export const JWT_BEARER_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'

/** Clock skew allowed on a client assertion. */
export const ASSERTION_CLOCK_TOLERANCE_SEC = 60

/** Longest lifetime (`exp - iat`) of a client assertion. */
export const ASSERTION_MAX_LIFETIME_SEC = 300

/**
 * Longest a `jti` is remembered: an accepted assertion is at most
 * `ASSERTION_MAX_LIFETIME_SEC` old (from `iat`, with the tolerance) and
 * expires at most that far ahead, so nothing needs remembering longer.
 */
const MAX_JTI_TTL_SEC = ASSERTION_MAX_LIFETIME_SEC + 2 * ASSERTION_CLOCK_TOLERANCE_SEC

/**
 * Most fail-open tokens one worker issues per minute. While Postgres is
 * unreachable any self-generated key gets a token; this bounds how fast, so
 * an outage cannot be turned into an unlimited token mint.
 */
export const FAIL_OPEN_TOKENS_PER_MINUTE = 300

/** Bounds on client-supplied strings, so nothing unbounded reaches a store. */
const MAX_ASSERTION_LENGTH = 4096
const MAX_JTI_LENGTH = 256

/** How long to ask a caller to wait when a store is overloaded or down. */
const RETRY_AFTER_OVERLOADED_SEC = '5'
const RETRY_AFTER_UNAVAILABLE_SEC = '30'

/** The answer to a registration. */
export interface RegistrationResponse {
  client_id: string
  client_id_issued_at: number
  jwks: { keys: PublicJwk[] }
  token_endpoint_auth_method: 'private_key_jwt'
  grant_types: ['client_credentials']
  software_id?: string
  software_version?: string
}

/** The answer to a token request. */
export interface TokenResponse {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
}

/** A validated registration request. */
interface RegistrationRequest {
  clientId: string
  publicJwk: PublicJwk
  metadata: Pick<RegisterRequestDto, 'software_id' | 'software_version'>
}

/** What a registration stored: the answer to it and to every replay. */
interface StoredRegistration {
  queued?: boolean
  /** True only for the request that created it. */
  created: boolean
  /** Epoch milliseconds. */
  createdAtMs: number
  softwareId: string | null
  softwareVersion: string | null
}

/** When a client registered, and whether that came from the database. */
interface CreatedAt {
  /** Epoch seconds. */
  seconds: number
  /** False on the fail-open path, where the client is not known to exist. */
  known: boolean
}

/**
 * Epoch seconds.
 * @param ms - Epoch milliseconds.
 * @returns Whole seconds.
 */
const seconds = (ms: number): number => Math.floor(ms / 1000)

/**
 * The 503 for a store that is reachable but saturated.
 * @returns The error.
 */
function overloaded(): OAuthError {
  return new OAuthError(503, 'temporarily_unavailable', 'The service is busy; retry shortly', {
    'Retry-After': RETRY_AFTER_OVERLOADED_SEC,
  })
}

/**
 * The 503 for a store that is down or refusing writes.
 * @param description - Fixed text.
 * @returns The error.
 */
function unavailable(description: string): OAuthError {
  return new OAuthError(503, 'temporarily_unavailable', description, {
    'Retry-After': RETRY_AFTER_UNAVAILABLE_SEC,
  })
}

/**
 * The 401 for a revoked key.
 * @returns The error.
 */
function notAllowed(): OAuthError {
  return new OAuthError(401, 'invalid_client', 'The client is not allowed', {}, 'revoked')
}

/**
 * Whether a Redis error is the server refusing the command (an ioredis
 * ReplyError: out of memory under `noeviction`, an invalid argument), as
 * opposed to the server not being reachable.
 * @param error - A caught error.
 * @returns True for a reply error.
 */
function isRedisReplyError(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'ReplyError'
}

/**
 * Registration (`/register`) and token issue (`/token`).
 *
 * Every refusal is an OAuthError with fixed text: nothing the client sent is
 * echoed, and no body is logged.
 */
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name)
  private readonly issuer: string
  private readonly audiences: string[]
  private readonly tokenTtlSec: number
  private readonly failOpenLimiter = new RateLimiterMemory({
    keyPrefix: 'auth:fail-open',
    points: FAIL_OPEN_TOKENS_PER_MINUTE,
    duration: 60,
  })
  private replayStoreDown = false

  /** The clock; replaced in specs. */
  now: () => number = Date.now

  constructor(
    configService: ConfigService,
    private readonly rollout: RegistrationRollout,
    private readonly keys: AuthKeyService,
    private readonly state: AuthStateService,
    private readonly metrics: MetricsService,
    @Inject(REGISTRATIONS_REPOSITORY) private readonly repository: RegistrationsRepository,
    @Inject(STATE_REDIS_CLIENT) private readonly redis: Redis,
  ) {
    this.issuer = configService.getOrThrow<string>('AUTH_ISSUER')
    this.audiences = [this.issuer, `${this.issuer.replace(/\/+$/, '')}/token`]
    this.tokenTtlSec = Number(configService.getOrThrow<string>('AUTH_TOKEN_TTL_SECONDS'))
  }

  /**
   * Registers a public key (RFC 7591), idempotently.
   *
   * A replay answers with exactly what was stored the first time, the
   * registration time and the software metadata, whatever this request says:
   * the same-body contract. `client_name` is accepted but not stored, so it is
   * never echoed (RFC 7591 lets a server drop metadata it does not keep).
   * @param body - The parsed JSON body, untrusted.
   * @param ipHash - The caller's address hash, stored with the row. The
   *   address limits were already charged, before the body was parsed
   *   (RegisterAddressLimitMiddleware).
   * @returns 201 with the registration when created, 200 with the same body on
   *   a replay.
   */
  async register(
    body: unknown,
    ipHash: string,
  ): Promise<{ status: 200 | 201; body: RegistrationResponse }> {
    let request: RegistrationRequest
    let stored: StoredRegistration
    try {
      request = this.parseRegistration(body)
      stored = this.rollout.enforced
        ? await this.controlledRegistration(request, ipHash)
        : await this.persistOrQueue(request, ipHash)
    } catch (error) {
      this.metrics.registration('failed')
      throw error
    }
    this.metrics.registration(stored.queued ? 'queued' : stored.created ? 'new' : 'existing')
    return {
      status: stored.created ? 201 : 200,
      body: {
        client_id: request.clientId,
        client_id_issued_at: seconds(stored.createdAtMs),
        jwks: { keys: [request.publicJwk] },
        token_endpoint_auth_method: 'private_key_jwt',
        grant_types: ['client_credentials'],
        ...(stored.softwareId === null ? {} : { software_id: stored.softwareId }),
        ...(stored.softwareVersion === null ? {} : { software_version: stored.softwareVersion }),
      },
    }
  }

  private async pendingStatus(clientId: string): Promise<{
    pending?: PendingRegistration
    queueDown: boolean
  }> {
    try {
      const pending = await this.state.findQueuedRegistration(clientId, true)
      return pending ? { pending, queueDown: false } : { queueDown: false }
    } catch {
      return { queueDown: true }
    }
  }

  private async primaryReplay(clientId: string): Promise<StoredRegistration | undefined> {
    const row = await this.repository.findByClientId(clientId, { primary: true })
    this.state.noteDatabase()
    if (!row) return undefined
    return {
      created: false,
      createdAtMs: row.createdAt.getTime(),
      softwareId: row.softwareId,
      softwareVersion: row.softwareVersion,
    }
  }

  private async controlledRegistration(
    request: RegistrationRequest,
    ipHash: string,
  ): Promise<StoredRegistration> {
    const { clientId } = request
    try {
      // Check the queue first so a concurrent drain cannot hide a registration.
      const { pending, queueDown } = await this.pendingStatus(clientId)
      let result: StoredRegistration
      if (pending) result = await this.persistQueued(clientId, pending)
      else {
        const replay = await this.primaryReplay(clientId)
        if (replay) result = replay
        else {
          if (queueDown) throw rolloutUnavailable()
          try {
            result = await this.rollout.admit(clientId, () => this.persistOrQueue(request, ipHash))
          } catch (error) {
            if (!(error instanceof OAuthError) || error.getStatus() !== 429) throw error
            // A concurrent winner can commit and release the last slot after our miss.
            const winner = await this.primaryReplay(clientId)
            if (!winner) throw error
            result = winner
          }
        }
      }
      this.metrics.rolloutDecision(result.created ? 'admitted' : 'replay')
      return result
    } catch (error) {
      const reason = error instanceof OAuthError ? error.reason : undefined
      this.metrics.rolloutDecision(
        reason === 'rollout_paused'
          ? 'paused'
          : reason === 'rollout_cohort'
            ? 'cohort'
            : reason === 'rollout_capacity'
              ? 'capacity'
              : 'unavailable',
      )
      if (error instanceof OAuthError) throw error
      this.failClosedUnlessUnavailable(error)
      this.state.noteDatabase(error)
      throw rolloutUnavailable()
    }
  }

  /**
   * Writes the registration to Postgres, or queues it in the state store
   * while Postgres is unreachable (the id needs no database).
   *
   * The registration time is taken once, here, and written with the row, so
   * the 201 and every later replay report the same `client_id_issued_at`
   * whatever the database clock says or however long the insert takes.
   * @param request - The validated registration.
   * @param ipHash - The caller's address hash, stored with the row.
   * @returns Whether it was new, and what is stored.
   */
  private async persistOrQueue(
    request: RegistrationRequest,
    ipHash: string,
  ): Promise<StoredRegistration> {
    const { clientId, publicJwk, metadata } = request
    const asRequested: Omit<StoredRegistration, 'created'> = {
      createdAtMs: this.now(),
      softwareId: metadata.software_id ?? null,
      softwareVersion: metadata.software_version ?? null,
    }

    // Registered during an outage and not drained yet: that registration was
    // already acknowledged, so it is the one to write, with its time and
    // metadata, and this request is a replay of it.
    const queued = this.rollout.enforced
      ? undefined
      : await this.state.findQueuedRegistration(clientId)
    if (queued !== undefined) {
      return this.persistQueued(clientId, queued)
    }

    let created: boolean
    try {
      created = await this.repository.insertIfAbsent({
        clientId,
        publicJwk,
        softwareId: asRequested.softwareId,
        softwareVersion: asRequested.softwareVersion,
        ipHash,
        createdAt: new Date(asRequested.createdAtMs),
      })
      this.state.noteDatabase()
    } catch (error) {
      this.failClosedUnlessUnavailable(error)
      this.state.noteDatabase(error)
      if (this.rollout.enforced) throw rolloutUnavailable()
      return this.queue(clientId, { publicJwk, ipHash, ...asRequested })
    }
    if (created) {
      return { created: true, ...asRequested }
    }
    return this.storedReplay(clientId, asRequested)
  }

  /**
   * Reads what a replayed registration stored the first time.
   * @param clientId - The key thumbprint.
   * @param fallback - What to answer if the row cannot be read back.
   * @returns The stored registration, as a replay.
   */
  private async storedReplay(
    clientId: string,
    fallback: Omit<StoredRegistration, 'created'>,
  ): Promise<StoredRegistration> {
    // The row exists, so a failure here is not a reason to queue it again.
    try {
      const existing = await this.repository.findByClientId(clientId, { primary: true })
      if (!existing && this.rollout.enforced) throw rolloutUnavailable()
      return existing === undefined
        ? { created: false, ...fallback }
        : {
            created: false,
            createdAtMs: existing.createdAt.getTime(),
            softwareId: existing.softwareId,
            softwareVersion: existing.softwareVersion,
          }
    } catch (error) {
      this.failClosedUnlessUnavailable(error)
      if (this.rollout.enforced) throw rolloutUnavailable()
      return { created: false, ...fallback }
    }
  }

  /**
   * Answers a replay of a registration still waiting in the outage queue,
   * writing the queued row now if Postgres takes it. What is answered is the
   * queued registration (or an older row's), never this request, so the
   * reputation ramp keeps counting from when the client first registered.
   * @param clientId - The key thumbprint.
   * @param queued - The waiting registration.
   * @returns Never "created": the client was acknowledged when it was queued.
   */
  private async persistQueued(
    clientId: string,
    queued: PendingRegistration,
  ): Promise<StoredRegistration> {
    const asQueued: Omit<StoredRegistration, 'created'> = {
      createdAtMs: queued.createdAt,
      softwareId: queued.softwareId,
      softwareVersion: queued.softwareVersion,
    }
    try {
      const created = await this.repository.insertIfAbsent({
        clientId,
        publicJwk: queued.publicJwk,
        softwareId: queued.softwareId,
        softwareVersion: queued.softwareVersion,
        ipHash: queued.ipHash,
        createdAt: new Date(queued.createdAt),
      })
      this.state.noteDatabase()
      await this.state.dropQueuedRegistration(clientId)
      return created ? { created: false, ...asQueued } : this.storedReplay(clientId, asQueued)
    } catch (error) {
      // Still down (or down again): the queue keeps it for the drain.
      this.failClosedUnlessUnavailable(error)
      this.state.noteDatabase(error)
      return { created: false, ...asQueued }
    }
  }

  /**
   * Queues a registration while Postgres is unreachable.
   * @param clientId - The key thumbprint.
   * @param row - The registration as it would have been written.
   * @returns Whether it was new, and what is queued (the earlier entry when
   *   one was already waiting).
   */
  private async queue(
    clientId: string,
    row: Omit<StoredRegistration, 'created'> & { publicJwk: PublicJwk; ipHash: string },
  ): Promise<StoredRegistration> {
    try {
      const queued = await this.state.queueRegistration(clientId, {
        publicJwk: row.publicJwk,
        softwareId: row.softwareId,
        softwareVersion: row.softwareVersion,
        ipHash: row.ipHash,
        createdAt: row.createdAtMs,
      })
      return {
        queued: queued.created,
        created: queued.created,
        createdAtMs: queued.registration.createdAt,
        softwareId: queued.registration.softwareId,
        softwareVersion: queued.registration.softwareVersion,
      }
    } catch (error) {
      if (error instanceof PendingQueueFullError) {
        this.logger.warn('Registration refused: the outage queue is full')
      } else {
        this.logger.warn(
          `Registration refused: Postgres and the state store are both down (${describeRedisError(error)})`,
        )
      }
      throw unavailable('Registration is unavailable; retry later')
    }
  }

  /**
   * Rethrows anything but "Postgres is unreachable": a saturated database is a
   * 503, and any other error is not ours to swallow.
   * @param error - A caught repository error.
   */
  private failClosedUnlessUnavailable(error: unknown): void {
    const failure = classifyDatabaseError(error)
    if (failure === 'overloaded') {
      throw overloaded()
    }
    if (failure !== 'unavailable') {
      throw error
    }
  }

  /**
   * Validates a registration body.
   * @param body - The parsed body.
   * @returns The client id, public key and the metadata to store.
   */
  private parseRegistration(body: unknown): RegistrationRequest {
    const invalid = (description: string): OAuthError =>
      new OAuthError(400, 'invalid_client_metadata', description)

    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw invalid('The body must be a JSON object')
    }
    const dto = plainToInstance(RegisterRequestDto, body)
    if (validateSync(dto).length > 0) {
      throw invalid(
        'Expected jwks, token_endpoint_auth_method "private_key_jwt", and optionally ' +
          'grant_types ["client_credentials"], software_id, software_version and client_name',
      )
    }
    const keys: unknown = dto.jwks.keys
    if (!Array.isArray(keys) || keys.length !== 1) {
      throw invalid('jwks.keys must hold exactly one key')
    }
    const key: unknown = keys[0]
    if (typeof key === 'object' && key !== null && 'd' in key) {
      throw invalid('The key must not contain private material')
    }
    if (!isEd25519PublicJwk(key)) {
      throw invalid('The key must be an Ed25519 OKP public key with a canonical 32-byte x')
    }
    return {
      clientId: ed25519Thumbprint(key.x),
      publicJwk: { kty: 'OKP', crv: 'Ed25519', x: key.x },
      metadata: {
        ...(dto.software_id === undefined ? {} : { software_id: dto.software_id }),
        ...(dto.software_version === undefined ? {} : { software_version: dto.software_version }),
      },
    }
  }

  /**
   * Issues a proxy token for a client-credentials grant authenticated by a
   * self-certifying private_key_jwt assertion (RFC 6749 §4.4, RFC 7523 §2.2).
   * The address limit was already charged, before the body was parsed
   * (TokenAddressLimitMiddleware).
   * @param form - The parsed form body, untrusted.
   * @returns The token response.
   */
  async issueToken(form: unknown): Promise<TokenResponse> {
    const assertion = this.parseTokenForm(form)
    const { clientId, jti, exp } = await this.verifyAssertion(assertion)

    // The in-memory revoked set first: free, and a revoked client should not
    // even get to spend a jti key in the state store.
    if (this.state.isRevoked(clientId)) {
      throw notAllowed()
    }

    const jtiKey = await this.rememberJti(clientId, jti, exp)
    let createdAt: CreatedAt
    try {
      createdAt = await this.registrationCreatedAt(clientId)
    } catch (error) {
      // A 503 asks the client to retry, so the same assertion must still work.
      if (error instanceof OAuthError && error.getStatus() === 503 && jtiKey !== undefined) {
        await this.redis.del(jtiKey).catch((): undefined => undefined)
      }
      throw error
    }

    const iat = seconds(this.now())
    const accessToken = await this.keys.sign({
      iss: this.issuer,
      aud: this.issuer,
      sub: clientId,
      client_id: clientId,
      created_at: createdAt.seconds,
      iat,
      exp: iat + this.tokenTtlSec,
      jti: randomUUID(),
    })

    if (createdAt.known) {
      await this.state.recordLastSeen(clientId)
    }

    this.metrics.tokenIssued(createdAt.known)
    return { access_token: accessToken, token_type: 'Bearer', expires_in: this.tokenTtlSec }
  }

  /**
   * Validates the token request's form fields.
   * @param form - The parsed form body.
   * @returns The client assertion.
   */
  private parseTokenForm(form: unknown): string {
    const field = (name: string): unknown =>
      typeof form === 'object' && form !== null
        ? (form as Record<string, unknown>)[name]
        : undefined

    const grantType = field('grant_type')
    if (grantType === undefined) {
      throw new OAuthError(400, 'invalid_request', 'grant_type is required')
    }
    if (grantType !== 'client_credentials') {
      throw new OAuthError(400, 'unsupported_grant_type', 'Only client_credentials is supported')
    }
    if (field('client_assertion_type') !== JWT_BEARER_ASSERTION_TYPE) {
      throw new OAuthError(
        400,
        'invalid_request',
        `client_assertion_type must be ${JWT_BEARER_ASSERTION_TYPE}`,
      )
    }
    const assertion = field('client_assertion')
    if (
      typeof assertion !== 'string' ||
      assertion === '' ||
      assertion.length > MAX_ASSERTION_LENGTH
    ) {
      throw new OAuthError(400, 'invalid_request', 'client_assertion is required')
    }
    return assertion
  }

  /**
   * Verifies a client assertion. It carries its own public key in the header,
   * and the key's thumbprint must be both `iss` and `sub`, so the assertion
   * proves possession of the registered key without a lookup.
   *
   * `iat` must be an integer no later than now (with the tolerance) and no
   * more than 300 seconds ago, and `exp` an integer at most 300 seconds after
   * it: jose checks `iat` against the clock only when given `maxTokenAge`, and
   * without that an assertion dated years ahead passed the lifetime check.
   * @param assertion - The compact JWS.
   * @returns The client id, `jti` and `exp`.
   */
  private async verifyAssertion(
    assertion: string,
  ): Promise<{ clientId: string; jti: string; exp: number }> {
    const refuse = (): OAuthError =>
      new OAuthError(401, 'invalid_client', 'The client assertion is not valid')

    let jwk: unknown
    try {
      const header = decodeProtectedHeader(assertion)
      if (header.alg !== 'EdDSA') {
        throw refuse()
      }
      jwk = header.jwk
    } catch {
      throw refuse()
    }
    if (!isEd25519PublicJwk(jwk)) {
      throw refuse()
    }
    const clientId = ed25519Thumbprint(jwk.x)

    try {
      const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, format: 'jwk' })
      const { payload } = await jwtVerify(assertion, key, {
        algorithms: ['EdDSA'],
        issuer: clientId,
        subject: clientId,
        audience: this.audiences,
        clockTolerance: ASSERTION_CLOCK_TOLERANCE_SEC,
        maxTokenAge: ASSERTION_MAX_LIFETIME_SEC,
        requiredClaims: ['exp', 'iat', 'jti'],
        currentDate: new Date(this.now()),
      })
      const { exp, iat, jti } = payload
      if (
        !Number.isSafeInteger(exp) ||
        !Number.isSafeInteger(iat) ||
        typeof jti !== 'string' ||
        jti === '' ||
        jti.length > MAX_JTI_LENGTH ||
        (exp as number) <= (iat as number) ||
        (exp as number) - (iat as number) > ASSERTION_MAX_LIFETIME_SEC
      ) {
        throw refuse()
      }
      return { clientId, jti, exp: exp as number }
    } catch {
      throw refuse()
    }
  }

  /**
   * Refuses a replayed assertion by remembering its `jti` until shortly after
   * it expires (never longer than an assertion can live).
   *
   * Fails OPEN only when the state store cannot be reached: an assertion
   * lives at most five minutes, and refusing every token would be worse. A
   * store that answers but refuses the write (out of memory under
   * `noeviction`) fails CLOSED with 503, so it cannot be used to switch the
   * replay check off.
   * @param clientId - The client.
   * @param jti - The assertion id.
   * @param exp - The assertion's expiry, integer epoch seconds.
   * @returns The jti key when one was written, so a 503 can release it.
   */
  private async rememberJti(
    clientId: string,
    jti: string,
    exp: number,
  ): Promise<string | undefined> {
    const ttl = Math.min(
      MAX_JTI_TTL_SEC,
      Math.max(1, exp - seconds(this.now()) + ASSERTION_CLOCK_TOLERANCE_SEC),
    )
    const key = `auth:jti:${clientId}:${jti}`
    let stored: string | null
    try {
      stored = await this.redis.set(key, '1', 'EX', ttl, 'NX')
    } catch (error) {
      if (isRedisReplyError(error)) {
        this.logger.warn(`Assertion replay check refused a write (${describeRedisError(error)})`)
        throw unavailable('The service cannot record the assertion; retry later')
      }
      if (!this.replayStoreDown) {
        this.replayStoreDown = true
        this.logger.warn(
          `Assertion replay check skipped: state store unavailable (${describeRedisError(error)})`,
        )
      }
      return undefined
    }
    this.replayStoreDown = false
    if (stored !== 'OK') {
      throw new OAuthError(400, 'invalid_grant', 'The client assertion was already used')
    }
    return key
  }

  /**
   * When the client registered, for the token's `created_at`.
   *
   * Reads the replica, then the primary when the replica has no row (a
   * registration a moment old may not have replicated yet) or cannot be
   * reached, then the queue of registrations taken during an outage.
   *
   * Outside controlled rollout, an unreachable primary can fail open, counting the
   * key as brand new, and then only once the revoked set is known (so a
   * worker that booted into a double outage cannot admit revoked clients) and
   * within the per-worker fail-open rate. A saturated database fails closed.
   * @param clientId - The client.
   * @returns When it registered, and whether that is known.
   */
  private async registrationCreatedAt(clientId: string): Promise<CreatedAt> {
    let row: Registration | undefined
    let replicaDown = false
    try {
      row = await this.repository.findByClientId(clientId)
    } catch (error) {
      this.failClosedUnlessUnavailable(error)
      replicaDown = true
    }

    // A drain commits to the primary before removing the queue entry.
    const status = !row && this.rollout.enforced ? await this.pendingStatus(clientId) : undefined
    if (row === undefined) {
      try {
        row = await this.repository.findByClientId(clientId, { primary: true })
        this.state.noteDatabase()
      } catch (error) {
        this.failClosedUnlessUnavailable(error)
        this.state.noteDatabase(error)
        return this.failOpen(clientId, status?.pending)
      }
    }

    if (row !== undefined) {
      if (row.revokedAt !== null) {
        throw notAllowed()
      }
      return { seconds: seconds(row.createdAt.getTime()), known: true }
    }

    if (status?.queueDown) throw rolloutUnavailable()
    const queued = status ? status.pending : await this.state.findQueuedRegistration(clientId)
    if (queued !== undefined) {
      return { seconds: seconds(queued.createdAt), known: true }
    }
    if (replicaDown) {
      this.logger.debug('Registration found on neither the primary nor the queue (replica down)')
    }
    throw new OAuthError(
      401,
      'invalid_client',
      'The client is not registered; register it again',
      {},
      'not_registered',
    )
  }

  /**
   * During rollout only a confirmed queued key can recover here. Otherwise an unknown key counts as new.
   * @param clientId - The client.
   * @returns Now, as an unknown registration.
   */
  private async failOpen(clientId: string, pending?: PendingRegistration): Promise<CreatedAt> {
    if (!this.state.revokedSetLoaded()) {
      throw unavailable('The service is starting; retry shortly')
    }
    const queued = this.rollout.enforced
      ? pending
      : await this.state.findQueuedRegistration(clientId)
    if (queued !== undefined) {
      return { seconds: seconds(queued.createdAt), known: true }
    }
    if (this.rollout.enforced) throw rolloutUnavailable()
    try {
      await this.failOpenLimiter.consume('all')
    } catch {
      throw unavailable('The service is degraded; retry later')
    }
    this.metrics.failOpenToken()
    return { seconds: seconds(this.now()), known: false }
  }
}
