import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { ESCAPING_LEADER, parseEscapee, type Escapee } from './escapee.fixture.mts'
import { reapOrphanedGroups } from './orphans.mts'
import { currentBootTime, describeProcess, execWithTimeout, type Exec } from './processIdentity.mts'
import { isAlive, listChildGroups, writeChildGroups, type ChildGroups } from './state.mts'

const originalHome = process.env.TSB_HOME
let tempHome: string
let worktree: string
let elsewhere: string
let groups: ChildProcess[]
let escapees: number[]
let sockets: net.Socket[]

const LEADER = `
const { spawn } = require('node:child_process')
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { stdio: 'ignore' })
console.log(grandchild.pid)
setInterval(() => {}, 1e3)
`

async function startGroupWithGrandchild(cwd: string): Promise<{ pgid: number; grandchild: number }> {
  const leader = spawn(process.execPath, ['-e', LEADER], { cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  groups.push(leader)
  const grandchild = await new Promise<number>((resolve) => leader.stdout!.once('data', (chunk) => resolve(Number(String(chunk).trim()))))
  return { pgid: leader.pid!, grandchild }
}

async function startGroupWithEscapee(cwd: string, { listen = false } = {}): Promise<{ pgid: number; escapee: Escapee }> {
  const env = { ...process.env, ESCAPEE_LISTEN: listen ? '1' : '' }
  const leader = spawn(process.execPath, ['-e', ESCAPING_LEADER], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  groups.push(leader)
  const escapee = await new Promise<Escapee>((resolve) => leader.stdout!.once('data', (chunk) => resolve(parseEscapee(String(chunk))!)))
  escapees.push(escapee.pid)
  return { pgid: leader.pid!, escapee }
}

function startStranger(cwd: string): number {
  const stranger = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { cwd, detached: true, stdio: 'ignore' })
  escapees.push(stranger.pid!)
  return stranger.pid!
}

async function connectTo(port: number): Promise<net.Socket> {
  const socket = net.connect(port, '127.0.0.1')
  sockets.push(socket)
  await new Promise((resolve) => socket.once('connect', resolve))
  return socket
}

const devServer = (pgid: number) => ({ ...describeProcess(pgid)!, role: 'devServer' as const })

function recordFor(pgid: number, overrides: Partial<ChildGroups> = {}): ChildGroups {
  const child = describeProcess(pgid)
  assert.ok(child, `cannot describe ${pgid}`)
  return { slug: 'a', worktreePath: worktree, supervisorPid: 0, bootTime: currentBootTime(), children: [child], ...overrides }
}

const lsofWithout = (pid: number): Exec => (command, args) => {
  const out = execWithTimeout(command, args)
  if (command !== 'lsof' || out === null) return out
  return out.replace(new RegExp(`^p${pid}\\n(?:[^p].*\\n)*`, 'm'), '')
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''])
  await new Promise((resolve) => child.on('exit', resolve))
  return child.pid!
}

async function eventually(check: () => boolean, label: string) {
  const deadline = Date.now() + 10000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const groupAlive = (pgid: number) => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

beforeEach(() => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-orphans-'))
  process.env.TSB_HOME = tempHome
  worktree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-orphan-wt-')))
  fs.mkdirSync(path.join(worktree, 'remotes/telehealth-remote'), { recursive: true })
  elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-elsewhere-')))
  groups = []
  escapees = []
  sockets = []
})

afterEach(() => {
  for (const socket of sockets) socket.destroy()
  for (const pid of escapees) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {}
  }
  for (const leader of groups) {
    try {
      process.kill(-leader.pid!, 'SIGKILL')
    } catch {}
  }
  for (const dir of [tempHome, worktree, elsewhere]) fs.rmSync(dir, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.TSB_HOME
  else process.env.TSB_HOME = originalHome
})

