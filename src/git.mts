import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const GIT_TIMEOUT_MS = 5000
const DETACHED_STATUS = 1

export type Liveness = 'alive' | 'gone' | 'unknown'

export type GitResult = { status: number; stdout: string } | null

export type GitRun = (dir: string, args: string[]) => GitResult

export type BranchState = { branch: string | null } | 'unknown'

const runGit: GitRun = (dir, args) => {
  const result = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: GIT_TIMEOUT_MS,
  })
  return result.error || result.signal || result.status === null ? null : { status: result.status, stdout: result.stdout.trim() }
}

const outputOf = (result: GitResult): string | null => (result?.status === 0 ? result.stdout : null)

export function branchState(worktreePath: string, run: GitRun = runGit): BranchState {
  const result = run(worktreePath, ['symbolic-ref', '--short', '-q', 'HEAD'])
  if (result?.status === 0) return { branch: result.stdout || null }
  return result?.status === DETACHED_STATUS ? { branch: null } : 'unknown'
}

export function currentBranch(worktreePath: string): string | null {
  const state = branchState(worktreePath)
  return state === 'unknown' ? null : state.branch
}

export function gitToplevel(dir: string): string | null {
  return outputOf(runGit(dir, ['rev-parse', '--show-toplevel'])) || null
}

export function mainCheckout(dir: string): string | null {
  const first = outputOf(runGit(dir, ['worktree', 'list', '--porcelain']))?.split('\n')[0] ?? ''
  return first.startsWith('worktree ') ? first.slice('worktree '.length) : null
}

export function isGitIgnored(repo: string, relativePath: string): boolean {
  return runGit(repo, ['check-ignore', '-q', relativePath])?.status === 0
}

export function worktreeLiveness(worktreePath: string, run: GitRun = runGit): Liveness {
  if (!path.isAbsolute(worktreePath)) return 'unknown'
  try {
    fs.lstatSync(path.join(worktreePath, '.git'))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : 'unknown'
  }
  return outputOf(run(worktreePath, ['rev-parse', '--is-inside-work-tree'])) === 'true' ? 'alive' : 'unknown'
}
