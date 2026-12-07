import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  LivenessCache,
  startingStatusOf,
  listChildGroups,
  listPortRecords,
  readPortRecord,
  removePortRecord,
  writePortRecord,
  listRooms,
  onMalformedRecord,
  readLiveStacks,
  readRoom,
  removeRoom,
  removeStack,
  stackLiveness,
  tsbHome,
  writeRoom,
  writeChildGroups,
  writeStack,
  type RoomRecord,
  type Stack,
} from './state.mts'
import { acquireSlugLock } from './slugLock.mts'
import { describeProcess } from './processIdentity.mts'

const OWN_START = describeProcess(process.pid)!.startedAt

const stack = (slug: string, supervisorPid: number, supervisorStartedAt = OWN_START): Stack => ({
  slug,
  worktreePath: `/w/${slug}`,
  branch: slug,
  supervisorPid,
  supervisorStartedAt,
  storybookPort: 6006,
  remotePort: 3000,
  startedAt: '2026-01-01T00:00:00.000Z',
})

const room = (slug: string): RoomRecord => ({
  slug,
  worktreePath: `/w/${slug}`,
  meetingId: 'm1',
  roomUrl: 'https://x.whereby.com/r',
  hostRoomUrl: 'https://x.whereby.com/r?roomKey=k',
  endDate: '2026-02-01T00:00:00.000Z',
})

const originalHome = process.env.TSB_HOME
let tempHome: string
let malformed: string[]
let restoreWarnings: () => void

beforeEach(() => {
  malformed = []
  restoreWarnings = onMalformedRecord((file) => malformed.push(path.basename(file)))
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-test-'))
  process.env.TSB_HOME = tempHome
})

