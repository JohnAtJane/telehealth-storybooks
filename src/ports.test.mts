import assert from 'node:assert/strict'
import net from 'node:net'
import { describe, it } from 'node:test'
import { freePorts } from './ports.mts'

const canListen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(port, () => server.close(() => resolve(true)))
  })

describe('freePorts', () => {
  it('returns distinct unprivileged ports', async () => {
    const ports = await freePorts(5)
    assert.equal(ports.length, 5)
    assert.equal(new Set(ports).size, 5)
    for (const port of ports) {
      assert.ok(Number.isInteger(port) && port > 1024, `bad port ${port}`)
    }
  })

  it('releases every port before resolving', async () => {
    for (const port of await freePorts(3)) assert.ok(await canListen(port), `port ${port} still held`)
  })
})
