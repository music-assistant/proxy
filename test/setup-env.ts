import { SECRETS } from '../src/credentials/credential-catalog.js'

/**
 * Shared env bootstrap for integration specs.
 * Sets the variables required by ConfigModule validation BEFORE the Nest
 * module is compiled. Redis is overridden with ioredis-mock in the specs, so
 * REDIS_URL only needs to satisfy the schema (redis:// prefix).
 */
export function setupTestEnv(): void {
  process.env.NODE_ENV = 'test'
  process.env.REDIS_URL = 'redis://localhost:6379'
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
}

// Registered as a Jest `setupFiles` entry so the env is in place BEFORE any spec
// (and therefore AppModule / ConfigModule validation) is imported.
setupTestEnv()