describe('reapOrphanedGroups', () => {
  it('kills a dead supervisor group whose identity matches, grandchildren included', async () => {
    const group = await startGroupWithGrandchild(path.join(worktree, 'remotes/telehealth-remote'))
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid() }))

    assert.deepEqual(reapOrphanedGroups(), [{ slug: 'a', pgid: group.pgid }])
    await eventually(() => !groupAlive(group.pgid), 'group gone')
    await eventually(() => !isAlive(group.grandchild), 'grandchild gone')
    assert.deepEqual(listChildGroups(), [])
  })

  it('leaves alone a live group inside the worktree whose leader start time differs', async () => {
    const group = await startGroupWithGrandchild(worktree)
    const record = recordFor(group.pgid, { supervisorPid: await deadPid() })
    record.children[0].startedAt = 'Mon Jan  1 00:00:00 2001'.replace(/\s+/g, ' ')
    writeChildGroups(record)

    assert.deepEqual(reapOrphanedGroups(), [])
    assert.ok(groupAlive(group.pgid))
    assert.deepEqual(listChildGroups(), [])
  })

  it('leaves groups alone when the machine rebooted since recording', async () => {
    const group = await startGroupWithGrandchild(worktree)
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid(), bootTime: '1' }))
    assert.deepEqual(reapOrphanedGroups(), [])
    assert.ok(groupAlive(group.pgid))
  })

  it('leaves alone a group whose processes run outside the worktree', async () => {
    const group = await startGroupWithGrandchild(elsewhere)
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid() }))

    assert.deepEqual(reapOrphanedGroups(), [])
    assert.ok(groupAlive(group.pgid))
    assert.ok(isAlive(group.grandchild))
  })

  it('does not match a sibling directory that merely shares the worktree prefix', async () => {
    const sibling = `${worktree}-other`
    fs.mkdirSync(sibling)
    try {
      const group = await startGroupWithGrandchild(sibling)
      writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid() }))
      assert.deepEqual(reapOrphanedGroups(), [])
      assert.ok(groupAlive(group.pgid))
    } finally {
      fs.rmSync(sibling, { recursive: true, force: true })
    }
  })

  it('treats a directory named like ..cache inside the worktree as inside it', async () => {
    const dotted = path.join(worktree, '..cache')
    fs.mkdirSync(dotted)
    const group = await startGroupWithGrandchild(dotted)
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid() }))
    assert.deepEqual(reapOrphanedGroups(), [{ slug: 'a', pgid: group.pgid }])
  })

  it('skips a group when any of its processes has no readable cwd', async () => {
    const group = await startGroupWithGrandchild(worktree)
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid() }))
    assert.deepEqual(reapOrphanedGroups({ exec: lsofWithout(group.grandchild) }), [])
    assert.ok(groupAlive(group.pgid))
  })

  it('never kills when ps, lsof or sysctl time out, and keeps the record for a later attempt', async () => {
    const group = await startGroupWithGrandchild(worktree)
    const slowCommands = process.platform === 'darwin' ? ['ps', 'lsof', 'sysctl'] : ['ps', 'lsof']
    for (const slow of slowCommands) {
      writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid() }))
      const warnings: string[] = []
      const exec: Exec = (command, args) => (command === slow ? null : execWithTimeout(command, args))
      assert.deepEqual(reapOrphanedGroups({ exec, warn: (line) => warnings.push(line) }), [], `${slow} timeout`)
      assert.ok(groupAlive(group.pgid), `${slow} timeout killed the group`)
      assert.equal(listChildGroups().length, 1, `${slow} timeout dropped the record`)
      assert.deepEqual(warnings, ['tsb: could not verify orphaned dev servers for a; will retry on the next tsb start or tsb gc'])
    }
    assert.deepEqual(reapOrphanedGroups(), [{ slug: 'a', pgid: group.pgid }])
    assert.deepEqual(listChildGroups(), [])
  })

  it('times out only the lsof call for one group and still reaps the other record', async () => {
    const stuck = await startGroupWithGrandchild(worktree)
    const free = await startGroupWithGrandchild(path.join(worktree, 'remotes/telehealth-remote'))
    writeChildGroups(recordFor(stuck.pgid, { slug: 'stuck', supervisorPid: await deadPid() }))
    writeChildGroups(recordFor(free.pgid, { slug: 'free', supervisorPid: await deadPid() }))
    const exec: Exec = (command, args) =>
      command === 'lsof' && args.at(-2)?.split(',').includes(String(stuck.pgid)) ? null : execWithTimeout(command, args)
    assert.deepEqual(reapOrphanedGroups({ exec, warn: () => {} }), [{ slug: 'free', pgid: free.pgid }])
    assert.deepEqual(listChildGroups().map((record) => record.slug), ['stuck'])
    assert.ok(groupAlive(stuck.pgid))
  })

  it('never signals its own or its parent process group', async () => {
    const signalled: number[] = []
    const kill = (pid: number) => void signalled.push(pid)
    const leaderOf = (pid: number) => {
      const { pgid } = describeProcess(pid)!
      return { pid: pgid, pgid, startedAt: describeProcess(pgid)!.startedAt }
    }
    const children = [leaderOf(process.pid), leaderOf(process.ppid)]
    writeChildGroups({ slug: 'a', worktreePath: worktree, supervisorPid: await deadPid(), bootTime: currentBootTime(), children })
    const withoutExitedPids: Exec = (command, args) => {
      const out = execWithTimeout(command, args)
      if (command !== 'ps' || args[0] !== '-A' || out === null) return out
      return out
        .split('\n')
        .filter((line) => isAlive(Number(line.trim().split(/\s+/)[0])))
        .join('\n')
    }
    const everywhere = () => true
    assert.deepEqual(reapOrphanedGroups({ kill, exec: withoutExitedPids, warn: () => {}, cwdInside: everywhere }), [])
    assert.deepEqual(signalled, [])
  })

  it('keeps the groups and record of a live supervisor', async () => {
    const group = await startGroupWithGrandchild(worktree)
    writeChildGroups(recordFor(group.pgid, { supervisorPid: process.pid }))

    assert.deepEqual(reapOrphanedGroups(), [])
    assert.ok(groupAlive(group.pgid))
    assert.equal(listChildGroups().length, 1)
  })

  it('drops the record when the groups are already gone', async () => {
    const group = await startGroupWithGrandchild(worktree)
    const record = recordFor(group.pgid, { supervisorPid: await deadPid() })
    process.kill(-group.pgid, 'SIGKILL')
    await eventually(() => !groupAlive(group.pgid), 'group gone')
    writeChildGroups(record)
    assert.deepEqual(reapOrphanedGroups(), [])
    assert.deepEqual(listChildGroups(), [])
  })

  it('keeps a record that a new supervisor rewrote between scan and removal', async () => {
    const group = await startGroupWithGrandchild(worktree)
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid() }))
    const reaped = reapOrphanedGroups({
      beforeRemove: (record) => writeChildGroups({ ...record, supervisorPid: process.pid, children: [] }),
    })
    assert.deepEqual(reaped, [{ slug: 'a', pgid: group.pgid }])
    assert.deepEqual(
      listChildGroups().map((record) => record.supervisorPid),
      [process.pid],
    )
  })

  it('never signals pgid 1 or lower, or non-integers', async () => {
    const signalled: number[] = []
    const bogus = [1, 0, -1, -42, 1.5, NaN].map((pgid) => ({ pid: pgid, pgid, startedAt: 'x' }))
    writeChildGroups({ slug: 'a', worktreePath: worktree, supervisorPid: await deadPid(), bootTime: currentBootTime(), children: bogus })
    assert.deepEqual(reapOrphanedGroups({ kill: (pid) => void signalled.push(pid), cwdInside: () => true }), [])
    assert.deepEqual(signalled, [])
  })

  it('ignores records in the old childPgids format', async () => {
    const group = await startGroupWithGrandchild(worktree)
    const legacy = { slug: 'a', worktreePath: worktree, supervisorPid: await deadPid(), childPgids: [group.pgid] }
    writeChildGroups(legacy as unknown as ChildGroups)
    assert.deepEqual(reapOrphanedGroups(), [])
    assert.ok(groupAlive(group.pgid))
    assert.deepEqual(listChildGroups(), [])
  })
})

