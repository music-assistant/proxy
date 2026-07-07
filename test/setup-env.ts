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
  process.env.FANARTTV_API_KEY = 'testfanartkey'
  process.env.LOG_LEVEL = 'silent'
}

// Registered as a Jest `setupFiles` entry so the env is in place BEFORE any spec
// (and therefore AppModule / ConfigModule validation) is imported.
setupTestEnv()
