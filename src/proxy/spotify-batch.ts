import { BadGatewayException, Injectable } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import DataLoader from 'dataloader'
import { MetricsService } from '../metrics/metrics.service.js'
import type { UpstreamResponse } from './proxy.models.js'

export const SPOTIFY_BATCH_LIMITS = { artists: 50, albums: 20, tracks: 50 } as const
export type SpotifyKind = keyof typeof SPOTIFY_BATCH_LIMITS
interface BatchItem {
  id: string
  admit?: () => Promise<void | (() => void)>
}
type Dispatch = (
  ids: readonly string[],
  waitSeconds: number,
  commit: () => void,
) => Promise<UpstreamResponse>

/** Only a refusal before dispatch can fall back to an ordinary single fetch. */
export class SpotifyBatchFull extends Error {}
export class SpotifyCoolingDown extends Error {}

const MAX_ENVELOPE_BYTES = 10 * 1024 * 1024
const MAX_ITEM_BYTES = 2 * 1024 * 1024
const HEADER = /^[ \r\n\t]*\{[ \r\n\t]*"(artists|tracks|albums)"[ \r\n\t]*:[ \r\n\t]*\[/
const END = /^[ \r\n\t]*\}[ \r\n\t]*$/
const BASE62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'

/** Spotify encodes an unsigned 128-bit identifier in 22 base-62 digits. */
export function isSpotifyId(value: string): boolean {
  if (value.length !== 22) return false
  let decoded = 0n
  for (const char of value) {
    const digit = BASE62.indexOf(char)
    if (digit < 0) return false
    decoded = decoded * 62n + BigInt(digit)
  }
  return decoded < 1n << 128n
}

/** Accept a relink only when Spotify explicitly names the requested track. */
export function validateSpotifyItem(kind: SpotifyKind, id: string, json: string): boolean {
  const item = JSON.parse(json) as { id?: unknown; linked_from?: { id?: unknown } } | null
  if (
    item !== null &&
    (typeof item.id !== 'string' ||
      !isSpotifyId(item.id) ||
      (item.id !== id && !(kind === 'tracks' && item.linked_from?.id === id)))
  ) {
    throw new BadGatewayException()
  }

  return item !== null
}

/** Find the next top-level separator. JSON.parse validates each delimited value. */
function separator(text: string, start: number): number {
  let depth = 0
  let quoted = false
  for (let i = start; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === '\\') i++
      else if (char === '"') quoted = false
    } else if (char === '"') quoted = true
    else if (char === '{' || char === '[') {
      if (++depth > 64) throw new BadGatewayException()
    } else if (depth === 0 && (char === ',' || char === ']')) return i
    else if (char === '}' || char === ']') depth--
  }
  throw new BadGatewayException()
}

/** Never let a malformed envelope, or one item in the wrong slot, seed the cache. */
function splitItems(
  kind: SpotifyKind,
  ids: readonly string[],
  raw: UpstreamResponse,
  maxCacheBytes: number,
): UpstreamResponse[] {
  // The transport has already sanitized failures. A batch-level 404 says
  // nothing about the existence of any one item and must never be cached.
  if (raw.status === 401 || raw.status === 403 || raw.status === 429 || raw.status >= 500) {
    return ids.map(() => raw)
  }
  if (raw.status !== 200 || raw.body.length > MAX_ENVELOPE_BYTES) throw new BadGatewayException()
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw.body)
  const header = HEADER.exec(text)
  if (!header || header[1] !== kind) throw new BadGatewayException()

  let start = header[0].length
  return ids.map((id, index): UpstreamResponse => {
    const end = separator(text, start)
    const last = index === ids.length - 1
    if (last ? text[end] !== ']' || !END.test(text.slice(end + 1)) : text[end] !== ',') {
      throw new BadGatewayException()
    }
    // Preserve the original object bytes, including number spellings and
    // escapes, without retaining the larger envelope in the cache writer.
    const json = text.slice(start, end)
    start = end + 1
    if (Buffer.byteLength(json) > MAX_ITEM_BYTES) throw new BadGatewayException()
    const present = validateSpotifyItem(kind, id, json)
    const body = Buffer.from(json.trim())
    return {
      // Internal missing marker. Only a direct lookup can establish a negative.
      status: present ? 200 : 204,
      body,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      tooLarge: body.length > maxCacheBytes,
    }
  })
}

/** Per-worker, per-variant micro-batches of already admitted single-flight leaders. */
@Injectable()
export class SpotifyBatch {
  private readonly groups = new Map<
    string,
    { loader: DataLoader<BatchItem, UpstreamResponse>; size: number }
  >()
  private readonly timers = new Set<() => void>()
  private readonly pending = new Set<Promise<UpstreamResponse>>()
  private readonly waiting: Array<() => void> = []
  private active = 0
  private sealed = false
  private expired = false
  private readonly windowMs: number
  private readonly maxIds: number
  private readonly concurrency: number
  private readonly maxCacheBytes: number

