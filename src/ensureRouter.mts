import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { HEALTH_PATH, probeRouter } from './health.mts'
import type { SpawnFn } from './processGroup.mts'
import { routerPort } from './router.mts'
import { rotateIfFull, routerLogFile } from './logs.mts'
import { acquireSlugLock, SlugLockedError } from './slugLock.mts'
import { ensureStateDir, openPrivateAppend, tsbHome } from './state.mts'

const STARTUP_TIMEOUT_MS = 10_000
const LOCK_WAIT_MS = STARTUP_TIMEOUT_MS + 5000
const POLL_INTERVAL_MS = 100
const ROUTER_LOCK = '__router'
export const ROUTER_NODE_FLAGS = ['--disable-warning=DEP0060']

export type EnsureRouterDeps = { spawn?: SpawnFn }

function portInUse(port: number): Error {
  return new Error(
    `Port ${port} is in use by another process, probably pnpm start's reverse proxy. Stop it and run tsb start again.`,
  )
}

function withoutWherebyKey(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { WHEREBY_API_KEY: _key, ...rest } = env
  return rest
}

function spawnRouter(port: number, spawn: SpawnFn, logFile: string): ChildProcess {
  ensureStateDir()
  rotateIfFull(logFile)
  const log = openPrivateAppend(logFile)
  try {
    const script = fileURLToPath(new URL('./router.mts', import.meta.url))
    const router = spawn(process.execPath, [...ROUTER_NODE_FLAGS, script], {
      cwd: tsbHome(),
      detached: true,
      stdio: ['ignore', log, log],
      env: { ...withoutWherebyKey(process.env), TSB_PORT: String(port) },
    })
    router.unref()
    return router
  } finally {
    fs.closeSync(log)
  }
}

async function waitForHealth(port: number, router: ChildProcess, logFile: string): Promise<void> {
  let exited: string | undefined
  router.once('exit', (code) => (exited ??= `with code ${code}`))
  router.once('error', (error) => (exited ??= `(${error.message})`))
  const deadline = Date.now() + STARTUP_TIMEOUT_MS
  while (Date.now() < deadline) {
    if ((await probeRouter(port)).state === 'tsb') return
    if (exited !== undefined) throw new Error(`tsb router exited ${exited}; see ${logFile}`)
    await sleep(POLL_INTERVAL_MS)
  }
  throw new Error(`tsb router did not answer ${HEALTH_PATH} on port ${port} within 10s; see ${logFile}`)
}

function tryRouterLock(): (() => void) | null {
  try {
    return acquireSlugLock(ROUTER_LOCK)
  } catch (error) {
    if (error instanceof SlugLockedError) return null
    throw error
  }
}

async function routerAnswers(port: number): Promise<boolean> {
  const { state } = await probeRouter(port)
  if (state === 'busy') throw portInUse(port)
  return state === 'tsb'
}

async function startUnderLock(port: number, deps: EnsureRouterDeps): Promise<void> {
  if (await routerAnswers(port)) return
  const logFile = routerLogFile()
  const router = spawnRouter(port, deps.spawn ?? nodeSpawn, logFile)
  await waitForHealth(port, router, logFile)
}

export async function ensureRouter(
  port: number = routerPort(process.env.TSB_PORT),
  deps: EnsureRouterDeps = {},
): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_MS
  while (!(await routerAnswers(port))) {
    const release = tryRouterLock()
    if (release) {
      try {
        return await startUnderLock(port, deps)
      } finally {
        release()
      }
    }
    if (Date.now() >= deadline) throw new Error(`another tsb is starting the router on port ${port} and it did not answer in time; see ${routerLogFile()}`)
    await sleep(POLL_INTERVAL_MS)
  }
}
