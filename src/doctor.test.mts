import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { run, type CliDeps } from './cli.mts'
import { formatChecks, runDoctor, type Check, type DoctorDeps } from './doctor.mts'

describe('runDoctor', () => {
  let worktree: string
  let savedKey: string | undefined

  beforeEach(() => {
    savedKey = process.env.WHEREBY_API_KEY
    delete process.env.WHEREBY_API_KEY
    worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-doctor-'))
    fs.mkdirSync(path.join(worktree, 'remotes', 'telehealth-remote'), { recursive: true })
    fs.mkdirSync(path.join(worktree, 'tools', 'storybook-host'), { recursive: true })
    fs.mkdirSync(path.join(worktree, 'node_modules'))
    fs.writeFileSync(path.join(worktree, 'remotes', 'telehealth-remote', 'package.json'), '{}')
    fs.writeFileSync(path.join(worktree, 'tools', 'storybook-host', 'package.json'), '{}')
    fs.writeFileSync(path.join(worktree, 'package.json'), JSON.stringify({ packageManager: 'pnpm@10.34.2', engines: { node: '^24.22.1' } }))
  })

  afterEach(() => {
    fs.rmSync(worktree, { recursive: true, force: true })
    if (savedKey === undefined) delete process.env.WHEREBY_API_KEY
    else process.env.WHEREBY_API_KEY = savedKey
  })

  const healthy = (overrides: DoctorDeps = {}): DoctorDeps => ({
    nodeVersion: '24.22.1',
    platform: 'darwin',
    exec: (command, args) => {
      if (command === 'pnpm') return '10.34.2\n'
      if (args[0] === 'find-generic-password') return 'key\n'
      return ''
    },
    lookup: async () => [{ address: '127.0.0.1' }],
    probePort: async () => 'free',
    env: {},
    ...overrides,
  })

  const check = async (name: RegExp, overrides: DoctorDeps = {}): Promise<Check> => {
    const found = (await runDoctor(worktree, healthy(overrides))).find((candidate) => name.test(candidate.name))
    assert.ok(found, `no check matching ${name}`)
    return found
  }

  it('passes every check on a healthy machine, in the documented order', async () => {
    const checks = await runDoctor(worktree, healthy())
    assert.ok(checks.every((candidate) => candidate.ok), formatChecks(checks))
    assert.deepEqual(
      checks.slice(0, 8).map((candidate) => candidate.level),
      ['fail', 'fail', 'fail', 'fail', 'fail', 'fail', 'warn', 'warn'],
    )
  })

  it('fails Node below 22.18 and tells the user to nvm install 24', async () => {
    const node = await check(/^Node/, { nodeVersion: '22.10.0' })
    assert.equal(node.ok, false)
    assert.equal(node.level, 'fail')
    assert.match(node.fix ?? '', /nvm install 24/)
    assert.equal((await check(/^Node/, { nodeVersion: '22.18.0' })).ok, true)
  })

  it('warns when the Node major differs from the admin repo engines', async () => {
    const engines = await check(/engines/i, { nodeVersion: '22.22.1' })
    assert.equal(engines.ok, false)
    assert.equal(engines.level, 'warn')
    assert.match(engines.detail, /24/)
  })

  it('fails when pnpm is missing or its major differs from packageManager', async () => {
    const missing = await check(/pnpm/, {
      exec: () => {
        throw Object.assign(new Error('spawn pnpm ENOENT'), { code: 'ENOENT' })
      },
    })
    assert.equal(missing.ok, false)
    assert.equal(missing.level, 'fail')
    const mismatch = await check(/pnpm/, { exec: () => '9.15.0\n' })
    assert.equal(mismatch.ok, false)
    assert.match(mismatch.detail, /10/)
    assert.equal((await check(/pnpm/, { exec: () => '10.1.0\n' })).ok, true)
  })

  it('fails outside an admin-app-module-federation worktree', async () => {
    fs.rmSync(path.join(worktree, 'tools', 'storybook-host', 'package.json'))
    const result = await check(/worktree/i)
    assert.equal(result.ok, false)
    assert.equal(result.level, 'fail')
  })

  it('fails without node_modules and suggests pnpm install', async () => {
    fs.rmSync(path.join(worktree, 'node_modules'), { recursive: true })
    const result = await check(/dependencies/i)
    assert.equal(result.ok, false)
    assert.match(result.fix ?? '', /pnpm install/)
  })

  it('fails when tsb-doctor.localhost does not resolve to loopback', async () => {
    const seen: string[] = []
    const result = await check(/localhost/i, {
      lookup: async (host) => {
        seen.push(host)
        return [{ address: '10.0.0.1' }]
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.level, 'fail')
    assert.deepEqual(seen, ['tsb-doctor.localhost'])
    assert.equal((await check(/localhost/i, { lookup: async () => [{ address: '::1' }] })).ok, true)
    assert.equal(
      (
        await check(/localhost/i, {
          lookup: async () => {
            throw new Error('ENOTFOUND')
          },
        })
      ).ok,
      false,
    )
  })

  it('accepts any 127.0.0.0/8 and IPv4-mapped loopback address', async () => {
    for (const address of ['127.0.1.1', '::ffff:127.0.0.1']) {
      assert.equal((await check(/localhost/i, { lookup: async () => [{ address }] })).ok, true, address)
    }
  })

  it('distinguishes a missing pnpm from a failing one', async () => {
    const failing = await check(/pnpm/, {
      exec: () => {
        throw new Error('timed out')
      },
    })
    assert.match(failing.detail, /failed: timed out/)
  })

  it('accepts port 9000 free or held by a tsb router, and fails when something else holds it', async () => {
    assert.equal((await check(/port/i, { probePort: async () => 'tsb' })).ok, true)
    const busy = await check(/port/i, { probePort: async () => 'busy' })
    assert.equal(busy.ok, false)
    assert.equal(busy.level, 'fail')
    assert.match(busy.fix ?? '', /stop `pnpm start` first/)
    assert.doesNotMatch(busy.fix ?? '', /TSB_PORT/)
  })

  it('probes TSB_PORT instead of a literal 9000', async () => {
    const ports: number[] = []
    await check(/port/i, {
      env: { TSB_PORT: '45123' },
      probePort: async (port) => {
        ports.push(port)
        return 'free'
      },
    })
    assert.deepEqual(ports, [45123])
  })

  it('warns, with both fixes, when no Whereby key exists', async () => {
    const result = await check(/whereby/i, {
      exec: (command) => {
        if (command === 'pnpm') return '10.34.2'
        throw new Error('item not found')
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.level, 'warn')
    assert.equal(result.detail, "not found; tsb falls back to the worktree's own .env.local room, which tsb does not lock")
    assert.match(result.fix ?? '', /security add-generic-password -s tsb-whereby/)
    assert.match(result.fix ?? '', /WHEREBY_API_KEY/)
  })

  it('warns instead of throwing when the macOS security binary is missing', async () => {
    const enoent = Object.assign(new Error('spawn security ENOENT'), { code: 'ENOENT' })
    const result = await check(/security/i, {
      exec: (command) => {
        if (command === 'pnpm') return '10.34.2'
        throw enoent
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.level, 'warn')
    assert.match(result.fix ?? '', /WHEREBY_API_KEY/)
  })

  it('warns on non-macOS platforms without invoking security', async () => {
    const result = await check(/security/i, { platform: 'linux' })
    assert.equal(result.ok, false)
    assert.equal(result.level, 'warn')
  })
})

describe('formatChecks', () => {
  it('prints one line per check with ok, warn or FAIL, detail and fix', () => {
    const text = formatChecks([
      { name: 'A', level: 'fail', ok: true, detail: 'fine' },
      { name: 'B', level: 'warn', ok: false, detail: 'meh', fix: 'do x' },
      { name: 'C', level: 'fail', ok: false, detail: 'bad', fix: 'do y' },
    ])
    assert.deepEqual(text.trimEnd().split('\n'), ['ok    A: fine', 'warn  B: meh (fix: do x)', 'FAIL  C: bad (fix: do y)'])
  })
})

describe('tsb doctor and start', () => {
  let out: string
  let err: string
  let exitCode: number | undefined
  let started: string[]

  beforeEach(() => {
    out = ''
    err = ''
    exitCode = undefined
    started = []
  })

  const cliDeps = (checks: Check[]): CliDeps => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    stdout.on('data', (chunk) => (out += chunk))
    stderr.on('data', (chunk) => (err += chunk))
    return {
      stdout,
      stderr,
      exit: (code) => {
        exitCode = code
      },
      readLiveStacks: () => [],
      readRoom: () => null,
      readPortRecord: () => null,
      removePortRecord: () => {},
      gcPortRecords: () => [],
      reapOrphans: () => [],
      reclaimStaleLocks: () => [],
      kill: () => {},
      stackLiveness: () => 'dead',
      probeRouter: async () => ({ state: 'free' }),
      deleteRoom: async () => {},
      gcRooms: async () => [],
      runStack: async (dir) => void started.push(dir),
      runDoctor: async () => checks,
      gitToplevel: (dir) => `${dir}/top`,
      upsertLaunchConfig: () => 'x',
      cwd: () => '/cwd',
      env: {},
      now: () => 0,
      worktreeSlug: () => 'x-111111',
      startDetached: async () => 0,
      readStartStatus: () => null,
      sleep: async () => {},
      stopWaitMs: 0,
    }
  }

  const failing: Check = { name: 'Node', level: 'fail', ok: false, detail: 'v22.10.0', fix: 'nvm install 24' }
  const warning: Check = { name: 'Whereby API key', level: 'warn', ok: false, detail: 'missing', fix: 'set it' }
  const passing: Check = { name: 'pnpm', level: 'fail', ok: true, detail: '10.34.2' }

  it('doctor exits 1 when a fail check is not ok', async () => {
    await run(['doctor'], cliDeps([passing, failing]))
    assert.equal(exitCode, 1)
    assert.match(out, /FAIL {2}Node/)
  })

  it('doctor exits 0 when only warn checks fail', async () => {
    await run(['doctor', '--dir', '/d'], cliDeps([passing, warning]))
    assert.equal(exitCode, undefined)
    assert.match(out, /warn {2}Whereby API key/)
  })

  it('start aborts with the doctor output when a fail check is not ok', async () => {
    await run(['start'], cliDeps([failing]))
    assert.equal(exitCode, 1)
    assert.deepEqual(started, [])
    assert.match(err, /FAIL {2}Node: v22.10.0 \(fix: nvm install 24\)/)
  })

  it('start proceeds when only warn checks fail', async () => {
    await run(['start'], cliDeps([passing, warning]))
    assert.equal(exitCode, undefined)
    assert.deepEqual(started, ['/cwd/top'])
  })
})
