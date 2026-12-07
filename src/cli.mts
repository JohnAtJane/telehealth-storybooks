#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { formatChecks, hasFailures, runDoctor, type Check } from './doctor.mts'
import { gitToplevel } from './git.mts'
import { startDetached } from './detach.mts'
import { upsertLaunchConfig } from './launchConfig.mts'
import { routerPort } from './router.mts'
import { probeRouter, type RouterHealth } from './health.mts'
import {
  readLiveStacks,
  readPortRecord,
  readRoom,
  removePortRecord,
  readStartStatus,
  stackLiveness,
  stackOfWorktree,
  startingStatusOf,
  tsbHome,
  type Stack,
  type StackLiveness,
  type StartStatus,
  type Supervisor,
} from './state.mts'
import { reapOrphanedGroups, type ReapedGroup } from './orphans.mts'
import { isSlug, localStackUrl, stackUrl, worktreeSlug } from './slug.mts'
import { gcPortRecords } from './stickyPorts.mts'
import { reclaimStaleLocks } from './slugLock.mts'
import { runStack } from './supervisor.mts'
import { deleteRoom, gcRooms } from './whereby.mts'

export type Target = { slug: string } | { dir: string | undefined }

export type Command =
  | { name: 'start'; dir: string | undefined; detach: boolean }
  | { name: 'doctor'; dir: string | undefined }
  | { name: 'url'; target: Target; story: string | undefined; localhost: boolean }
  | { name: 'ls'; json: boolean }
  | { name: 'stop'; target: Target; purge: boolean }
  | { name: 'room'; target: Target; json: boolean }
  | { name: 'gc' }
  | { name: 'router-stop' }
  | { name: 'launch-config'; dir: string | undefined }

const USAGE = `Usage:
  tsb start [--detach] [--dir <path>]
  tsb doctor [--dir <path>]
  tsb url [<slug> | --dir <path>] [--localhost] [--story <story-id>]
  tsb ls [--json]
  tsb stop [<slug> | --dir <path>] [--purge]
  tsb room [<slug> | --dir <path>] [--json]
  tsb gc
  tsb router stop
  tsb launch-config [--dir <path>]`

export class UsageError extends Error {}

const usageError = (reason?: string) => new UsageError(reason ? `${reason}\n${USAGE}` : USAGE)

type FlagSpec = { values?: string[]; switches?: string[]; positionals?: number }
type Parsed = { positionals: string[]; values: Map<string, string>; switches: Set<string> }

function parseFlags(args: string[], { values = [], switches = [], positionals = 0 }: FlagSpec): Parsed {
  const parsed: Parsed = { positionals: [], values: new Map(), switches: new Set() }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (values.includes(arg)) {
      const value = args[++i]
      if (!value || parsed.values.has(arg)) throw usageError()
      parsed.values.set(arg, value)
    } else if (switches.includes(arg)) {
      if (parsed.switches.has(arg)) throw usageError()
      parsed.switches.add(arg)
    } else if (arg.startsWith('--') || parsed.positionals.length >= positionals) {
      throw usageError()
    } else {
      parsed.positionals.push(arg)
    }
  }
  return parsed
}

function slugArg(text: string | undefined): string {
  if (text === undefined) throw usageError()
  if (!isSlug(text)) throw usageError(`Invalid slug: ${text}`)
  return text
}

function parseTargetFlags(args: string[], { values = [], switches = [] }: FlagSpec): Parsed & { target: Target } {
  const parsed = parseFlags(args, { values: ['--dir', ...values], switches, positionals: 1 })
  if (parsed.positionals.length > 0 && parsed.values.has('--dir')) throw usageError()
  const target: Target = parsed.positionals.length > 0 ? { slug: slugArg(parsed.positionals[0]) } : { dir: parsed.values.get('--dir') }
  return { ...parsed, target }
}

