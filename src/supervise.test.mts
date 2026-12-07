import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { SUPERVISE_SCRIPT } from './detach.mts'
import { LOG_MAX_BYTES } from './logs.mts'

const SLUG = 'wt-abcdef'

describe('supervise', () => {
  let home: string
  const log = () => path.join(home, 'logs', `${SLUG}.log`)
  const stale = () => path.join(home, 'stale-output')

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-supervise-'))
    fs.mkdirSync(path.join(home, 'logs'))
  })
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

  it('rotates a full stack log while running and writes to the current one, not the fd it was spawned with', () => {
    fs.writeFileSync(log(), 'x'.repeat(LOG_MAX_BYTES))
    const fd = fs.openSync(stale(), 'a')
    try {
      const result = spawnSync(process.execPath, ['--disable-warning=DEP0060', SUPERVISE_SCRIPT, path.join(home, 'missing'), SLUG], {
        env: { ...process.env, TSB_HOME: home },
        stdio: ['ignore', fd, fd],
        timeout: 10_000,
      })
      assert.equal(result.status, 1)
    } finally {
      fs.closeSync(fd)
    }
    assert.equal(fs.statSync(`${log()}.1`).size, LOG_MAX_BYTES)
    assert.match(fs.readFileSync(log(), 'utf8'), /^tsb: .* is not an admin-app-module-federation worktree/)
    assert.equal(fs.readFileSync(stale(), 'utf8'), '')
  })
})
