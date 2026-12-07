import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawn as realSpawn, type SpawnOptions } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ensureRouter, ROUTER_NODE_FLAGS } from './ensureRouter.mts'
import { freePorts } from './ports.mts'
import { execWithTimeout } from './processIdentity.mts'
import { startRouter } from './router.mts'
import { acquireSlugLock } from './slugLock.mts'
import { tsbHome } from './state.mts'

const originalHome = process.env.TSB_HOME
let tempHome: string
const servers: http.Server[] = []
const routerPids: number[] = []

const listen = async (server: http.Server) => {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return (server.address() as AddressInfo).port
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

beforeEach(() => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-router-'))
  process.env.TSB_HOME = tempHome
})

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  for (const pid of routerPids.splice(0)) if (isAlive(pid)) process.kill(pid, 'SIGKILL')
  fs.rmSync(tempHome, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.TSB_HOME
  else process.env.TSB_HOME = originalHome
})

describe('ensureRouter', () => {
  it('fails fast when another server holds the port', async () => {
    const port = await listen(http.createServer((_req, res) => res.writeHead(404).end()))
    await assert.rejects(ensureRouter(port), {
      message: `Port ${port} is in use by another process, probably pnpm start's reverse proxy. Stop it and run tsb start again.`,
    })
  })

  it('returns without spawning when a tsb router already answers', async () => {
    const router = await startRouter(0)
    servers.push(router)
    const port = (router.address() as AddressInfo).port
    await ensureRouter(port, {
      spawn: () => {
        throw new Error('should not spawn')
      },
    })
  })

  it('maps a router spawn error to the router-exited error', async () => {
    const [port] = await freePorts(1)
    await assert.rejects(
      ensureRouter(port, { spawn: (_command, args, options) => realSpawn('/nonexistent/tsb-node', args, options) }),
      /^Error: tsb router exited .*ENOENT.*; see .*router\.log$/,
    )
  })

  it('spawns a detached router on a free port without the Whereby key and waits for health', async () => {
    const [port] = await freePorts(1)
    const originalKey = process.env.WHEREBY_API_KEY
    process.env.WHEREBY_API_KEY = 'test-secret-key'
    let options: SpawnOptions | undefined
    let spawnedArgs: string[] = []
    try {
      await ensureRouter(port, {
        spawn: (command, args, spawnOptions) => {
          options = spawnOptions
          spawnedArgs = args
          const router = realSpawn(command, args, spawnOptions)
          routerPids.push(router.pid!)
          return router
        },
      })
    } finally {
      if (originalKey === undefined) delete process.env.WHEREBY_API_KEY
      else process.env.WHEREBY_API_KEY = originalKey
    }
    assert.deepEqual(spawnedArgs.slice(0, -1), ['--disable-warning=DEP0060'])
    assert.equal(options?.detached, true)
    assert.equal(options?.env?.WHEREBY_API_KEY, undefined)
    assert.equal(options?.env?.TSB_PORT, String(port))
    assert.equal(options?.env?.TSB_HOME, tempHome)
    const pid = Number(fs.readFileSync(path.join(tsbHome(), 'router.pid'), 'utf8'))
    assert.deepEqual(routerPids, [pid])
    const health = await (await fetch(`http://127.0.0.1:${port}/__tsb/health`)).json()
    assert.equal(health.ok, true)
    assert.equal(health.pid, pid)
    assert.equal(fs.statSync(path.join(tsbHome(), 'router.log')).mode & 0o777, 0o600)
    assert.equal(fs.statSync(path.join(tsbHome(), 'router.pid')).mode & 0o777, 0o600)
    assert.equal(fs.statSync(tsbHome()).mode & 0o777, 0o700)
  })

  it("runs the router from the tsb home so it never pins a worktree's directory", async () => {
    const [port] = await freePorts(1)
    let options: SpawnOptions | undefined
    await ensureRouter(port, {
      spawn: (command, args, spawnOptions) => {
        options = spawnOptions
        const router = realSpawn(command, args, spawnOptions)
        routerPids.push(router.pid!)
        return router
      },
    })
    assert.equal(options?.cwd, tsbHome())
    const cwd = execWithTimeout('lsof', ['-a', '-d', 'cwd', '-p', String(routerPids[0]), '-Fn'])
    assert.equal(cwd?.split('\n').find((line) => line.startsWith('n'))?.slice(1), fs.realpathSync(tsbHome()))
  })

  it('starts exactly one router when many tsb starts race for it', async () => {
    const [port] = await freePorts(1)
    const spawn = (command: string, args: string[], spawnOptions: SpawnOptions) => {
      const router = realSpawn(command, args, spawnOptions)
      routerPids.push(router.pid!)
      return router
    }
    await Promise.all(Array.from({ length: 6 }, () => ensureRouter(port, { spawn })))
    assert.equal(routerPids.length, 1)
    const log = fs.readFileSync(path.join(tsbHome(), 'router.log'), 'utf8')
    assert.doesNotMatch(log, /EADDRINUSE/)
    assert.equal(fs.existsSync(path.join(tsbHome(), 'stacks', '__router.lock')), false)
  })

  it('waits for a router another process is starting instead of spawning its own', async () => {
    const [port] = await freePorts(1)
    const release = acquireSlugLock('__router')
    const waiting = ensureRouter(port, {
      spawn: () => {
        throw new Error('should not spawn')
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    servers.push(await startRouter(port))
    await waiting
    release()
  })
})

describe('router main', () => {
  const runMain = (port: number) =>
    new Promise<{ code: number | null; output: string }>((resolve) => {
      const child = realSpawn(process.execPath, [...ROUTER_NODE_FLAGS, fileURLToPath(new URL('./router.mts', import.meta.url))], {
        env: { ...process.env, TSB_PORT: String(port) },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      routerPids.push(child.pid!)
      let output = ''
      child.stdout.on('data', (chunk) => (output += chunk))
      child.stderr.on('data', (chunk) => (output += chunk))
      child.once('close', (code) => resolve({ code, output }))
    })

  it('exits 0 quietly when a tsb router already holds the port', async () => {
    const router = await startRouter(0)
    servers.push(router)
    const { code, output } = await runMain((router.address() as AddressInfo).port)
    assert.equal(code, 0)
    assert.equal(output, '')
    assert.equal(fs.readFileSync(path.join(tsbHome(), 'router.pid'), 'utf8').trim(), String(process.pid))
  })

  it('exits 1 and logs EADDRINUSE to router.log when something else holds the port', async () => {
    const port = await listen(http.createServer((_req, res) => res.writeHead(404).end()))
    const { code, output } = await runMain(port)
    assert.equal(code, 1)
    assert.equal(output, '')
    assert.match(fs.readFileSync(path.join(tsbHome(), 'router.log'), 'utf8'), /tsb router: .*EADDRINUSE/)
  })
})