function parseTarget(args: string[], switch_: string): { target: Target; switched: boolean } {
  const { target, switches } = parseTargetFlags(args, { switches: [switch_] })
  return { target, switched: switches.has(switch_) }
}

export function parseArgs(argv: string[]): Command {
  const [name, ...args] = argv
  switch (name) {
    case 'start': {
      const { values, switches } = parseFlags(args, { values: ['--dir'], switches: ['--detach'] })
      return { name, dir: values.get('--dir'), detach: switches.has('--detach') }
    }
    case 'doctor':
    case 'launch-config':
      return { name, dir: parseFlags(args, { values: ['--dir'] }).values.get('--dir') }
    case 'url': {
      const { target, values, switches } = parseTargetFlags(args, { values: ['--story'], switches: ['--localhost'] })
      return { name, target, story: values.get('--story'), localhost: switches.has('--localhost') }
    }
    case 'ls':
      return { name, json: parseFlags(args, { switches: ['--json'] }).switches.has('--json') }
    case 'gc':
      if (args.length > 0) throw usageError()
      return { name }
    case 'room': {
      const { target, switched } = parseTarget(args, '--json')
      return { name, target, json: switched }
    }
    case 'stop': {
      const { target, switched } = parseTarget(args, '--purge')
      return { name, target, purge: switched }
    }
    case 'router':
      if (args.length !== 1 || args[0] !== 'stop') throw usageError()
      return { name: 'router-stop' }
    default:
      throw usageError(name ? `Unknown command: ${name}` : undefined)
  }
}

