import { findEscapedGroups, reapEscapedGroups } from './escapedGroups.mts'
import {
  currentBootTime,
  execWithTimeout,
  pidsInGroups,
  protectedGroups,
  verifyGroup,
  type CwdInside,
  type Exec,
} from './processIdentity.mts'
import { acquireSlugLock, SlugLockedError } from './slugLock.mts'
import { isAlive, listChildGroups, readChildGroups, removeChildGroupsOf, replaceChildGroupsOf, type ChildGroups, type ChildRecord } from './state.mts'

export type ReapedGroup = { slug: string; pgid: number }

export type ReapDeps = {
  kill?: (pid: number, signal: NodeJS.Signals) => void
  exec?: Exec
  warn?: (line: string) => void
  beforeRemove?: (record: ChildGroups) => void
  afterScan?: () => void
  cwdInside?: CwdInside
  heldSlug?: string
}

type Context = {
  guarded: Set<number> | null
  bootTime: string | undefined
  exec: Exec
  kill: NonNullable<ReapDeps['kill']>
  cwdInside?: CwdInside
}

type Assessment = { reapable: ChildRecord[]; conclusive: boolean; trusted: boolean }

function assess(record: ChildGroups, { guarded, bootTime, exec, cwdInside }: Context): Assessment {
  if (!Array.isArray(record.children)) return { reapable: [], conclusive: true, trusted: false }
  if (!guarded) return { reapable: [], conclusive: false, trusted: false }
  if (record.bootTime !== undefined) {
    if (bootTime === undefined) return { reapable: [], conclusive: false, trusted: false }
    if (record.bootTime !== bootTime) return { reapable: [], conclusive: true, trusted: false }
  }
  const check = { root: record.worktreePath, guarded, exec, cwdInside }
  const verdicts = record.children.map((child) => ({ child, verdict: verifyGroup(child, check) }))
  return {
    reapable: verdicts.filter(({ verdict }) => verdict === 'reap').map(({ child }) => child),
    conclusive: verdicts.every(({ verdict }) => verdict !== 'unknown'),
    trusted: true,
  }
}

type Outcome = { reaped: number[]; kept: ChildGroups | null; shared: number[]; conclusive: boolean }

function killGroups(pgids: number[], kill: Context['kill']): number[] {
  return pgids.filter((pgid) => {
    try {
      kill(-pgid, 'SIGKILL')
      return true
    } catch {
      return false
    }
  })
}

function reapGroupsOnly(record: ChildGroups, reapable: ChildRecord[], conclusive: boolean, context: Context): Outcome {
  const reaped = killGroups(reapable.map((child) => child.pgid), context.kill)
  return { reaped, kept: conclusive ? null : record, shared: [], conclusive }
}

function reapRecord(record: ChildGroups, context: Context): Outcome {
  const { reapable, conclusive, trusted } = assess(record, context)
  const untouched: Outcome = { reaped: [], kept: record, shared: [], conclusive: false }
  if (!trusted) return conclusive ? { ...untouched, kept: null, conclusive } : untouched
  if (record.bootTime === undefined) return reapGroupsOnly(record, reapable, conclusive, context)
  const reapablePgids = reapable.map((child) => child.pgid)
  const devServers = reapable.filter((child) => child.role === 'devServer').map((child) => child.pgid)
  const walked = findEscapedGroups(devServers, context.exec)
  const ownPids = pidsInGroups(reapablePgids, context.exec)
  if (walked === 'unknown' || ownPids === 'unknown') return untouched
  const reaped = killGroups(reapablePgids, context.kill)
  const escaped = reapEscapedGroups([...(record.descendants ?? []), ...walked], {
    root: record.worktreePath,
    guarded: context.guarded!,
    exec: context.exec,
    cwdInside: context.cwdInside,
    kill: context.kill,
    ownPids: new Set(ownPids),
  })
  const children = conclusive ? [] : record.children
  const descendants = [...escaped.shared, ...escaped.unverified]
  return {
    reaped: [...reaped, ...escaped.reaped],
    kept: children.length === 0 && descendants.length === 0 ? null : { ...record, children, descendants },
    shared: escaped.shared.map((child) => child.pgid),
    conclusive: conclusive && escaped.unverified.length === 0,
  }
}

function lockFor(slug: string, heldSlug: string | undefined): (() => void) | null {
  if (slug === heldSlug) return () => {}
  try {
    return acquireSlugLock(slug)
  } catch (error) {
    if (error instanceof SlugLockedError) return null
    throw error
  }
}

function settle(record: ChildGroups, context: Context, deps: ReapDeps, warn: (line: string) => void): ReapedGroup[] {
  const outcome = reapRecord(record, context)
  for (const pgid of outcome.shared) warn(`tsb: left process group ${pgid} (${record.slug}) running; another process still uses it`)
  if (!outcome.conclusive) {
    warn(`tsb: could not verify orphaned dev servers for ${record.slug}; will retry on the next tsb start or tsb gc`)
  }
  if (outcome.kept !== record) {
    deps.beforeRemove?.(record)
    if (outcome.kept) replaceChildGroupsOf(record.slug, record.supervisorPid, outcome.kept)
    else removeChildGroupsOf(record.slug, record.supervisorPid)
  }
  return outcome.reaped.map((pgid) => ({ slug: record.slug, pgid }))
}

export function reapOrphanedGroups(deps: ReapDeps = {}): ReapedGroup[] {
  const exec = deps.exec ?? execWithTimeout
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal))
  const warn = deps.warn ?? ((line) => process.stderr.write(`${line}\n`))
  const orphaned = listChildGroups().filter((record) => !isAlive(record.supervisorPid))
  if (orphaned.length === 0) return []
  const context: Context = { guarded: protectedGroups(exec), bootTime: currentBootTime(exec), exec, kill, cwdInside: deps.cwdInside }
  deps.afterScan?.()
  const reaped: ReapedGroup[] = []
  for (const scanned of orphaned) {
    const release = lockFor(scanned.slug, deps.heldSlug)
    if (!release) continue
    try {
      const record = readChildGroups(scanned.slug)
      if (record?.supervisorPid !== scanned.supervisorPid || isAlive(record.supervisorPid)) continue
      reaped.push(...settle(record, context, deps, warn))
    } finally {
      release()
    }
  }
  return reaped
}
