import { Redis } from 'ioredis'
import { policyCommand } from './auth/rollout-store.js'

async function main(): Promise<void> {
  const url = process.env.STATE_REDIS_URL
  if (!url) throw new Error('STATE_REDIS_URL is required')
  const redis = new Redis(url, {
    lazyConnect: true,
    retryStrategy: (): null => null,
    commandTimeout: 3000,
  })
  redis.on('error', () => {})
  try {
    await redis.connect()
    process.stdout.write(JSON.stringify(await policyCommand(redis, process.argv.slice(2))) + '\n')
  } finally {
    redis.disconnect()
  }
}
main().catch((error: unknown) => {
  process.stderr.write(
    error instanceof Error && error.message.startsWith('Use init')
      ? error.message
      : 'Rollout command failed. Check state connectivity, policy bounds and revision with read.\n',
  )
  process.exitCode = 1
})
