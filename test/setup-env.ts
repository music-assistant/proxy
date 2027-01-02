import { SECRETS } from '../src/credentials/credential-catalog.js'

/**
 * Issuer of proxy tokens in the test suite.
 */
export const TEST_AUTH_ISSUER = 'http://127.0.0.1:3002'

/**
 * A static Ed25519 private JWK used ONLY by the test suite to sign proxy tokens.
 *
 * It is checked in on purpose so specs can mint real tokens (there is no
 * environment switch that disables auth). It must never be configured anywhere
 * else; a deployment generates its own key.
 */
export const TEST_AUTH_SIGNING_JWK = {
  kty: 'OKP',
  crv: 'Ed25519',
  x: 'RX-KCb82G0Pf9x7OUEkohMWh0k7Bo8HR0VOddhUS0cY',
  d: '19Y4C6AfSRipVkZaiRE-WwETu09dTRm1am-QtljdRHQ',
  kid: 'test-u93zJi2l',
} as const

/**
 * HMAC salt for hashed client addresses in the test suite.
 */
export const TEST_IP_HASH_SALT = 'test-ip-hash-salt-value-of-32-plus-chars'

/**
 * Shared env bootstrap for integration specs.
 * Sets the variables required by ConfigModule validation BEFORE the Nest
 * module is compiled. Redis is overridden with ioredis-mock in the specs, so
 * REDIS_URL only needs to satisfy the schema (redis:// prefix).
 */
export function setupTestEnv(): void {
  process.env.NODE_ENV = 'test'
  process.env.REDIS_URL = 'redis://localhost:6379'
  // The state store and Postgres are overridden with fakes (ioredis-mock, the
  // in-memory registrations repository) in the default suite, so these only
  // need to satisfy the schema. They are loopback so that a forgotten override
  // fails against block-network's loopback rule loudly rather than reaching out.
  // The real-service suite (test/jest-real.json) points them at real services.
  process.env.STATE_REDIS_URL ??= 'redis://127.0.0.1:6380'
  process.env.DATABASE_URL ??= 'postgres://proxy_app@127.0.0.1:5432/proxy'
  process.env.AUTH_ISSUER = TEST_AUTH_ISSUER
  delete process.env.REGISTER_ROLLOUT_ENFORCE
  process.env.AUTH_SIGNING_JWK = JSON.stringify(TEST_AUTH_SIGNING_JWK)
  process.env.IP_HASH_SALT = TEST_IP_HASH_SALT
  process.env.PROXY_USER_AGENT = 'MAP-Test/1.0'
  process.env.LOG_LEVEL = 'silent'

  // Derived from the catalog rather than typed out, so adding a secret cannot
  // leave the test env behind. Values are obviously fake and comfortably longer
  // than the redactor's four-character floor: a shorter value is ignored by the
  // redactor, which would make the specs that assert redaction pass without
  // proving anything.
  for (const definition of Object.values(SECRETS)) {
    process.env[definition.envVar] = `test-${definition.name}-value`
  }

  // Pinned values, and one deliberate deletion, for proxy.integration.spec.ts.
  //
  // They live here rather than in the spec because ConfigModule.forRoot()
  // validates and snapshots the environment eagerly, while the @Module decorator
  // is evaluated - that is, when app.module.js is imported. ES module imports are
  // hoisted, so anything a spec assigns at its own top level happens after the
  // snapshot is already taken and has no effect. setupFiles runs before any of it.
  process.env.FANARTTV_API_KEY = 'testfanartkey'
  process.env.THEAUDIODB_API_KEY = 'theaudiodbsecretvalue'
  process.env.LASTFM_API_KEY = 'lastfmsecretvalue'

  // Left unconfigured on purpose: a credentialed provider whose secret is missing
  // must be refused exactly like an unknown one.
  delete process.env.QOBUZ_APP_ID

  // The aggregate specs answer the mirror at its default host (test/fake-mirror.ts).
  delete process.env.MUSICBRAINZ_BASE_URL

  // `mise exec` loads the developer's .env into the process environment, and
  // ConfigModule reads process.env even with the file ignored, so a local
  // TTL_FLOOR_<KEY> would quietly change every default policy row under test,
  // and a local UPSTREAM_EGRESS_ID the pace key the specs reset.
  // Allow explicit test configuration to override the deployment environment.
  delete process.env.SPOTIFY_BATCH_KINDS
  delete process.env.SPOTIFY_MULTI_GET
  delete process.env.SPOTIFY_BATCH_WINDOW_MS
  delete process.env.SPOTIFY_BATCH_MAX_IDS
  delete process.env.SPOTIFY_BATCH_CONCURRENCY
  delete process.env.ASYNC_CACHE_KINDS
  delete process.env.ASYNC_CACHE_MAX_JOBS
  delete process.env.ASYNC_CACHE_MAX_BYTES
  delete process.env.ASYNC_CACHE_PIPELINES
  delete process.env.UPSTREAM_EGRESS_ID
  // A past date closes the rollout window, so every key ramps whatever the
  // built-in window or a local BUDGET_RAMP_EXEMPT_UNTIL says.
  process.env.BUDGET_RAMP_EXEMPT_UNTIL = '1970-01-01'
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('TTL_FLOOR_')) {
      delete process.env[name]
    }
  }
}

// Registered as a Jest `setupFiles` entry so the env is in place BEFORE any spec
// (and therefore AppModule / ConfigModule validation) is imported.
setupTestEnv()
