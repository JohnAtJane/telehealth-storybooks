import assert from 'node:assert/strict'
import { execFileSync, spawn as realSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import net from 'node:net'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { SPAWN_ESCAPEE, parseEscapee, type Escapee } from './escapee.fixture.mts'
import { slugFor } from './slug.mts'
import { listChildGroups, onMalformedRecord, readPortRecord, readStartStatus, removeStack, tsbHome, writeChildGroups, writeStack, type RoomRecord, type Stack } from './state.mts'
import { acquireSlugLock } from './slugLock.mts'
import { PORTS_LOCK, stickyPortsFor } from './stickyPorts.mts'
import { currentBootTime, describeProcess } from './processIdentity.mts'
import { probeDevServers } from './probe.mts'
import { KILL_GRACE_MS } from './processGroup.mts'
import { ensureRoom, gcRooms, RoomGuardRefusedError } from './whereby.mts'
import { assertDevEnvironment, planProcesses, runStack, type SupervisorDeps } from './supervisor.mts'

const ROOM_URL = 'https://jane-dev.whereby.com/tsb-x?roomKey=k'
const BUILD_ARGS = ['turbo', 'run', 'build', '--filter=telehealth-remote^...', '--filter=storybook-host^...']

const FAKE_SERVER = `
const http = require('node:http')
const { spawn } = require('node:child_process')
const [kind, port] = process.argv.slice(1)
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { stdio: 'ignore' })
console.log('grandchild ' + grandchild.pid)
${SPAWN_ESCAPEE}
if (process.env.FAKE_ESCAPEE && kind === 'telehealth') spawnEscapee(process.env.FAKE_ESCAPEE === 'listen', (line) => console.log(line))
console.error('started ' + kind)
if (process.env.FAKE_TRAP_TERM) process.on('SIGTERM', () => console.error('ignored SIGTERM ' + kind))
const bodies = {
  telehealth: { '/mf-manifest.json': { metaData: { name: 'TelehealthRemote', buildInfo: { buildName: 'telehealth-remote' } } } },
  storybook: { '/index.json': { v: 5, entries: {} } },
}
http.createServer((req, res) => {
  if (req.url === '/__exit') process.exit(1)
  const body = bodies[kind][req.url]
  res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body ?? {}))
}).listen(Number(port), '127.0.0.1')
`

type Call = { command: string; args: string[]; options: SpawnOptions }
type FakeOptions = {
  buildCode?: number
  slowBuild?: boolean
  buildLeavesPipeHolder?: boolean
  crashOnStart?: boolean
  trapTerm?: boolean
  escapee?: 'plain' | 'listen'
}

const originalHome = process.env.TSB_HOME
const originalPort = process.env.TSB_PORT
const originalAllowPort = process.env.TSB_ALLOW_TEST_PORT
const originalNodeEnv = process.env.NODE_ENV
const originalApiKey = process.env.WHEREBY_API_KEY
let tempHome: string
let worktree: string
let calls: Call[]
let children: ChildProcess[]
let grandchildren: number[]
let escapees: Escapee[]
let sockets: net.Socket[]
let stdout: Capture
let stderr: Capture

type Capture = PassThrough & { text: () => string }

function capture(): Capture {
  const stream = new PassThrough()
  let text = ''
  stream.on('data', (chunk) => {
    text += chunk
    for (const match of String(chunk).matchAll(/grandchild (\d+)/g)) grandchildren.push(Number(match[1]))
    const escapee = parseEscapee(String(chunk))
    if (escapee) escapees.push(escapee)
  })
  return Object.assign(stream, { text: () => text })
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const PIPE_HOLDER_BUILD = `
const holder = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { stdio: 'inherit' })
holder.unref()
console.log('grandchild ' + holder.pid)
console.log('built')
`

function fakeSpawn(fake: FakeOptions = {}) {
  const { buildCode = 0, slowBuild = false, buildLeavesPipeHolder = false, crashOnStart = false, trapTerm = false, escapee } = fake
  const buildScript = slowBuild
    ? 'setInterval(() => {}, 1e3)'
    : buildLeavesPipeHolder
      ? PIPE_HOLDER_BUILD
      : `console.log('built'); process.exit(${buildCode})`
  return (command: string, args: string[], spawnOptions: SpawnOptions): ChildProcess => {
    calls.push({ command, args, options: spawnOptions })
    const extraEnv = { ...(trapTerm ? { FAKE_TRAP_TERM: '1' } : {}), ...(escapee ? { FAKE_ESCAPEE: escapee } : {}) }
    const options = { ...spawnOptions, env: { ...spawnOptions.env, ...extraEnv } }
    const script =
      args[0] === 'turbo'
        ? ['-e', buildScript]
        : args[0] === 'dev' && crashOnStart
          ? ['-e', 'process.stdout.write("last words\\n".repeat(20000)); console.error("boom"); process.exitCode = 1']
          : args[0] === 'dev'
            ? ['-e', FAKE_SERVER, 'telehealth', args[args.indexOf('--port') + 1]]
          : ['-e', FAKE_SERVER, 'storybook', args[args.indexOf('-p') + 1]]
    const child = realSpawn(process.execPath, script, options)
    children.push(child)
    return child
  }
}

const stubRoom = (hostRoomUrl: string): RoomRecord => ({
  slug: 's',
  worktreePath: worktree,
  meetingId: 'm',
  roomUrl: hostRoomUrl.split('?')[0],
  hostRoomUrl,
  endDate: '2099-01-01T00:00:00.000Z',
})

function deps(overrides: SupervisorDeps & FakeOptions = {}) {
  let resolveExit!: (code: number) => void
  const exited = new Promise<number>((resolve) => (resolveExit = resolve))
  const { buildCode, slowBuild, buildLeavesPipeHolder, crashOnStart, trapTerm, escapee, ...rest } = overrides
  const resolved: SupervisorDeps = {
    spawn: fakeSpawn({ buildCode, slowBuild, buildLeavesPipeHolder, crashOnStart, trapTerm, escapee }),
    ensureRouter: async () => {},
    ensureRoom: async () => stubRoom(ROOM_URL),
    gcRooms: async () => [],
    gcPortRecords: () => [],
    probe: (ports, options) => probeDevServers(ports, { ...options, intervalMs: 25, timeoutMs: 15000 }),
    exit: (code) => resolveExit(code),
    stdout,
    stderr,
    ...rest,
  }
  return { deps: resolved, exited }
}

const slug = () => slugFor(worktree, null)
const lockFile = () => path.join(tsbHome(), 'stacks', `${slug()}.lock`)

function assertAllDead() {
  for (const child of children) assert.ok(!isAlive(child.pid!), `child ${child.pid} alive`)
  for (const pid of grandchildren) assert.ok(!isAlive(pid), `grandchild ${pid} alive`)
}
const stackFile = () => path.join(tsbHome(), 'stacks', `${slug()}.json`)
const readStack = () => JSON.parse(fs.readFileSync(stackFile(), 'utf8')) as Stack

async function waitFor(check: () => boolean, label: string, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function makeWorktree(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-wt-'))
  for (const pkg of ['remotes/telehealth-remote', 'tools/storybook-host']) {
    fs.mkdirSync(path.join(dir, pkg), { recursive: true })
    const manifest = pkg === 'remotes/telehealth-remote' ? { config: { remoteName: 'TelehealthRemote' } } : {}
    fs.writeFileSync(path.join(dir, pkg, 'package.json'), JSON.stringify(manifest))
  }
  return fs.realpathSync(dir)
}

beforeEach(() => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-sup-'))
  process.env.TSB_HOME = tempHome
  process.env.TSB_PORT = '9123'
  process.env.TSB_ALLOW_TEST_PORT = '1'
  process.env.WHEREBY_API_KEY = 'test-secret-key'
  delete process.env.NODE_ENV
  worktree = makeWorktree()
  calls = []
  children = []
  grandchildren = []
  escapees = []
  sockets = []
  stdout = capture()
  stderr = capture()
})

afterEach(() => {
  for (const child of children) {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL')
    } catch {}
  }
  for (const pid of grandchildren) if (isAlive(pid)) process.kill(pid, 'SIGKILL')
  for (const socket of sockets) socket.destroy()
  for (const { pid } of escapees) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {}
  }
  fs.rmSync(tempHome, { recursive: true, force: true })
  fs.rmSync(worktree, { recursive: true, force: true })
  for (const [key, value] of [
    ['TSB_HOME', originalHome],
    ['TSB_PORT', originalPort],
    ['TSB_ALLOW_TEST_PORT', originalAllowPort],
    ['NODE_ENV', originalNodeEnv],
    ['WHEREBY_API_KEY', originalApiKey],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('planProcesses', () => {
  it('plans the remote and storybook dev servers', () => {
    const roomEnv = { STORYBOOK_WHEREBY_ROOM_URL: ROOM_URL }
    assert.deepEqual(planProcesses('/w', { remote: 3001, storybook: 6007 }, roomEnv, ''), [
      {
        name: 'telehealth',
        cwd: path.join('/w', 'remotes/telehealth-remote'),
        args: ['dev', '--port', '3001', '--host', '127.0.0.1', '--config', fileURLToPath(new URL('./remoteDevServer.cjs', import.meta.url))],
        env: { NODE_ENV: 'development', NODE_OPTIONS: `--require "${fileURLToPath(new URL('./loopbackListen.cjs', import.meta.url))}"` },
      },
      {
        name: 'storybook',
        cwd: path.join('/w', 'tools/storybook-host'),
        args: ['exec', 'storybook', 'dev', '-p', '6007', '--host', '127.0.0.1', '--ci', '--no-open'],
        env: { STORYBOOK_WHEREBY_ROOM_URL: ROOM_URL, NODE_ENV: 'development' },
      },
    ])
  })

  it('preloads the loopback default into the remote only, after any NODE_OPTIONS already set', () => {
    const [telehealth, storybook] = planProcesses('/w', { remote: 1, storybook: 2 }, {}, '--max-old-space-size=4096')
    assert.match(telehealth.env.NODE_OPTIONS!, /^--max-old-space-size=4096 --require "[^"]+loopbackListen\.cjs"$/)
    assert.equal(storybook.env.NODE_OPTIONS, undefined)
  })

  it('cannot be talked out of development mode by the room env', () => {
    const [, storybook] = planProcesses('/w', { remote: 1, storybook: 2 }, { NODE_ENV: 'production' })
    assert.equal(storybook.env.NODE_ENV, 'development')
  })
})

describe('assertDevEnvironment', () => {
  it('refuses NODE_ENV=production', () => {
    assert.throws(() => assertDevEnvironment({ NODE_ENV: 'production' }), {
      message: 'tsb only runs dev servers; unset NODE_ENV=production',
    })
  })

  it('accepts anything else', () => {
    assertDevEnvironment({})
    assertDevEnvironment({ NODE_ENV: 'development' })
  })
})

describe('runStack', () => {
  it('refuses a router port other than 9000 unless tests allow it', async () => {
    delete process.env.TSB_ALLOW_TEST_PORT
    const { deps: d, exited } = deps()
    await runStack(worktree, d)
    assert.equal(await exited, 1)
    assert.match(stderr.text(), /TSB_PORT=9123 is only for tests/)
    assert.deepEqual(calls, [])
  })

  it('accepts TSB_PORT=9000 without the test override', async () => {
    delete process.env.TSB_ALLOW_TEST_PORT
    process.env.TSB_PORT = '9000'
    const { deps: d, exited } = deps({ buildCode: 3 })
    await runStack(worktree, d)
    assert.equal(await exited, 3)
    assert.doesNotMatch(stderr.text(), /only for tests/)
  })

  it('registers the stack while running and tears everything down on SIGTERM', async () => {
    const { deps: d, exited } = deps()
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()), 'stack file')

    const stack = readStack()
    assert.equal(stack.slug, slug())
    assert.equal(stack.worktreePath, worktree)
    assert.equal(stack.supervisorPid, process.pid)
    assert.equal(stack.supervisorStartedAt, describeProcess(process.pid)!.startedAt)
    assert.match(stdout.text(), new RegExp(`http://${slug()}\\.localhost:9123`))
    assert.match(stdout.text(), /\[build\] built/)
    assert.match(stdout.text(), /\[telehealth\] grandchild \d+/)
    assert.match(stderr.text(), /\[storybook\] started storybook/)
    assert.equal(grandchildren.length, 2)

    process.emit('SIGTERM')
    assert.equal(await exited, 143)
    await run
    for (const child of children) assert.ok(!isAlive(child.pid!), `child ${child.pid} alive`)
    for (const pid of grandchildren) assert.ok(!isAlive(pid), `grandchild ${pid} alive`)
    assert.equal(fs.existsSync(stackFile()), false)
  })

  it('builds dependencies at the worktree root, then spawns dev servers in their own process groups', async () => {
    const { deps: d, exited } = deps()
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()), 'stack file')
    process.emit('SIGINT')
    assert.equal(await exited, 130)
    await run

    assert.deepEqual(
      calls.map(({ command, args, options }) => ({ command, args, cwd: options.cwd, detached: options.detached })),
      [
        { command: 'pnpm', args: BUILD_ARGS, cwd: worktree, detached: true },
        { command: 'pnpm', args: calls[1].args, cwd: path.join(worktree, 'remotes/telehealth-remote'), detached: true },
        { command: 'pnpm', args: calls[2].args, cwd: path.join(worktree, 'tools/storybook-host'), detached: true },
      ],
    )
    const [, telehealth, storybook] = calls
    assert.equal(telehealth.options.env?.NODE_ENV, 'development')
    assert.equal(telehealth.options.env?.STORYBOOK_WHEREBY_ROOM_URL, process.env.STORYBOOK_WHEREBY_ROOM_URL)
    assert.equal(storybook.options.env?.STORYBOOK_WHEREBY_ROOM_URL, ROOM_URL)
    assert.equal(storybook.options.env?.NODE_ENV, 'development')
    assert.equal(fs.existsSync(path.join(worktree, 'tools/storybook-host/.env.local')), false)
    for (const { options } of calls) {
      const keys = Object.keys(options.env ?? {})
      assert.ok(!keys.includes('WHEREBY_API_KEY'), 'Whereby key leaked to a child')
      assert.deepEqual(keys.filter((key) => key.startsWith('TSB_')), [])
    }
  })

  it('tears everything down on SIGHUP when the terminal closes', async () => {
    const { deps: d, exited } = deps()
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()), 'stack file')
    process.emit('SIGHUP')
    assert.equal(await exited, 129)
    await run
    assertAllDead()
    assert.equal(fs.existsSync(stackFile()), false)
    assert.equal(fs.existsSync(lockFile()), false)
  })

  it('stops instead of crashing when its own output stream errors', async () => {
    const { deps: d, exited } = deps()
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()), 'stack file')
    stdout.emit('error', Object.assign(new Error('write EIO'), { code: 'EIO' }))
    assert.equal(await exited, 1)
    await run
    assertAllDead()
    assert.equal(fs.existsSync(stackFile()), false)
  })

  it('force-kills on a second signal during a slow teardown', async () => {
    const { deps: d, exited } = deps({ trapTerm: true })
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()), 'stack file')
    process.emit('SIGINT')
    await waitFor(() => /ignored SIGTERM telehealth/.test(stderr.text()), 'teardown under way')
    const began = Date.now()
    process.emit('SIGINT')
    assert.equal(await exited, 130)
    assert.ok(Date.now() - began < KILL_GRACE_MS, 'second signal waited for the grace period')
    assert.equal(fs.existsSync(lockFile()), false)
    assert.equal(fs.existsSync(stackFile()), false)
    await waitFor(() => children.every((child) => !isAlive(child.pid!)), 'children reaped')
    await run
    assertAllDead()
  })

  it('does not wait on build output held open by a lingering grandchild, and kills it', async () => {
    const { deps: d, exited } = deps({ buildLeavesPipeHolder: true })
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()), 'stack file', 6000)
    assert.ok(!isAlive(grandchildren[0]), 'build grandchild still alive')
    process.emit('SIGTERM')
    await exited
    await run
  })

  it('prints both URLs when ready and keeps the same ports across a restart', async () => {
    const startOnce = async () => {
      const { deps: d, exited } = deps()
      const run = runStack(worktree, d)
      await waitFor(() => readStartStatus(slug())?.state === 'ready', 'ready status')
      const { storybookPort, remotePort } = readStack()
      process.emit('SIGTERM')
      await exited
      await run
      return { storybookPort, remotePort }
    }
    const first = await startOnce()
    assert.match(stdout.text(), new RegExp(`is ready at http://${slug()}\\.localhost:9123 and http://localhost:${first.storybookPort}\n`))
    assert.deepEqual(readPortRecord(slug()), { slug: slug(), worktreePath: worktree, ...first })
    assert.deepEqual(await startOnce(), first)
  })

  it('reports starting, then ready once the stack file exists, and drops the status when stopped', async () => {
    const seen: string[] = []
    const { deps: d, exited } = deps({
      probe: async (ports, options) => {
        seen.push(readStartStatus(slug())?.state ?? 'none')
        return probeDevServers(ports, { ...options, intervalMs: 25, timeoutMs: 15000 })
      },
    })
    const run = runStack(worktree, d)
    await waitFor(() => readStartStatus(slug())?.state === 'ready', 'ready status')
    assert.deepEqual(seen, ['starting'])
    const status = readStartStatus(slug())!
    assert.equal(fs.existsSync(stackFile()), true)
    assert.deepEqual(
      { ...status, updatedAt: undefined },
      {
        slug: slug(),
        worktreePath: worktree,
        url: `http://${slug()}.localhost:9123`,
        supervisorPid: process.pid,
        supervisorStartedAt: describeProcess(process.pid)!.startedAt,
        state: 'ready',
        updatedAt: undefined,
      },
    )
    assert.equal(fs.statSync(path.join(tsbHome(), 'status', `${slug()}.json`)).mode & 0o777, 0o600)
    process.emit('SIGTERM')
    await exited
    await run
    assert.equal(readStartStatus(slug()), null)
  })

  it('reports failed with the failure line and exit code when startup fails', async () => {
    const { deps: d, exited } = deps({ buildCode: 3 })
    await runStack(worktree, d)
    assert.equal(await exited, 3)
    assert.deepEqual(
      [readStartStatus(slug())?.state, readStartStatus(slug())?.reason, readStartStatus(slug())?.exitCode],
      ['failed', 'build failed with code 3', 3],
    )
  })

  it('fails with a ports-lock message, not a slug-lock one, when another start holds the ports lock too long', async () => {
    const release = acquireSlugLock(PORTS_LOCK)
    try {
      const { deps: d, exited } = deps({ stackPorts: (s, w) => stickyPortsFor(s, w, { lockTimeoutMs: 100 }) })
      await runStack(worktree, d)
      assert.equal(await exited, 1)
      const reason = readStartStatus(slug())?.reason ?? ''
      assert.match(reason, /^could not reserve this stack's ports within 0\.1s: the ports lock .*_ports\.lock is held by running pid \d+, another tsb start choosing its ports; wait for it, then run tsb start again$/)
      assert.doesNotMatch(reason, /already running|is locked by/)
      assert.match(stderr.text(), /could not reserve this stack's ports/)
    } finally {
      release()
    }
  })

  it('reports the dev server exit as the failure when one dies before the stack is ready', async () => {
    const { deps: d, exited } = deps({ crashOnStart: true })
    await runStack(worktree, d)
    assert.equal(await exited, 1)
    assert.equal(readStartStatus(slug())?.reason, 'telehealth exited with code 1')
  })

  it('reports a stop before ready as a failure naming the exit code', async () => {
    const { deps: d, exited } = deps({ slowBuild: true })
    const run = runStack(worktree, d)
    await waitFor(() => calls.length === 1, 'build spawn')
    process.emit('SIGTERM')
    assert.equal(await exited, 143)
    await run
    assert.deepEqual([readStartStatus(slug())?.state, readStartStatus(slug())?.reason], ['failed', 'stopped with exit code 143 before the stack was ready'])
  })

  it('never writes the status of a slug another supervisor holds', async () => {
    const live = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { detached: true })
    children.push(live)
    fs.mkdirSync(path.dirname(lockFile()), { recursive: true })
    fs.writeFileSync(lockFile(), `${live.pid}\n`)
    const { deps: d, exited } = deps({ claimTimeoutMs: 100 })
    await runStack(worktree, d)
    assert.equal(await exited, 1)
    assert.equal(fs.existsSync(path.join(tsbHome(), 'status', `${slug()}.json`)), false)
  })

  it('aborts before claiming anything when the worktree slug is not the one its starter expected', async () => {
    const { deps: d, exited } = deps({ expectedSlug: 'other-000000' })
    await runStack(worktree, d)
    assert.equal(await exited, 1)
    assert.ok(
      stderr.text().includes(`tsb: this worktree's slug is now ${slug()}, not other-000000: its branch changed while tsb was starting; run tsb start --detach again\n`),
      stderr.text(),
    )
    assert.deepEqual(calls, [])
    assert.equal(fs.existsSync(lockFile()), false)
    assert.equal(readStartStatus(slug()), null)
  })

  it('kills the other child and removes the stack when one child exits with code 1', async () => {
    const { deps: d, exited } = deps()
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()), 'stack file')

    await fetch(`http://127.0.0.1:${readStack().remotePort}/__exit`).catch(() => {})
    assert.equal(await exited, 1)
    await run
    for (const child of children) assert.ok(!isAlive(child.pid!), `child ${child.pid} alive`)
    for (const pid of grandchildren) assert.ok(!isAlive(pid), `grandchild ${pid} alive`)
    assert.equal(fs.existsSync(stackFile()), false)
    assert.match(stderr.text(), /telehealth exited with code 1/)
  })

  it('reclaims a stale stack file left by a dead supervisor', async () => {
    const dead = realSpawn(process.execPath, ['-e', ''])
    await new Promise((resolve) => dead.on('exit', resolve))
    writeStack({ ...staleStack(), supervisorPid: dead.pid! })

    const { deps: d, exited } = deps()
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()) && readStack().supervisorPid === process.pid, 'fresh stack')
    process.emit('SIGTERM')
    await exited
    await run
  })

  it('replaces a stack whose pid was reused by an unrelated process', async () => {
    const unrelated = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { detached: true })
    children.push(unrelated)
    writeStack({ ...stackOwnedBy(unrelated.pid!), supervisorStartedAt: 'Thu Jan 1 00:00:00 1970' })

    const { deps: d, exited } = deps()
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()) && readStack().supervisorPid === process.pid, 'fresh stack')
    process.emit('SIGTERM')
    await exited
    await run
    assert.ok(isAlive(unrelated.pid!), 'signalled the unrelated process')
  })

  it('refuses to start when a live supervisor already runs this worktree', async () => {
    const live = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { detached: true })
    children.push(live)
    writeStack(stackOwnedBy(live.pid!))

    const { deps: d, exited } = deps()
    await runStack(worktree, d)
    assert.equal(await exited, 1)
    assert.match(stderr.text(), new RegExp(`tsb is already running for this worktree: http://${slug()}\\.localhost:9123`))
    assert.equal(readStack().supervisorPid, live.pid)
    assert.equal(calls.length, 0)
    removeStack(slug())
  })

  it('fails fast while a live stack for this worktree holds the slug lock', async () => {
    const live = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { detached: true })
    children.push(live)
    const lock = path.join(tsbHome(), 'stacks', `${slug()}.lock`)
    fs.mkdirSync(path.dirname(lock), { recursive: true })
    fs.writeFileSync(lock, `${live.pid}\n`)
    writeStack(stackOwnedBy(live.pid!))

    const { deps: d, exited } = deps({ claimTimeoutMs: 60_000 })
    const began = Date.now()
    await runStack(worktree, d)
    assert.equal(await exited, 1)
    assert.ok(Date.now() - began < 10_000, 'retried the claim although a live stack holds it')
    assert.ok(
      stderr.text().includes(
        `tsb is already running for this worktree: http://${slug()}.localhost:9123 (lock ${lock} is held by running pid ${live.pid})`,
      ),
      stderr.text(),
    )
    assert.equal(calls.length, 0)
    assert.equal(fs.readFileSync(lock, 'utf8').trim(), String(live.pid))
  })

  it('gives up with the lock message when a lock holder without a stack never lets go', async () => {
    const live = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { detached: true })
    children.push(live)
    fs.mkdirSync(path.dirname(lockFile()), { recursive: true })
    fs.writeFileSync(lockFile(), `${live.pid}\n`)
    const { deps: d, exited } = deps({ claimTimeoutMs: 300 })
    await runStack(worktree, d)
    assert.equal(await exited, 1)
    assert.ok(stderr.text().includes(`(lock ${lockFile()} is held by running pid ${live.pid})`), stderr.text())
    assert.doesNotMatch(stderr.text(), /delete it/)
    assert.equal(calls.length, 0)
  })

  it('waits for a reaper that briefly holds the slug lock, then starts', async () => {
    const holder = realSpawn(process.execPath, ['--input-type=module', '-e', LOCK_HOLDER, slug()], { env: process.env, stdio: ['ignore', 'pipe', 'ignore'] })
    children.push(holder)
    await new Promise((resolve) => holder.stdout!.once('data', resolve))
    const { deps: d, exited } = deps()
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()), 'stack file')
    assert.equal(fs.readFileSync(lockFile(), 'utf8').trim(), String(process.pid))
    process.emit('SIGTERM')
    await exited
    await run
  })

  it('holds the slug lock while running and releases it on exit', async () => {
    const lock = path.join(tsbHome(), 'stacks', `${slug()}.lock`)
    const { deps: d, exited } = deps()
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()), 'stack file')
    assert.equal(fs.readFileSync(lock, 'utf8').trim(), String(process.pid))
    process.emit('SIGTERM')
    await exited
    await run
    assert.equal(fs.existsSync(lock), false)
  })

  it('releases the slug lock when startup fails', async () => {
    const { deps: d, exited } = deps({ buildCode: 4 })
    await runStack(worktree, d)
    assert.equal(await exited, 4)
    assert.equal(fs.existsSync(path.join(tsbHome(), 'stacks', `${slug()}.lock`)), false)
  })

  it('aborts with the build exit code and spawns no dev servers', async () => {
    const { deps: d, exited } = deps({ buildCode: 3 })
    await runStack(worktree, d)
    assert.equal(await exited, 3)
    assert.equal(calls.length, 1)
    assert.equal(fs.existsSync(stackFile()), false)
  })

  it('stops a running build on SIGTERM without spawning dev servers', async () => {
    const { deps: d, exited } = deps({ slowBuild: true })
    const run = runStack(worktree, d)
    await waitFor(() => calls.length === 1, 'build spawn')
    process.emit('SIGTERM')
    assert.equal(await exited, 143)
    await run
    assert.equal(calls.length, 1)
    assert.ok(!isAlive(children[0].pid!), 'build still alive')
  })

  it('flushes a crashing dev server output, then exits with its code', async () => {
    let atExit = { out: '', err: '' }
    const { deps: d, exited } = deps({ crashOnStart: true })
    const realExit = d.exit!
    d.exit = (code) => {
      atExit = { out: stdout.text(), err: stderr.text() }
      realExit(code)
    }
    await runStack(worktree, d)
    assert.equal(await exited, 1)
    assert.match(atExit.err, /\[telehealth\] boom\n/)
    assert.equal(atExit.out.match(/\[telehealth\] last words\n/g)?.length, 20000)
    assert.ok(atExit.err.indexOf('[telehealth] boom') < atExit.err.indexOf('tsb: telehealth exited with code 1'))
    for (const child of children) assert.ok(!isAlive(child.pid!), `child ${child.pid} alive`)
    assert.equal(fs.existsSync(stackFile()), false)
  })

  it('refuses to run under NODE_ENV=production before doing anything', async () => {
    process.env.NODE_ENV = 'production'
    let routerCalls = 0
    const { deps: d, exited } = deps({ ensureRouter: async () => void routerCalls++ })
    await runStack(worktree, d)
    assert.equal(await exited, 1)
    assert.match(stderr.text(), /tsb only runs dev servers; unset NODE_ENV=production/)
    assert.equal(routerCalls, 0)
    assert.equal(calls.length, 0)
  })

  it('aborts before building when the remote package.json has no config.remoteName', async () => {
    fs.writeFileSync(path.join(worktree, 'remotes/telehealth-remote/package.json'), '{"name":"telehealth-remote"}')
    const { deps: d, exited } = deps()
    await runStack(worktree, d)
    assert.equal(await exited, 1)
    assert.match(stderr.text(), /has no config\.remoteName/)
    assert.equal(calls.length, 0)
    assert.equal(fs.existsSync(lockFile()), false)
  })

  it('records its dev server process groups while running and drops the record on exit', async () => {
    const { deps: d, exited } = deps()
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()), 'stack file')
    const [record] = listChildGroups()
    assert.equal(listChildGroups().length, 1)
    assert.equal(record.slug, slug())
    assert.equal(record.worktreePath, worktree)
    assert.equal(record.supervisorPid, process.pid)
    assert.equal(record.bootTime, currentBootTime())
    const devServer = (pid: number) => ({ ...describeProcess(pid)!, role: 'devServer' })
    assert.deepEqual(record.children, [devServer(children[1].pid!), devServer(children[2].pid!)])
    assert.deepEqual(record.children.map((child) => child.pgid), [children[1].pid, children[2].pid])
    process.emit('SIGTERM')
    await exited
    await run
    assert.deepEqual(listChildGroups(), [])
  })

  it('reaps dev servers orphaned by a SIGKILLed supervisor before starting', async () => {
    const dead = realSpawn(process.execPath, ['-e', ''])
    await new Promise((resolve) => dead.on('exit', resolve))
    const orphan = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], {
      cwd: path.join(worktree, 'tools/storybook-host'),
      detached: true,
      stdio: 'ignore',
    })
    children.push(orphan)
    await waitFor(() => describeProcess(orphan.pid!) !== null, 'orphan visible to ps')
    writeChildGroups({
      slug: slug(),
      worktreePath: worktree,
      supervisorPid: dead.pid!,
      bootTime: currentBootTime(),
      children: [describeProcess(orphan.pid!)!],
    })

    const { deps: d, exited } = deps()
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()), 'stack file')
    await waitFor(() => !isAlive(orphan.pid!), 'orphan reaped')
    assert.match(stderr.text(), new RegExp(`stopped orphaned process group ${orphan.pid}`))
    process.emit('SIGTERM')
    await exited
    await run
  })

  it('names the missing package.json when the path is not an admin worktree', async () => {
    fs.rmSync(path.join(worktree, 'tools/storybook-host/package.json'))
    const { deps: d, exited } = deps()
    await runStack(worktree, d)
    assert.equal(await exited, 1)
    assert.match(stderr.text(), /tools\/storybook-host\/package\.json/)
    assert.equal(calls.length, 0)
  })

  it('surfaces a busy router port and stops', async () => {
    const { deps: d, exited } = deps({
      ensureRouter: async () => {
        throw new Error('Port 9123 is in use by another process')
      },
    })
    await runStack(worktree, d)
    assert.equal(await exited, 1)
    assert.match(stderr.text(), /Port 9123 is in use/)
    assert.equal(calls.length, 0)
  })

  for (const [label, ensureRoom, warning] of [
    ['there is no Whereby key', async () => null, /no Whereby API key/],
    [
      'Whereby is down',
      async () => {
        throw new Error('Whereby get failed (503): down')
      },
      /Whereby get failed \(503\): down/,
    ],
  ] as const) {
    it(`warns and falls back to the worktree's room config when ${label}`, async () => {
      const { deps: d, exited } = deps({ ensureRoom })
      const run = runStack(worktree, d)
      await waitFor(() => fs.existsSync(stackFile()), 'stack file')
      process.emit('SIGTERM')
      await exited
      await run
      assert.match(stderr.text(), warning)
      assert.match(stderr.text(), /falling back to the worktree's own \.env\.local room, which tsb does not lock/)
      assert.equal(calls[2].options.env?.STORYBOOK_WHEREBY_ROOM_URL, process.env.STORYBOOK_WHEREBY_ROOM_URL)
    })
  }

  it('warns once about a malformed room file across room cleanup and room setup', async () => {
    const restore = onMalformedRecord((file) => void stderr.write(`tsb: ignoring malformed state file ${file}\n`))
    try {
      const roomFile = path.join(tsbHome(), 'rooms', `${slug()}.json`)
      fs.mkdirSync(path.dirname(roomFile), { recursive: true })
      fs.writeFileSync(roomFile, '{oops')
      const roomUrl = 'https://jane-dev.whereby.com/tsb-room20616d12-e83c-4d32-b2f7-5b447d58e097'
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ meetingId: 'm9', roomUrl, hostRoomUrl: `${roomUrl}?roomKey=k`, endDate: '2099-01-01T00:00:00.000Z' }), { status: 201 })) as typeof fetch
      const wherebyDeps = { apiKey: 'k', fetch: fetchImpl }
      const { deps: d, exited } = deps({
        gcRooms: () => gcRooms({ ...wherebyDeps, worktreeLiveness: () => 'gone' }),
        ensureRoom: (roomSlug, worktreePath, extra) => ensureRoom(roomSlug, worktreePath, { ...wherebyDeps, ...extra }),
      })
      const run = runStack(worktree, d)
      await waitFor(() => fs.existsSync(stackFile()), 'stack file')
      process.emit('SIGTERM')
      await exited
      await run
      const mentions = stderr.text().split('\n').filter((line) => line.includes(`${slug()}.json`))
      assert.equal(mentions.length, 1, stderr.text())
      assert.match(mentions[0]!, /^tsb: moved malformed room file /)
    } finally {
      restore()
    }
  })

  it('aborts when the room guard refuses a non jane-dev room', async () => {
    const { deps: d, exited } = deps({
      ensureRoom: async () => {
        throw new RoomGuardRefusedError('Refusing room outside jane-dev.whereby.com')
      },
    })
    await runStack(worktree, d)
    assert.equal(await exited, 1)
    assert.match(stderr.text(), /Refusing room outside jane-dev\.whereby\.com/)
    assert.equal(calls.length, 1)
  })

  it('only warns when room cleanup fails', async () => {
    const { deps: d, exited } = deps({
      gcRooms: async () => {
        throw new Error('Failed to delete 1 stale room(s): a: boom')
      },
    })
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()), 'stack file')
    process.emit('SIGTERM')
    await exited
    await run
    assert.match(stderr.text(), /Failed to delete 1 stale room\(s\)/)
  })

  it('uses the branch name for the slug', async () => {
    execFileSync('git', ['init', '-q', '-b', 'TEL-1/demo', worktree])
    const { deps: d, exited } = deps()
    const run = runStack(worktree, d)
    const file = path.join(tsbHome(), 'stacks', `${slugFor(worktree, 'TEL-1/demo')}.json`)
    await waitFor(() => fs.existsSync(file), 'branch stack file')
    assert.equal((JSON.parse(fs.readFileSync(file, 'utf8')) as Stack).branch, 'TEL-1/demo')
    process.emit('SIGTERM')
    await exited
    await run
  })

  it('stops a dev server descendant that left its process group', async () => {
    const { deps: d, exited } = deps({ escapee: 'plain' })
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()) && escapees.length === 1, 'stack and escapee')
    process.emit('SIGTERM')
    await exited
    await run
    await waitFor(() => !isAlive(escapees[0].pid), 'escapee stopped')
    assert.deepEqual(listChildGroups(), [])
  })

  it('force-kills an escaped descendant on a second signal too', async () => {
    const { deps: d, exited } = deps({ escapee: 'plain', trapTerm: true })
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()) && escapees.length === 1, 'stack and escapee')
    process.emit('SIGINT')
    await waitFor(() => /ignored SIGTERM telehealth/.test(stderr.text()), 'teardown under way')
    process.emit('SIGINT')
    await exited
    await waitFor(() => !isAlive(escapees[0].pid), 'escapee stopped')
    await run
  })

  it('records escaped descendants while running so a later reap can find them', async () => {
    const { deps: d, exited } = deps({ escapee: 'plain', descendantPollMs: 50 })
    const run = runStack(worktree, d)
    await waitFor(() => escapees.length === 1, 'escapee')
    await waitFor(() => listChildGroups()[0]?.descendants?.some((child) => child.pid === escapees[0].pid) ?? false, 'recorded')
    assert.deepEqual(listChildGroups()[0].descendants, [describeProcess(escapees[0].pid)])
    process.emit('SIGTERM')
    await exited
    await run
  })

  it('leaves a descendant another process still uses running, and records it for tsb gc', async () => {
    const { deps: d, exited } = deps({ escapee: 'listen' })
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()) && escapees.length === 1, 'stack and escapee')
    sockets.push(await connect(escapees[0].port))
    process.emit('SIGTERM')
    await exited
    await run
    assert.ok(isAlive(escapees[0].pid), 'shared escapee was stopped')
    assert.match(stderr.text(), new RegExp(`tsb: left process group ${escapees[0].pid} running; another process still uses it`))
    const [record] = listChildGroups()
    assert.deepEqual({ children: record.children, descendants: record.descendants }, {
      children: [],
      descendants: [describeProcess(escapees[0].pid)],
    })
  })

  it('neither adopts nor records descendants when the boot time is unknown', async () => {
    const leftover = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], {
      cwd: path.join(worktree, 'remotes/telehealth-remote'),
      detached: true,
      stdio: 'ignore',
    })
    children.push(leftover)
    await waitFor(() => describeProcess(leftover.pid!) !== null, 'leftover visible to ps')
    const dead = realSpawn(process.execPath, ['-e', ''])
    await new Promise((resolve) => dead.on('exit', resolve))
    const descendant = describeProcess(leftover.pid!)!
    writeChildGroups({ slug: slug(), worktreePath: worktree, supervisorPid: dead.pid!, children: [], descendants: [descendant] })

    const { deps: d, exited } = deps({ reapOrphans: () => [], bootTime: () => undefined, escapee: 'plain', descendantPollMs: 20 })
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()) && escapees.length === 1, 'stack and escapee')
    await waitFor(() => listChildGroups()[0]?.children.length === 2, 'dev servers recorded')
    assert.deepEqual(listChildGroups()[0].descendants, [])
    process.emit('SIGTERM')
    await exited
    await run
    assert.ok(isAlive(leftover.pid!), 'unverifiable leftover was killed')
    const lines = stderr.text().split('\n')
    assert.deepEqual(lines.filter((line) => line.includes('boot time')), [
      `tsb: boot time unknown; dropping 1 recorded escaped process(es) of ${slug()} without stopping them`,
      `tsb: boot time unknown; not stopping escaped dev server processes of ${slug()}`,
    ])
  })

  it("adopts a previous run's leftover descendants and stops them once they are free", async () => {
    const leftover = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], {
      cwd: path.join(worktree, 'remotes/telehealth-remote'),
      detached: true,
      stdio: 'ignore',
    })
    children.push(leftover)
    await waitFor(() => describeProcess(leftover.pid!) !== null, 'leftover visible to ps')
    const dead = realSpawn(process.execPath, ['-e', ''])
    await new Promise((resolve) => dead.on('exit', resolve))
    const descendant = describeProcess(leftover.pid!)!
    const record = { slug: slug(), worktreePath: worktree, supervisorPid: dead.pid!, bootTime: currentBootTime() }
    writeChildGroups({ ...record, children: [], descendants: [descendant] })

    const { deps: d, exited } = deps({ reapOrphans: () => [] })
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()), 'stack file')
    assert.deepEqual(listChildGroups()[0].descendants, [descendant])
    assert.ok(isAlive(leftover.pid!))
    process.emit('SIGTERM')
    await exited
    await run
    await waitFor(() => !isAlive(leftover.pid!), 'leftover stopped')
  })

  it('removes slug locks of other worktrees whose supervisor is dead before starting', async () => {
    const dead = realSpawn(process.execPath, ['-e', ''])
    await new Promise((resolve) => dead.on('exit', resolve))
    const stale = path.join(tsbHome(), 'stacks', 'other-123456.lock')
    fs.mkdirSync(path.dirname(stale), { recursive: true })
    fs.writeFileSync(stale, `${dead.pid}\n`)
    const { deps: d, exited } = deps()
    const run = runStack(worktree, d)
    await waitFor(() => fs.existsSync(stackFile()), 'stack file')
    assert.equal(fs.existsSync(stale), false)
    process.emit('SIGTERM')
    await exited
    await run
  })
})

const LOCK_HOLDER = `
const { acquireSlugLock } = await import(${JSON.stringify(new URL('./slugLock.mts', import.meta.url).href)})
const release = acquireSlugLock(process.argv[1])
console.log('held')
setTimeout(release, 300)
`

async function connect(port: number): Promise<net.Socket> {
  const socket = net.connect(port, '127.0.0.1')
  await new Promise((resolve) => socket.once('connect', resolve))
  return socket
}

function stackOwnedBy(pid: number): Stack {
  return { ...staleStack(), supervisorPid: pid, supervisorStartedAt: describeProcess(pid)!.startedAt }
}

function staleStack(): Stack {
  return {
    slug: slug(),
    worktreePath: worktree,
    branch: null,
    supervisorPid: 0,
    supervisorStartedAt: 'never',
    storybookPort: 1,
    remotePort: 2,
    startedAt: '2026-01-01T00:00:00.000Z',
  }
}
