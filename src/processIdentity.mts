import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { ChildRecord } from './state.mts'

const EXEC_TIMEOUT_MS = 5000

export type Exec = (command: string, args: string[]) => string | null

export type Unknown = 'unknown'
export type Verdict = 'reap' | 'skip' | Unknown

export type CwdInside = (dir: string, root: string) => boolean

export const execWithin =
  (timeoutMs: number): Exec =>
  (command, args) => {
    const result = spawnSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    })
    return result.error || result.signal ? null : result.stdout
  }

export const execWithTimeout: Exec = execWithin(EXEC_TIMEOUT_MS)

const normaliseStart = (lstart: string) => lstart.replace(/\s+/g, ' ')

function inspectProcess(pid: number, exec: Exec): ChildRecord | null | Unknown {
  const out = exec('ps', ['-o', 'pgid=,lstart=', '-p', String(pid)])
  if (out === null) return 'unknown'
  const match = out.trim().match(/^(\d+)\s+(.+)$/)
  return match ? { pid, pgid: Number(match[1]), startedAt: normaliseStart(match[2]) } : null
}

export function processStartTime(pid: number, exec: Exec = execWithTimeout): string | null | Unknown {
  const found = inspectProcess(pid, exec)
  return found === 'unknown' || found === null ? found : found.startedAt
}

export function describeProcess(pid: number, exec: Exec = execWithTimeout): ChildRecord | null {
  const found = inspectProcess(pid, exec)
  return found === 'unknown' ? null : found
}

export function currentBootTime(exec: Exec = execWithTimeout): string | undefined {
  if (process.platform === 'darwin') return exec('sysctl', ['-n', 'kern.boottime'])?.match(/sec = (\d+)/)?.[1]
  if (process.platform !== 'linux') return undefined
  try {
    return fs.readFileSync('/proc/stat', 'utf8').match(/^btime (\d+)$/m)?.[1]
  } catch {
    return undefined
  }
}

export type ProcessRow = ChildRecord & { ppid: number }

export function processTable(exec: Exec): ProcessRow[] | Unknown {
  const out = exec('ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart='])
  if (out === null) return 'unknown'
  return out.split('\n').flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/)
    if (!match) return []
    return [{ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), startedAt: normaliseStart(match[4]) }]
  })
}

export const isSignallableGroup = (pgid: number) => Number.isInteger(pgid) && pgid > 1

export function protectedGroups(exec: Exec): Set<number> | null {
  const own = describeProcess(process.pid, exec)
  const parent = describeProcess(process.ppid, exec)
  if (!own || !parent) return null
  return new Set([process.pid, process.ppid, own.pgid, parent.pgid])
}

export function pidsInGroups(pgids: Iterable<number>, exec: Exec): number[] | Unknown {
  const table = processTable(exec)
  if (table === 'unknown') return 'unknown'
  const wanted = new Set(pgids)
  return table.filter((row) => wanted.has(row.pgid)).map((row) => row.pid)
}

function workingDirectories(pids: number[], exec: Exec): Map<number, string> | Unknown {
  const out = exec('lsof', ['-b', '-w', '-a', '-d', 'cwd', '-p', pids.join(','), '-Fpn'])
  if (out === null) return 'unknown'
  const cwds = new Map<number, string>()
  let pid: number | undefined
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && pid !== undefined) cwds.set(pid, line.slice(1))
  }
  return cwds
}

export function isInside(dir: string, root: string): boolean {
  if (!root || !path.isAbsolute(root)) return false
  const resolved = path.resolve(root)
  if (path.parse(resolved).root === resolved) return false
  const relative = path.relative(resolved, dir)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function groupRunsUnder(pgid: number, root: string, exec: Exec, cwdInside: CwdInside): Verdict {
  const pids = pidsInGroups([pgid], exec)
  if (pids === 'unknown') return 'unknown'
  if (pids.length === 0) return 'skip'
  const cwds = workingDirectories(pids, exec)
  if (cwds === 'unknown') return 'unknown'
  const verified = pids.every((pid) => {
    const cwd = cwds.get(pid)
    return cwd !== undefined && cwdInside(cwd, root)
  })
  return verified ? 'reap' : 'skip'
}

function leaderUnchanged(child: ChildRecord, exec: Exec): Verdict {
  if (child.pid !== child.pgid) return 'skip'
  const now = inspectProcess(child.pgid, exec)
  if (now === 'unknown') return 'unknown'
  return now !== null && now.pgid === child.pgid && now.startedAt === child.startedAt ? 'reap' : 'skip'
}

export type IdentityCheck = { root: string; guarded: Set<number>; exec: Exec; cwdInside?: CwdInside }

export function verifyGroup(child: ChildRecord, { root, guarded, exec, cwdInside = isInside }: IdentityCheck): Verdict {
  if (!isSignallableGroup(child.pgid) || guarded.has(child.pgid)) return 'skip'
  const leader = leaderUnchanged(child, exec)
  return leader === 'reap' ? groupRunsUnder(child.pgid, root, exec, cwdInside) : leader
}