afterEach(() => {
  restoreWarnings()
  fs.rmSync(tempHome, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.TSB_HOME
  else process.env.TSB_HOME = originalHome
})

describe('tsbHome', () => {
  it('honours TSB_HOME', () => {
    assert.equal(tsbHome(), process.env.TSB_HOME)
  })

  it('defaults to ~/.tsb', () => {
    delete process.env.TSB_HOME
    assert.equal(tsbHome(), path.join(os.homedir(), '.tsb'))
  })
})

describe('stacks', () => {
  it('keeps live stacks and deletes dead ones', () => {
    writeStack(stack('live', process.pid))
    writeStack(stack('dead', 4194305))
    assert.deepEqual(readLiveStacks().map((s) => s.slug), ['live'])
    assert.equal(fs.existsSync(path.join(tsbHome(), 'stacks', 'dead.json')), false)
  })

  it('deletes stacks with non-positive pids', () => {
    writeStack(stack('zero', 0))
    writeStack(stack('negative', -1))
    assert.deepEqual(readLiveStacks(), [])
    assert.equal(fs.existsSync(path.join(tsbHome(), 'stacks', 'zero.json')), false)
    assert.equal(fs.existsSync(path.join(tsbHome(), 'stacks', 'negative.json')), false)
  })

  it('treats a live pid with a different start time as a dead stack and deletes it', () => {
    writeStack(stack('reused', process.pid, 'Thu Jan  1 00:00:00 1970'))
    assert.deepEqual(readLiveStacks(), [])
    assert.equal(fs.existsSync(path.join(tsbHome(), 'stacks', 'reused.json')), false)
  })

  it('removes a stack', () => {
    writeStack(stack('live', process.pid))
    removeStack('live')
    assert.deepEqual(readLiveStacks(), [])
  })

  it('deletes corrupt stack files', () => {
    writeStack(stack('live', process.pid))
    const corrupt = path.join(tsbHome(), 'stacks', 'bad.json')
    fs.writeFileSync(corrupt, '{nope')
    assert.deepEqual(readLiveStacks().map((s) => s.slug), ['live'])
    assert.equal(fs.existsSync(corrupt), false)
  })

  it('drops stack records missing fields', () => {
    writeStack(stack('live', process.pid))
    const { supervisorStartedAt: _dropped, ...legacy } = stack('legacy', process.pid)
    fs.writeFileSync(path.join(tsbHome(), 'stacks', 'legacy.json'), JSON.stringify(legacy))
    fs.writeFileSync(path.join(tsbHome(), 'stacks', 'empty.json'), '{}')
    assert.deepEqual(readLiveStacks().map((s) => s.slug), ['live'])
    assert.deepEqual(malformed.sort(), ['empty.json', 'legacy.json'])
  })

  it('returns nothing when the directory does not exist', () => {
    assert.deepEqual(readLiveStacks(), [])
  })

  it('ignores and keeps slug lock files', () => {
    writeStack(stack('live', process.pid))
    const lock = path.join(tsbHome(), 'stacks', 'live.lock')
    fs.writeFileSync(lock, '4194305\n')
    assert.deepEqual(readLiveStacks().map((s) => s.slug), ['live'])
    assert.equal(fs.existsSync(lock), true)
  })
})

describe('stackLiveness', () => {
  const psSays = (out: string | null) => () => out

  it('is alive only when the pid runs and its start time matches', () => {
    assert.equal(stackLiveness(stack('a', process.pid)), 'alive')
    assert.equal(stackLiveness(stack('a', process.pid, 'Thu Jan  1 00:00:00 1970')), 'dead')
    assert.equal(stackLiveness(stack('a', 4194305)), 'dead')
  })

  it('is unknown when ps cannot answer, and dead when ps no longer lists the pid', () => {
    assert.equal(stackLiveness(stack('a', process.pid), psSays(null)), 'unknown')
    assert.equal(stackLiveness(stack('a', process.pid), psSays('')), 'dead')
  })
})

describe('LivenessCache', () => {
  const psAlive = `${process.pid} ${OWN_START}`

  function cacheAnswering(answers: (string | null)[]) {
    const clock = { now: 0, psCalls: 0 }
    const cache = new LivenessCache({
      exec: () => {
        clock.psCalls++
        return answers.length > 1 ? answers.shift()! : answers[0]!
      },
      now: () => clock.now,
    })
    return { cache, clock }
  }

  it('skips ps for a supervisor verified alive in the last 2 seconds', () => {
    const { cache, clock } = cacheAnswering([psAlive])
    const live = stack('a', process.pid)
    assert.equal(cache.check(live), 'alive')
    clock.now = 1999
    assert.equal(cache.check(live), 'alive')
    assert.equal(clock.psCalls, 1)
    clock.now = 2000
    assert.equal(cache.check(live), 'alive')
    assert.equal(clock.psCalls, 2)
  })

  it('also remembers for a second that ps could not answer, so a hung ps is not rerun per request', () => {
    const { cache, clock } = cacheAnswering([null, psAlive])
    const live = stack('a', process.pid)
    assert.equal(cache.check(live), 'unknown')
    clock.now = 999
    assert.equal(cache.check(live), 'unknown')
    assert.equal(clock.psCalls, 1)
    clock.now = 1000
    assert.equal(cache.check(live), 'alive')
    assert.equal(clock.psCalls, 2)
  })

  it('never caches a dead verdict and forgets stacks that are gone', () => {
    const { cache, clock } = cacheAnswering([psAlive])
    assert.equal(cache.check(stack('a', 4194305)), 'dead')
    assert.equal(cache.check(stack('b', process.pid)), 'alive')
    assert.equal(cache.check(stack('c', process.pid, 'Thu Jan  1 00:00:00 1970')), 'dead')
    assert.equal(cache.size, 1)
    cache.retain([])
    assert.equal(cache.size, 0)
    assert.equal(clock.psCalls, 2)
  })

  it('drops entries of stacks whose files were removed when reading live stacks', () => {
    const cache = new LivenessCache({ exec: () => psAlive })
    writeStack(stack('a', process.pid))
    writeStack(stack('b', process.pid, 'Fri Jan  2 00:00:00 1970'))
    assert.deepEqual(readLiveStacks({ cache }).map((live) => live.slug), ['a'])
    assert.equal(cache.size, 1)
    removeStack('a')
    assert.deepEqual(readLiveStacks({ cache }), [])
    assert.equal(cache.size, 0)
  })
})

describe('startingStatusOf', () => {
  const status = (state: 'starting' | 'ready' | 'failed') => ({
    slug: 'a',
    worktreePath: '/w/a',
    url: 'u',
    supervisorPid: process.pid,
    supervisorStartedAt: OWN_START,
    state,
    updatedAt: '',
  })

  it('returns a starting status unless its supervisor is verifiably dead', () => {
    assert.deepEqual(startingStatusOf(status('starting')), status('starting'))
    assert.deepEqual(startingStatusOf(status('starting'), () => 'unknown'), status('starting'))
    assert.equal(startingStatusOf(status('starting'), () => 'dead'), null)
    assert.equal(startingStatusOf(status('ready')), null)
    assert.equal(startingStatusOf(status('failed')), null)
    assert.equal(startingStatusOf(null), null)
  })
})

describe('rooms', () => {
  it('round-trips a room', () => {
    writeRoom(room('a'))
    assert.deepEqual(readRoom('a'), room('a'))
    assert.deepEqual(listRooms(), [room('a')])
  })

  it('returns null for a missing room', () => {
    assert.equal(readRoom('nope'), null)
  })

  it('removes a room', () => {
    writeRoom(room('a'))
    removeRoom('a')
    assert.equal(readRoom('a'), null)
  })

  it('lists only valid room files, silently, and warns once when one is read by slug, deleting none', () => {
    writeRoom(room('a'))
    const dir = path.join(tsbHome(), 'rooms')
    fs.writeFileSync(path.join(dir, 'empty.json'), '{}')
    fs.writeFileSync(path.join(dir, 'badurl.json'), JSON.stringify({ ...room('badurl'), roomUrl: 'not a url' }))
    fs.writeFileSync(path.join(dir, 'array.json'), '[]')
    assert.deepEqual(listRooms(), [room('a')])
    assert.deepEqual(listRooms(), [room('a')])
    assert.deepEqual(malformed, [])
    assert.equal(readRoom('empty'), null)
    assert.equal(readRoom('empty'), null)
    assert.deepEqual(malformed, ['empty.json'])
    for (const name of ['empty.json', 'badurl.json', 'array.json']) assert.equal(fs.existsSync(path.join(dir, name)), true)
  })

  it('skips corrupt room files without deleting them', () => {
    writeRoom(room('a'))
    const corrupt = path.join(tsbHome(), 'rooms', 'bad.json')
    fs.writeFileSync(corrupt, '{nope')
    assert.deepEqual(listRooms(), [room('a')])
    assert.equal(fs.existsSync(corrupt), true)
  })
})

describe('port records', () => {
  const ports = (slug: string) => ({ slug, worktreePath: `/w/${slug}`, storybookPort: 51001, remotePort: 51002 })

  it('round-trips, lists and removes a record', () => {
    writePortRecord(ports('a'))
    assert.deepEqual(readPortRecord('a'), ports('a'))
    assert.deepEqual(listPortRecords(), [ports('a')])
    removePortRecord('a')
    assert.equal(readPortRecord('a'), null)
    assert.deepEqual(listPortRecords(), [])
  })

  it('writes the record owner-only', () => {
    writePortRecord(ports('a'))
    assert.equal(fs.statSync(path.join(tsbHome(), 'ports', 'a.json')).mode & 0o777, 0o600)
    assert.equal(fs.statSync(path.join(tsbHome(), 'ports')).mode & 0o777, 0o700)
  })

  it('ignores malformed records and records filed under another slug', () => {
    const dir = path.join(tsbHome(), 'ports')
    writePortRecord(ports('a'))
    fs.writeFileSync(path.join(dir, 'zero.json'), JSON.stringify({ ...ports('zero'), storybookPort: 0 }))
    fs.writeFileSync(path.join(dir, 'big.json'), JSON.stringify({ ...ports('big'), remotePort: 70000 }))
    fs.writeFileSync(path.join(dir, 'text.json'), JSON.stringify({ ...ports('text'), remotePort: '51002' }))
    fs.writeFileSync(path.join(dir, 'corrupt.json'), '{nope')
    fs.writeFileSync(path.join(dir, 'moved.json'), JSON.stringify(ports('other')))
    assert.deepEqual(listPortRecords(), [ports('a')])
    for (const slug of ['zero', 'big', 'text', 'corrupt', 'moved']) assert.equal(readPortRecord(slug), null, slug)
  })
})

describe('file modes', () => {
  const mode = (file: string) => fs.statSync(file).mode & 0o777

  it('creates the state directory and its subdirectories private', () => {
    writeRoom(room('a'))
    writeStack(stack('live', process.pid))
    writeChildGroups({ slug: 'c', worktreePath: '/w/c', supervisorPid: process.pid, children: [] })
    for (const dir of ['', 'rooms', 'stacks', 'children']) assert.equal(mode(path.join(tsbHome(), dir)), 0o700, dir || 'home')
  })

  it('writes every record readable by the owner only', () => {
    writeRoom(room('a'))
    writeStack(stack('live', process.pid))
    writeChildGroups({ slug: 'c', worktreePath: '/w/c', supervisorPid: process.pid, children: [] })
    for (const file of ['rooms/a.json', 'stacks/live.json', 'children/c.json']) assert.equal(mode(path.join(tsbHome(), file)), 0o600, file)
  })

  it('tightens existing directories that are looser', () => {
    fs.mkdirSync(path.join(tsbHome(), 'rooms'), { recursive: true })
    fs.chmodSync(tsbHome(), 0o755)
    fs.chmodSync(path.join(tsbHome(), 'rooms'), 0o775)
    writeRoom(room('a'))
    assert.equal(mode(tsbHome()), 0o700)
    assert.equal(mode(path.join(tsbHome(), 'rooms')), 0o700)
  })

  it('writes the slug lock owner-only', () => {
    const release = acquireSlugLock('locked-abcdef')
    try {
      assert.equal(mode(path.join(tsbHome(), 'stacks')), 0o700)
      assert.equal(mode(path.join(tsbHome(), 'stacks', 'locked-abcdef.lock')), 0o600)
    } finally {
      release()
    }
  })
})

describe('child groups', () => {
  it('skips records that are not objects with slug, worktree and supervisor pid', () => {
    writeChildGroups({ slug: 'c', worktreePath: '/w/c', supervisorPid: 1, children: [] })
    fs.writeFileSync(path.join(tsbHome(), 'children', 'empty.json'), '{}')
    assert.deepEqual(listChildGroups().map((record) => record.slug), ['c'])
    assert.deepEqual(malformed, ['empty.json'])
  })
})
