import type { MigrationResult } from 'kysely/migration'
import { describeMigrationError, describeMigrationResult } from './migrator.js'

/**
 * Builds an Error carrying a `code`, as `pg` does.
 * @param message - The error message.
 * @param code - The code property.
 * @returns The error.
 */
function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

describe('describeMigrationError', (): void => {
  it.each([
    ['42601', 'syntax error at or near "tabel"'],
    ['42P07', 'relation "registrations" already exists'],
    ['23505', 'could not create unique index "registrations_pkey"'],
    ['22P02', 'invalid input syntax for type json'],
  ])('keeps the message of statement error %s', (code, message): void => {
    expect(describeMigrationError(coded(message, code))).toBe(`Error (${code}): ${message}`)
  })

  it.each([
    ['28000', 'no pg_hba.conf entry for host "10.1.2.3", user "migrator", database "proxy"'],
    ['28P01', 'password authentication failed for user "migrator"'],
    ['3D000', 'database "proxy_prod" does not exist'],
    ['08006', 'connection to server at "db.internal" failed'],
    ['ECONNREFUSED', 'connect ECONNREFUSED 10.1.2.3:5432'],
  ])('drops the message of non-statement error %s', (code, message): void => {
    const line = describeMigrationError(coded(message, code))

    expect(line).toBe(`Error (${code})`)
    expect(line).not.toMatch(/10\.1\.2\.3|migrator|proxy_prod|db\.internal/)
  })

  it('names an uncoded error without its message', (): void => {
    expect(describeMigrationError(new TypeError('host db.internal said no'))).toBe('TypeError')
  })

  it('describes a non-object value generically', (): void => {
    expect(describeMigrationError('boom')).toBe('unknown error')
  })
})

describe('describeMigrationResult', (): void => {
  it.each([
    ['Success', 'applied'],
    ['Error', 'FAILED'],
    ['NotExecuted', 'not run (an earlier migration failed)'],
  ] as const)('renders %s', (status, outcome): void => {
    const result: MigrationResult = { migrationName: '0001-x', direction: 'Up', status }

    expect(describeMigrationResult(result)).toBe(`migration 0001-x (up): ${outcome}`)
  })
})
