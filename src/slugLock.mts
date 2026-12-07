import fs from 'node:fs'
import path from 'node:path'
import { ensureStateDir, isAlive, tsbHome, writePrivateFile } from './state.mts'

export class SlugLockedError extends Error {
  readonly pid: number
  readonly file: string
  constructor(slug: string, pid: number, file: string) {
    super(`${slug} is locked by pid ${pid} (${file})`)
    this.pid = pid
    this.file = file
  }
}

const LOCK_SUFFIX = '.lock'
const TEMP_PATTERN = /\.lock\.(\d+)\.(?:tmp|reclaim)$/

const stacksDir = () => path.join(tsbHome(), 'stacks')
const lockPath = (slug: string) => path.join(stacksDir(), `${slug}${LOCK_SUFFIX}`)

function readOwner(file: string): number {
  try {
    const text = fs.readFileSync(file, 'utf8').trim()
    return /^\d+$/.test(text) ? Number(text) : 0
  } catch {
    return 0
  }
}

function tryCreate(file: string): boolean {
  const temp = `${file}.${process.pid}.tmp`
  writePrivateFile(temp, `${process.pid}\n`)
  try {
    // Link, not open('wx'), so the lock never exists without its pid for a racer to misread as dead.
    fs.linkSync(temp, file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

function removeIfStale(file: string): boolean {
  if (isAlive(readOwner(file))) return false
  const claimed = `${file}.${process.pid}.reclaim`
  try {
    fs.renameSync(file, claimed)
  } catch {
    return false
  }
  if (!isAlive(readOwner(claimed))) {
    fs.rmSync(claimed, { force: true })
    return true
  }
  try {
    // A live owner re-created the lock between our check and the rename; give it back.
    fs.linkSync(claimed, file)
  } catch {}
  fs.rmSync(claimed, { force: true })
  return false
}

function release(file: string): void {
  if (readOwner(file) === process.pid) fs.rmSync(file, { force: true })
}

export function acquireSlugLock(slug: string): () => void {
  ensureStateDir('stacks')
  const file = lockPath(slug)
  for (let attempt = 0; ; attempt++) {
    if (tryCreate(file)) return () => release(file)
    if (attempt > 0 || !removeIfStale(file)) throw new SlugLockedError(slug, readOwner(file), file)
  }
}

export function heldSlugLocks(): string[] {
  let names: string[]
  try {
    names = fs.readdirSync(stacksDir())
  } catch {
    return []
  }
  return names
    .filter((name) => name.endsWith(LOCK_SUFFIX) && isAlive(readOwner(path.join(stacksDir(), name))))
    .map((name) => name.slice(0, -LOCK_SUFFIX.length))
}

export function reclaimStaleLocks(): string[] {
  let names: string[]
  try {
    names = fs.readdirSync(stacksDir())
  } catch {
    return []
  }
  for (const name of names) {
    const tempOwner = name.match(TEMP_PATTERN)?.[1]
    if (tempOwner && !isAlive(Number(tempOwner))) fs.rmSync(path.join(stacksDir(), name), { force: true })
  }
  return names
    .filter((name) => name.endsWith(LOCK_SUFFIX) && removeIfStale(path.join(stacksDir(), name)))
    .map((name) => name.slice(0, -LOCK_SUFFIX.length))
}
