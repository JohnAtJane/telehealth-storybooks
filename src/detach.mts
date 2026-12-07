import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { formatChecks, hasFailures, runDoctor, type Check } from './doctor.mts'
import { ROUTER_NODE_FLAGS } from './ensureRouter.mts'
import { probeRouter, type RouterHealth } from './health.mts'
import type { SpawnFn } from './processGroup.mts'
import { STOP_SIGNALS } from './stackRun.mts'
import { routerPort } from './router.mts'
import { logFileOf, logPosition, readLogSince, rotateIfFull, type LogPosition } from './logs.mts'
import { localStackUrl, stackUrl, worktreeSlug } from './slug.mts'
import {
  ensureStateDir,
  openPrivateAppend,
  readLiveStacks,
  readStartStatus,
  stackOfWorktree,
  stackLiveness,
  startingStatusOf,
  tsbHome,
  type Stack,
  type StackLiveness,
  type StartStatus,
} from './state.mts'

export const READY_TIMEOUT_MS = 5 * 60_000
const POLL_MS = 250
const INTERRUPT_STOP_WAIT_MS = 20_000
const INTERRUPTED_EXIT_CODE = 130
export const SUPERVISE_SCRIPT = fileURLToPath(new URL('./supervise.mts', import.meta.url))

export type DetachDeps = {
  spawn?: SpawnFn
  runDoctor?: (worktreePath: string) => Promise<Check[]>
  probeRouter?: (port: number) => Promise<RouterHealth>
  worktreeSlug?: (worktreePath: string) => string
  onInterrupt?: (handler: () => void) => () => void
  liveness?: (supervisor: Pick<StartStatus, 'supervisorPid' | 'supervisorStartedAt'>) => StackLiveness
  readyTimeoutMs?: number
  pollMs?: number
  stdout?: NodeJS.WritableStream
  stderr?: NodeJS.WritableStream
}

type Resolved = Required<DetachDeps>

function listenForInterrupts(handler: () => void): () => void {
  for (const signal of STOP_SIGNALS) process.on(signal, handler)
  return () => {
    for (const signal of STOP_SIGNALS) process.off(signal, handler)
  }
}

const resolveDeps = (deps: DetachDeps): Resolved => ({
  spawn: nodeSpawn,
  runDoctor: (worktreePath) => runDoctor(worktreePath),
  probeRouter: (port) => probeRouter(port),
  worktreeSlug,
  onInterrupt: listenForInterrupts,
  liveness: (supervisor) => stackLiveness(supervisor),
  readyTimeoutMs: READY_TIMEOUT_MS,
  pollMs: POLL_MS,
  stdout: process.stdout,
  stderr: process.stderr,
  ...deps,
})

type Exit = { code: number | null; signal: NodeJS.Signals | null } | { error: Error }

type Supervisor = {
  pid: number
  child: ChildProcess | null
  log: { file: string; start: LogPosition; attached: boolean } | null
  exited: () => Exit | null
}

type Start = { worktreePath: string; slug: string; url: string; port: number }

const stackUrls = (stack: Stack, port: number) => `${stackUrl(stack.slug, port)} and ${localStackUrl(stack.storybookPort)}`

function readyUrls(start: Start, supervisor: Supervisor): string {
  const stack = readLiveStacks().find((candidate) => candidate.slug === start.slug && candidate.supervisorPid === supervisor.pid)
  return stack ? stackUrls(stack, start.port) : start.url
}

function spawnSupervisor(start: Start, spawn: SpawnFn): Supervisor {
  ensureStateDir('logs')
  const file = logFileOf(start.slug)
  rotateIfFull(file)
  const position = logPosition(file)
  const fd = openPrivateAppend(file)
  let child: ChildProcess
  try {
    child = spawn(process.execPath, [...ROUTER_NODE_FLAGS, SUPERVISE_SCRIPT, start.worktreePath, start.slug], {
      cwd: tsbHome(),
      detached: true,
      stdio: ['ignore', fd, fd],
      env: process.env,
    })
  } finally {
    fs.closeSync(fd)
  }
  let exit: Exit | null = null
  child.once('exit', (code, signal) => (exit ??= { code, signal }))
  child.once('error', (error) => (exit ??= { error }))
  child.unref()
  return { pid: child.pid ?? -1, child, log: { file, start: position, attached: false }, exited: () => exit }
}

