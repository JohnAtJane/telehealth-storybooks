import assert from 'node:assert/strict'
import { spawn as realSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { SUPERVISE_SCRIPT, startDetached, type DetachDeps } from './detach.mts'
import { logFileOf } from './logs.mts'
import type { Check } from './doctor.mts'
import type { RouterHealth } from './health.mts'
import { describeProcess } from './processIdentity.mts'
import { isAlive, tsbHome, writeStack, writeStartStatus, type StackLiveness } from './state.mts'

const STATE = fileURLToPath(new URL('./state.mts', import.meta.url))
const IDENTITY = fileURLToPath(new URL('./processIdentity.mts', import.meta.url))
const SLUG = 'feat-a-123456'

const FAKE_SUPERVISOR = `
import { writeStack, writeStartStatus } from ${JSON.stringify(STATE)}
import { describeProcess } from ${JSON.stringify(IDENTITY)}
const [mode, worktreePath, slug] = process.argv.slice(1)
const base = { slug, worktreePath, url: 'http://' + slug + '.localhost:9123', supervisorPid: process.pid, supervisorStartedAt: describeProcess(process.pid).startedAt }
const status = (state, extra = {}) => writeStartStatus({ ...base, state, ...extra, updatedAt: new Date().toISOString() })
const stay = () => setInterval(() => {}, 1000)
console.log('supervisor output for ' + slug)
if (mode === 'ready') {
  status('starting')
  setTimeout(() => {
    writeStack({ slug, worktreePath, branch: 'feat/a', supervisorPid: process.pid, supervisorStartedAt: base.supervisorStartedAt, storybookPort: 1, remotePort: 2, startedAt: new Date().toISOString() })
    status('ready')
  }, 100)
  stay()
} else if (mode === 'fail-status') {
  status('starting')
  console.error('tsb: an earlier warning')
  status('failed', { reason: 'build failed with code 3', exitCode: 3 })
  process.exit(3)
} else if (mode === 'fail-log') {
  console.error('tsb: room cleanup failed: boom')
  console.error('tsb: TSB_PORT=1 is only for tests')
  process.exit(1)
} else if (mode === 'crash') {
  process.exit(7)
} else if (mode === 'lose-to-starting' || mode === 'lose-to-running') {
  const winner = { ...base, supervisorPid: process.ppid, supervisorStartedAt: describeProcess(process.ppid).startedAt }
  if (mode === 'lose-to-running') writeStack({ slug: 'winner-654321', worktreePath, branch: 'feat/a', supervisorPid: winner.supervisorPid, supervisorStartedAt: winner.supervisorStartedAt, storybookPort: 1, remotePort: 2, startedAt: new Date().toISOString() })
  else writeStartStatus({ ...winner, state: 'starting', updatedAt: new Date().toISOString() })
  console.error('tsb: tsb is already running for this worktree: ' + base.url)
  process.exit(1)
} else if (mode === 'hang') {
  status('starting')
  process.on('SIGTERM', () => {
    status('failed', { reason: 'stopped with exit code 143 before the stack was ready', exitCode: 143 })
    process.exit(143)
  })
  stay()
}
`

type Mode = 'ready' | 'fail-status' | 'fail-log' | 'crash' | 'hang' | 'lose-to-starting' | 'lose-to-running'

const originalHome = process.env.TSB_HOME
const originalPort = process.env.TSB_PORT
const originalAllow = process.env.TSB_ALLOW_TEST_PORT
let worktree: string
let out: string
let err: string
let spawned: { args: string[]; options: SpawnOptions; child: ChildProcess }[]
let extraPids: number[]
let interrupt: () => void
let health: RouterHealth

function fakeSpawn(mode: Mode) {
  return (_command: string, args: string[], options: SpawnOptions): ChildProcess => {
    const child = realSpawn(process.execPath, ['--input-type=module', '-e', FAKE_SUPERVISOR, mode, args.at(-2)!, args.at(-1)!], options)
    spawned.push({ args, options, child })
    return child
  }
}

function deps(mode: Mode, overrides: DetachDeps = {}): DetachDeps {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  stdout.on('data', (chunk) => (out += chunk))
  stderr.on('data', (chunk) => (err += chunk))
  return {
    spawn: fakeSpawn(mode),
    runDoctor: async () => [],
    probeRouter: async () => health,
    worktreeSlug: () => SLUG,
    onInterrupt: (handler) => {
      interrupt = handler
      return () => (interrupt = () => assert.fail('interrupt handler still registered'))
    },
    pollMs: 20,
    readyTimeoutMs: 10_000,
    stdout,
    stderr,
    ...overrides,
  }
}

async function waitFor(check: () => boolean, label: string) {
  const deadline = Date.now() + 10_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

beforeEach(() => {
  process.env.TSB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-detach-'))
  process.env.TSB_PORT = '9123'
  worktree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-detach-wt-')))
  out = ''
  err = ''
  spawned = []
  extraPids = []
  interrupt = () => assert.fail('no interrupt handler')
  health = { state: 'tsb', pid: 1 }
})

afterEach(() => {
  for (const pid of [...spawned.map(({ child }) => child.pid!), ...extraPids]) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }
  fs.rmSync(tsbHome(), { recursive: true, force: true })
  fs.rmSync(worktree, { recursive: true, force: true })
  for (const [key, value] of [
    ['TSB_HOME', originalHome],
    ['TSB_PORT', originalPort],
    ['TSB_ALLOW_TEST_PORT', originalAllow],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const logFile = () => logFileOf(SLUG)

describe('startDetached', () => {
  it('spawns the supervisor detached with output in a private log, and exits 0 once it is ready', async () => {
    assert.equal(await startDetached(worktree, deps('ready')), 0)
    const [{ args, options, child }] = spawned
    assert.deepEqual(args.slice(-3), [SUPERVISE_SCRIPT, worktree, SLUG])
    assert.equal(options.detached, true)
    assert.equal(options.cwd, tsbHome())
    assert.ok(isAlive(child.pid!), 'the supervisor did not outlive the wait')
    assert.equal(
      out,
      `tsb: ${SLUG} is ready at http://${SLUG}.localhost:9123 and http://localhost:1\n` +
        `tsb: running detached (supervisor pid ${child.pid})${`; log: ${logFile()}`}; stop it with: tsb stop --dir ${worktree}\n`,
    )
    assert.equal(err, '')
    await waitFor(() => fs.readFileSync(logFile(), 'utf8').includes(`supervisor output for ${SLUG}`), 'log output')
    assert.equal(fs.statSync(logFile()).mode & 0o777, 0o600)
    assert.equal(fs.statSync(path.dirname(logFile())).mode & 0o777, 0o700)
  })

  it('waits for the router to answer its health check before reporting ready', async () => {
    health = { state: 'free' }
    let answered = false
    const started = startDetached(worktree, deps('ready')).then((code) => ((answered = true), code))
    await waitFor(() => fs.existsSync(path.join(tsbHome(), 'stacks', `${SLUG}.json`)), 'stack file')
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(answered, false)
    health = { state: 'tsb', pid: 1 }
    assert.equal(await started, 0)
  })

  it('exits 1 with the failure the supervisor reported and the log path', async () => {
    assert.equal(await startDetached(worktree, deps('fail-status')), 1)
    assert.equal(err, `tsb: build failed with code 3\ntsb: see ${logFile()}\n`)
    assert.equal(out, '')
  })

  it('reports the last tsb line of this run when the supervisor fails before it claims the slug', async () => {
    fs.mkdirSync(path.dirname(logFile()), { recursive: true })
    fs.writeFileSync(logFile(), 'tsb: a line from an earlier run\n')
    assert.equal(await startDetached(worktree, deps('fail-log')), 1)
    assert.equal(err, `tsb: TSB_PORT=1 is only for tests\ntsb: see ${logFile()}\n`)
  })

  it('names the exit code when the supervisor dies without a word', async () => {
    assert.equal(await startDetached(worktree, deps('crash')), 1)
    assert.match(err, new RegExp(`^tsb: the supervisor \\(pid ${spawned[0]!.child.pid}\\) exited with code 7 before the stack was ready\n`))
  })

  it('times out after the ready timeout, leaving the supervisor running and saying how to stop it', async () => {
    assert.equal(await startDetached(worktree, deps('hang', { readyTimeoutMs: 300 })), 1)
    const pid = spawned[0]!.child.pid!
    assert.ok(isAlive(pid), 'the supervisor was stopped on timeout')
    assert.equal(
      err,
      `tsb: ${SLUG} is not ready after 0.3s; its supervisor (pid ${pid}) is still running; log: ${logFile()}\n` +
        `tsb: stop it with: tsb stop --dir ${worktree}\n`,
    )
  })

  it('stops the supervisor it started when interrupted before the stack is ready', async () => {
    const started = startDetached(worktree, deps('hang'))
    await waitFor(() => fs.existsSync(path.join(tsbHome(), 'status', `${SLUG}.json`)), 'starting status')
    interrupt()
    assert.equal(await started, 130)
    const pid = spawned[0]!.child.pid!
    await waitFor(() => !isAlive(pid), 'supervisor exit')
    assert.equal(err, `tsb: interrupted before ${SLUG} was ready; stopping its supervisor (pid ${pid})\n`)
  })

  it('prints the running stack and starts nothing when the worktree already has one', async () => {
    writeStack({
      slug: 'old-branch-123456',
      worktreePath: worktree,
      branch: 'old',
      supervisorPid: process.pid,
      supervisorStartedAt: describeProcess(process.pid)!.startedAt,
      storybookPort: 1,
      remotePort: 2,
      startedAt: new Date().toISOString(),
    })
    assert.equal(await startDetached(worktree, deps('ready', { runDoctor: async () => assert.fail('ran doctor') })), 0)
    assert.equal(out, 'tsb: old-branch-123456 is already running at http://old-branch-123456.localhost:9123 and http://localhost:1\n')
    assert.deepEqual(spawned, [])
  })

  it('waits on a supervisor that is already starting this slug, and leaves it running when interrupted', async () => {
    const other = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { detached: true, stdio: 'ignore' })
    extraPids.push(other.pid!)
    await waitFor(() => describeProcess(other.pid!) !== null, 'other supervisor')
    writeStartStatus({
      slug: SLUG,
      worktreePath: worktree,
      url: 'u',
      supervisorPid: other.pid!,
      supervisorStartedAt: describeProcess(other.pid!)!.startedAt,
      state: 'starting',
      updatedAt: new Date().toISOString(),
    })
    const started = startDetached(worktree, deps('ready', { runDoctor: async () => assert.fail('ran doctor') }))
    await waitFor(() => err.includes('waiting for it'), 'attach message')
    interrupt()
    assert.equal(await started, 130)
    assert.deepEqual(spawned, [])
    assert.ok(isAlive(other.pid!), 'stopped a supervisor it did not start')
    assert.equal(
      err,
      `tsb: ${SLUG} is already starting (supervisor pid ${other.pid}); waiting for it\n` +
        `tsb: stopped waiting; ${SLUG} is still starting under supervisor pid ${other.pid}, which this command did not start\n`,
    )
  })

  const startingOther = async () => {
    const other = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { detached: true, stdio: 'ignore' })
    extraPids.push(other.pid!)
    await waitFor(() => describeProcess(other.pid!) !== null, 'other supervisor')
    const status = {
      slug: SLUG,
      worktreePath: worktree,
      url: 'u',
      supervisorPid: other.pid!,
      supervisorStartedAt: describeProcess(other.pid!)!.startedAt,
      state: 'starting' as const,
      updatedAt: new Date().toISOString(),
    }
    writeStartStatus(status)
    return { other, status }
  }

  it('says nothing new reached the log of a supervisor it waits on, hedging where its output went', async () => {
    await startingOther()
    fs.mkdirSync(path.dirname(logFile()), { recursive: true })
    fs.writeFileSync(logFile(), 'tsb: an older run\n')
    assert.equal(await startDetached(worktree, deps('ready', { readyTimeoutMs: 200 })), 1)
    assert.ok(err.includes(`is still running; nothing new in ${logFile()}; if it was started in the foreground, its output is in that terminal\n`), err)
    assert.doesNotMatch(err, /log: /)
  })

  it("names the slug's log when a supervisor it waits on writes there and then fails", async () => {
    const { other, status } = await startingOther()
    const failing = startDetached(worktree, deps('ready'))
    await waitFor(() => err.includes('waiting for it'), 'attach message')
    fs.mkdirSync(path.dirname(logFile()), { recursive: true })
    fs.appendFileSync(logFile(), 'tsb: build failed with code 3\n')
    writeStartStatus({ ...status, state: 'failed', reason: 'build failed with code 3', exitCode: 3 })
    assert.equal(await failing, 1)
    assert.ok(err.endsWith(`tsb: build failed with code 3\ntsb: see ${logFile()}\n`), err)
    assert.deepEqual(spawned, [])
    assert.ok(isAlive(other.pid!))
  })

  it('hedges where the output went when a supervisor it waits on fails without writing its log', async () => {
    const { status } = await startingOther()
    const failing = startDetached(worktree, deps('ready'))
    await waitFor(() => err.includes('waiting for it'), 'attach message')
    writeStartStatus({ ...status, state: 'failed', reason: 'build failed with code 3', exitCode: 3 })
    assert.equal(await failing, 1)
    assert.ok(err.endsWith(`tsb: build failed with code 3\ntsb: nothing new in ${logFile()}; if ${SLUG} was started in the foreground, its output is in that terminal\n`), err)
  })

  it('stops waiting as soon as the supervisor it waits on dies, even when its pid is reused', async () => {
    const { other } = await startingOther()
    let reused = false
    const liveness = (): StackLiveness => (reused ? 'dead' : 'alive')
    const waiting = startDetached(worktree, deps('ready', { liveness, readyTimeoutMs: 60_000 }))
    await waitFor(() => err.includes('waiting for it'), 'attach message')
    reused = true
    assert.equal(await waiting, 1)
    assert.ok(isAlive(other.pid!), 'the reused pid is still alive')
    assert.ok(err.includes(`the supervisor (pid ${other.pid}) exited before the stack was ready`), err)
    assert.deepEqual(spawned, [])
  })

  it('waits on the supervisor that won a concurrent start of the same worktree instead of failing', async () => {
    const started = startDetached(worktree, deps('lose-to-starting'))
    await waitFor(() => err.includes(`is being started by supervisor pid ${process.pid}`), 'switch to the winner')
    writeStack({
      slug: SLUG,
      worktreePath: worktree,
      branch: 'feat/a',
      supervisorPid: process.pid,
      supervisorStartedAt: describeProcess(process.pid)!.startedAt,
      storybookPort: 1,
      remotePort: 2,
      startedAt: new Date().toISOString(),
    })
    writeStartStatus({ slug: SLUG, worktreePath: worktree, url: 'u', supervisorPid: process.pid, supervisorStartedAt: describeProcess(process.pid)!.startedAt, state: 'ready', updatedAt: '' })
    assert.equal(await started, 0)
    assert.match(out, new RegExp(`^tsb: ${SLUG} is ready at http://${SLUG}\\.localhost:9123 and http://localhost:1\n`))
    assert.equal(err, `tsb: ${SLUG} is being started by supervisor pid ${process.pid}; waiting for it\n`)
  })

  it('reports already running, exit 0, when a concurrent start won and is already ready', async () => {
    assert.equal(await startDetached(worktree, deps('lose-to-running')), 0)
    assert.equal(out, 'tsb: winner-654321 is already running at http://winner-654321.localhost:9123 and http://localhost:1\n')
    assert.equal(err, '')
  })

  it('exits 1 with the doctor report and spawns nothing when a FAIL check fails', async () => {
    const failing: Check[] = [{ name: 'Node', level: 'fail', ok: false, detail: 'too old', fix: 'upgrade' }]
    assert.equal(await startDetached(worktree, deps('ready', { runDoctor: async () => failing })), 1)
    assert.match(err, /FAIL\s+Node/)
    assert.deepEqual(spawned, [])
  })

  it('runs the real supervisor entry point and reports its failure from the log', async () => {
    process.env.TSB_ALLOW_TEST_PORT = '1'
    const { spawn: _fake, ...real } = deps('ready')
    assert.equal(await startDetached(worktree, real), 1)
    assert.equal(err, `tsb: ${worktree} is not an admin-app-module-federation worktree: missing remotes/telehealth-remote/package.json\ntsb: see ${logFile()}\n`)
  })
})
