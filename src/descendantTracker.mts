import { findEscapedGroups, reapEscapedGroups } from './escapedGroups.mts'
import { execWithTimeout, pidsInGroups, protectedGroups, type Exec } from './processIdentity.mts'
import type { ChildRecord } from './state.mts'

export type TrackerOptions = {
  root: string
  roots: () => number[]
  adopted: ChildRecord[]
  exec?: Exec
  kill?: (pid: number, signal: NodeJS.Signals) => void
}

export class DescendantTracker {
  #known = new Map<number, ChildRecord>()
  readonly #options: Required<TrackerOptions>

  constructor(options: TrackerOptions) {
    this.#options = { exec: execWithTimeout, kill: (pid, signal) => process.kill(pid, signal), ...options }
    for (const record of options.adopted) this.#known.set(record.pgid, record)
  }

  records(): ChildRecord[] {
    return [...this.#known.values()]
  }

  poll(): boolean {
    const found = findEscapedGroups(this.#options.roots(), this.#options.exec)
    if (found === 'unknown') return false
    const fresh = found.filter((record) => this.#known.get(record.pgid)?.startedAt !== record.startedAt)
    for (const record of fresh) this.#known.set(record.pgid, record)
    return fresh.length > 0
  }

  beginStop(groupPgids: number[]): (warn: (message: string) => void) => void {
    this.poll()
    if (this.#known.size === 0) return () => {}
    const { exec, kill, root } = this.#options
    const ownPids = pidsInGroups(groupPgids, exec)
    return (warn) => {
      const guarded = protectedGroups(exec)
      if (!guarded || ownPids === 'unknown') {
        warn('could not verify escaped dev server processes; will retry on the next tsb start or tsb gc')
        return
      }
      const outcome = reapEscapedGroups(this.records(), { root, guarded, exec, kill, ownPids: new Set(ownPids) })
      this.#known = new Map([...outcome.shared, ...outcome.unverified].map((record) => [record.pgid, record]))
      for (const { pgid } of outcome.shared) warn(`left process group ${pgid} running; another process still uses it`)
      if (outcome.unverified.length > 0) {
        warn('could not verify escaped dev server processes; will retry on the next tsb start or tsb gc')
      }
    }
  }
}
