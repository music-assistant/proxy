import type { Kysely } from 'kysely'
import type { Database } from './database.types.js'
import { DbModule, replicaConnectionString } from './db.module.js'

/**
 * A config double backed by a plain object.
 * @param values - The settings.
 * @returns An object with ConfigService's `get` and `getOrThrow`.
 */
function config(values: Record<string, string | undefined>): {
  get: <T>(key: string) => T | undefined
  getOrThrow: <T>(key: string) => T
} {
  return {
    get: <T>(key: string): T | undefined => values[key] as T | undefined,
    getOrThrow: <T>(key: string): T => {
      const value = values[key]
      if (value === undefined) {
        throw new Error(`missing ${key}`)
      }
      return value as T
    },
  }
}

/**
 * A Kysely double that records `destroy()` and optionally fails it.
 * @param fails - Whether destroy rejects.
 * @returns The double and a flag read after the call.
 */
function pool(fails: boolean): { db: Kysely<Database>; destroyed: () => boolean } {
  let destroyed = false
  const db = {
    destroy: async (): Promise<void> => {
      destroyed = true
      if (fails) {
        throw Object.assign(new Error('connect ECONNREFUSED db.internal'), { code: 'ECONNREFUSED' })
      }
    },
  } as unknown as Kysely<Database>
  return { db, destroyed: (): boolean => destroyed }
}

describe('replicaConnectionString', (): void => {
  const primary = 'postgres://app@primary/proxy'

  it('uses DATABASE_REPLICA_URL when set', (): void => {
    expect(
      replicaConnectionString(
        config({ DATABASE_URL: primary, DATABASE_REPLICA_URL: 'postgres://app@replica/proxy' }),
      ),
    ).toBe('postgres://app@replica/proxy')
  })

  it.each([undefined, ''])('falls back to DATABASE_URL when the replica is %p', (replica): void => {
    expect(
      replicaConnectionString(config({ DATABASE_URL: primary, DATABASE_REPLICA_URL: replica })),
    ).toBe(primary)
  })
})

describe('DbModule shutdown', (): void => {
  it('destroys both pools', async (): Promise<void> => {
    const primary = pool(false)
    const replica = pool(false)

    await new DbModule(primary.db, replica.db).onApplicationShutdown()

    expect([primary.destroyed(), replica.destroyed()]).toEqual([true, true])
  })

  it('still destroys the replica, and does not throw, when the primary fails to close', async (): Promise<void> => {
    const primary = pool(true)
    const replica = pool(false)

    await expect(
      new DbModule(primary.db, replica.db).onApplicationShutdown(),
    ).resolves.toBeUndefined()
    expect(replica.destroyed()).toBe(true)
  })
})
