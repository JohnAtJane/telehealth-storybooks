import { spawn as nodeSpawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { ensureRouter } from './ensureRouter.mts'
import { reapOrphanedGroups } from './orphans.mts'
import { probeDevServers } from './probe.mts'
import { killGroup, killGroupNow } from './processGroup.mts'
import { currentBootTime } from './processIdentity.mts'
import { reclaimStaleLocks } from './slugLock.mts'
import { Abort, reportStatus, STOP_SIGNALS, whenStopped, type Resolved, type Run, type SupervisorDeps } from './stackRun.mts'
import { startStack } from './stackStartup.mts'
import { gcPortRecords, stickyPortsFor } from './stickyPorts.mts'
import { removeChildGroups, removeStack, removeStartStatusOf, writeChildGroups } from './state.mts'
import { ensureRoom, gcRooms } from './whereby.mts'

export type { SupervisorDeps } from './stackRun.mts'
export { assertDevEnvironment, planProcesses, type ProcessSpec } from './stackStartup.mts'

const DESCENDANT_POLL_MS = 5000
const CLAIM_TIMEOUT_MS = 10_000

type StopSignal = (typeof STOP_SIGNALS)[number]

function resolveDeps(deps: SupervisorDeps): Resolved {
  return {
    spawn: nodeSpawn,
    ensureRoom,
    gcRooms: () => gcRooms(),
    gcPortRecords: () => gcPortRecords(),
    stackPorts: (slug, worktreePath) => stickyPortsFor(slug, worktreePath),
    ensureRouter: (port) => ensureRouter(port),
    probe: probeDevServers,
    reapOrphans: (heldSlug) => reapOrphanedGroups({ heldSlug }),
    bootTime: () => currentBootTime(),
    reclaimLocks: reclaimStaleLocks,
    descendantPollMs: DESCENDANT_POLL_MS,
    claimTimeoutMs: CLAIM_TIMEOUT_MS,
    expectedSlug: null,
    exit: (code) => process.exit(code),
    stdout: process.stdout,
    stderr: process.stderr,
    ...deps,
  }
}

const signalExitCode = (signal: StopSignal) => 128 + os.constants.signals[signal]

function settleStatus(run: Run, exitCode: number): void {
  if (!run.status) return
  if (run.registeredSlug) removeStartStatusOf(run.status.slug, process.pid)
  else reportStatus(run, 'failed', { reason: run.failure ?? `stopped with exit code ${exitCode} before the stack was ready`, exitCode })
  run.status = null
}

function releaseClaims(run: Run, exitCode: number): void {
  settleStatus(run, exitCode)
  if (run.registeredSlug) removeStack(run.registeredSlug)
  run.registeredSlug = null
  const leftover = run.descendants?.records() ?? []
  if (run.childGroupsOwner && leftover.length > 0) {
    writeChildGroups({ ...run.childGroupsOwner, supervisorPid: process.pid, children: [], descendants: leftover })
  } else if (run.childGroupsOwner) removeChildGroups(run.childGroupsOwner.slug)
  run.childGroupsOwner = null
  run.releaseLock()
}

function beginDescendantStop(run: Run): (warn: (message: string) => void) => void {
  const owner = run.childGroupsOwner
  if (owner && owner.bootTime === undefined && run.devServers.size > 0) {
    return (warn) => warn(`boot time unknown; not stopping escaped dev server processes of ${owner.slug}`)
  }
  return run.descendants?.beginStop([...run.children].flatMap((child) => child.pid ?? [])) ?? (() => {})
}

export async function runStack(worktreePath: string, deps: SupervisorDeps = {}): Promise<void> {
  const controller = new AbortController()
  let exitCode = 0
  let exited = false
  const run: Run = {
    deps: resolveDeps(deps),
    children: new Set(),
    stopped: controller.signal,
    stop: (code) => {
      if (controller.signal.aborted) return
      exitCode = code
      controller.abort()
    },
    fail: (message, code) => {
      if (controller.signal.aborted) return
      run.failure = message
      run.warn(message)
      run.stop(code)
    },
    failure: null,
    warn: (message) => run.deps.stderr.write(`tsb: ${message}\n`),
    status: null,
    releaseLock: () => {},
    registeredSlug: null,
    childGroupsOwner: null,
    startedAt: '',
    childRecords: new Map(),
    devServers: new Set(),
    descendants: null,
  }
  const exitOnce = () => {
    if (exited) return
    exited = true
    for (const [signal, handler] of handlers) process.off(signal, handler)
    run.deps.stdout.off('error', onOutputError)
    run.deps.stderr.off('error', onOutputError)
    releaseClaims(run, exitCode)
    run.deps.exit(exitCode)
  }
  const forceExit = () => {
    const stopDescendants = beginDescendantStop(run)
    for (const child of run.children) killGroupNow(child)
    stopDescendants(run.warn)
    exitOnce()
  }
  const onSignal = (signal: StopSignal) => (controller.signal.aborted ? forceExit() : run.stop(signalExitCode(signal)))
  const handlers = STOP_SIGNALS.map((signal) => [signal, () => onSignal(signal)] as const)
  const onOutputError = () => run.stop(1)
  for (const [signal, handler] of handlers) process.on(signal, handler)
  run.deps.stdout.on('error', onOutputError)
  run.deps.stderr.on('error', onOutputError)

  try {
    await startStack(run, path.resolve(worktreePath))
    await whenStopped(run.stopped)
  } catch (error) {
    run.fail((error as Error).message, error instanceof Abort ? error.exitCode : 1)
  } finally {
    const stopDescendants = beginDescendantStop(run)
    await Promise.all([...run.children].map((child) => killGroup(child, { warn: run.warn })))
    if (!exited) stopDescendants(run.warn)
    exitOnce()
  }
}
