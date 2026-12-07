import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { isSlug, slugFor, worktreeSlug } from './slug.mts'

describe('slugFor', () => {
  it('distinguishes worktrees whose branches normalise identically', () => {
    const a = slugFor('/w/a', 'TEL-2111/a')
    const b = slugFor('/w/b', 'tel-2111-a')
    assert.notEqual(a, b)
    assert.match(a, /^tel-2111-a-[0-9a-f]{6}$/)
    assert.match(b, /^tel-2111-a-[0-9a-f]{6}$/)
  })

  it('is stable for the same input', () => {
    assert.equal(slugFor('/w/a', 'main'), slugFor('/w/a', 'main'))
  })

  it('is at most 47 characters', () => {
    assert.ok(slugFor('/w/a', 'x'.repeat(100)).length <= 47)
  })

  it('uses the directory name when detached', () => {
    assert.match(slugFor('/w/My_Tree', null), /^my-tree-[0-9a-f]{6}$/)
  })

  it('falls back to the directory name when the branch normalises to nothing', () => {
    assert.match(slugFor('/w/tree', '日本語'), /^tree-[0-9a-f]{6}$/)
    assert.match(slugFor('/w/tree', '///'), /^tree-[0-9a-f]{6}$/)
  })

  it('falls back to wt when nothing is usable', () => {
    assert.match(slugFor('/日本語', '///'), /^wt-[0-9a-f]{6}$/)
  })

  it('trims the dash exposed by truncation', () => {
    assert.match(slugFor('/w/a', 'a'.repeat(39) + '/b'), /^a{39}-[0-9a-f]{6}$/)
  })

  it('always yields a valid DNS label start', () => {
    for (const branch of ['日本語', '///', null, 'TEL-1/x', 'a'.repeat(39) + '/b']) {
      assert.match(slugFor('/w/tree', branch), /^[a-z0-9][a-z0-9-]*-[0-9a-f]{6}$/)
    }
  })

  it('produces slugs that isSlug accepts', () => {
    for (const [dir, branch] of [['/w/a', 'TEL-2111/a'], ['/w/x', null], ['/w/--', '--'], ['/w/a', 'x'.repeat(100)]] as const) {
      assert.ok(isSlug(slugFor(dir, branch)), slugFor(dir, branch))
    }
  })
})

describe('isSlug', () => {
  it('rejects anything slugFor cannot produce', () => {
    for (const bad of ['', 'a', '../x-abcdef', 'A-abcdef', 'a--b-abcdef', 'a-abcdeg', '-abcdef', 'a-abcdef/x', `${'a'.repeat(41)}-abcdef`]) {
      assert.equal(isSlug(bad), false, bad)
    }
  })
})

describe('worktreeSlug', () => {
  it("is the slug of the worktree's current branch, or its directory name when detached", () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-slug-')))
    try {
      execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'feature/x'])
      assert.equal(worktreeSlug(dir), slugFor(dir, 'feature/x'))
      execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x'])
      execFileSync('git', ['-C', dir, 'checkout', '-q', '--detach'])
      assert.equal(worktreeSlug(dir), slugFor(dir, null))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
