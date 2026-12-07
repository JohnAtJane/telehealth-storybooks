import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { freePorts, isPortFree } from './ports.mts'
import { describeProcess } from './processIdentity.mts'
import { acquireSlugLock, SlugLockedError } from './slugLock.mts'
import { choosePorts, gcPortRecords, PORTS_LOCK, PortsLockBusyError, stickyPortsFor } from './stickyPorts.mts'
import { onMalformedRecord, readPortRecord, tsbHome, writePortRecord, writeStack } from './state.mts'

const originalHome = process.env.TSB_HOME
let restoreWarnings: () => void

beforeEach(() => {
  process.env.TSB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-ports-'))
  restoreWarnings = onMalformedRecord(() => {})
})

afterEach(() => {
  restoreWarnings()
  fs.rmSync(tsbHome(), { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.TSB_HOME
  else process.env.TSB_HOME = originalHome
})

function hold(port: number, host: string): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(port, host, () => resolve(server))
  })
}

const close = (server: net.Server) => new Promise<void>((resolve) => server.close(() => resolve()))

const allocating = (...batches: number[][]) => {
  const calls: number[] = []
  const deps = {
    isPortFree: async () => true,
    freePorts: async (n: number) => {
      calls.push(n)
      return batches.shift() ?? assert.fail('allocated more often than expected')
    },
  }
  return { deps, calls }
}

describe('isPortFree', () => {
  it('is true for a free port and false for one held on loopback or the wildcard address', async () => {
    const [port] = await freePorts(1)
    assert.equal(await isPortFree(port!), true)
    for (const host of ['127.0.0.1', '0.0.0.0']) {
      const server = await hold(port!, host)
      try {
        assert.equal(await isPortFree(port!), false, host)
      } finally {
        await close(server)
      }
    }
  })
})

describe('choosePorts', () => {
  it('reuses the previous ports when both are free', async () => {
    const { deps, calls } = allocating()
    assert.deepEqual(await choosePorts({ storybook: 51001, remote: 51002 }, new Set(), deps), { storybook: 51001, remote: 51002 })
    assert.deepEqual(calls, [])
  })

  it('reallocates when a previous port is busy', async () => {
    const { deps } = allocating([52001, 52002])
    const busy = { ...deps, isPortFree: async (port: number) => port !== 51002 }
    assert.deepEqual(await choosePorts({ storybook: 51001, remote: 51002 }, new Set(), busy), { remote: 52001, storybook: 52002 })
  })

  it('reallocates when another stack holds a previous port', async () => {
    const { deps } = allocating([52001, 52002])
    assert.deepEqual(await choosePorts({ storybook: 51001, remote: 51002 }, new Set([51001]), deps), { remote: 52001, storybook: 52002 })
  })

  it('never reuses or hands out the router or pnpm start ports', async () => {
    const { deps } = allocating([9000, 52002], [52001, 8008], [52003, 51001], [52003, 52004])
    assert.deepEqual(await choosePorts({ storybook: 8008, remote: 9000 }, new Set([51001]), deps), { remote: 52003, storybook: 52004 })
  })

  it('applies the free check to fresh ports too', async () => {
    const { deps } = allocating([52001, 52002], [52003, 52004])
    const checked: number[] = []
    const busy = { ...deps, isPortFree: async (port: number) => (checked.push(port), port !== 52002) }
    assert.deepEqual(await choosePorts(null, new Set(), busy), { remote: 52003, storybook: 52004 })
    assert.deepEqual(checked, [52002, 52004, 52003])
  })

  it('reallocates a previous pair that names one port twice', async () => {
    const { deps } = allocating([52001, 52002])
    assert.deepEqual(await choosePorts({ storybook: 51001, remote: 51001 }, new Set(), deps), { remote: 52001, storybook: 52002 })
  })
})

