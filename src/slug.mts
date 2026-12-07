import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { currentBranch } from './git.mts'

const MAX_NAME_LENGTH = 40
const HASH_LENGTH = 6
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{6}$/

export const isSlug = (text: string): boolean => SLUG_PATTERN.test(text) && text.length <= MAX_NAME_LENGTH + 1 + HASH_LENGTH

function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_NAME_LENGTH)
    .replace(/-+$/, '')
}

export function slugFor(worktreePath: string, branch: string | null): string {
  const name = normalise(branch ?? '') || normalise(basename(worktreePath)) || 'wt'
  const hash = createHash('sha1').update(worktreePath).digest('hex').slice(0, HASH_LENGTH)
  return `${name}-${hash}`
}

export const worktreeSlug = (worktreePath: string): string => slugFor(worktreePath, currentBranch(worktreePath))

export const stackUrl = (slug: string, port: number) => `http://${slug}.localhost:${port}`

export const localStackUrl = (storybookPort: number) => `http://localhost:${storybookPort}`