function attachTo(status: StartStatus, liveness: Resolved['liveness']): Supervisor {
  const file = logFileOf(status.slug)
  return {
    pid: status.supervisorPid,
    child: null,
    log: { file, start: logPosition(file), attached: true },
    exited: () => (liveness(status) === 'dead' ? { code: null, signal: null } : null),
  }
}

function lastTsbLine(supervisor: Supervisor): string | null {
  if (!supervisor.log) return null
  try {
    const lines = readLogSince(supervisor.log.file, supervisor.log.start).split('\n')
    return lines.findLast((line) => line.startsWith('tsb: '))?.slice('tsb: '.length) ?? null
  } catch {
    return null
  }
}

function exitReason(supervisor: Supervisor, exit: Exit): string {
  const logged = lastTsbLine(supervisor)
  if (logged) return logged
  if ('error' in exit) return `the supervisor failed to start: ${exit.error.message}`
  const how = exit.signal ? ` on ${exit.signal}` : exit.code === null ? '' : ` with code ${exit.code}`
  return `the supervisor (pid ${supervisor.pid}) exited${how} before the stack was ready`
}

type Outcome = { kind: 'ready' | 'timeout' | 'interrupted' } | { kind: 'already-running'; stack: Stack } | { kind: 'failed'; reason: string }

async function isServing(start: Start, supervisor: Supervisor, d: Resolved): Promise<boolean> {
  const registered = readLiveStacks().some((stack) => stack.slug === start.slug && stack.supervisorPid === supervisor.pid)
  return registered && (await d.probeRouter(start.port)).state === 'tsb'
}

type Waited = { outcome: Outcome; supervisor: Supervisor }

function concurrentWinner(start: Start, loser: Supervisor, liveness: Resolved['liveness']): Stack | StartStatus | null {
  const running = stackOfWorktree(readLiveStacks(), start.slug, start.worktreePath)
  if (running && running.supervisorPid !== loser.pid) return running
  const starting = startingStatusOf(readStartStatus(start.slug), liveness)
  return starting && starting.supervisorPid !== loser.pid ? starting : null
}

async function waitForOutcome(start: Start, first: Supervisor, d: Resolved, interrupted: () => boolean): Promise<Waited> {
  const deadline = Date.now() + d.readyTimeoutMs
  let supervisor = first
  const done = (outcome: Outcome): Waited => ({ outcome, supervisor })
  for (;;) {
    const exit = supervisor.exited()
    const status = readStartStatus(start.slug)
    const own = status?.supervisorPid === supervisor.pid ? status : null
    if (own?.state === 'failed') return done({ kind: 'failed', reason: own.reason ?? 'the supervisor reported a failure' })
    if (own?.state === 'ready' && !exit && (await isServing(start, supervisor, d))) return done({ kind: 'ready' })
    if (exit) {
      const winner = concurrentWinner(start, supervisor, d.liveness)
      if (winner && !('state' in winner)) return done({ kind: 'already-running', stack: winner })
      if (!winner) return done({ kind: 'failed', reason: exitReason(supervisor, exit) })
      d.stderr.write(`tsb: ${start.slug} is being started by supervisor pid ${winner.supervisorPid}; waiting for it\n`)
      supervisor = attachTo(winner, d.liveness)
      continue
    }
    if (interrupted()) return done({ kind: 'interrupted' })
    if (Date.now() >= deadline) return done({ kind: 'timeout' })
    await sleep(d.pollMs)
  }
}

async function stopOwnSupervisor(supervisor: Supervisor, interrupts: () => number): Promise<boolean> {
  let sent = 0
  const deadline = Date.now() + INTERRUPT_STOP_WAIT_MS
  while (!supervisor.exited()) {
    if (Date.now() >= deadline) return false
    if (sent < interrupts()) {
      sent = interrupts()
      supervisor.child!.kill('SIGTERM')
    }
    await sleep(100)
  }
  return true
}

