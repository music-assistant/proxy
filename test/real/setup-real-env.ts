/**
 * Points the real-service suite at real Postgres and Valkey instances.
 *
 * Runs before test/setup-env.ts, which only fills these in when they are unset.
 * The defaults are the loopback ports `docker compose up -d postgres state`
 * publishes; CI sets REAL_DATABASE_URL and REAL_STATE_REDIS_URL to its service
 * containers, also on 127.0.0.1. Loopback is all block-network.ts allows, so a
 * spec cannot reach anything else even by mistake.
 *
 * The suite is destructive: it deletes every registration and drops and
 * recreates the schema. It therefore never runs against the development
 * database (`proxy`) or the development state store's default keyspace, only
 * against a database named `*_test` (created by test/real/ensure-test-db.mjs)
 * and Valkey logical database 15.
 */
import { assertTestDatabaseUrl } from './test-database.js'

export const REAL_DATABASE_URL = assertTestDatabaseUrl(
  process.env.REAL_DATABASE_URL ?? 'postgres://proxy:proxy-dev-password@127.0.0.1:5432/proxy_test',
)
export const REAL_STATE_REDIS_URL = process.env.REAL_STATE_REDIS_URL ?? 'redis://127.0.0.1:6380/15'

process.env.DATABASE_URL = REAL_DATABASE_URL
process.env.STATE_REDIS_URL = REAL_STATE_REDIS_URL
