import { readFileSync } from 'node:fs'
import type { FetchFn } from '../src/proxy/upstream-client.js'

/** The host the musicbrainz provider fetches from by default. */
export const MIRROR_HOST = 'musicbrainz-mirror.music-assistant.io'

/** One shared fixture of note 14: the request MA sends and the answer it expects. */
export interface AggregateFixture {
  request: { path: string; query: string }
  answer: {
    complete: boolean
    retry_after: number | null
    musicbrainz: {
      id: string | null
      via: string | null
      responses: Record<string, { status: number; body: unknown }>
    }
    services: Record<string, unknown>
  }
}

/**
 * Reads a shared fixture from test/fixtures/aggregate.
 * @param name - The file name without `.json`.
 * @returns The parsed fixture.
 */
export function loadFixture<T = AggregateFixture>(name: string): T {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/aggregate/${name}.json`, import.meta.url), 'utf8'),
  ) as T
}

/** How the fake mirror answers one request. */
export interface MirrorReply {
  status: number
  body?: unknown
  headers?: Record<string, string>
  /** Answer only after this long. */
  delayMs?: number
  /** The fetch rejects, as on a connection failure. */
  fails?: boolean
}

/** One request the fake mirror saw. */
export interface SeenRequest {
  /** Music Assistant's request key, as read back from the wire. */
  key: string
  url: URL
  headers: Record<string, string>
}

/**
 * A request key with spaces written as `+`. On the wire a space and an
 * inline `+` are both `+` (the mirror reads both as a separator), so keys are
 * compared in this one spelling.
 * @param key - A request key.
 * @returns The key with `+` for every space.
 */
export function comparableKey(key: string): string {
  return key.replace(/ /g, '+')
}

/**
 * Reads the request key back from a URL the proxy fetched: the path under
 * `/ws/2/`, the decoded query pairs without `fmt`, sorted.
 * @param url - The fetched URL.
 * @returns The key, in comparable spelling.
 */
export function wireKey(url: URL): string {
  const pairs = [...url.searchParams].filter(([name]) => name !== 'fmt')
  pairs.sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : x > y ? 1 : 0) : a < b ? -1 : 1))
  const path = url.pathname.replace(/^\/ws\/2\//, '')
  return comparableKey(`${path}?${pairs.map(([name, value]) => `${name}=${value}`).join('&')}`)
}

/**
 * A MusicBrainz mirror that answers from a table of request keys and records
 * every request. A request outside the table answers 500 and is recorded as
 * unexpected, so a spec can assert the plan asked for nothing else.
 */
export class FakeMirror {
  readonly seen: SeenRequest[] = []
  readonly unexpected: string[] = []
  private replies = new Map<string, MirrorReply>()

  /**
   * Replaces the table.
   * @param replies - Request key -> reply.
   */
  answer(replies: Record<string, MirrorReply>): void {
    this.replies = new Map(
      Object.entries(replies).map(([key, reply]) => [comparableKey(key), reply]),
    )
  }

  /**
   * Adds or replaces replies.
   * @param replies - Request key -> reply.
   */
  also(replies: Record<string, MirrorReply>): void {
    for (const [key, reply] of Object.entries(replies)) {
      this.replies.set(comparableKey(key), reply)
    }
  }

  /** Forgets the requests seen. */
  clearSeen(): void {
    this.seen.length = 0
    this.unexpected.length = 0
  }

  /**
   * How many requests were made for a key.
   * @param key - The request key.
   * @returns The count.
   */
  calls(key: string): number {
    return this.seen.filter((request) => request.key === comparableKey(key)).length
  }

  readonly fetch: FetchFn = async (input, init): Promise<Response> => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    )
    if (url.hostname !== MIRROR_HOST) {
      this.unexpected.push(url.hostname)
      throw new Error(`unexpected upstream ${url.hostname}`)
    }
    const key = wireKey(url)
    this.seen.push({ key, url, headers: { ...(init?.headers as Record<string, string>) } })
    const reply = this.replies.get(key)
    if (reply === undefined) {
      this.unexpected.push(key)
      return new Response('{"error":"unexpected"}', { status: 500 })
    }
    if (reply.delayMs !== undefined) {
      await new Promise((resolve): void => void setTimeout(resolve, reply.delayMs))
    }
    if (reply.fails === true) {
      throw new TypeError('fetch failed')
    }
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json', ...reply.headers },
    })
  }
}
