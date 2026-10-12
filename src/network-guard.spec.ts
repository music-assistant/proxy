import http from 'node:http'
import net from 'node:net'

// test/block-network.ts is a Jest setupFile; these prove it is wired in and
// that it blocks the paths a forgotten fake would actually take.
describe('test network guard', (): void => {
  it('refuses a raw socket to a remote host', (): void => {
    expect((): net.Socket => net.connect({ host: 'example.com', port: 443 })).toThrow(
      /Real network access is blocked/,
    )
  })

  it('makes global fetch to a remote host fail', async (): Promise<void> => {
    await expect(fetch('https://lrclib.net/api/search?q=x')).rejects.toThrow()
  })

  it('still allows loopback, which supertest relies on', async (): Promise<void> => {
    const server = http.createServer((_req, res): void => {
      res.end('ok')
    })
    await new Promise<void>((resolve): void => {
      server.listen(0, '127.0.0.1', resolve)
    })
    try {
      const { port } = server.address() as net.AddressInfo
      const res = await fetch(`http://127.0.0.1:${port}/`)
      expect(await res.text()).toBe('ok')
    } finally {
      await new Promise<void>((resolve): void => {
        server.close((): void => resolve())
      })
    }
  })
})