describe('reapOrphanedGroups with descendants that left the group', () => {
  it('kills a detached descendant found by walking from the live dev server group', async () => {
    const group = await startGroupWithEscapee(path.join(worktree, 'remotes/telehealth-remote'))
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid(), children: [devServer(group.pgid)] }))

    assert.deepEqual(reapOrphanedGroups(), [
      { slug: 'a', pgid: group.pgid },
      { slug: 'a', pgid: group.escapee.pid },
    ])
    await eventually(() => !isAlive(group.escapee.pid), 'escapee gone')
    assert.deepEqual(listChildGroups(), [])
  })

  it('kills a recorded descendant after its parent group is already gone', async () => {
    const group = await startGroupWithEscapee(worktree)
    const descendant = describeProcess(group.escapee.pid)!
    process.kill(-group.pgid, 'SIGKILL')
    await eventually(() => !groupAlive(group.pgid), 'leader group gone')
    writeChildGroups(recordFor(group.escapee.pid, { supervisorPid: await deadPid(), children: [], descendants: [descendant] }))

    assert.deepEqual(reapOrphanedGroups(), [{ slug: 'a', pgid: group.escapee.pid }])
    await eventually(() => !isAlive(group.escapee.pid), 'escapee gone')
    assert.deepEqual(listChildGroups(), [])
  })

  it('does not walk from the build group', async () => {
    const group = await startGroupWithEscapee(worktree)
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid(), children: [{ ...devServer(group.pgid), role: 'build' }] }))
    assert.deepEqual(reapOrphanedGroups(), [{ slug: 'a', pgid: group.pgid }])
    assert.ok(isAlive(group.escapee.pid))
  })

  it('never kills a process in the worktree without a descendant link or recorded identity', async () => {
    const group = await startGroupWithEscapee(worktree)
    const stranger = startStranger(worktree)
    await eventually(() => describeProcess(stranger) !== null, 'stranger visible to ps')
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid(), children: [devServer(group.pgid)] }))
    reapOrphanedGroups()
    await eventually(() => !isAlive(group.escapee.pid), 'escapee gone')
    assert.ok(isAlive(stranger), 'stranger was killed')
  })

  it('leaves a recorded descendant whose start time no longer matches', async () => {
    const group = await startGroupWithEscapee(worktree)
    process.kill(-group.pgid, 'SIGKILL')
    const reused = { ...describeProcess(group.escapee.pid)!, startedAt: 'Mon Jan 1 00:00:00 2001' }
    writeChildGroups(recordFor(group.escapee.pid, { supervisorPid: await deadPid(), children: [], descendants: [reused] }))
    assert.deepEqual(reapOrphanedGroups(), [])
    assert.ok(isAlive(group.escapee.pid))
    assert.deepEqual(listChildGroups(), [])
  })

  it('leaves a descendant whose cwd is outside the worktree', async () => {
    const group = await startGroupWithEscapee(elsewhere)
    process.kill(-group.pgid, 'SIGKILL')
    const descendant = describeProcess(group.escapee.pid)!
    writeChildGroups(recordFor(group.escapee.pid, { supervisorPid: await deadPid(), children: [], descendants: [descendant] }))
    assert.deepEqual(reapOrphanedGroups(), [])
    assert.ok(isAlive(group.escapee.pid))
  })

  it('leaves a descendant that another process still connects to, and retries once it is free', async () => {
    const group = await startGroupWithEscapee(worktree, { listen: true })
    const socket = await connectTo(group.escapee.port)
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid(), children: [devServer(group.pgid)] }))
    const warnings: string[] = []

    assert.deepEqual(reapOrphanedGroups({ warn: (line) => warnings.push(line) }), [{ slug: 'a', pgid: group.pgid }])
    assert.ok(isAlive(group.escapee.pid), 'shared escapee was killed')
    assert.deepEqual(warnings, [`tsb: left process group ${group.escapee.pid} (a) running; another process still uses it`])
    assert.deepEqual(listChildGroups().map((record) => record.descendants?.map((d) => d.pid)), [[group.escapee.pid]])

    socket.destroy()
    await eventually(() => reapOrphanedGroups({ warn: () => {} }).length === 1, 'free escapee reaped')
    await eventually(() => !isAlive(group.escapee.pid), 'escapee gone')
    assert.deepEqual(listChildGroups(), [])
  })

  it('still kills a listening descendant that only its own stack connects to', async () => {
    const group = await startGroupWithEscapee(worktree, { listen: true })
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid(), children: [devServer(group.pgid)] }))
    assert.equal(reapOrphanedGroups().length, 2)
    await eventually(() => !isAlive(group.escapee.pid), 'escapee gone')
  })

  it('never kills a descendant when the socket check times out, and keeps it for a later attempt', async () => {
    const group = await startGroupWithEscapee(worktree, { listen: true })
    process.kill(-group.pgid, 'SIGKILL')
    const descendant = describeProcess(group.escapee.pid)!
    writeChildGroups(recordFor(group.escapee.pid, { supervisorPid: await deadPid(), children: [], descendants: [descendant] }))
    const exec: Exec = (command, args) => (command === 'lsof' && !args.includes('cwd') ? null : execWithTimeout(command, args))
    const warnings: string[] = []
    assert.deepEqual(reapOrphanedGroups({ exec, warn: (line) => warnings.push(line) }), [])
    assert.ok(isAlive(group.escapee.pid))
    assert.equal(listChildGroups().length, 1)
    assert.deepEqual(warnings, ['tsb: could not verify orphaned dev servers for a; will retry on the next tsb start or tsb gc'])
  })

  it('never kills a descendant when lsof shows nothing for it, since an empty answer proves nothing', async () => {
    const group = await startGroupWithEscapee(worktree, { listen: true })
    const socket = await connectTo(group.escapee.port)
    process.kill(-group.pgid, 'SIGKILL')
    const descendant = describeProcess(group.escapee.pid)!
    writeChildGroups(recordFor(group.escapee.pid, { supervisorPid: await deadPid(), children: [], descendants: [descendant] }))
    const blind: Exec = (command, args) =>
      command === 'lsof' && !args.includes('cwd') ? '' : execWithTimeout(command, args)
    assert.deepEqual(reapOrphanedGroups({ exec: blind, warn: () => {} }), [])
    assert.ok(isAlive(group.escapee.pid), 'escapee killed on an empty lsof answer')
    assert.equal(listChildGroups()[0]?.descendants?.length, 1)
    socket.destroy()
  })

  it('never walks from a record without a boot time', async () => {
    const group = await startGroupWithEscapee(worktree)
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid(), bootTime: undefined, children: [devServer(group.pgid)] }))
    assert.deepEqual(reapOrphanedGroups(), [{ slug: 'a', pgid: group.pgid }])
    assert.ok(isAlive(group.escapee.pid))
  })

  it('leaves a record alone while a live tsb start holds its slug lock', async () => {
    const group = await startGroupWithGrandchild(worktree)
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid() }))
    const lock = path.join(tempHome, 'stacks', 'a.lock')
    fs.mkdirSync(path.dirname(lock), { recursive: true })
    fs.writeFileSync(lock, `${process.ppid}\n`)
    assert.deepEqual(reapOrphanedGroups(), [])
    assert.ok(groupAlive(group.pgid))
    assert.equal(listChildGroups().length, 1)
    fs.rmSync(lock)
    assert.deepEqual(reapOrphanedGroups(), [{ slug: 'a', pgid: group.pgid }])
    assert.equal(fs.existsSync(lock), false)
  })

  it('skips a record that a new supervisor took over before the lock was taken', async () => {
    const group = await startGroupWithGrandchild(worktree)
    const record = recordFor(group.pgid, { supervisorPid: await deadPid() })
    writeChildGroups(record)
    const takeOver = () => writeChildGroups({ ...record, supervisorPid: process.pid })
    assert.deepEqual(reapOrphanedGroups({ afterScan: takeOver }), [])
    assert.ok(groupAlive(group.pgid))
    assert.deepEqual(listChildGroups().map((r) => r.supervisorPid), [process.pid])
  })

  it('reaps the record of the slug whose lock the caller already holds', async () => {
    const group = await startGroupWithGrandchild(worktree)
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid() }))
    const lock = path.join(tempHome, 'stacks', 'a.lock')
    fs.mkdirSync(path.dirname(lock), { recursive: true })
    fs.writeFileSync(lock, `${process.pid}\n`)
    assert.deepEqual(reapOrphanedGroups({ heldSlug: 'a' }), [{ slug: 'a', pgid: group.pgid }])
    assert.equal(fs.readFileSync(lock, 'utf8').trim(), String(process.pid))
  })

  it('never walks or kills descendants recorded before a reboot', async () => {
    const group = await startGroupWithEscapee(worktree)
    const descendant = describeProcess(group.escapee.pid)!
    writeChildGroups(recordFor(group.pgid, { supervisorPid: await deadPid(), bootTime: '1', children: [devServer(group.pgid)], descendants: [descendant] }))
    assert.deepEqual(reapOrphanedGroups(), [])
    assert.ok(isAlive(group.escapee.pid))
  })
})
