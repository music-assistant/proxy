import { BadGatewayException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { MetricsService } from '../metrics/metrics.service.js'
import type { UpstreamResponse } from './proxy.models.js'
import { SpotifyBatch, SpotifyBatchFull, type SpotifyKind } from './spotify-batch.js'

const a = '1'.repeat(22)
const b = '2'.repeat(22)
const make = (config: Record<string, string> = {}): SpotifyBatch =>
  new SpotifyBatch(
    new ConfigService({ SPOTIFY_BATCH_WINDOW_MS: '1', ...config }),
    new MetricsService(),
  )
function response(body: string, status = 200): UpstreamResponse {
  return {
    status,
    headers: { etag: 'bulk-only', 'content-length': String(body.length) },
    body: Buffer.from(body),
    tooLarge: false,
  }
}
const catalog = async (ids: readonly string[]): Promise<UpstreamResponse> =>
  response(JSON.stringify({ artists: ids.map((id) => ({ id })) }))

describe('SpotifyBatch', (): void => {
  it('keeps item bytes and position while dropping envelope headers', async (): Promise<void> => {
    const batch = make()
    const first = String.raw`{"id":"${a}", "name":"😀 ],\\\", [", "n":1.000, "nested":[[],{}]}`
    const second = `{"id":"${a}","linked_from":{"id":"${b}"}}`
    const calls: string[][] = []
    const dispatch = async (ids: readonly string[]): Promise<UpstreamResponse> => {
      calls.push([...ids])
      return response(` { "tracks" : [ ${first} , ${second}, null ] }\n`)
    }
    const results = await Promise.all(
      [a, b, a].map((id) => batch.load('GB', 'tracks', id, dispatch)),
    )
    expect(calls).toEqual([[a, b, a]])
    expect(results.map((item) => item.body.toString())).toEqual([first, second, 'null'])
    expect(results.map((item) => item.status)).toEqual([200, 200, 204])
    expect(results[0].headers).toEqual({ 'content-type': 'application/json; charset=utf-8' })
  })

  it.each([
    '{"artists":[]}',
    '{"artists":[null,null]}',
    '{"artists":[null,]}',
    '{"artists":[null],"other":1}',
    '{"artists":[null],"artists":[null]}',
    '{"albums":[null]}',
    '{"artists":[{"id":"' + b + '","linked_from":{"id":"' + a + '"}}]}',
    '{"artists":[{"id":"' + a + '","name": invalid}]}',
    '{"artists":[{"id":"' + a + '","name":"unterminated}]}',
  ])('rejects invalid envelopes (%s)', async (text): Promise<void> => {
    await expect(make().load('', 'artists', a, async () => response(text))).rejects.toThrow(
      BadGatewayException,
    )
  })

  it('rejects every participant before exposing a partially valid response', async (): Promise<void> => {
    const batch = make()
    const dispatch = async (): Promise<UpstreamResponse> => catalog([a, a])
    const result = await Promise.allSettled(
      [a, b].map((id) => batch.load('', 'artists', id, dispatch)),
    )
    expect(result.map((item) => item.status)).toEqual(['rejected', 'rejected'])
    expect((await batch.load('', 'artists', a, catalog)).status).toBe(200)
  })

  it('applies the cache size limit to each item, not the envelope', async (): Promise<void> => {
    const batch = make({ MAX_CACHEABLE_BYTES: '40' })
    const dispatch = async (): Promise<UpstreamResponse> => ({
      ...response(JSON.stringify({ artists: [{ id: a }, { id: b, name: 'large'.repeat(8) }] })),
      tooLarge: true,
    })
    const result = await Promise.all([a, b].map((id) => batch.load('', 'artists', id, dispatch)))
    expect(result.map((item) => item.tooLarge)).toEqual([false, true])
  })

  it('opens another leader context once full so the next dispatch has its own token holds', async (): Promise<void> => {
    const batch = make()
    let first = 0
    let second = 0
    const loads = Array.from({ length: 50 }, () =>
      batch.load('', 'artists', a, (ids) => {
        first++
        return catalog(ids)
      }),
    )
    loads.push(
      batch.load('', 'artists', b, (ids) => {
        second++
        return catalog(ids)
      }),
    )
    await Promise.all(loads)
    expect([first, second]).toEqual([1, 1])
  })

  it('rejects oversized items and invalid UTF-8 without exposing provider text', async (): Promise<void> => {
    const batch = make()
    const oversized = response(
      JSON.stringify({ artists: [{ id: a, name: 'x'.repeat(2 * 1024 * 1024) }] }),
    )
    const corrupt = response(JSON.stringify({ artists: [{ id: a, name: '@' }] }))
    corrupt.body[corrupt.body.indexOf('@')] = 0xff
    for (const raw of [oversized, corrupt]) {
      await expect(batch.load('', 'artists', a, async () => raw)).rejects.toThrow(
        BadGatewayException,
      )
    }
  })

  it('never maps a bulk 404 into an item negative or treats a bulk 204 as a null', async (): Promise<void> => {
    const batch = make()
    for (const code of [204, 400, 404, 410]) {
      await expect(batch.load('', 'artists', a, async () => response('', code))).rejects.toThrow(
        BadGatewayException,
      )
    }
    const failed = await batch.load('', 'artists', a, async () => response('{}', 429))
    expect(failed.status).toBe(429)
  })

  it.each<[SpotifyKind, number]>([
    ['albums', 20],
    ['artists', 50],
    ['tracks', 50],
  ])('limits %s dispatch size to %i and isolates groups', async (kind, limit): Promise<void> => {
    const batch = make()
    const sizes: number[] = []
    const dispatch = async (ids: readonly string[]): Promise<UpstreamResponse> => {
      sizes.push(ids.length)
      return response(JSON.stringify({ [kind]: ids.map((id) => ({ id })) }))
    }
    const requests = Array.from({ length: limit + 1 }, () => batch.load('US', kind, a, dispatch))
    requests.push(batch.load('GB', kind, b, dispatch))
    await Promise.all(requests)
    expect(sizes).toEqual([limit, 1, 1])
  })

  it('dispatches only funded IDs and returns the refusal to the correct leader', async () => {
    const batch = make()
    const refused = new Error('refused')
    const sent: string[] = []
    const send = async (ids: readonly string[]): Promise<UpstreamResponse> => {
      sent.push(...ids)
      return catalog(ids)
    }
    const denied = batch.load('GB', 'artists', a, send, false, async () => {
      throw refused
    })
    const accepted = batch.load('GB', 'artists', b, send)
    await expect(denied).rejects.toBe(refused)
    await expect(accepted).resolves.toHaveProperty('status', 200)
    expect(sent).toEqual([b])
  })

  it.each(['timeout', 'shutdown'])('counts uncharged slots lost to %s', async (reason) => {
    const metrics = new MetricsService()
    const batch = new SpotifyBatch(
      new ConfigService({ SPOTIFY_BATCH_CONCURRENCY: '1', SPOTIFY_BATCH_WINDOW_MS: '1' }),
      metrics,
    )
    let resume!: () => void
    const blocked = new Promise<void>((resolve) => {
      resume = resolve
    })
    const first = batch.load('GB', 'artists', a, async (ids) => {
      await blocked
      return catalog(ids)
    })
    let charged = false
    try {
      const refused = [a, b].map((id) =>
        expect(
          batch.load('US', 'artists', id, catalog, false, async () => {
            charged = true
          }),
        ).rejects.toThrow(BadGatewayException),
      )
      if (reason === 'shutdown') await batch.sealAndDrain()
      await Promise.all(refused)
      expect(charged).toBe(false)
      expect(
        (await metrics.prometheus()).includes(
          'ma_proxy_spotify_batch_item_failures_total{kind="artists"} 2\n',
        ),
      ).toBe(true)
      expect(batch['active']).toBe(1)
    } finally {
      resume()
      await first
    }
  })

  it('bounds all active and scheduled leaders and isolates dispatch failure', async (): Promise<void> => {
    const batch = make({ SPOTIFY_BATCH_MAX_IDS: '2', SPOTIFY_BATCH_CONCURRENCY: '1' })
    let fail!: (error: Error) => void
    const blocked = new Promise<UpstreamResponse>((_, reject) => {
      fail = reject
    })
    let dispatched = 0
    const dispatch = (ids: readonly string[]): Promise<UpstreamResponse> => {
      dispatched++
      return catalog(ids)
    }
    const first = batch.load('GB', 'artists', a, () => blocked)
    const second = batch.load('US', 'artists', b, dispatch)
    await expect(batch.load('FR', 'artists', b, catalog)).rejects.toThrow(SpotifyBatchFull)
    const drain = batch.sealAndDrain()
    expect(dispatched).toBe(0)
    fail(new Error('transport'))
    await expect(first).rejects.toThrow('transport')
    await expect(second).resolves.toHaveProperty('status', 200)
    await drain
    expect(dispatched).toBe(1)
    await expect(batch.load('FR', 'artists', b, catalog)).rejects.toThrow(BadGatewayException)
  })
})
