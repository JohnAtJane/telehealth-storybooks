import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { LOOPBACK_PRELOAD, withLoopbackPreload } from './stackStartup.mts'

const require = createRequire(import.meta.url)
const { withLoopbackHost } = require('./loopbackListen.cjs') as { withLoopbackHost: (args: unknown[]) => unknown[] }

const callback = () => {}

describe('withLoopbackHost', () => {
  for (const [label, args, expected] of [
    ['listen()', [], [0, '127.0.0.1']],
    ['listen(cb)', [callback], [0, '127.0.0.1', callback]],
    ['listen(port)', [16322], [16322, '127.0.0.1']],
    ['listen(port, cb)', [0, callback], [0, '127.0.0.1', callback]],
    ['listen(port, backlog, cb)', [0, 511, callback], [0, '127.0.0.1', 511, callback]],
    ['listen(numeric string port)', ['8080'], ['8080', '127.0.0.1']],
    ['listen({ port })', [{ port: 16322 }], [{ port: 16322, host: '127.0.0.1' }]],
    ['listen({ port }, cb)', [{ port: 0, exclusive: true }, callback], [{ port: 0, exclusive: true, host: '127.0.0.1' }, callback]],
  ] as const) {
    it(`defaults ${label} to 127.0.0.1`, () => assert.deepEqual(withLoopbackHost([...args]), expected))
  }

  const handle = { _handle: {} }
  for (const [label, args] of [
    ['listen(port, host)', [0, '0.0.0.0']],
    ['listen(port, host, cb)', [0, '::', callback]],
    ['listen({ port, host })', [{ port: 0, host: '::' }]],
    ['listen(path)', ['/tmp/tsb.sock']],
    ['listen({ path })', [{ path: '/tmp/tsb.sock' }]],
    ['listen(handle)', [handle]],
    ['listen({ handle })', [{ handle }]],
    ['listen({ fd })', [{ fd: 3 }]],
  ] as const) {
    it(`leaves ${label} untouched`, () => assert.deepEqual(withLoopbackHost([...args]), args))
  }
})

describe('the loopback preload', () => {
  it('binds a server that names no host to 127.0.0.1', async () => {
    const server = net.createServer()
    await new Promise<void>((resolve) => server.listen(0, resolve))
    try {
      assert.equal((server.address() as net.AddressInfo).address, '127.0.0.1')
    } finally {
      server.close()
    }
  })

  it('still listens on a unix socket path', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-sock-'))
    const socket = path.join(dir, 's.sock')
    const server = net.createServer()
    try {
      await new Promise<void>((resolve) => server.listen(socket, resolve))
      assert.equal(server.address(), socket)
    } finally {
      server.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('loads through NODE_OPTIONS after existing options, from a path with a space and a quote', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb preload "q" '))
    try {
      const preload = path.join(dir, 'loopbackListen.cjs')
      fs.copyFileSync(LOOPBACK_PRELOAD, preload)
      const script = "const s = require('net').createServer().listen(0, () => { console.log(s.address().address + ' ' + process.title); s.close() })"
      const result = spawnSync(process.execPath, ['-e', script], {
        env: { ...process.env, NODE_OPTIONS: withLoopbackPreload('--title=tsb-preload-check', preload) },
        encoding: 'utf8',
        timeout: 10_000,
      })
      assert.equal(result.stderr, '')
      assert.equal(result.stdout.trim(), '127.0.0.1 tsb-preload-check')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
