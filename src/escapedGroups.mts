import { pidsInGroups, processTable, verifyGroup, type Exec, type IdentityCheck, type Unknown } from './processIdentity.mts'
import type { ChildRecord } from './state.mts'

export function findEscapedGroups(rootPgids: number[], exec: Exec): ChildRecord[] | Unknown {
  if (rootPgids.length === 0) return []
  const table = processTable(exec)
  if (table === 'unknown') return 'unknown'
  const roots = new Set(rootPgids)
  const childrenOf = new Map<number, typeof table>()
  for (const row of table) childrenOf.set(row.ppid, [...(childrenOf.get(row.ppid) ?? []), row])
  const queue = table.filter((row) => roots.has(row.pgid))
  const seen = new Set(queue.map((row) => row.pid))
  const escaped: ChildRecord[] = []
  while (queue.length > 0) {
    for (const child of childrenOf.get(queue.shift()!.pid) ?? []) {
      if (seen.has(child.pid)) continue
      seen.add(child.pid)
      queue.push(child)
      if (!roots.has(child.pgid) && child.pid === child.pgid) {
        escaped.push({ pid: child.pid, pgid: child.pgid, startedAt: child.startedAt })
      }
    }
  }
  return escaped
}

export function listeningPorts(pids: number[], exec: Exec): number[] | Unknown {
  const out = exec('lsof', ['-n', '-P', '-a', '-p', pids.join(','), '-FpPn'])
  if (out === null) return 'unknown'
  const seen = new Set<number>()
  const ports = new Set<number>()
  let protocol = ''
  for (const line of out.split('\n')) {
    const field = line.slice(1)
    if (line.startsWith('p')) seen.add(Number(field))
    if (line.startsWith('p') || line.startsWith('f')) protocol = ''
    else if (line.startsWith('P')) protocol = field
    else if (line.startsWith('n') && protocol === 'TCP' && !field.includes('->')) {
      const port = field.match(/:(\d+)$/)?.[1]
      if (port) ports.add(Number(port))
    }
  }
  // Every process has at least a cwd fd, so a pid missing from the listing means lsof could not see it.
  return pids.length > 0 && pids.every((pid) => seen.has(pid)) ? [...ports] : 'unknown'
}

function socketHolders(port: number, exec: Exec): number[] | Unknown {
  const out = exec('lsof', ['-n', '-P', `-iTCP:${port}`, '-Fp'])
  if (out === null) return 'unknown'
  return out.split('\n').flatMap((line) => (line.startsWith('p') ? [Number(line.slice(1))] : []))
}

function usedByOthers(groupPids: number[], ours: Set<number>, exec: Exec): boolean | Unknown {
  const ports = listeningPorts(groupPids, exec)
  if (ports === 'unknown') return 'unknown'
  for (const port of ports) {
    const holders = socketHolders(port, exec)
    if (holders === 'unknown' || !holders.some((pid) => groupPids.includes(pid))) return 'unknown'
    if (holders.some((pid) => !ours.has(pid))) return true
  }
  return false
}

export type EscapedOutcome = { reaped: number[]; shared: ChildRecord[]; unverified: ChildRecord[] }

export type EscapedReap = IdentityCheck & {
  ownPids: Set<number>
  kill: (pid: number, signal: NodeJS.Signals) => void
}

export function reapEscapedGroups(candidates: ChildRecord[], options: EscapedReap): EscapedOutcome {
  const unique = [...new Map(candidates.map((candidate) => [candidate.pgid, candidate])).values()]
  const outcome: EscapedOutcome = { reaped: [], shared: [], unverified: [] }
  const verified = unique.filter((candidate) => {
    const verdict = verifyGroup(candidate, options)
    if (verdict === 'unknown') outcome.unverified.push(candidate)
    return verdict === 'reap'
  })
  if (verified.length === 0) return outcome
  const escapedPids = pidsInGroups(verified.map((candidate) => candidate.pgid), options.exec)
  if (escapedPids === 'unknown') return { ...outcome, unverified: [...outcome.unverified, ...verified] }
  const ours = new Set([...options.ownPids, ...escapedPids])
  for (const candidate of verified) {
    const groupPids = pidsInGroups([candidate.pgid], options.exec)
    const shared = groupPids === 'unknown' ? 'unknown' : usedByOthers(groupPids, ours, options.exec)
    if (shared === 'unknown') outcome.unverified.push(candidate)
    else if (shared) outcome.shared.push(candidate)
    else {
      try {
        options.kill(-candidate.pgid, 'SIGKILL')
        outcome.reaped.push(candidate.pgid)
      } catch {}
    }
  }
  return outcome
}
