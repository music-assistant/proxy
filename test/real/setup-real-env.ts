/**
 * Points the real-service suite at real Postgres and Valkey instances.
 *
 * Runs before test/setup-env.ts, which only fills these in when they are unset.
 * The defaults are the loopback ports `docker compose up -d postgres state`
 * publishes; CI sets REAL_DATABASE_URL and REAL_STATE_REDIS_URL to its service
 * containers, also on 127.0.0.1. Loopback is all block-network.ts allows, so a
 * spec cannot reach anything else even by mistake.
 */
export const REAL_DATABASE_URL =
  process.env.REAL_DATABASE_URL ?? 'postgres://proxy:proxy-dev-password@127.0.0.1:5432/proxy'
export const REAL_STATE_REDIS_URL = process.env.REAL_STATE_REDIS_URL ?? 'redis://127.0.0.1:6380'

process.env.DATABASE_URL = REAL_DATABASE_URL
process.env.STATE_REDIS_URL = REAL_STATE_REDIS_URL
