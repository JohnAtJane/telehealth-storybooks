import { branchState, worktreeLiveness, type Liveness } from './git.mts'
import { slugFor } from './slug.mts'
import { heldSlugLocks } from './slugLock.mts'
import { readLiveStacks } from './state.mts'

export type StaleDeps = {
  worktreeLiveness?: (path: string) => Liveness
  currentSlug?: (worktreePath: string) => string | 'unknown'
  heldSlugs?: () => Set<string>
}

type SlugRecord = { slug: string; worktreePath: string }

function currentSlugOf(worktreePath: string): string | 'unknown' {
  const state = branchState(worktreePath)
  return state === 'unknown' ? 'unknown' : slugFor(worktreePath, state.branch)
}

const heldSlugs = () => new Set([...readLiveStacks().map((stack) => stack.slug), ...heldSlugLocks()])

export function staleRecords<T extends SlugRecord>(records: T[], deps: StaleDeps = {}): T[] {
  const liveness = deps.worktreeLiveness ?? ((worktreePath: string) => worktreeLiveness(worktreePath))
  const currentSlug = deps.currentSlug ?? currentSlugOf
  const held = (deps.heldSlugs ?? heldSlugs)()
  return records.filter((record) => {
    const state = liveness(record.worktreePath)
    if (state !== 'alive') return state === 'gone'
    if (held.has(record.slug)) return false
    const current = currentSlug(record.worktreePath)
    return current !== 'unknown' && current !== record.slug
  })
}
