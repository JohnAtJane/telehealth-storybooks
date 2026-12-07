import { freePorts, isPortFree, isReservedPort } from './ports.mts'
import type { Ports } from './probe.mts'
import { staleRecords, type StaleDeps } from './staleRecords.mts'
import { listPortRecords, readLiveStacks, readPortRecord, removePortRecord, writePortRecord } from './state.mts'

const FRESH_ATTEMPTS = 20

export type PortDeps = { isPortFree?: (port: number) => Promise<boolean>; freePorts?: (n: number) => Promise<number[]> }

export async function choosePorts(previous: Ports | null, taken: Set<number>, deps: PortDeps = {}): Promise<Ports> {
  const isFree = deps.isPortFree ?? isPortFree
  const allocate = deps.freePorts ?? freePorts
  const usable = (port: number) => !isReservedPort(port) && !taken.has(port)
  if (previous && previous.storybook !== previous.remote && usable(previous.storybook) && usable(previous.remote)) {
    if ((await isFree(previous.storybook)) && (await isFree(previous.remote))) return previous
  }
  for (let attempt = 0; attempt < FRESH_ATTEMPTS; attempt++) {
    const [remote, storybook] = await allocate(2)
    if (usable(remote!) && usable(storybook!)) return { remote: remote!, storybook: storybook! }
  }
  throw new Error(`could not find two free ports outside ${[...taken].join(', ')} after ${FRESH_ATTEMPTS} attempts`)
}

function portsHeldByOthers(slug: string): Set<number> {
  const stacks = readLiveStacks().filter((stack) => stack.slug !== slug)
  const records = listPortRecords().filter((record) => record.slug !== slug)
  return new Set([...stacks, ...records].flatMap((owner) => [owner.storybookPort, owner.remotePort]))
}

export async function stickyPortsFor(slug: string, worktreePath: string, deps: PortDeps = {}): Promise<Ports> {
  const record = readPortRecord(slug)
  const previous = record && { storybook: record.storybookPort, remote: record.remotePort }
  const ports = await choosePorts(previous, portsHeldByOthers(slug), deps)
  writePortRecord({ slug, worktreePath, storybookPort: ports.storybook, remotePort: ports.remote })
  return ports
}

export function gcPortRecords(deps: StaleDeps = {}): string[] {
  const stale = staleRecords(listPortRecords(), deps).map((record) => record.slug)
  for (const slug of stale) removePortRecord(slug)
  return stale
}
