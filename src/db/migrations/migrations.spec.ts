import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MIGRATIONS } from './index.js'

const MIGRATIONS_DIR = fileURLToPath(new URL('.', import.meta.url))

/**
 * Lists the migration files in this folder by migration name.
 * @returns File names without extension, excluding the index and specs.
 */
function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((file): boolean => /\.(ts|js)$/.test(file))
    .filter((file): boolean => !file.startsWith('index.') && !/\.(real-)?spec\.(ts|js)$/.test(file))
    .map((file): string => file.replace(/\.(ts|js)$/, ''))
    .sort()
}

describe('MIGRATIONS', (): void => {
  it('registers every migration file in the folder', (): void => {
    expect(Object.keys(MIGRATIONS).sort()).toEqual(migrationFiles())
  })

  it('lists migrations in file-name order, which is the order Kysely runs them', (): void => {
    const keys = Object.keys(MIGRATIONS)
    expect(keys).toEqual([...keys].sort())
  })

  it('gives every migration both an up and a down', (): void => {
    for (const [name, migration] of Object.entries(MIGRATIONS)) {
      expect({ name, up: typeof migration.up }).toEqual({ name, up: 'function' })
      expect({ name, down: typeof migration.down }).toEqual({ name, down: 'function' })
    }
  })

  it('names every migration with a four-digit sequence prefix', (): void => {
    for (const name of Object.keys(MIGRATIONS)) {
      expect(name).toMatch(/^\d{4}-[a-z0-9-]+$/)
    }
  })
})
