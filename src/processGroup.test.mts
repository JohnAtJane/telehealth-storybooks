import assert from 'node:assert/strict'
import { spawn as realSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, it, mock } from 'node:test'
import { flushOutput, KILL_GRACE_MS, KILL_WAIT_MS, killGroup, liveGroupLeaders, OUTPUT_FLUSH_MS, spawnPrefixed } from './processGroup.mts'

const GRANDPARENT = (trapTerm: boolean, holdPipes = false) => `
const { spawn } = require('node:child_process')
const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(trapTerm ? "process.on('SIGTERM', () => {}); setInterval(() => {}, 1e3)" : 'setInterval(() => {}, 1e3)')}], { stdio: '${holdPipes ? 'inherit' : 'ignore'}' })
${trapTerm ? "process.on('SIGTERM', () => {})" : ''}
console.log('grandchild ' + grandchild.pid)
setInterval(() => {}, 1e3)
`

let spawned: ChildProcess[] = []

function nodeScript(script: string) {
  return (_command: string, _args: string[], options: SpawnOptions) => {
    const child = realSpawn(process.execPath, ['-e', script], options)
    spawned.push(child)
    return child
  }
}

function capture() {
  const stream = new PassThrough()
  let text = ''
  stream.on('data', (chunk) => (text += chunk))
  return Object.assign(stream, { text: () => text })
}

function start(script: string) {
  const stdout = capture()
  const stderr = capture()
  const started = spawnPrefixed({ spawn: nodeScript(script), name: 'x', args: [], cwd: process.cwd(), env: { ...process.env }, stdout, stderr })
  return { ...started, stdout, stderr }
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function grandchildPid(stdout: { text: () => string }): Promise<number> {
  while (!/grandchild (\d+)/.test(stdout.text())) await new Promise((resolve) => setTimeout(resolve, 20))
  return Number(stdout.text().match(/grandchild (\d+)/)![1])
}

afterEach(() => {
  for (const child of spawned) {
    try {
      process.kill(-child.pid!, 'SIGKILL')
    } catch {}
  }
  spawned = []
})

describe('spawnPrefixed', () => {
  it('prefixes every stdout and stderr line, including a final unterminated one', async () => {
    const { child, stdout, stderr, outputDone } = start(
      "console.log('a\\nb'); console.error('c'); process.stdout.write('tail'); process.exit(1)",
    )
    const [code] = await once(child, 'exit')
    assert.equal(code, 1)
    await outputDone
    assert.equal(stdout.text(), '[x] a\n[x] b\n[x] tail\n')
    assert.equal(stderr.text(), '[x] c\n')
  })

  it('flushes the last lines of a child that writes then exits', async () => {
    const started = start("process.stdout.write('line\\n'.repeat(5000)); process.exitCode = 1")
    await once(started.child, 'exit')
    await flushOutput(started)
    assert.equal(started.stdout.text().match(/\[x\] line\n/g)?.length, 5000)
  })

  it('stops waiting for output after 2s when a grandchild keeps the pipes open', async () => {
    const started = start(`${GRANDPARENT(false, true)}; setTimeout(() => process.exit(0), 100)`)
    await once(started.child, 'exit')
    const began = Date.now()
    await flushOutput(started)
    const waited = Date.now() - began
    assert.ok(waited >= OUTPUT_FLUSH_MS - 100 && waited < OUTPUT_FLUSH_MS + KILL_GRACE_MS, `waited ${waited}ms`)
    await killGroup(started.child)
  })
})

describe('killGroup', () => {
  it('kills the child and its grandchildren', async () => {
    const { child, stdout } = start(GRANDPARENT(false))
    const grandchild = await grandchildPid(stdout)
    await killGroup(child)
    assert.ok(!isAlive(child.pid!))
    assert.ok(!isAlive(grandchild))
  })

  it('escalates to SIGKILL when the group ignores SIGTERM', async () => {
    const { child, stdout } = start(GRANDPARENT(true))
    const grandchild = await grandchildPid(stdout)
    const began = Date.now()
    await killGroup(child)
    assert.ok(Date.now() - began >= KILL_GRACE_MS - 100, 'killed before the grace period')
    assert.ok(!isAlive(child.pid!))
    assert.ok(!isAlive(grandchild))
  })

  it('gives up 2s after SIGKILL on an unkillable group and warns', async () => {
    const signals: (string | number | undefined)[] = []
    mock.method(process, 'kill', (_pid: number, signal?: string | number) => {
      signals.push(signal)
      return true
    })
    const warnings: string[] = []
    const began = Date.now()
    try {
      await killGroup({ pid: 424242 } as ChildProcess, { warn: (line) => warnings.push(line), graceMs: 50 })
    } finally {
      mock.restoreAll()
    }
    const waited = Date.now() - began
    assert.ok(waited >= KILL_WAIT_MS && waited < KILL_WAIT_MS + KILL_GRACE_MS, `waited ${waited}ms`)
    assert.ok(signals.includes('SIGTERM') && signals.includes('SIGKILL'))
    assert.deepEqual(warnings, ['process group 424242 still alive 2s after SIGKILL'])
  })

  it('passes the given env through untouched', async () => {
    const stdout = capture()
    const started = spawnPrefixed({
      spawn: nodeScript('console.log(JSON.stringify(Object.keys(process.env).filter((k) => k.startsWith("ONLY_"))))'),
      name: 'x',
      args: [],
      cwd: process.cwd(),
      env: { ONLY_THIS: '1' },
      stdout,
      stderr: capture(),
    })
    await started.outputDone
    assert.equal(stdout.text(), '[x] ["ONLY_THIS"]\n')
  })

  it('is a no-op for a group that is already gone', async () => {
    const { child } = start('')
    await once(child, 'exit')
    await killGroup(child)
  })
})

describe('liveGroupLeaders', () => {
  it('lists only children that have not exited, so a reused pid never seeds a walk', async () => {
    const live = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'])
    const done = realSpawn(process.execPath, ['-e', ''])
    await once(done, 'exit')
    const neverStarted = { pid: undefined, exitCode: null, signalCode: null } as unknown as ChildProcess
    try {
      assert.deepEqual(liveGroupLeaders([live, done, neverStarted]), [live.pid])
    } finally {
      live.kill('SIGKILL')
    }
  })
})
