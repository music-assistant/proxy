import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { REAL_DATABASE_URL } from './setup-real-env.js'

const run = promisify(execFile)
const MIGRATE_JS = fileURLToPath(new URL('../../dist/migrate.js', import.meta.url))

/** Result of one CLI run. */
interface CliRun {
  code: number
  output: string
}

/**
 * Runs `node dist/migrate.js` with only the given database settings.
 * @param env - MIGRATE_DATABASE_URL / DATABASE_URL to pass, nothing else.
 * @returns Exit code and combined output.
 */
async function migrate(env: Record<string, string>): Promise<CliRun> {
  try {
    const { stdout, stderr } = await run(process.execPath, [MIGRATE_JS], {
      env: { PATH: process.env.PATH ?? '', NO_COLOR: '1', ...env },
      timeout: 60_000,
    })
    return { code: 0, output: stdout + stderr }
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failed.code ?? -1, output: (failed.stdout ?? '') + (failed.stderr ?? '') }
  }
}

describe('dist/migrate.js', (): void => {
  beforeAll((): void => {
    if (!existsSync(MIGRATE_JS)) {
      throw new Error('dist/migrate.js is missing: run `pnpm build` (mise run test:real does)')
    }
  })

  it('exits 0 and reports nothing to apply on a migrated database', async (): Promise<void> => {
    const result = await migrate({ MIGRATE_DATABASE_URL: REAL_DATABASE_URL })

    expect(result.code).toBe(0)
    expect(result.output).toContain('nothing to apply')
  })

  it('falls back to DATABASE_URL when MIGRATE_DATABASE_URL is unset', async (): Promise<void> => {
    const result = await migrate({ DATABASE_URL: REAL_DATABASE_URL })

    expect(result.code).toBe(0)
  })

  it('exits 1 when no database is configured', async (): Promise<void> => {
    const result = await migrate({})

    expect(result.code).toBe(1)
    expect(result.output).toContain('set MIGRATE_DATABASE_URL')
  })

  it('exits 1 on an unreachable database without printing the connection string', async (): Promise<void> => {
    const url = 'postgres://migrator:cli-spec-password@127.0.0.1:1/proxy'
    const result = await migrate({ MIGRATE_DATABASE_URL: url })

    expect(result.code).toBe(1)
    expect(result.output).toContain('ECONNREFUSED')
    expect(result.output).not.toMatch(/cli-spec-password|migrator/)
  })
})