describe('stickyPortsFor', () => {
  it('records fresh ports and reuses them on the next start', async () => {
    const first = await stickyPortsFor('a-111111', '/w/a')
    assert.deepEqual(readPortRecord('a-111111'), { slug: 'a-111111', worktreePath: '/w/a', storybookPort: first.storybook, remotePort: first.remote })
    assert.deepEqual(await stickyPortsFor('a-111111', '/w/a'), first)
  })

  it('reallocates when a recorded port is busy on 127.0.0.1', async () => {
    const first = await stickyPortsFor('a-111111', '/w/a')
    const server = await hold(first.storybook, '127.0.0.1')
    try {
      const second = await stickyPortsFor('a-111111', '/w/a')
      assert.notEqual(second.storybook, first.storybook)
      assert.equal(readPortRecord('a-111111')?.storybookPort, second.storybook)
    } finally {
      await close(server)
    }
  })

  it('avoids the ports of another live stack and of other recorded slugs', async () => {
    writePortRecord({ slug: 'a-111111', worktreePath: '/w/a', storybookPort: 51001, remotePort: 51002 })
    writePortRecord({ slug: 'b-222222', worktreePath: '/w/b', storybookPort: 51001, remotePort: 51003 })
    const { deps } = allocating([51003, 52002], [52001, 52002])
    assert.deepEqual(await stickyPortsFor('a-111111', '/w/a', deps), { remote: 52001, storybook: 52002 })

    writeStack({
      slug: 'c-333333',
      worktreePath: '/w/c',
      branch: null,
      supervisorPid: process.pid,
      supervisorStartedAt: describeProcess(process.pid)!.startedAt,
      storybookPort: 52002,
      remotePort: 52005,
      startedAt: new Date().toISOString(),
    })
    const again = allocating([52006, 52007])
    assert.deepEqual(await stickyPortsFor('a-111111', '/w/a', again.deps), { remote: 52006, storybook: 52007 })
  })

  it('gives concurrent starts of different slugs different ports, even when the allocator repeats itself', async () => {
    const slowFree = () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 20))
    const deps = { isPortFree: slowFree, freePorts: async () => [52001, 52002] }
    const fallback = { ...deps, freePorts: (() => {
      let call = 0
      return async () => (call++ === 0 ? [52001, 52002] : [52003, 52004])
    })() }
    const [a, b] = await Promise.all([stickyPortsFor('a-111111', '/w/a', deps), stickyPortsFor('b-222222', '/w/b', fallback)])
    const ports = [a.remote, a.storybook, b.remote, b.storybook]
    assert.equal(new Set(ports).size, 4, JSON.stringify({ a, b }))
    assert.equal(fs.existsSync(path.join(tsbHome(), 'stacks', `${PORTS_LOCK}.lock`)), false)
  })

  it('waits for the ports lock and gives up after its timeout', async () => {
    const release = acquireSlugLock(PORTS_LOCK)
    const { deps } = allocating([52001, 52002])
    let settled = false
    const waiting = stickyPortsFor('a-111111', '/w/a', { ...deps, lockTimeoutMs: 5000 }).finally(() => (settled = true))
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(settled, false)
    release()
    assert.deepEqual(await waiting, { remote: 52001, storybook: 52002 })
    const held = acquireSlugLock(PORTS_LOCK)
    try {
      await assert.rejects(stickyPortsFor('a-111111', '/w/a', { lockTimeoutMs: 100 }), (error: Error) => {
        assert.ok(error instanceof PortsLockBusyError)
        assert.ok(!(error instanceof SlugLockedError))
        const file = path.join(tsbHome(), 'stacks', `${PORTS_LOCK}.lock`)
        assert.equal(
          error.message,
          `could not reserve this stack's ports within 0.1s: the ports lock ${file} is held by running pid ${process.pid}, another tsb start choosing its ports; wait for it, then run tsb start again`,
        )
        return true
      })
    } finally {
      held()
    }
  })

  it('ignores a malformed record and replaces it', async () => {
    fs.mkdirSync(path.join(tsbHome(), 'ports'), { recursive: true })
    fs.writeFileSync(path.join(tsbHome(), 'ports', 'a-111111.json'), JSON.stringify({ slug: 'a-111111', storybookPort: 'x' }))
    const { deps } = allocating([52001, 52002])
    assert.deepEqual(await stickyPortsFor('a-111111', '/w/a', deps), { remote: 52001, storybook: 52002 })
    assert.equal(readPortRecord('a-111111')?.storybookPort, 52002)
  })
})

describe('gcPortRecords', () => {
  it('removes the records of stale worktrees only', () => {
    writePortRecord({ slug: 'gone-111111', worktreePath: '/w/gone', storybookPort: 51001, remotePort: 51002 })
    writePortRecord({ slug: 'live-222222', worktreePath: '/w/live', storybookPort: 51003, remotePort: 51004 })
    const removed = gcPortRecords({
      worktreeLiveness: (worktreePath) => (worktreePath === '/w/gone' ? 'gone' : 'alive'),
      currentSlug: () => 'live-222222',
      heldSlugs: () => new Set(),
    })
    assert.deepEqual(removed, ['gone-111111'])
    assert.equal(readPortRecord('gone-111111'), null)
    assert.ok(readPortRecord('live-222222'))
  })
})