export function formatUptime(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return `${Math.floor(ms / 1000)}s`
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${minutes % 60}m`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

export type CliDeps = {
  stdout: NodeJS.WritableStream
  stderr: NodeJS.WritableStream
  exit: (code: number) => void
  readLiveStacks: () => Stack[]
  readRoom: typeof readRoom
  readPortRecord: typeof readPortRecord
  removePortRecord: (slug: string) => void
  gcPortRecords: () => string[]
  kill: (pid: number, signal: NodeJS.Signals) => void
  stackLiveness: (supervisor: Supervisor) => StackLiveness
  probeRouter: (port: number) => Promise<RouterHealth>
  deleteRoom: (slug: string) => Promise<void>
  gcRooms: () => Promise<string[]>
  reapOrphans: () => ReapedGroup[]
  reclaimStaleLocks: () => string[]
  runStack: (worktreePath: string) => Promise<void>
  runDoctor: (worktreePath: string) => Promise<Check[]>
  gitToplevel: (dir: string) => string | null
  upsertLaunchConfig: (dir: string) => string
  cwd: () => string
  env: NodeJS.ProcessEnv
  now: () => number
  worktreeSlug: (worktreePath: string) => string
  startDetached: (worktreePath: string) => Promise<number>
  readStartStatus: (slug: string) => StartStatus | null
  sleep: (ms: number) => Promise<void>
  stopWaitMs: number
}

const defaultDeps = (): CliDeps => ({
  stdout: process.stdout,
  stderr: process.stderr,
  exit: (code) => process.exit(code),
  readLiveStacks,
  readRoom,
  readPortRecord,
  removePortRecord,
  gcPortRecords: () => gcPortRecords(),
  kill: (pid, signal) => process.kill(pid, signal),
  stackLiveness: (stack) => stackLiveness(stack),
  probeRouter: (port) => probeRouter(port),
  deleteRoom: (slug) => deleteRoom(slug),
  gcRooms: () => gcRooms(),
  reapOrphans: () => reapOrphanedGroups(),
  reclaimStaleLocks,
  runStack: (worktreePath) => runStack(worktreePath),
  runDoctor: (worktreePath) => runDoctor(worktreePath),
  gitToplevel,
  upsertLaunchConfig,
  cwd: () => process.cwd(),
  env: process.env,
  now: Date.now,
  worktreeSlug,
  startDetached: (worktreePath) => startDetached(worktreePath),
  readStartStatus,
  sleep: (ms) => sleep(ms),
  stopWaitMs: STOP_WAIT_MS,
})

const STOP_WAIT_MS = 30_000
const STOP_POLL_MS = 200

const ROOM_COLUMN_WIDTH = 40

function roomColumn(roomUrl: string | undefined): string {
  if (!roomUrl) return '-'
  const roomPath = new URL(roomUrl).pathname
  return roomPath.length > ROOM_COLUMN_WIDTH ? `${roomPath.slice(0, ROOM_COLUMN_WIDTH - 1)}~` : roomPath
}

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)))
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join('  ').trimEnd()).join('\n') + '\n'
}

class Failure extends Error {}

function list(command: Extract<Command, { name: 'ls' }>, deps: CliDeps): void {
  const stacks = deps.readLiveStacks()
  const port = routerPort(deps.env.TSB_PORT)
  if (command.json) {
    const entries = stacks.map((stack) => ({
      slug: stack.slug,
      url: stackUrl(stack.slug, port),
      localUrl: localStackUrl(stack.storybookPort),
      branch: stack.branch,
      worktreePath: stack.worktreePath,
      roomUrl: deps.readRoom(stack.slug)?.roomUrl ?? null,
      supervisorPid: stack.supervisorPid,
      startedAt: stack.startedAt,
    }))
    deps.stdout.write(`${JSON.stringify(entries, null, 2)}\n`)
    return
  }
  if (stacks.length === 0) {
    deps.stdout.write('No running stacks.\n')
    return
  }
  const rows = stacks.map((stack) => [
    stack.slug,
    stack.branch ?? '-',
    stackUrl(stack.slug, port),
    roomColumn(deps.readRoom(stack.slug)?.roomUrl),
    formatUptime(deps.now() - Date.parse(stack.startedAt)),
  ])
  deps.stdout.write(table([['SLUG', 'BRANCH', 'URL', 'ROOM', 'UPTIME'], ...rows]))
}

type SupervisorOf = Supervisor & { slug: string }

function verifiedSupervisor(stack: SupervisorOf, deps: CliDeps): SupervisorOf | null {
  const liveness = deps.stackLiveness(stack)
  if (liveness === 'unknown') {
    throw new Failure(`cannot verify that pid ${stack.supervisorPid} is still the tsb supervisor of ${stack.slug} (ps failed); not signalling it`)
  }
  return liveness === 'alive' ? stack : null
}

type WorktreeStack = { worktree: string; slug: string; stack: Stack | undefined; live: Stack[] }

function findWorktreeStack(dir: string | undefined, deps: CliDeps): WorktreeStack {
  const worktree = resolveWorktree(dir, deps)
  const slug = deps.worktreeSlug(worktree)
  const live = deps.readLiveStacks()
  const stack = stackOfWorktree(live, slug, worktree)
  return { worktree, slug: stack?.slug ?? slug, stack, live }
}

type StopPlan = { slug: string; listed: SupervisorOf | undefined; live: Stack[]; missing: string }

function startingSupervisor(slug: string, deps: CliDeps): SupervisorOf | undefined {
  return startingStatusOf(deps.readStartStatus(slug), deps.stackLiveness) ?? undefined
}

function planStop(target: Target, deps: CliDeps): StopPlan {
  if ('slug' in target) {
    const live = deps.readLiveStacks()
    const listed = live.find((candidate) => candidate.slug === target.slug) ?? startingSupervisor(target.slug, deps)
    return { slug: target.slug, listed, live, missing: `No running stack "${target.slug}".` }
  }
  const { worktree, slug, stack, live } = findWorktreeStack(target.dir, deps)
  return { slug, listed: stack ?? startingSupervisor(slug, deps), live, missing: `No running stack for ${worktree} (slug ${slug}).` }
}

async function waitForExit(stack: SupervisorOf, deps: CliDeps): Promise<void> {
  const deadline = deps.now() + deps.stopWaitMs
  while (deps.stackLiveness(stack) !== 'dead') {
    if (deps.now() >= deadline) {
      throw new Failure(`${stack.slug} (pid ${stack.supervisorPid}) did not exit within ${deps.stopWaitMs / 1000}s; it may still be stopping`)
    }
    await deps.sleep(STOP_POLL_MS)
  }
}

async function stop(command: Extract<Command, { name: 'stop' }>, deps: CliDeps): Promise<void> {
  const { slug, listed, live, missing } = planStop(command.target, deps)
  const stack = listed && verifiedSupervisor(listed, deps)
  if (stack) {
    deps.kill(stack.supervisorPid, 'SIGTERM')
    deps.stdout.write(`Stopping ${stack.slug}\n`)
    await waitForExit(stack, deps)
    deps.stdout.write(`Stopped ${stack.slug}\n`)
  } else if (!(command.purge && (deps.readRoom(slug) || deps.readPortRecord(slug)))) {
    const slugs = live.filter((candidate) => candidate !== listed).map((candidate) => candidate.slug).join(', ') || 'none'
    throw new Failure(`${missing} Live stacks: ${slugs}`)
  }
  if (command.purge) await purge(slug, deps)
}

async function purge(slug: string, deps: CliDeps): Promise<void> {
  const hadPorts = deps.readPortRecord(slug) !== null
  const hadRoom = deps.readRoom(slug) !== null
  deps.removePortRecord(slug)
  if (hadPorts) deps.stdout.write(`Forgot ports for ${slug}\n`)
  await deps.deleteRoom(slug)
  if (hadRoom) deps.stdout.write(`Deleted room for ${slug}\n`)
  if (!hadPorts && !hadRoom) deps.stdout.write(`No room or ports recorded for ${slug}\n`)
}

function roomOf(target: Target, deps: CliDeps): NonNullable<ReturnType<typeof readRoom>> {
  if ('slug' in target) {
    const record = deps.readRoom(target.slug)
    if (!record) throw new Failure(`No room recorded for "${target.slug}"`)
    return record
  }
  const { worktree, slug } = findWorktreeStack(target.dir, deps)
  const record = deps.readRoom(slug)
  if (!record) throw new Failure(`No room recorded for ${worktree} (slug ${slug})`)
  return record
}

function room(command: Extract<Command, { name: 'room' }>, deps: CliDeps): void {
  const record = roomOf(command.target, deps)
  if (command.json) {
    const { slug, worktreePath, roomUrl, hostRoomUrl, endDate } = record
    deps.stdout.write(`${JSON.stringify({ slug, worktreePath, roomUrl, hostRoomUrl, endDate }, null, 2)}\n`)
    return
  }
  deps.stdout.write(`guest: ${record.roomUrl}\nhost:  ${record.hostRoomUrl}\n`)
}

function urlStack(target: Target, deps: CliDeps): Stack {
  if ('slug' in target) {
    const stack = deps.readLiveStacks().find((candidate) => candidate.slug === target.slug)
    if (!stack) throw new Failure(`No running stack "${target.slug}".`)
    return stack
  }
  const { worktree, slug, stack } = findWorktreeStack(target.dir, deps)
  if (!stack) throw new Failure(`No running stack for ${worktree} (slug ${slug}). Start it with: tsb start --detach --dir ${worktree}`)
  return stack
}

function url(command: Extract<Command, { name: 'url' }>, deps: CliDeps): void {
  const stack = urlStack(command.target, deps)
  const base = command.localhost ? localStackUrl(stack.storybookPort) : stackUrl(stack.slug, routerPort(deps.env.TSB_PORT))
  deps.stdout.write(command.story ? `${base}/iframe.html?id=${encodeURIComponent(command.story)}&viewMode=story\n` : `${base}\n`)
}

async function gc(deps: CliDeps): Promise<void> {
  for (const { slug, pgid } of deps.reapOrphans()) deps.stderr.write(`tsb: stopped orphaned process group ${pgid} (${slug})\n`)
  for (const slug of deps.reclaimStaleLocks()) deps.stderr.write(`tsb: removed stale lock for ${slug}\n`)
  for (const slug of deps.gcPortRecords()) deps.stderr.write(`tsb: removed port record for ${slug}\n`)
  try {
    const deleted = await deps.gcRooms()
    deps.stdout.write(deleted.map((slug) => `${slug}\n`).join(''))
  } catch (error) {
    const deleted = (error as { deleted?: string[] }).deleted ?? []
    deps.stdout.write(deleted.map((slug) => `${slug}\n`).join(''))
    throw new Failure((error as Error).message)
  }
}

function recordedRouterPid(file: string): number | null {
  try {
    const text = fs.readFileSync(file, 'utf8').trim()
    return /^\d+$/.test(text) ? Number(text) : null
  } catch {
    return null
  }
}

async function routerStop(deps: CliDeps): Promise<void> {
  const port = routerPort(deps.env.TSB_PORT)
  const health = await deps.probeRouter(port)
  if (health.state === 'busy') {
    deps.stdout.write(`The tsb router is not running: another process holds port ${port} (probably the reverse proxy of \`pnpm start\`). tsb does not stop it.\n`)
    return
  }
  if (health.state === 'free') {
    deps.stdout.write('Router is not running.\n')
    return
  }
  const file = path.join(tsbHome(), 'router.pid')
  const recorded = recordedRouterPid(file)
  if (recorded !== health.pid) {
    throw new Failure(`The router on port ${port} reports pid ${health.pid} but ${file} says ${recorded ?? 'nothing'}; not stopping it`)
  }
  deps.kill(health.pid, 'SIGTERM')
  deps.stdout.write(`Stopped router (pid ${health.pid})\n`)
}

