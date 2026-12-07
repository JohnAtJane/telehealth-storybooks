import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { branchState, currentBranch, worktreeLiveness } from './git.mts'

let root: string
let repo: string
let worktree: string

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' })

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-git-')))
  repo = path.join(root, 'repo')
  worktree = path.join(root, 'wt')
  fs.mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init')
  git(repo, 'worktree', 'add', '-q', '--detach', worktree)
})

afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

describe('worktreeLiveness', () => {
  it('is alive for a registered worktree and the main checkout', () => {
    assert.equal(worktreeLiveness(worktree), 'alive')
    assert.equal(worktreeLiveness(repo), 'alive')
  })

  it('is gone once the worktree is removed, even when a leftover directory remains', () => {
    git(repo, 'worktree', 'remove', '--force', worktree)
    fs.mkdirSync(path.join(worktree, 'tools/storybook-host/node_modules/.cache/storybook'), { recursive: true })
    assert.equal(worktreeLiveness(worktree), 'gone')
  })

  it('is gone when the path no longer exists', () => {
    git(repo, 'worktree', 'remove', '--force', worktree)
    assert.equal(worktreeLiveness(worktree), 'gone')
  })

  it('is unknown, never gone, when git fails or times out', () => {
    assert.equal(worktreeLiveness(worktree, () => null), 'unknown')
  })

  it('is unknown, never gone, when the .git entry cannot be inspected', () => {
    assert.equal(worktreeLiveness('relative/path'), 'unknown')
    assert.equal(worktreeLiveness(''), 'unknown')
  })
})

describe('branchState', () => {
  it('names the branch, or null when HEAD is detached', () => {
    assert.deepEqual(branchState(repo), { branch: 'main' })
    assert.deepEqual(branchState(worktree), { branch: null })
    assert.equal(currentBranch(repo), 'main')
    assert.equal(currentBranch(worktree), null)
  })

  it('is unknown when git errors or times out', () => {
    assert.equal(branchState(path.join(root, 'missing')), 'unknown')
    assert.equal(branchState(repo, () => null), 'unknown')
    assert.equal(branchState(repo, () => ({ status: 128, stdout: '' })), 'unknown')
  })
})
