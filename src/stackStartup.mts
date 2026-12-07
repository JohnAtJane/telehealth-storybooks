import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { DescendantTracker } from './descendantTracker.mts'
import { currentBranch } from './git.mts'
import { readRemoteName, type Ports } from './probe.mts'
import { flushOutput, killGroup, liveGroupLeaders } from './processGroup.mts'
import { describeProcess } from './processIdentity.mts'
import { ROUTER_PORT, routerPort } from './router.mts'
import { localStackUrl, slugFor, stackUrl } from './slug.mts'
import { acquireSlugLock, SlugLockedError } from './slugLock.mts'
import { stickyPortsFor } from './stickyPorts.mts'
import { Abort, reportStatus, saveChildGroups, startChild, whenStopped, type Run } from './stackRun.mts'
import { isAlive, readChildGroups, readLiveStacks, writeStack, type Stack } from './state.mts'
import { RoomGuardRefusedError } from './whereby.mts'

const REMOTE_DIR = 'remotes/telehealth-remote'
const STORYBOOK_DIR = 'tools/storybook-host'
const BUILD_ARGS = ['turbo', 'run', 'build', '--filter=telehealth-remote^...', '--filter=storybook-host^...']
const LOOPBACK_HOST = '127.0.0.1'
export const REMOTE_DEV_CONFIG = fileURLToPath(new URL('./remoteDevServer.cjs', import.meta.url))
export const LOOPBACK_PRELOAD = fileURLToPath(new URL('./loopbackListen.cjs', import.meta.url))
const ROOM_ENV_KEY = 'STORYBOOK_WHEREBY_ROOM_URL'
const CLAIM_RETRY_MAX_MS = 500

export type ProcessSpec = {
  name: 'telehealth' | 'storybook'
  cwd: string
  args: string[]
  env: Record<string, string>
}

export function assertDevEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV === 'production') throw new Abort('tsb only runs dev servers; unset NODE_ENV=production')
}

const quoteNodeOption = (value: string) => `"${value.replace(/[\\"]/g, '\\$&')}"`

export function withLoopbackPreload(nodeOptions: string | undefined, preloadFile = LOOPBACK_PRELOAD): string {
  const preload = `--require ${quoteNodeOption(preloadFile)}`
  return nodeOptions?.trim() ? `${nodeOptions} ${preload}` : preload
}

export function planProcesses(worktreePath: string, ports: Ports, roomEnv: Record<string, string>, nodeOptions = process.env.NODE_OPTIONS): ProcessSpec[] {
  return [
    {
      name: 'telehealth',
      cwd: path.join(worktreePath, REMOTE_DIR),
      args: ['dev', '--port', String(ports.remote), '--host', LOOPBACK_HOST, '--config', REMOTE_DEV_CONFIG],
      env: { NODE_ENV: 'development', NODE_OPTIONS: withLoopbackPreload(nodeOptions) },
    },
    {
      name: 'storybook',
      cwd: path.join(worktreePath, STORYBOOK_DIR),
      args: ['exec', 'storybook', 'dev', '-p', String(ports.storybook), '--host', LOOPBACK_HOST, '--ci', '--no-open'],
      env: { ...roomEnv, NODE_ENV: 'development' },
    },
  ]
}

function stackRouterPort(env: NodeJS.ProcessEnv): number {
  const port = routerPort(env.TSB_PORT)
  if (port === ROUTER_PORT || env.TSB_ALLOW_TEST_PORT === '1') return port
  throw new Abort(
    `TSB_PORT=${port} is only for tests: Storybook loads remotes from http://localhost:${ROUTER_PORT}, so another port would serve another checkout's remote. Unset TSB_PORT, and stop \`pnpm start\` if it holds port ${ROUTER_PORT}.`,
  )
}

function validateWorktree(worktreePath: string): void {
  for (const file of [`${REMOTE_DIR}/package.json`, `${STORYBOOK_DIR}/package.json`]) {
    if (!fs.existsSync(path.join(worktreePath, file))) {
      throw new Abort(`${worktreePath} is not an admin-app-module-federation worktree: missing ${file}`)
    }
  }
}

async function build(run: Run, worktreePath: string): Promise<number> {
  const started = startChild(run, 'build', 'build', BUILD_ARGS, worktreePath, {})
  const code = await new Promise<number>((resolve, reject) => {
    started.child.once('error', (error) => reject(new Abort(`build failed to start: ${error.message}`)))
    started.child.once('exit', (exitCode) => resolve(exitCode ?? 1))
  })
  await flushOutput(started)
  await killGroup(started.child, { warn: run.warn })
  run.children.delete(started.child)
  saveChildGroups(run)
  return code
}

function startDevServer(run: Run, spec: ProcessSpec): void {
  const started = startChild(run, 'devServer', spec.name, spec.args, spec.cwd, spec.env)
  started.child.once('error', (error) => run.fail(`${spec.name} failed to start: ${error.message}`, 1))
  started.child.once('exit', async (code) => {
    if (run.stopped.aborted) return
    await flushOutput(started)
    run.fail(`${spec.name} exited with code ${code ?? 'null'}`, code ?? 1)
  })
}

async function collectStaleRooms(run: Run): Promise<void> {
  try {
    await run.deps.gcRooms()
  } catch (error) {
    run.warn(`room cleanup failed: ${(error as Error).message}`)
  }
  try {
    run.deps.gcPortRecords()
  } catch (error) {
    run.warn(`port record cleanup failed: ${(error as Error).message}`)
  }
}

