import type { ChildProcess } from 'node:child_process'
import type { Writable } from 'node:stream'
import type { DescendantTracker } from './descendantTracker.mts'
import type { ReapedGroup } from './orphans.mts'
import type { Ports, ProbeOptions, ProbeTarget } from './probe.mts'
import { spawnPrefixed, type PrefixedChild, type SpawnFn } from './processGroup.mts'
import { describeProcess } from './processIdentity.mts'
import { writeChildGroups, writeStartStatus, type ChildRecord, type StartStatus } from './state.mts'
import type { ensureRoom } from './whereby.mts'

export type SupervisorDeps = {
  spawn?: SpawnFn
  ensureRoom?: typeof ensureRoom
  gcRooms?: () => Promise<string[]>
  gcPortRecords?: () => string[]
  stackPorts?: (slug: string, worktreePath: string) => Promise<Ports>
  ensureRouter?: (port: number) => Promise<void>
  probe?: (target: ProbeTarget, options: ProbeOptions) => Promise<void>
  reapOrphans?: (heldSlug: string) => ReapedGroup[]
  bootTime?: () => string | undefined
  reclaimLocks?: () => string[]
  descendantPollMs?: number
  claimTimeoutMs?: number
  expectedSlug?: string | null
  exit?: (code: number) => void
  stdout?: Writable
  stderr?: Writable
}

export const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

export class Abort extends Error {
  readonly exitCode: number
  constructor(message: string, exitCode = 1) {
    super(message)
    this.exitCode = exitCode
  }
}

export type Resolved = Required<SupervisorDeps>

export type Run = {
  deps: Resolved
  children: Set<ChildProcess>
  stopped: AbortSignal
  stop: (code: number) => void
  fail: (message: string, code: number) => void
  failure: string | null
  warn: (message: string) => void
  status: Omit<StartStatus, 'state' | 'reason' | 'exitCode' | 'updatedAt'> | null
  releaseLock: () => void
  registeredSlug: string | null
  childGroupsOwner: { slug: string; worktreePath: string; bootTime: string | undefined } | null
  startedAt: string
  childRecords: Map<ChildProcess, ChildRecord>
  devServers: Set<ChildProcess>
  descendants: DescendantTracker | null
}

export function reportStatus(run: Run, state: StartStatus['state'], details: Pick<StartStatus, 'reason' | 'exitCode'> = {}): void {
  if (run.status) writeStartStatus({ ...run.status, state, ...details, updatedAt: new Date().toISOString() })
}

export function saveChildGroups(run: Run): void {
  if (!run.childGroupsOwner) return
  const children = [...run.children].flatMap((child) => run.childRecords.get(child) ?? [])
  const descendants = run.descendants?.records() ?? []
  writeChildGroups({ ...run.childGroupsOwner, supervisorPid: process.pid, children, descendants })
}

function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([key]) => key !== 'WHEREBY_API_KEY' && !key.startsWith('TSB_'))
  return { ...Object.fromEntries(inherited), ...extra }
}

type Role = NonNullable<ChildRecord['role']>

export function startChild(run: Run, role: Role, name: string, args: string[], cwd: string, env: Record<string, string>): PrefixedChild {
  const { spawn, stdout, stderr } = run.deps
  const started = spawnPrefixed({ spawn, name, args, cwd, env: childEnv(env), stdout, stderr })
  run.children.add(started.child)
  if (role === 'devServer') run.devServers.add(started.child)
  const record = started.child.pid ? describeProcess(started.child.pid) : null
  if (record) run.childRecords.set(started.child, { ...record, role })
  saveChildGroups(run)
  return started
}

export const whenStopped = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
