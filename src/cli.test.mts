import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { formatUptime, parseArgs, run, UsageError, type CliDeps } from './cli.mts'
import type { RouterHealth } from './health.mts'
import type { Stack, StackLiveness, StartStatus } from './state.mts'

describe('parseArgs', () => {
  it('parses every command', () => {
    assert.deepEqual(parseArgs(['start']), { name: 'start', dir: undefined, detach: false })
    assert.deepEqual(parseArgs(['start', '--dir', '/x']), { name: 'start', dir: '/x', detach: false })
    assert.deepEqual(parseArgs(['start', '--detach', '--dir', '/x']), { name: 'start', dir: '/x', detach: true })
    assert.deepEqual(parseArgs(['url']), { name: 'url', target: { dir: undefined }, story: undefined, localhost: false })
    assert.deepEqual(parseArgs(['url', '--story', 'a--b', '--dir', '/x']), { name: 'url', target: { dir: '/x' }, story: 'a--b', localhost: false })
    assert.deepEqual(parseArgs(['url', '--localhost', 'a-111111']), { name: 'url', target: { slug: 'a-111111' }, story: undefined, localhost: true })
    assert.deepEqual(parseArgs(['url', '--localhost', '--dir', '/x', '--story', 'a--b']), { name: 'url', target: { dir: '/x' }, story: 'a--b', localhost: true })
    assert.deepEqual(parseArgs(['doctor']), { name: 'doctor', dir: undefined })
    assert.deepEqual(parseArgs(['doctor', '--dir', '/x']), { name: 'doctor', dir: '/x' })
    assert.deepEqual(parseArgs(['ls']), { name: 'ls', json: false })
    assert.deepEqual(parseArgs(['ls', '--json']), { name: 'ls', json: true })
    assert.deepEqual(parseArgs(['stop', 'a-111111']), { name: 'stop', target: { slug: 'a-111111' }, purge: false })
    assert.deepEqual(parseArgs(['stop', '--purge', 'a-111111']), { name: 'stop', target: { slug: 'a-111111' }, purge: true })
    assert.deepEqual(parseArgs(['stop', '--dir', '/x', '--purge']), { name: 'stop', target: { dir: '/x' }, purge: true })
    assert.deepEqual(parseArgs(['stop']), { name: 'stop', target: { dir: undefined }, purge: false })
    assert.deepEqual(parseArgs(['room', 'a-111111']), { name: 'room', target: { slug: 'a-111111' }, json: false })
    assert.deepEqual(parseArgs(['room', '--json', 'a-111111']), { name: 'room', target: { slug: 'a-111111' }, json: true })
    assert.deepEqual(parseArgs(['room', '--dir', '/x', '--json']), { name: 'room', target: { dir: '/x' }, json: true })
    assert.deepEqual(parseArgs(['room']), { name: 'room', target: { dir: undefined }, json: false })
    assert.deepEqual(parseArgs(['gc']), { name: 'gc' })
    assert.deepEqual(parseArgs(['router', 'stop']), { name: 'router-stop' })
    assert.deepEqual(parseArgs(['launch-config', '--dir', '/x']), { name: 'launch-config', dir: '/x' })
  })

  it('rejects unknown commands, missing and extra arguments', () => {
    for (const argv of [
      [],
      ['nope'],
      ['room', '--dir'],
      ['room', 'a-111111', 'b-222222'],
      ['router'],
      ['router', 'start'],
      ['start', '--dir'],
      ['start', '--detach', '--detach'],
      ['start', '--json'],
      ['ls', 'x'],
      ['stop', 'a', '--bogus'],
      ['stop', 'a-111111', '--dir', '/x'],
      ['stop', 'a-111111', 'b-222222'],
      ['url', '--story'],
      ['url', '--story', ''],
      ['url', 'x'],
      ['url', '--localhost', '--localhost'],
      ['url', 'a-111111', '--dir', '/x'],
      ['room', 'a-111111', '--dir', '/x'],
      ['doctor', '--detach'],
    ]) {
      assert.throws(() => parseArgs(argv), /Usage|Unknown/, argv.join(' '))
    }
  })

  it('rejects slugs tsb could not have produced', () => {
    for (const argv of [['stop', '../x-abcdef'], ['stop', '--purge', 'Nope'], ['room', 'a/b-abcdef'], ['room', 'a']]) {
      assert.throws(() => parseArgs(argv), (error: Error) => error instanceof UsageError && /Invalid slug/.test(error.message), argv.join(' '))
    }
  })
})

