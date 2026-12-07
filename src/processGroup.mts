import type { ChildProcess, SpawnOptions } from 'node:child_process'
import readline from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'

export const KILL_GRACE_MS = 5000
export const KILL_WAIT_MS = 2000
const GROUP_POLL_MS = 50
export const OUTPUT_FLUSH_MS = 2000

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess

export type KillOptions = { warn?: (line: string) => void; graceMs?: number }

export type PrefixedChild = { child: ChildProcess; outputDone: Promise<void> }

export type PrefixedSpawn = {
  spawn: SpawnFn
  name: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  stdout: Writable
  stderr: Writable
}

function pipeLines(source: Readable | null, prefix: string, target: Writable): Promise<void> {
  if (!source) return Promise.resolve()
  const lines = readline.createInterface({ input: source, crlfDelay: Infinity })
  lines.on('line', (line) => target.write(`${prefix}${line}\n`))
  return new Promise((resolve) => lines.once('close', resolve))
}

export function spawnPrefixed({ spawn, name, args, cwd, env, stdout, stderr }: PrefixedSpawn): PrefixedChild {
  const child = spawn('pnpm', args, {
    cwd,
    // Own process group so killGroup also reaches pnpm's grandchildren (rspack, storybook).
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  })
  const prefix = `[${name}] `
  const outputDone = Promise.all([pipeLines(child.stdout, prefix, stdout), pipeLines(child.stderr, prefix, stderr)])
  return { child, outputDone: outputDone.then(() => {}) }
}

export async function flushOutput({ outputDone }: PrefixedChild): Promise<void> {
  const timeout = new AbortController()
  await Promise.race([outputDone, sleep(OUTPUT_FLUSH_MS, undefined, { signal: timeout.signal }).catch(() => {})])
  timeout.abort()
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch {}
}

async function waitForGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (groupAlive(pid)) {
    if (Date.now() >= deadline) return false
    await sleep(GROUP_POLL_MS)
  }
  return true
}

export function liveGroupLeaders(children: Iterable<ChildProcess>): number[] {
  return [...children].flatMap((child) => (child.pid && child.exitCode === null && child.signalCode === null ? [child.pid] : []))
}

export function killGroupNow(child: ChildProcess): void {
  if (child.pid) signalGroup(child.pid, 'SIGKILL')
}

export async function killGroup(child: ChildProcess, options: KillOptions = {}): Promise<void> {
  const { warn = () => {}, graceMs = KILL_GRACE_MS } = options
  const pid = child.pid
  if (!pid || !groupAlive(pid)) return
  signalGroup(pid, 'SIGTERM')
  if (await waitForGroupExit(pid, graceMs)) return
  signalGroup(pid, 'SIGKILL')
  if (!(await waitForGroupExit(pid, KILL_WAIT_MS))) warn(`process group ${pid} still alive 2s after SIGKILL`)
}
