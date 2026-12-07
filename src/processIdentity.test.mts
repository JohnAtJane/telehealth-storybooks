import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { describe, it } from 'node:test'
import { currentBootTime, describeProcess, execWithin, execWithTimeout, isInside, processTable } from './processIdentity.mts'

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''])
  await new Promise((resolve) => child.on('exit', resolve))
  return child.pid!
}

describe('execWithin', () => {
  it('gives up on a command that outlives its timeout', () => {
    const began = Date.now()
    assert.equal(execWithin(100)('sleep', ['5']), null)
    assert.ok(Date.now() - began < 2000, 'waited for the hung command')
    assert.equal(execWithin(2000)('echo', ['hi']), 'hi\n')
  })
})

describe('describeProcess', () => {
  it('captures pid, pgid and a normalised start time', () => {
    const me = describeProcess(process.pid)
    assert.ok(me)
    assert.equal(me.pid, process.pid)
    assert.ok(Number.isInteger(me.pgid) && me.pgid > 0)
    assert.match(me.startedAt, /^\S+( \S+)+$/)
    assert.deepEqual(describeProcess(process.pid), me)
  })

  it('returns null for a process that is gone', async () => {
    assert.equal(describeProcess(await deadPid()), null)
  })

  it('reports the same start time whatever the caller locale and time zone', () => {
    const saved = { TZ: process.env.TZ, LANG: process.env.LANG, LC_ALL: process.env.LC_ALL }
    const describeUnder = (env: Record<string, string>) => {
      Object.assign(process.env, env)
      return describeProcess(process.pid)
    }
    try {
      const tokyo = describeUnder({ TZ: 'Asia/Tokyo', LANG: 'ja_JP.UTF-8', LC_ALL: 'ja_JP.UTF-8' })
      const losAngeles = describeUnder({ TZ: 'America/Los_Angeles', LANG: 'fr_FR.UTF-8', LC_ALL: 'fr_FR.UTF-8' })
      assert.ok(tokyo)
      assert.deepEqual(losAngeles, tokyo)
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it('returns null when ps times out', () => {
    assert.equal(describeProcess(process.pid, () => null), null)
  })
})

describe('currentBootTime', () => {
  it('is stable and numeric where available', () => {
    const boot = currentBootTime()
    if (process.platform === 'darwin' || process.platform === 'linux') assert.match(boot ?? '', /^\d+$/)
    assert.equal(currentBootTime(), boot)
  })
})

describe('processTable', () => {
  it('lists this process with its parent, group and start time', () => {
    const table = processTable(execWithTimeout)
    assert.notEqual(table, 'unknown')
    const me = (table as Exclude<typeof table, 'unknown'>).find((row) => row.pid === process.pid)
    assert.deepEqual(me, { ...describeProcess(process.pid)!, ppid: process.ppid })
  })

  it('is unknown when ps times out', () => {
    assert.equal(processTable(() => null), 'unknown')
  })
})

describe('isInside', () => {
  it('accepts the root itself and paths below it', () => {
    assert.equal(isInside('/w/a', '/w/a'), true)
    assert.equal(isInside('/w/a/remotes/x', '/w/a'), true)
    assert.equal(isInside('/w/a/..cache', '/w/a'), true)
  })

  it('rejects siblings and parents', () => {
    assert.equal(isInside('/w/a-other', '/w/a'), false)
    assert.equal(isInside('/w', '/w/a'), false)
  })

  for (const root of ['', 'w/a', '.', '/', '//', '/w/..']) {
    it(`never treats anything as inside the root ${JSON.stringify(root)}`, () => {
      assert.equal(isInside('/w/a', root), false)
      assert.equal(isInside(root, root), false)
    })
  }
})