describe('formatUptime', () => {
  it('humanises durations', () => {
    assert.equal(formatUptime(5_000), '5s')
    assert.equal(formatUptime(3 * 60_000 + 9_000), '3m')
    assert.equal(formatUptime((2 * 60 + 5) * 60_000), '2h 5m')
    assert.equal(formatUptime((26 * 60 + 1) * 60_000), '1d 2h')
  })
})

describe('run', () => {
  let home: string
  let out: string
  let err: string
  let exitCode: number | undefined
  let killed: [number, string][]
  let liveness: Map<number, StackLiveness>
  let health: RouterHealth
  let stacks: Stack[]
  let slugs: Map<string, string>
  let statuses: Map<string, StartStatus>
  let removedPorts: string[]

  const stack = (slug: string, pid: number): Stack => ({
    slug,
    worktreePath: `/w/${slug}`,
    branch: 'feat/a',
    supervisorPid: pid,
    supervisorStartedAt: 'Mon Jan 5 10:00:00 2026',
    storybookPort: 51000 + pid,
    remotePort: 52000 + pid,
    startedAt: new Date(Date.now() - 125 * 60_000).toISOString(),
  })

  function deps(overrides: Partial<CliDeps> = {}): CliDeps {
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
      readLiveStacks: () => stacks,
      readRoom: () => null,
      readPortRecord: () => null,
      removePortRecord: (slug) => void removedPorts.push(slug),
      gcPortRecords: () => [],
      kill: (pid, signal) => {
        killed.push([pid, signal])
        liveness.set(pid, 'dead')
      },
      stackLiveness: (candidate) => liveness.get(candidate.supervisorPid) ?? 'alive',
      probeRouter: async () => health,
      deleteRoom: async () => {},
      gcRooms: async () => [],
      reapOrphans: () => [],
      reclaimStaleLocks: () => [],
      runStack: async () => {},
      runDoctor: async () => [],
      gitToplevel: (dir) => (dir === '/not-git' ? null : `${dir}/top`),
      upsertLaunchConfig: () => 'tsb-x',
      cwd: () => '/cwd',
      env: {},
      now: () => Date.now(),
      worktreeSlug: (worktree) => slugs.get(worktree) ?? 'other-999999',
      startDetached: async () => 0,
      readStartStatus: (slug) => statuses.get(slug) ?? null,
      sleep: async () => {},
      stopWaitMs: 1000,
      ...overrides,
    }
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-cli-'))
    out = ''
    err = ''
    exitCode = undefined
    killed = []
    liveness = new Map()
    health = { state: 'free' }
    stacks = []
    slugs = new Map([['/cwd/top', 'a-111111'], ['/d/top', 'd-444444']])
    statuses = new Map()
    removedPorts = []
  })

  afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

  it('prints usage and exits 2 on bad arguments', async () => {
    await run(['nope'], deps())
    assert.equal(exitCode, 2)
    assert.match(err, /Usage/)
  })

  it('start resolves the git toplevel of --dir, defaulting to cwd', async () => {
    const seen: string[] = []
    await run(['start', '--dir', '/d'], deps({ runStack: async (dir) => void seen.push(dir) }))
    await run(['start'], deps({ runStack: async (dir) => void seen.push(dir) }))
    assert.deepEqual(seen, ['/d/top', '/cwd/top'])
  })

  it('start exits 1 outside a git repository', async () => {
    await run(['start', '--dir', '/not-git'], deps())
    assert.equal(exitCode, 1)
    assert.match(err, /not inside a git repository/)
  })

  it('ls prints columns with router url, uptime and room', async () => {
    stacks = [stack('feat-a-111111', 1), stack('b-222222', 2)]
    const room = { slug: 'feat-a-111111', worktreePath: '', meetingId: '1', roomUrl: 'https://jane-dev.whereby.com/tsb-feat-a-111111-0123456789abcdef', hostRoomUrl: '', endDate: '' }
    await run(['ls'], deps({ env: { TSB_PORT: '9100' }, readRoom: (slug) => (slug === room.slug ? room : null) }))
    const [header, first, second] = out.trimEnd().split('\n')
    assert.deepEqual(header?.split(/\s{2,}/), ['SLUG', 'BRANCH', 'URL', 'ROOM', 'UPTIME'])
    assert.match(first ?? '', /feat-a-111111\s+feat\/a\s+http:\/\/feat-a-111111\.localhost:9100\s+\/tsb-feat-a-111111-0123456789abcdef\s+2h 5m/)
    assert.match(second ?? '', /b-222222\s+feat\/a\s+http:\/\/b-222222\.localhost:9100\s+-\s+2h 5m/)
  })

  it('ls says so when nothing is running', async () => {
    await run(['ls'], deps())
    assert.match(out, /No running stacks/)
  })

  it('stop SIGTERMs the supervisor of a live stack', async () => {
    stacks = [stack('a-111111', 42)]
    await run(['stop', 'a-111111'], deps())
    assert.deepEqual(killed, [[42, 'SIGTERM']])
    assert.equal(exitCode, undefined)
  })

  it('stop never signals a pid that is no longer that supervisor', async () => {
    stacks = [stack('a-111111', 42)]
    liveness.set(42, 'dead')
    await run(['stop', 'a-111111'], deps())
    assert.deepEqual(killed, [])
    assert.equal(exitCode, 1)
    assert.match(err, /No running stack "a-111111"/)
  })

  it('stop refuses to signal when the supervisor cannot be verified', async () => {
    stacks = [stack('a-111111', 42)]
    liveness.set(42, 'unknown')
    await run(['stop', 'a-111111'], deps())
    assert.deepEqual(killed, [])
    assert.equal(exitCode, 1)
    assert.match(err, /cannot verify that pid 42 is still the tsb supervisor of a-111111/)
  })

  it('stop of an unknown slug exits 1 listing live slugs', async () => {
    stacks = [stack('a-111111', 42), stack('b-222222', 43)]
    await run(['stop', 'zzz-444444'], deps())
    assert.equal(exitCode, 1)
    assert.match(err, /zzz-444444/)
    assert.match(err, /a-111111, b-222222/)
    assert.deepEqual(killed, [])
  })

  it('stop --purge deletes the room even when the stack is not running', async () => {
    const purged: string[] = []
    const room = { slug: 'gone-333333', worktreePath: '', meetingId: '1', roomUrl: '', hostRoomUrl: '', endDate: '' }
    await run(['stop', 'gone-333333', '--purge'], deps({ readRoom: () => room, deleteRoom: async (slug) => void purged.push(slug) }))
    assert.deepEqual(purged, ['gone-333333'])
    assert.equal(exitCode, undefined)
    assert.deepEqual(killed, [])
  })

  it('stop --purge on a live stack kills it then deletes the room', async () => {
    stacks = [stack('a-111111', 42)]
    const purged: string[] = []
    await run(['stop', 'a-111111', '--purge'], deps({ deleteRoom: async (slug) => void purged.push(slug) }))
    assert.deepEqual(killed, [[42, 'SIGTERM']])
    assert.deepEqual(purged, ['a-111111'])
    assert.deepEqual(removedPorts, ['a-111111'])
  })

  it('stop --purge removes the port record of a stopped stack with no room, and keeps it without --purge', async () => {
    const record = { slug: 'gone-333333', worktreePath: '/w/gone', storybookPort: 51001, remotePort: 51002 }
    await run(['stop', 'gone-333333'], deps({ readPortRecord: () => record }))
    assert.equal(exitCode, 1)
    assert.deepEqual(removedPorts, [])
    exitCode = undefined
    out = ''
    await run(['stop', 'gone-333333', '--purge'], deps({ readPortRecord: () => record }))
    assert.equal(exitCode, undefined)
    assert.deepEqual(removedPorts, ['gone-333333'])
    assert.equal(out, 'Forgot ports for gone-333333\n')
  })

  it('stop --purge forgets the ports even when the room delete fails, and still exits 1', async () => {
    const record = { slug: 'gone-333333', worktreePath: '/w/gone', storybookPort: 51001, remotePort: 51002 }
    const room = { slug: 'gone-333333', worktreePath: '', meetingId: '1', roomUrl: '', hostRoomUrl: '', endDate: '' }
    const failing = deps({ readPortRecord: () => record, readRoom: () => room, deleteRoom: async () => Promise.reject(new Error('No Whereby API key available to delete the room')) })
    await run(['stop', 'gone-333333', '--purge'], failing)
    assert.deepEqual(removedPorts, ['gone-333333'])
    assert.equal(out, 'Forgot ports for gone-333333\n')
    assert.equal(err, 'No Whereby API key available to delete the room\n')
    assert.equal(exitCode, 1)
  })

  it('stop --purge of a live stack with no room or ports says so', async () => {
    stacks = [stack('a-111111', 42)]
    await run(['stop', 'a-111111', '--purge'], deps())
    assert.equal(out, 'Stopping a-111111\nStopped a-111111\nNo room or ports recorded for a-111111\n')
  })

  it('room prints guest and host urls, exits 1 without a record', async () => {
    const room = { slug: 'a-111111', worktreePath: '', meetingId: '1', roomUrl: 'https://g', hostRoomUrl: 'https://h', endDate: '' }
    await run(['room', 'a-111111'], deps({ readRoom: () => room }))
    assert.equal(out, 'guest: https://g\nhost:  https://h\n')
    await run(['room', 'b-555555'], deps())
    assert.equal(exitCode, 1)
  })

  it('room --dir prints the room of the worktree containing the path', async () => {
    const room = { slug: 'd-444444', worktreePath: '/d/top', meetingId: '1', roomUrl: 'https://g', hostRoomUrl: 'https://h', endDate: '' }
    await run(['room', '--dir', '/d', '--json'], deps({ readRoom: (slug) => (slug === 'd-444444' ? room : null) }))
    assert.equal(JSON.parse(out).roomUrl, 'https://g')
  })

  it('room without a target uses the current directory', async () => {
    const room = { slug: 'a-111111', worktreePath: '/cwd/top', meetingId: '1', roomUrl: 'https://g', hostRoomUrl: 'https://h', endDate: '' }
    await run(['room'], deps({ readRoom: (slug) => (slug === 'a-111111' ? room : null) }))
    assert.equal(out, 'guest: https://g\nhost:  https://h\n')
  })

  it('room --dir follows a running stack whose worktree switched branches', async () => {
    stacks = [{ ...stack('old-888888', 42), worktreePath: '/d/top' }]
    const room = { slug: 'old-888888', worktreePath: '/d/top', meetingId: '1', roomUrl: 'https://g', hostRoomUrl: 'https://h', endDate: '' }
    await run(['room', '--dir', '/d', '--json'], deps({ readRoom: (slug) => (slug === 'old-888888' ? room : null) }))
    assert.equal(JSON.parse(out).slug, 'old-888888')
  })

  it('room --dir exits 1 naming the worktree and slug when it has no room', async () => {
    await run(['room', '--dir', '/d'], deps())
    assert.equal(exitCode, 1)
    assert.match(err, /No room recorded for \/d\/top \(slug d-444444\)/)
    assert.equal(out, '')
  })

  it('room --json prints stable keys, including the secret hostRoomUrl', async () => {
    const room = { slug: 'a-111111', worktreePath: '/w/a', meetingId: '1', roomUrl: 'https://g', hostRoomUrl: 'https://h', endDate: '2099-01-01T00:00:00.000Z', locked: true as const }
    await run(['room', 'a-111111', '--json'], deps({ readRoom: () => room }))
    assert.deepEqual(JSON.parse(out), { slug: 'a-111111', worktreePath: '/w/a', roomUrl: 'https://g', hostRoomUrl: 'https://h', endDate: '2099-01-01T00:00:00.000Z' })
    assert.ok(out.endsWith('\n'))
  })

  it('ls --json prints one object per live stack with stable keys, or []', async () => {
    await run(['ls', '--json'], deps())
    assert.equal(out, '[]\n')
    out = ''
    stacks = [stack('a-111111', 42), { ...stack('b-222222', 43), branch: null }]
    const room = { slug: 'a-111111', worktreePath: '', meetingId: '1', roomUrl: 'https://g', hostRoomUrl: 'https://h', endDate: '' }
    await run(['ls', '--json'], deps({ readRoom: (slug) => (slug === 'a-111111' ? room : null) }))
    assert.deepEqual(JSON.parse(out), [
      { slug: 'a-111111', url: 'http://a-111111.localhost:9000', localUrl: 'http://localhost:51042', branch: 'feat/a', worktreePath: '/w/a-111111', roomUrl: 'https://g', supervisorPid: 42, startedAt: stacks[0]!.startedAt },
      { slug: 'b-222222', url: 'http://b-222222.localhost:9000', localUrl: 'http://localhost:51043', branch: null, worktreePath: '/w/b-222222', roomUrl: null, supervisorPid: 43, startedAt: stacks[1]!.startedAt },
    ])
    assert.doesNotMatch(out, /https:\/\/h/)
  })

  it("url prints only the URL of the worktree's stack, from --dir or cwd", async () => {
    stacks = [stack('a-111111', 42), stack('d-444444', 43)]
    await run(['url'], deps())
    assert.equal(out, 'http://a-111111.localhost:9000\n')
    out = ''
    await run(['url', '--dir', '/d'], deps({ env: { TSB_PORT: '9100' } }))
    assert.equal(out, 'http://d-444444.localhost:9100\n')
    assert.equal(exitCode, undefined)
  })

  it('url --story prints the story iframe URL', async () => {
    stacks = [stack('a-111111', 42)]
    await run(['url', '--story', 'telehealth-app--default'], deps())
    assert.equal(out, 'http://a-111111.localhost:9000/iframe.html?id=telehealth-app--default&viewMode=story\n')
    out = ''
    await run(['url', '--story', 'a&b=c'], deps())
    assert.equal(out, 'http://a-111111.localhost:9000/iframe.html?id=a%26b%3Dc&viewMode=story\n')
  })

  it('url --localhost prints the localhost Storybook URL, by --dir, cwd or slug', async () => {
    stacks = [stack('a-111111', 42), stack('d-444444', 43)]
    await run(['url', '--localhost'], deps())
    assert.equal(out, 'http://localhost:51042\n')
    out = ''
    await run(['url', '--localhost', '--dir', '/d', '--story', 'telehealth-app--default'], deps({ env: { TSB_PORT: '9100' } }))
    assert.equal(out, 'http://localhost:51043/iframe.html?id=telehealth-app--default&viewMode=story\n')
    out = ''
    await run(['url', 'd-444444', '--localhost'], deps())
    assert.equal(out, 'http://localhost:51043\n')
    out = ''
    await run(['url', 'd-444444'], deps())
    assert.equal(out, 'http://d-444444.localhost:9000\n')
    assert.equal(exitCode, undefined)
  })

  it('url of a slug with no live stack exits 1, printing nothing on stdout', async () => {
    stacks = [stack('a-111111', 42)]
    await run(['url', 'zzz-444444', '--localhost'], deps())
    assert.equal(exitCode, 1)
    assert.equal(out, '')
    assert.equal(err, 'No running stack "zzz-444444".\n')
  })

  it("url finds the worktree's stack by path when the branch moved on since it started", async () => {
    stacks = [{ ...stack('old-branch-111111', 42), worktreePath: '/cwd/top' }]
    await run(['url'], deps())
    assert.equal(out, 'http://old-branch-111111.localhost:9000\n')
  })

  it('url exits 1 with a start hint, printing nothing on stdout, when the worktree has no stack', async () => {
    stacks = [stack('b-222222', 42)]
    await run(['url', '--dir', '/d'], deps())
    assert.equal(exitCode, 1)
    assert.equal(out, '')
    assert.equal(err, 'No running stack for /d/top (slug d-444444). Start it with: tsb start --detach --dir /d/top\n')
  })

  it("stop --dir stops that worktree's stack and waits for its supervisor to exit", async () => {
    stacks = [stack('a-111111', 42), stack('d-444444', 43)]
    await run(['stop', '--dir', '/d'], deps())
    assert.deepEqual(killed, [[43, 'SIGTERM']])
    assert.equal(out, 'Stopping d-444444\nStopped d-444444\n')
    killed = []
    out = ''
    await run(['stop'], deps())
    assert.deepEqual(killed, [[42, 'SIGTERM']])
    assert.equal(exitCode, undefined)
  })

  it('stop also stops a supervisor that is still starting, by slug or by --dir', async () => {
    const starting = (slug: string, pid: number, state: StartStatus['state'] = 'starting'): StartStatus => ({
      slug,
      worktreePath: '/d/top',
      url: 'u',
      supervisorPid: pid,
      supervisorStartedAt: 'Mon Jan 5 10:00:00 2026',
      state,
      updatedAt: '',
    })
    statuses.set('d-444444', starting('d-444444', 51))
    await run(['stop', '--dir', '/d'], deps())
    assert.deepEqual(killed, [[51, 'SIGTERM']])
    assert.equal(out, 'Stopping d-444444\nStopped d-444444\n')
    killed = []
    statuses.set('e-555555', starting('e-555555', 52))
    await run(['stop', 'e-555555'], deps())
    assert.deepEqual(killed, [[52, 'SIGTERM']])
    killed = []
    statuses.set('f-666666', starting('f-666666', 53, 'failed'))
    liveness.set(54, 'dead')
    statuses.set('g-777777', starting('g-777777', 54))
    await run(['stop', 'f-666666'], deps())
    await run(['stop', 'g-777777'], deps())
    assert.deepEqual(killed, [])
    assert.equal(exitCode, 1)
  })

  it('stop exits 1 when the supervisor outlives the stop wait', async () => {
    stacks = [stack('a-111111', 42)]
    let clock = 0
    await run(['stop', 'a-111111'], deps({ kill: (pid, signal) => void killed.push([pid, signal]), now: () => clock, sleep: async (ms) => void (clock += ms) }))
    assert.deepEqual(killed, [[42, 'SIGTERM']])
    assert.equal(exitCode, 1)
    assert.match(err, /a-111111 \(pid 42\) did not exit within 1s; it may still be stopping/)
  })

  it('stop --dir --purge deletes the room of a worktree whose stack is not running', async () => {
    const purged: string[] = []
    const room = { slug: 'd-444444', worktreePath: '', meetingId: '1', roomUrl: '', hostRoomUrl: '', endDate: '' }
    await run(['stop', '--dir', '/d', '--purge'], deps({ readRoom: (slug) => (slug === 'd-444444' ? room : null), deleteRoom: async (slug) => void purged.push(slug) }))
    assert.deepEqual(purged, ['d-444444'])
    assert.equal(out, 'Deleted room for d-444444\n')
    assert.equal(exitCode, undefined)
  })

  it('stop --dir exits 1 naming the worktree when it has no stack', async () => {
    stacks = [stack('b-222222', 42)]
    await run(['stop', '--dir', '/d'], deps())
    assert.equal(exitCode, 1)
    assert.match(err, /No running stack for \/d\/top \(slug d-444444\)\. Live stacks: b-222222/)
    assert.deepEqual(killed, [])
  })

  it('start --detach hands the worktree to the detached starter and exits with its code', async () => {
    const seen: string[] = []
    await run(['start', '--detach', '--dir', '/d'], deps({ startDetached: async (dir) => (seen.push(dir), 0), runStack: async () => assert.fail('ran in the foreground') }))
    assert.deepEqual(seen, ['/d/top'])
    assert.equal(exitCode, undefined)
    await run(['start', '--detach'], deps({ startDetached: async () => 1 }))
    assert.equal(exitCode, 1)
  })

  it('gc prints deleted slugs', async () => {
    await run(['gc'], deps({ gcRooms: async () => ['x-1', 'y-2'] }))
    assert.equal(out, 'x-1\ny-2\n')
  })

  it('gc stops orphaned dev server groups, even when room cleanup fails', async () => {
    const failure = Object.assign(new AggregateError([], 'Failed to delete 1 stale room(s): z: boom'), { deleted: [] })
    await run(
      ['gc'],
      deps({ reapOrphans: () => [{ slug: 'x-1', pgid: 4321 }], gcRooms: async () => Promise.reject(failure) }),
    )
    assert.match(err, /tsb: stopped orphaned process group 4321 \(x-1\)\n/)
    assert.equal(out, '')
    assert.equal(exitCode, 1)
  })

  it('gc removes port records of stale worktrees', async () => {
    await run(['gc'], deps({ gcPortRecords: () => ['x-1'] }))
    assert.equal(err, 'tsb: removed port record for x-1\n')
    assert.equal(out, '')
    assert.equal(exitCode, undefined)
  })

  it('gc removes slug locks left by dead supervisors', async () => {
    await run(['gc'], deps({ reclaimStaleLocks: () => ['x-1'] }))
    assert.equal(err, 'tsb: removed stale lock for x-1\n')
    assert.equal(out, '')
    assert.equal(exitCode, undefined)
  })

  it('gc reports partial failure and exits 1', async () => {
    const failure = Object.assign(new AggregateError([], 'Failed to delete 1 stale room(s): z: boom'), { deleted: ['x-1'] })
    await run(['gc'], deps({ gcRooms: async () => Promise.reject(failure) }))
    assert.equal(out, 'x-1\n')
    assert.match(err, /boom/)
    assert.equal(exitCode, 1)
  })

  it('router stop SIGTERMs the pid the router reports when router.pid agrees', async () => {
    process.env.TSB_HOME = home
    fs.writeFileSync(path.join(home, 'router.pid'), '77\n')
    health = { state: 'tsb', pid: 77 }
    await run(['router', 'stop'], deps())
    assert.deepEqual(killed, [[77, 'SIGTERM']])
    assert.match(out, /Stopped router \(pid 77\)/)
  })

  it('router stop refuses when router.pid names another pid', async () => {
    process.env.TSB_HOME = home
    fs.writeFileSync(path.join(home, 'router.pid'), '78\n')
    health = { state: 'tsb', pid: 77 }
    await run(['router', 'stop'], deps())
    assert.deepEqual(killed, [])
    assert.equal(exitCode, 1)
    assert.match(err, /reports pid 77 but .*router\.pid says 78/)
  })

  it('router stop reports not running, exit 0, and never trusts router.pid alone', async () => {
    process.env.TSB_HOME = home
    await run(['router', 'stop'], deps())
    assert.equal(out, 'Router is not running.\n')
    fs.writeFileSync(path.join(home, 'router.pid'), '78\n')
    health = { state: 'busy' }
    out = ''
    await run(['router', 'stop'], deps({ env: { TSB_PORT: '9100' } }))
    assert.equal(out, 'The tsb router is not running: another process holds port 9100 (probably the reverse proxy of `pnpm start`). tsb does not stop it.\n')
    assert.deepEqual(killed, [])
    assert.equal(exitCode, undefined)
  })

  it('launch-config prints the entry name and surfaces refusals as exit 1', async () => {
    await run(['launch-config'], deps({ upsertLaunchConfig: () => 'tsb-feat' }))
    assert.equal(out, 'tsb-feat\n')
    const { LaunchConfigError } = await import('./launchConfig.mts')
    await run(['launch-config'], deps({ upsertLaunchConfig: () => { throw new LaunchConfigError('nope') } }))
    assert.equal(exitCode, 1)
    assert.match(err, /nope/)
  })
})