async function roomEnvFor(run: Run, slug: string, worktreePath: string): Promise<Record<string, string>> {
  const fallback = "falling back to the worktree's own .env.local room, which tsb does not lock"
  try {
    const room = await run.deps.ensureRoom(slug, worktreePath, { warn: run.warn })
    if (room) return { [ROOM_ENV_KEY]: room.hostRoomUrl }
    run.warn(`no Whereby API key; ${fallback}`)
  } catch (error) {
    if (error instanceof RoomGuardRefusedError) throw new Abort(error.message)
    run.warn(`Whereby room unavailable (${(error as Error).message}); ${fallback}`)
  }
  return {}
}

const hasLiveStack = (slug: string) => readLiveStacks().some((stack) => stack.slug === slug)

const lockHolder = (error: SlugLockedError) =>
  isAlive(error.pid) ? `lock ${error.file} is held by running pid ${error.pid}` : `lock ${error.file}; delete it if no tsb is running`

async function acquireWithRetry(run: Run, slug: string, alreadyRunning: string): Promise<() => void> {
  const deadline = Date.now() + run.deps.claimTimeoutMs
  for (let delay = 50; ; delay = Math.min(delay * 2, CLAIM_RETRY_MAX_MS)) {
    try {
      return acquireSlugLock(slug)
    } catch (error) {
      if (!(error instanceof SlugLockedError)) throw error
      if (hasLiveStack(slug) || Date.now() >= deadline || run.stopped.aborted) {
        throw new Abort(`${alreadyRunning} (${lockHolder(error)})`)
      }
    }
    await sleep(Math.min(delay, Math.max(deadline - Date.now(), 0)))
  }
}

async function claimSlug(run: Run, slug: string, url: string, worktreePath: string): Promise<void> {
  const alreadyRunning = `tsb is already running for this worktree: ${url}`
  run.releaseLock = await acquireWithRetry(run, slug, alreadyRunning)
  if (hasLiveStack(slug)) throw new Abort(alreadyRunning)
  run.childGroupsOwner = { slug, worktreePath: fs.realpathSync(worktreePath), bootTime: run.deps.bootTime() }
  run.status = { slug, worktreePath, url, supervisorPid: process.pid, supervisorStartedAt: run.startedAt }
  reportStatus(run, 'starting')
}

function trackDescendants(run: Run): void {
  const owner = run.childGroupsOwner
  if (!owner) return
  const leftover = readChildGroups(owner.slug)
  if (owner.bootTime === undefined) {
    const dropped = leftover && leftover.supervisorPid !== process.pid ? (leftover.descendants?.length ?? 0) : 0
    if (dropped > 0) run.warn(`boot time unknown; dropping ${dropped} recorded escaped process(es) of ${owner.slug} without stopping them`)
    return
  }
  const adoptable = leftover && leftover.supervisorPid !== process.pid && leftover.bootTime === owner.bootTime
  const tracker = new DescendantTracker({
    root: owner.worktreePath,
    roots: () => liveGroupLeaders(run.devServers),
    adopted: adoptable ? (leftover.descendants ?? []) : [],
  })
  run.descendants = tracker
  const timer = setInterval(() => {
    if (tracker.poll()) saveChildGroups(run)
  }, run.deps.descendantPollMs)
  timer.unref()
  run.stopped.addEventListener('abort', () => clearInterval(timer), { once: true })
}

function reapOrphans(run: Run): void {
  for (const { slug, pgid } of run.deps.reapOrphans(run.childGroupsOwner!.slug)) run.warn(`stopped orphaned process group ${pgid} (${slug})`)
  run.deps.reclaimLocks()
}

function ownStartTime(): string {
  const own = describeProcess(process.pid)
  if (!own) throw new Abort('cannot read the supervisor start time from ps')
  return own.startedAt
}

export async function startStack(run: Run, worktreePath: string): Promise<void> {
  assertDevEnvironment()
  run.startedAt = ownStartTime()
  const port = stackRouterPort(process.env)
  validateWorktree(worktreePath)
  const branch = currentBranch(worktreePath)
  const slug = slugFor(worktreePath, branch)
  const expected = run.deps.expectedSlug
  if (expected && expected !== slug) {
    throw new Abort(`this worktree's slug is now ${slug}, not ${expected}: its branch changed while tsb was starting; run tsb start --detach again`)
  }
  const url = stackUrl(slug, port)
  const remoteName = readRemoteName(worktreePath)
  await claimSlug(run, slug, url, worktreePath)
  reapOrphans(run)
  trackDescendants(run)

  await collectStaleRooms(run)
  await run.deps.ensureRouter(port)
  if (run.stopped.aborted) return
  const buildCode = await Promise.race([build(run, worktreePath), whenStopped(run.stopped).then(() => null)])
  if (buildCode === null) return
  if (buildCode !== 0) throw new Abort(`build failed with code ${buildCode}`, buildCode)

  const { remote, storybook } = await stickyPortsFor(slug, worktreePath)
  const roomEnv = await roomEnvFor(run, slug, worktreePath)
  if (run.stopped.aborted) return
  for (const spec of planProcesses(worktreePath, { remote, storybook }, roomEnv)) startDevServer(run, spec)

  const log = (line: string) => run.deps.stderr.write(`${line}\n`)
  await run.deps.probe({ remote, storybook, remoteName }, { signal: run.stopped, log })
  if (run.stopped.aborted) return
  const stack: Stack = {
    slug,
    worktreePath,
    branch,
    supervisorPid: process.pid,
    supervisorStartedAt: run.startedAt,
    storybookPort: storybook,
    remotePort: remote,
    startedAt: new Date().toISOString(),
  }
  writeStack(stack)
  run.registeredSlug = slug
  reportStatus(run, 'ready')
  run.deps.stdout.write(`tsb: ${slug} is ready at ${url} and ${localStackUrl(storybook)}\n`)
}