function shownLog(supervisor: Supervisor): string | null {
  const log = supervisor.log
  if (!log) return null
  if (!log.attached) return log.file
  const now = logPosition(log.file)
  const advanced = now.ino !== null && (now.ino !== log.start.ino || now.size > log.start.size)
  return advanced ? log.file : null
}

const nothingLogged = (file: string, subject: string) => `nothing new in ${file}; if ${subject} was started in the foreground, its output is in that terminal`

const logHint = (supervisor: Supervisor) => {
  const file = shownLog(supervisor)
  if (file) return `; log: ${file}`
  return supervisor.log?.attached ? `; ${nothingLogged(supervisor.log.file, 'it')}` : ''
}

async function report(start: Start, supervisor: Supervisor, outcome: Outcome, d: Resolved, interrupts: () => number): Promise<number> {
  const out = (line: string) => d.stdout.write(`tsb: ${line}\n`)
  const err = (line: string) => d.stderr.write(`tsb: ${line}\n`)
  const stopHint = `stop it with: tsb stop --dir ${start.worktreePath}`
  switch (outcome.kind) {
    case 'already-running':
      out(`${outcome.stack.slug} is already running at ${stackUrls(outcome.stack, start.port)}`)
      return 0
    case 'ready':
      out(`${start.slug} is ready at ${readyUrls(start, supervisor)}`)
      out(`running detached (supervisor pid ${supervisor.pid})${logHint(supervisor)}; ${stopHint}`)
      return 0
    case 'failed':
      err(outcome.reason)
      if (shownLog(supervisor)) err(`see ${shownLog(supervisor)}`)
      else if (supervisor.log?.attached) err(nothingLogged(supervisor.log.file, start.slug))
      return 1
    case 'timeout':
      err(`${start.slug} is not ready after ${d.readyTimeoutMs / 1000}s; its supervisor (pid ${supervisor.pid}) is still running${logHint(supervisor)}`)
      err(stopHint)
      return 1
    case 'interrupted':
      if (!supervisor.child) {
        err(`stopped waiting; ${start.slug} is still starting under supervisor pid ${supervisor.pid}, which this command did not start`)
        return INTERRUPTED_EXIT_CODE
      }
      err(`interrupted before ${start.slug} was ready; stopping its supervisor (pid ${supervisor.pid})`)
      if (!(await stopOwnSupervisor(supervisor, interrupts))) err(`the supervisor (pid ${supervisor.pid}) is still stopping${logHint(supervisor)}`)
      return INTERRUPTED_EXIT_CODE
  }
}

export async function startDetached(worktreePath: string, deps: DetachDeps = {}): Promise<number> {
  const d = resolveDeps(deps)
  const port = routerPort(process.env.TSB_PORT)
  const slug = d.worktreeSlug(worktreePath)
  const running = stackOfWorktree(readLiveStacks(), slug, worktreePath)
  if (running) {
    d.stdout.write(`tsb: ${running.slug} is already running at ${stackUrls(running, port)}\n`)
    return 0
  }
  const start: Start = { worktreePath, slug, url: stackUrl(slug, port), port }
  let interrupts = 0
  const stopListening = d.onInterrupt(() => void interrupts++)
  try {
    const starting = startingStatusOf(readStartStatus(slug), d.liveness)
    if (starting) {
      d.stderr.write(`tsb: ${slug} is already starting (supervisor pid ${starting.supervisorPid}); waiting for it\n`)
    } else {
      const checks = await d.runDoctor(worktreePath)
      if (hasFailures(checks)) {
        d.stderr.write(formatChecks(checks))
        return 1
      }
      if (interrupts > 0) return INTERRUPTED_EXIT_CODE
    }
    const supervisor = starting ? attachTo(starting, d.liveness) : spawnSupervisor(start, d.spawn)
    const waited = await waitForOutcome(start, supervisor, d, () => interrupts > 0)
    return await report(start, waited.supervisor, waited.outcome, d, () => interrupts)
  } finally {
    stopListening()
  }
}
