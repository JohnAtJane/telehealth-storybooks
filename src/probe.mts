import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const PROGRESS_EVERY_MS = 10_000

export type Ports = { remote: number; storybook: number }

export type ProbeTarget = Ports & { remoteName: string }

export type ProbeOptions = {
  fetch?: typeof fetch
  timeoutMs?: number
  intervalMs?: number
  signal?: AbortSignal
  log?: (line: string) => void
}

type DevServer = {
  name: string
  url: string
  isReady: (response: Response) => Promise<boolean>
  mismatch?: () => string | undefined
}

function readPackage(file: string): { config?: { remoteName?: unknown } } {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`Cannot read ${file}: ${(error as Error).message}`)
  }
}

export function readRemoteName(worktreePath: string): string {
  const file = path.join(worktreePath, 'remotes/telehealth-remote/package.json')
  const remoteName = readPackage(file).config?.remoteName
  if (typeof remoteName !== 'string' || remoteName === '') {
    throw new Error(`${file} has no config.remoteName, so tsb cannot tell when the telehealth dev server is ready`)
  }
  return remoteName
}

function remoteServer(port: number, remoteName: string): DevServer {
  let seen: unknown
  return {
    name: 'telehealth-remote',
    url: `http://127.0.0.1:${port}/mf-manifest.json`,
    isReady: async (response) => {
      seen = ((await response.json()) as { metaData?: { name?: unknown } }).metaData?.name
      return seen === remoteName
    },
    mismatch: () =>
      seen === undefined ? undefined : `manifest name ${JSON.stringify(seen)}, expected ${JSON.stringify(remoteName)}`,
  }
}

const devServers = (target: ProbeTarget): DevServer[] => [
  remoteServer(target.remote, target.remoteName),
  { name: 'storybook-host', url: `http://127.0.0.1:${target.storybook}/index.json`, isReady: async () => true },
]

function notReady(server: DevServer, timeoutMs: number): Error {
  const detail = server.mismatch?.()
  const suffix = detail ? ` (${detail})` : ''
  return new Error(`${server.name} did not become ready at ${server.url} within ${Math.round(timeoutMs / 1000)}s${suffix}`)
}

async function answers(server: DevServer, doFetch: typeof fetch, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await doFetch(server.url, { signal })
    return response.ok && (await server.isReady(response))
  } catch {
    signal.throwIfAborted()
    return false
  }
}

export async function probeDevServers(target: ProbeTarget, options: ProbeOptions = {}): Promise<void> {
  const { timeoutMs = 300_000, intervalMs = 1000, signal = new AbortController().signal } = options
  const doFetch = options.fetch ?? fetch
  const log = options.log ?? ((line) => process.stderr.write(`${line}\n`))
  const deadline = Date.now() + timeoutMs
  let lastProgress = -Infinity
  for (const server of devServers(target)) {
    while (!(await answers(server, doFetch, signal))) {
      if (Date.now() >= deadline) throw notReady(server, timeoutMs)
      if (Date.now() - lastProgress >= PROGRESS_EVERY_MS) {
        log(`tsb: waiting for ${server.name}...`)
        lastProgress = Date.now()
      }
      await sleep(intervalMs, undefined, { signal })
    }
  }
}