function resolveWorktree(dir: string | undefined, deps: CliDeps): string {
  const start = dir ?? deps.cwd()
  const toplevel = deps.gitToplevel(start)
  if (!toplevel) throw new Failure(`${start} is not inside a git repository`)
  return toplevel
}

async function doctor(command: Extract<Command, { name: 'doctor' }>, deps: CliDeps): Promise<void> {
  const checks = await deps.runDoctor(resolveWorktree(command.dir, deps))
  deps.stdout.write(formatChecks(checks))
  if (hasFailures(checks)) deps.exit(1)
}

async function start(command: Extract<Command, { name: 'start' }>, deps: CliDeps): Promise<void> {
  const worktree = resolveWorktree(command.dir, deps)
  if (command.detach) {
    const code = await deps.startDetached(worktree)
    if (code !== 0) deps.exit(code)
    return
  }
  const checks = await deps.runDoctor(worktree)
  if (hasFailures(checks)) throw new Failure(formatChecks(checks).trimEnd())
  return deps.runStack(worktree)
}

async function dispatch(command: Command, deps: CliDeps): Promise<void> {
  switch (command.name) {
    case 'start':
      return start(command, deps)
    case 'doctor':
      return doctor(command, deps)
    case 'url':
      return url(command, deps)
    case 'ls':
      return list(command, deps)
    case 'stop':
      return stop(command, deps)
    case 'room':
      return room(command, deps)
    case 'gc':
      return gc(deps)
    case 'router-stop':
      return routerStop(deps)
    case 'launch-config':
      deps.stdout.write(`${deps.upsertLaunchConfig(command.dir ?? deps.cwd())}\n`)
  }
}

export async function run(argv: string[], deps: CliDeps = defaultDeps()): Promise<void> {
  try {
    await dispatch(parseArgs(argv), deps)
  } catch (error) {
    deps.stderr.write(`${(error as Error).message}\n`)
    deps.exit(error instanceof UsageError ? 2 : 1)
  }
}

if (import.meta.main) {
  await run(process.argv.slice(2))
}
