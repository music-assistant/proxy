import { Injectable } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import DataLoader from 'dataloader'
import { MetricsService } from '../metrics/metrics.service.js'
import type { CachedEntry } from '../proxy/proxy.models.js'
import {
  type CacheWrite,
  RedisCacheService,
  WRITE_OVERHEAD,
  type WriteOutcome,
} from './redis-cache.service.js'

const PIPELINE_BYTES = 2 * 1024 * 1024
const DRAIN_MS = 5_000

interface WriteJob extends CacheWrite {
  bytes: number
}

// DataLoader retains its last batch of keys until the next dispatch. Pass
// tickets so even an idle loader releases all buffers as soon as jobs settle.
interface Ticket {
  job?: WriteJob
}

/** Worker-local, bounded handoff from single-flight leaders to the cache. */
@Injectable()
export class CacheWriter {
  private readonly pending = new Map<string, WriteJob>()
  private readonly tasks = new Set<Promise<void>>()
  private readonly slots: Array<() => void> = []
  private readonly maxJobs: number
  private readonly maxBytes: number
  private readonly maxPipelines: number
  private bytes = 0
  private active = 0
  private sealed = false
  private stopped = false

  private readonly loader = new DataLoader<Ticket, WriteOutcome>(
    (tickets) => this.dispatch(tickets.map((ticket) => ticket.job!)),
    { cache: false, maxBatchSize: 32 },
  )

  constructor(
    private readonly cache: RedisCacheService,
    private readonly metrics: MetricsService,
    config: ConfigService,
  ) {
    this.maxJobs = Number(config.get('ASYNC_CACHE_MAX_JOBS') || 256)
    this.maxBytes = Number(config.get('ASYNC_CACHE_MAX_BYTES') || 16 * 1024 * 1024)
    this.maxPipelines = Number(config.get('ASYNC_CACHE_PIPELINES') || 2)
  }

  /** A pending entry can be reused only as an unconfirmed MISS. */
  peekFresh(key: string): CachedEntry | undefined {
    const entry = this.pending.get(key)?.entry
    return entry && entry.freshUntil > Date.now() / 1000 ? entry : undefined
  }

  /** Reserve before scheduling. A refusal leaves stale cleanup with the caller. */
  tryAdmit(
    key: string,
    entry: CachedEntry,
    staleWindowSec: number,
    previous?: CachedEntry,
  ): boolean {
    const expiresAt = entry.freshUntil + staleWindowSec
    if (this.sealed || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() / 1000) {
      this.metrics.writerEvent('skipped')
      return false
    }
    const prior = previous && {
      storedAt: previous.storedAt,
      freshUntil: previous.freshUntil,
      generation: previous.generation,
      version: previous.version,
    }
    const bytes =
      WRITE_OVERHEAD +
      entry.body.length +
      Buffer.byteLength(key) +
      Buffer.byteLength(entry.canon) +
      Buffer.byteLength(entry.upstreamUrl) +
      Buffer.byteLength(JSON.stringify(entry.headers)) +
      Buffer.byteLength(JSON.stringify(prior ?? null))
    if (
      bytes > PIPELINE_BYTES ||
      this.tasks.size >= this.maxJobs ||
      this.bytes + bytes > this.maxBytes
    ) {
      this.metrics.writerEvent(bytes > PIPELINE_BYTES ? 'skipped' : 'saturated')
      return false
    }
    // Avoid retaining a slice of the provider envelope or an unrelated pool.
    const body = Buffer.allocUnsafeSlow(entry.body.length)
    entry.body.copy(body)
    const job: WriteJob = {
      key,
      entry: { ...entry, headers: { ...entry.headers }, body },
      previous: prior,
      bytes,
      expiresAt,
    }
    this.bytes += bytes
    this.pending.set(key, job)
    const ticket: Ticket = { job }
    const task = this.finish(ticket, job).finally(() => {
      ticket.job = undefined
      if (this.pending.get(key) === job) this.pending.delete(key)
      this.bytes -= bytes
      this.tasks.delete(task)
      this.metrics.writerPending(this.tasks.size, this.bytes)
    })
    this.tasks.add(task)
    this.metrics.writerPending(this.tasks.size, this.bytes)
    return true
  }

  private async finish(ticket: Ticket, job: WriteJob): Promise<void> {
    try {
      const result = await this.loader.load(ticket).catch((): WriteOutcome => {
        this.metrics.storeError('cache', 'write')
        return 'failed'
      })
      if (result === 'stored') return
      if (this.pending.get(job.key) === job) this.pending.delete(job.key)
      if (result === 'conflict') this.metrics.writerEvent('conflict')
      else if (job.previous && !this.stopped)
        await this.cache.deleteIfUnchanged(job.key, job.previous)
    } catch {
      // Population is best effort, including cleanup after a lost ACK.
      this.metrics.storeError('cache', 'write')
    }
  }

  private async dispatch(jobs: WriteJob[]): Promise<WriteOutcome[]> {
    if (this.active >= this.maxPipelines) {
      await new Promise<void>((resolve) => this.slots.push(resolve))
    } else {
      this.active++
    }
    try {
      const outcomes: WriteOutcome[] = []
      for (let start = 0; start < jobs.length;) {
        let end = start
        let size = 0
        while (end < jobs.length && size + jobs[end].bytes <= PIPELINE_BYTES) {
          size += jobs[end++].bytes
        }
        if (this.stopped) return jobs.map(() => 'failed')
        const began = performance.now()
        const group = jobs.slice(start, end)
        try {
          outcomes.push(...(await this.cache.setMany(group)))
        } catch {
          this.metrics.storeError('cache', 'write')
          for (const _job of group) outcomes.push('failed')
        } finally {
          // The next byte-limited pipeline may stall. Retire these entries
          // immediately while keeping reservations until DataLoader settles.
          for (const job of group)
            if (this.pending.get(job.key) === job) this.pending.delete(job.key)
          this.metrics.writerPipeline(group.length, (performance.now() - began) / 1000)
        }
        start = end
      }
      return outcomes
    } finally {
      const next = this.slots.shift()
      if (next) next()
      else this.active--
    }
  }

  /** Runs after HTTP drain and before the Redis sockets close. */
  async sealAndDrain(deadlineMs = DRAIN_MS): Promise<void> {
    this.sealed = true
    if (!this.tasks.size) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.allSettled(this.tasks),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.stopped = true
            this.metrics.writerEvent('drain_timeout')
            resolve()
          }, deadlineMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
}