  constructor(
    config: ConfigService,
    private readonly metrics: MetricsService,
  ) {
    this.maxCacheBytes = Number(config.get('MAX_CACHEABLE_BYTES') ?? MAX_ENVELOPE_BYTES)
    this.windowMs = Number(config.get('SPOTIFY_BATCH_WINDOW_MS') || 5)
    this.maxIds = Number(config.get('SPOTIFY_BATCH_MAX_IDS') || 512)
    this.concurrency = Number(config.get('SPOTIFY_BATCH_CONCURRENCY') || 4)
  }

  private admitted = 0

  assertActive(): void {
    if (this.expired) throw new BadGatewayException()
  }

  /** Reserve a whole collection before starting any item or billing its caller. */
  reserve(count: number): boolean {
    if (this.sealed || this.admitted + count > this.maxIds) return false
    this.admitted += count
    return true
  }

  release(count = 1): void {
    this.admitted -= count
  }

  /** Bound scheduled, queued and active IDs together. Each group owns at most one open window. */
  async load(
    group: string,
    kind: SpotifyKind,
    id: string,
    dispatch: Dispatch,
    reserved = false,
    admit?: BatchItem['admit'],
  ): Promise<UpstreamResponse> {
    if (this.sealed || !isSpotifyId(id)) throw new BadGatewayException()
    if (Buffer.byteLength(group) > 4096 || (!reserved && !this.reserve(1)))
      throw new SpotifyBatchFull()
    const key = kind + ':' + group
    let slot = this.groups.get(key)
    if (!slot) {
      const opened = performance.now()
      const loader = new DataLoader<BatchItem, UpstreamResponse>(
        (ids) => this.run(kind, ids, opened, dispatch),
        {
          cache: false,
          maxBatchSize: SPOTIFY_BATCH_LIMITS[kind],
          batchScheduleFn: (send): void => {
            const flush = (): void => {
              clearTimeout(timer)
              this.timers.delete(flush)
              if (this.groups.get(key) === slot) this.groups.delete(key)
              send()
            }
            const timer = setTimeout(flush, this.windowMs)
            this.timers.add(flush)
          },
        },
      )
      slot = { loader, size: 0 }
      this.groups.set(key, slot)
    }
    // Each dispatch borrows the first leader’s token holds. Retire the group
    // when full so a later batch cannot outlive its owner.
    if (++slot.size === SPOTIFY_BATCH_LIMITS[kind]) this.groups.delete(key)
    const pending = slot.loader.load({ id, admit })
    this.pending.add(pending)
    try {
      return await pending
    } finally {
      this.pending.delete(pending)
      if (!reserved) this.release()
    }
  }

  /** Bound waits for a transport slot even when every active batch stalls. */
  private acquire(): Promise<void> {
    if (this.active < this.concurrency) {
      this.active++
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const resume = (): void => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        const index = this.waiting.indexOf(resume)
        if (index !== -1) this.waiting.splice(index, 1)
        reject(new BadGatewayException())
      }, 2000)
      this.waiting.push(resume)
    })
  }

  /** A released slot goes directly to the oldest waiting batch. */
  private async run(
    kind: SpotifyKind,
    entries: readonly BatchItem[],
    opened: number,
    dispatch: Dispatch,
  ): Promise<(UpstreamResponse | Error)[]> {
    try {
      await this.acquire()
      // Shutdown wakes all waiters without transferring transport slots.
      if (this.expired) throw new BadGatewayException()
    } catch (error) {
      this.metrics.spotifyBatchFailures(kind, entries.length)
      throw error
    }
    const ids: string[] = []
    try {
      // The slot is ours. A refused leader must not prevent independent
      // callers in the same batch from dispatching, or pay for their IDs.
      const admissions = await Promise.allSettled(entries.map(async (entry) => entry.admit?.()))
      const positions = admissions.map((result, i) => {
        if (result.status === 'fulfilled') return ids.push(entries[i].id) - 1
        return result.reason instanceof Error ? result.reason : new BadGatewayException()
      })
      if (!ids.length) return positions as Error[]
      let items: UpstreamResponse[]
      try {
        this.assertActive()
        const raw = await dispatch(ids, (performance.now() - opened) / 1000, () => {
          for (const admission of admissions)
            if (admission.status === 'fulfilled') admission.value?.()
        })
        try {
          items = splitItems(kind, ids, raw, this.maxCacheBytes)
        } catch {
          // A SyntaxError can contain raw provider text.
          throw new BadGatewayException()
        }
        const failures = items.filter((item) => item.status !== 200).length
        if (failures) this.metrics.spotifyBatchFailures(kind, failures)
        return positions.map((pos) => (typeof pos === 'number' ? items[pos] : pos))
      } catch (error) {
        if (!(error instanceof SpotifyCoolingDown))
          this.metrics.spotifyBatchFailures(kind, ids.length)
        const failure = error instanceof Error ? error : new BadGatewayException()
        return positions.map((pos) => (typeof pos === 'number' ? failure : pos))
      }
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.active--
    }
  }

  /** Flush scheduled work before sealing the cache writer; do not start queued HTTP calls past drain. */
  async sealAndDrain(): Promise<void> {
    this.sealed = true
    for (const flush of this.timers) flush()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.allSettled(this.pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1000)
        }),
      ])
    } finally {
      clearTimeout(timer)
      this.expired = true
      for (const resume of this.waiting.splice(0)) resume()
    }
  }
}
