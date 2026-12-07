import { setTimeout as sleep } from 'node:timers/promises'
import { freePorts, isPortFree, isReservedPort } from './ports.mts'
import type { Ports } from './probe.mts'
import { acquireSlugLock, SlugLockedError } from './slugLock.mts'
import { staleRecords, type StaleDeps } from './staleRecords.mts'
import { listPortRecords, readLiveStacks, readPortRecord, removePortRecord, writePortRecord } from './state.mts'

const FRESH_ATTEMPTS = 20
export const PORTS_LOCK = '_ports'
const PORTS_LOCK_TIMEOUT_MS = 10_000
const PORTS_LOCK_RETRY_MS = 25

export class PortsLockBusyError extends Error {
  override name = 'PortsLockBusyError'
  constructor(locked: SlugLockedError, timeoutMs: number) {
    super(
      `could not reserve this stack's ports within ${timeoutMs / 1000}s: the ports lock ${locked.file} is held by running pid ${locked.pid}, another tsb start choosing its ports; wait for it, then run tsb start again`,
    )
  }
}

export type PortDeps = {
  isPortFree?: (port: number) => Promise<boolean>
  freePorts?: (n: number) => Promise<number[]>
  lockTimeoutMs?: number
}

export async function choosePorts(previous: Ports | null, taken: Set<number>, deps: PortDeps = {}): Promise<Ports> {
  const isFree = deps.isPortFree ?? isPortFree
  const allocate = deps.freePorts ?? freePorts
  const usable = async ({ storybook, remote }: Ports) =>
    storybook !== remote &&
    [storybook, remote].every((port) => !isReservedPort(port) && !taken.has(port)) &&
    (await isFree(storybook)) &&
    (await isFree(remote))
  if (previous && (await usable(previous))) return previous
  for (let attempt = 0; attempt < FRESH_ATTEMPTS; attempt++) {
    const [remote, storybook] = await allocate(2)
    const fresh = { remote: remote!, storybook: storybook! }
    if (await usable(fresh)) return fresh
  }
  throw new Error(`could not find two free ports outside ${[...taken].join(', ')} after ${FRESH_ATTEMPTS} attempts`)
}

function portsHeldByOthers(slug: string): Set<number> {
  const stacks = readLiveStacks().filter((stack) => stack.slug !== slug)
  const records = listPortRecords().filter((record) => record.slug !== slug)
  return new Set([...stacks, ...records].flatMap((owner) => [owner.storybookPort, owner.remotePort]))
}

async function withPortsLock<T>(timeoutMs: number, work: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let release: () => void
  for (;;) {
    try {
      release = acquireSlugLock(PORTS_LOCK)
      break
    } catch (error) {
      if (!(error instanceof SlugLockedError)) throw error
      if (Date.now() >= deadline) throw new PortsLockBusyError(error, timeoutMs)
      await sleep(PORTS_LOCK_RETRY_MS)
    }
  }
  try {
    return await work()
  } finally {
    release()
  }
}

export async function stickyPortsFor(slug: string, worktreePath: string, deps: PortDeps = {}): Promise<Ports> {
  return withPortsLock(deps.lockTimeoutMs ?? PORTS_LOCK_TIMEOUT_MS, async () => {
    const record = readPortRecord(slug)
    const previous = record && { storybook: record.storybookPort, remote: record.remotePort }
    const ports = await choosePorts(previous, portsHeldByOthers(slug), deps)
    writePortRecord({ slug, worktreePath, storybookPort: ports.storybook, remotePort: ports.remote })
    return ports
  })
}

export function gcPortRecords(deps: StaleDeps = {}): string[] {
  const stale = staleRecords(listPortRecords(), deps).map((record) => record.slug)
  for (const slug of stale) removePortRecord(slug)
  return stale
}
