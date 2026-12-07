import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { acquireSlugLock, reclaimStaleLocks, SlugLockedError } from './slugLock.mts'
import { tsbHome } from './state.mts'

const originalHome = process.env.TSB_HOME
let tempHome: string
const lockFile = (slug: string) => path.join(tsbHome(), 'stacks', `${slug}.lock`)

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''])
  await new Promise((resolve) => child.on('exit', resolve))
  return child.pid!
}

const CONTENDER = `
const { acquireSlugLock } = await import(${JSON.stringify(new URL('./slugLock.mts', import.meta.url).href)})
try {
  const release = acquireSlugLock('race')
  console.log('won')
  setTimeout(release, 1000)
} catch (error) {
  console.log('lost ' + error.constructor.name)
}
`

function contend(): Promise<string> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', CONTENDER], { env: process.env })
  let out = ''
  child.stdout.on('data', (chunk) => (out += chunk))
  return new Promise((resolve) => child.on('close', () => resolve(out.trim())))
}

beforeEach(() => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-lock-'))
  process.env.TSB_HOME = tempHome
})

afterEach(() => {
  fs.rmSync(tempHome, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.TSB_HOME
  else process.env.TSB_HOME = originalHome
})

describe('acquireSlugLock', () => {
  it('writes this pid into the lock and removes it on release', () => {
    const release = acquireSlugLock('a')
    assert.equal(fs.readFileSync(lockFile('a'), 'utf8').trim(), String(process.pid))
    release()
    assert.equal(fs.existsSync(lockFile('a')), false)
  })

  it('refuses a second holder while the first is alive', () => {
    const release = acquireSlugLock('a')
    assert.throws(() => acquireSlugLock('a'), (error: unknown) => {
      assert.ok(error instanceof SlugLockedError)
      assert.equal(error.pid, process.pid)
      return true
    })
    release()
  })

  it('lets exactly one of two concurrent processes win', async () => {
    const results = (await Promise.all([contend(), contend()])).sort()
    assert.deepEqual(results, ['lost SlugLockedError', 'won'])
    assert.equal(fs.existsSync(lockFile('race')), false)
  })

  it('reclaims a lock left by a dead pid', async () => {
    fs.mkdirSync(path.dirname(lockFile('a')), { recursive: true })
    fs.writeFileSync(lockFile('a'), `${await deadPid()}\n`)
    const release = acquireSlugLock('a')
    assert.equal(fs.readFileSync(lockFile('a'), 'utf8').trim(), String(process.pid))
    release()
  })

  for (const owner of ['0', '-1', 'garbage', '']) {
    it(`treats a lock holding ${JSON.stringify(owner)} as dead`, () => {
      fs.mkdirSync(path.dirname(lockFile('a')), { recursive: true })
      fs.writeFileSync(lockFile('a'), owner)
      acquireSlugLock('a')()
    })
  }

  it('releases idempotently and never removes a lock it no longer holds', async () => {
    const release = acquireSlugLock('a')
    release()
    release()
    fs.writeFileSync(lockFile('a'), `${process.pid + 1}\n`)
    release()
    assert.equal(fs.readFileSync(lockFile('a'), 'utf8').trim(), String(process.pid + 1))
  })
})

describe('reclaimStaleLocks', () => {
  const writeLock = (slug: string, owner: string) => {
    fs.mkdirSync(path.dirname(lockFile(slug)), { recursive: true })
    fs.writeFileSync(lockFile(slug), owner)
  }

  it('removes locks whose owner is dead and keeps live ones', async () => {
    writeLock('dead', `${await deadPid()}\n`)
    writeLock('garbage', 'garbage')
    const release = acquireSlugLock('live')
    assert.deepEqual(reclaimStaleLocks().sort(), ['dead', 'garbage'])
    assert.equal(fs.existsSync(lockFile('dead')), false)
    assert.equal(fs.existsSync(lockFile('garbage')), false)
    assert.equal(fs.readFileSync(lockFile('live'), 'utf8').trim(), String(process.pid))
    release()
  })

  it('removes temp files left by a dead locker and keeps a live one', async () => {
    const dir = path.dirname(lockFile('a'))
    fs.mkdirSync(dir, { recursive: true })
    const dead = path.join(dir, `a.lock.${await deadPid()}.tmp`)
    const deadReclaim = path.join(dir, `c.lock.${await deadPid()}.reclaim`)
    const live = path.join(dir, `b.lock.${process.pid}.tmp`)
    for (const file of [dead, deadReclaim, live]) fs.writeFileSync(file, '1\n')
    reclaimStaleLocks()
    assert.equal(fs.existsSync(dead), false)
    assert.equal(fs.existsSync(deadReclaim), false)
    assert.equal(fs.existsSync(live), true)
  })

  it('ignores files that are not locks and a missing stacks directory', () => {
    assert.deepEqual(reclaimStaleLocks(), [])
    fs.mkdirSync(path.dirname(lockFile('a')), { recursive: true })
    fs.writeFileSync(path.join(path.dirname(lockFile('a')), 'a.json'), '{}')
    assert.deepEqual(reclaimStaleLocks(), [])
    assert.ok(fs.existsSync(path.join(path.dirname(lockFile('a')), 'a.json')))
  })
})
