import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, it } from 'node:test'
import { freePorts } from './ports.mts'
import { probeRouter } from './health.mts'

const servers: http.Server[] = []

async function serve(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return (server.address() as AddressInfo).port
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

describe('probeRouter', () => {
  it('reports a tsb router with its pid', async () => {
    const port = await serve((_req, res) => res.end(JSON.stringify({ ok: true, pid: 4242, rss: 1 })))
    assert.deepEqual(await probeRouter(port), { state: 'tsb', pid: 4242 })
  })

  it('reports busy for any other answer', async () => {
    for (const reply of ['{"ok":true}', 'nope', '{"ok":false,"pid":1}']) {
      const port = await serve((_req, res) => res.end(reply))
      assert.deepEqual(await probeRouter(port), { state: 'busy' }, reply)
    }
    const port = await serve((_req, res) => res.writeHead(404).end(JSON.stringify({ ok: true, pid: 1 })))
    assert.deepEqual(await probeRouter(port), { state: 'busy' })
  })

  it('reports busy when the server never answers', async () => {
    const port = await serve(() => {})
    assert.deepEqual(await probeRouter(port, { timeoutMs: 100 }), { state: 'busy' })
  })

  it('reports free when nothing listens', async () => {
    const [port] = await freePorts(1)
    assert.deepEqual(await probeRouter(port!), { state: 'free' })
  })
})
