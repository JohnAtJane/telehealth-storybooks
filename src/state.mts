import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execWithTimeout, processStartTime, type Exec } from './processIdentity.mts'

export type Stack = {
  slug: string
  worktreePath: string
  branch: string | null
  supervisorPid: number
  supervisorStartedAt: string
  storybookPort: number
  remotePort: number
  startedAt: string
}

export type StartState = 'starting' | 'ready' | 'failed'

export type StartStatus = {
  slug: string
  worktreePath: string
  url: string
  supervisorPid: number
  supervisorStartedAt: string
  state: StartState
  reason?: string
  exitCode?: number
  updatedAt: string
}

export type ChildRecord = { pid: number; pgid: number; startedAt: string; role?: 'build' | 'devServer' }

export type ChildGroups = {
  slug: string
  worktreePath: string
  supervisorPid: number
  bootTime?: string
  children: ChildRecord[]
  descendants?: ChildRecord[]
}

export type RoomRecord = {
  slug: string
  worktreePath: string
  meetingId: string
  roomUrl: string
  hostRoomUrl: string
  endDate: string
  locked?: true
}

export type PortRecord = { slug: string; worktreePath: string; storybookPort: number; remotePort: number }

export function tsbHome(): string {
  return process.env.TSB_HOME ?? path.join(os.homedir(), '.tsb')
}

const PRIVATE_DIR_MODE = 0o700
const PRIVATE_FILE_MODE = 0o600
const GROUP_OR_OTHER_BITS = 0o077

const recordPath = (dir: string, slug: string) => path.join(tsbHome(), dir, `${slug}.json`)

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE })
  if ((fs.statSync(dir).mode & GROUP_OR_OTHER_BITS) !== 0) fs.chmodSync(dir, PRIVATE_DIR_MODE)
}

export function ensureStateDir(subdir?: string): string {
  const home = tsbHome()
  ensurePrivateDir(home)
  if (!subdir) return home
  const dir = path.join(home, subdir)
  ensurePrivateDir(dir)
  return dir
}

export function writePrivateFile(file: string, data: string): void {
  fs.writeFileSync(file, data, { mode: PRIVATE_FILE_MODE })
  fs.chmodSync(file, PRIVATE_FILE_MODE)
}

export function openPrivateAppend(file: string): number {
  const fd = fs.openSync(file, 'a', PRIVATE_FILE_MODE)
  fs.fchmodSync(fd, PRIVATE_FILE_MODE)
  return fd
}

function writeRecord(dir: string, slug: string, record: object): void {
  const target = recordPath(dir, slug)
  ensureStateDir(dir)
  const temp = `${target}.${process.pid}.tmp`
  try {
    writePrivateFile(temp, JSON.stringify(record, null, 2))
    fs.renameSync(temp, target)
  } catch (error) {
    fs.rmSync(temp, { force: true })
    throw error
  }
}

type Validator<T> = (value: unknown) => value is T
type Fields = Record<string, unknown>

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value)
const isString = (value: unknown): value is string => typeof value === 'string'
const isPid = (value: unknown): value is number => Number.isInteger(value)

function isUrl(value: unknown): boolean {
  if (!isString(value)) return false
  try {
    new URL(value)
    return true
  } catch {
    return false
  }
}

const isStack: Validator<Stack> = (value): value is Stack =>
  isObject(value) &&
  [value.slug, value.worktreePath, value.supervisorStartedAt, value.startedAt].every(isString) &&
  (value.branch === null || isString(value.branch)) &&
  [value.supervisorPid, value.storybookPort, value.remotePort].every(isPid)

const isRoom: Validator<RoomRecord> = (value): value is RoomRecord =>
  isObject(value) && [value.slug, value.worktreePath, value.meetingId, value.endDate].every(isString) && isUrl(value.roomUrl) && isUrl(value.hostRoomUrl)

const isPortNumber = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0 && (value as number) <= 65535

const isPortRecord: Validator<PortRecord> = (value): value is PortRecord =>
  isObject(value) && isString(value.slug) && isString(value.worktreePath) && isPortNumber(value.storybookPort) && isPortNumber(value.remotePort)

const START_STATES: readonly unknown[] = ['starting', 'ready', 'failed'] satisfies StartState[]

const isStartStatus: Validator<StartStatus> = (value): value is StartStatus =>
  isObject(value) &&
  [value.slug, value.worktreePath, value.url, value.supervisorStartedAt, value.updatedAt].every(isString) &&
  isPid(value.supervisorPid) &&
  START_STATES.includes(value.state) &&
  (value.reason === undefined || isString(value.reason))

const isChildGroups: Validator<ChildGroups> = (value): value is ChildGroups =>
  isObject(value) && isString(value.slug) && isString(value.worktreePath) && isPid(value.supervisorPid)

const warnedFiles = new Set<string>()
const warnOnStderr = (file: string) => void process.stderr.write(`tsb: ignoring malformed state file ${file}\n`)
let malformedHandler: (file: string) => void = warnOnStderr

export function onMalformedRecord(handler: (file: string) => void): () => void {
  malformedHandler = handler
  warnedFiles.clear()
  return () => {
    malformedHandler = warnOnStderr
    warnedFiles.clear()
  }
}

function readRecord<T>(file: string, isValid: Validator<T>, { quiet = false } = {}): T | null {
  let value: unknown
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
  }
  if (isValid(value)) return value
  if (!quiet && !warnedFiles.has(file)) {
    warnedFiles.add(file)
    malformedHandler(file)
  }
  return null
}

function recordFiles(dir: string): string[] {
  const full = path.join(tsbHome(), dir)
  try {
    return fs
      .readdirSync(full)
      .filter((name) => name.endsWith('.json'))
      .map((name) => path.join(full, name))
  } catch {
    return []
  }
}

export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function writeStack(stack: Stack): void {
  writeRecord('stacks', stack.slug, stack)
}

export function removeStack(slug: string): void {
  fs.rmSync(recordPath('stacks', slug), { force: true })
}

export type StackLiveness = 'alive' | 'dead' | 'unknown'

export type Supervisor = Pick<Stack, 'supervisorPid' | 'supervisorStartedAt'>

export function stackLiveness(supervisor: Supervisor, exec: Exec = execWithTimeout): StackLiveness {
  if (!isAlive(supervisor.supervisorPid)) return 'dead'
  const startedAt = processStartTime(supervisor.supervisorPid, exec)
  if (startedAt === 'unknown') return 'unknown'
  return startedAt === supervisor.supervisorStartedAt ? 'alive' : 'dead'
}

const VERIFIED_FOR_MS = 2000
const UNKNOWN_FOR_MS = 1000

type LivenessCacheOptions = { exec?: Exec; now?: () => number }
type CachedVerdict = { liveness: 'alive' | 'unknown'; at: number }

// The router reads stacks per request, so recent verdicts skip ps; only the cheap kill(0) check runs.
export class LivenessCache {
  readonly #exec: Exec
  readonly #now: () => number
  readonly #verdicts = new Map<string, CachedVerdict>()

  constructor({ exec = execWithTimeout, now = Date.now }: LivenessCacheOptions = {}) {
    this.#exec = exec
    this.#now = now
  }

  get size(): number {
    return this.#verdicts.size
  }

  check(stack: Stack): StackLiveness {
    const key = livenessKey(stack)
    const cached = this.#verdicts.get(key)
    const ttl = cached?.liveness === 'alive' ? VERIFIED_FOR_MS : UNKNOWN_FOR_MS
    if (cached && this.#now() - cached.at < ttl && isAlive(stack.supervisorPid)) return cached.liveness
    this.#verdicts.delete(key)
    const liveness = stackLiveness(stack, this.#exec)
    if (liveness !== 'dead') this.#verdicts.set(key, { liveness, at: this.#now() })
    return liveness
  }

  retain(stacks: Stack[]): void {
    const kept = new Set(stacks.map(livenessKey))
    for (const key of this.#verdicts.keys()) if (!kept.has(key)) this.#verdicts.delete(key)
  }
}

const livenessKey = (stack: Stack) => `${stack.supervisorPid} ${stack.supervisorStartedAt}`

const defaultLivenessCache = new LivenessCache()

export function readLiveStacks({ cache = defaultLivenessCache }: { cache?: LivenessCache } = {}): Stack[] {
  const live: Stack[] = []
  for (const file of recordFiles('stacks')) {
    const stack = readRecord(file, isStack)
    const liveness = stack ? cache.check(stack) : 'dead'
    if (stack && liveness !== 'dead') live.push(stack)
    else fs.rmSync(file, { force: true })
  }
  cache.retain(live)
  return live
}

export const stackOfWorktree = (stacks: Stack[], slug: string, worktreePath: string): Stack | undefined =>
  stacks.find((stack) => stack.slug === slug) ?? stacks.find((stack) => stack.worktreePath === worktreePath)

export function readRoom(slug: string): RoomRecord | null {
  return readRecord(recordPath('rooms', slug), isRoom)
}

export function writeRoom(room: RoomRecord): void {
  writeRecord('rooms', room.slug, room)
}

export function writeStartStatus(status: StartStatus): void {
  writeRecord('status', status.slug, status)
}

export function readStartStatus(slug: string): StartStatus | null {
  return readRecord(recordPath('status', slug), isStartStatus)
}

export function startingStatusOf(status: StartStatus | null, liveness: (supervisor: Supervisor) => StackLiveness = stackLiveness): StartStatus | null {
  return status?.state === 'starting' && liveness(status) !== 'dead' ? status : null
}

export function removeStartStatusOf(slug: string, supervisorPid: number): void {
  if (readStartStatus(slug)?.supervisorPid === supervisorPid) fs.rmSync(recordPath('status', slug), { force: true })
}

export const roomFile = (slug: string) => recordPath('rooms', slug)

function readRoomText(slug: string): string | null {
  try {
    return fs.readFileSync(roomFile(slug), 'utf8')
  } catch {
    return null
  }
}

export type RoomFile = { room: RoomRecord } | { malformed: string } | null

export function inspectRoomFile(slug: string): RoomFile {
  const text = readRoomText(slug)
  if (text === null) return null
  try {
    const value: unknown = JSON.parse(text)
    if (isRoom(value)) return { room: value }
  } catch {}
  return { malformed: text }
}

const asideStamp = (now: Date) => now.toISOString().replace(/[:.]/g, '-')

function linkUnique(file: string, base: string): string {
  for (let attempt = 0; ; attempt += 1) {
    const aside = attempt === 0 ? `${base}.bad` : `${base}-${attempt}.bad`
    try {
      fs.linkSync(file, aside)
      return aside
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

export function setAsideRoom(slug: string, now: Date = new Date()): string {
  const file = roomFile(slug)
  const aside = linkUnique(file, `${file}.${asideStamp(now)}`)
  fs.rmSync(file)
  fs.chmodSync(aside, PRIVATE_FILE_MODE)
  return aside
}

export function removeRoom(slug: string): void {
  fs.rmSync(recordPath('rooms', slug), { force: true })
}

export function listRooms(): RoomRecord[] {
  return recordFiles('rooms').flatMap((file) => {
    const room = readRecord(file, isRoom, { quiet: true })
    return room && path.basename(file, '.json') === room.slug ? [room] : []
  })
}

export function writeChildGroups(record: ChildGroups): void {
  writeRecord('children', record.slug, record)
}

export function removeChildGroups(slug: string): void {
  fs.rmSync(recordPath('children', slug), { force: true })
}

export function removeChildGroupsOf(slug: string, supervisorPid: number): void {
  if (readChildGroups(slug)?.supervisorPid === supervisorPid) removeChildGroups(slug)
}

export function replaceChildGroupsOf(slug: string, supervisorPid: number, record: ChildGroups): void {
  if (readChildGroups(slug)?.supervisorPid === supervisorPid) writeChildGroups(record)
}

export function readChildGroups(slug: string): ChildGroups | null {
  return readRecord(recordPath('children', slug), isChildGroups)
}

export function listChildGroups(): ChildGroups[] {
  return recordFiles('children').flatMap((file) => {
    const record = readRecord(file, isChildGroups)
    return record ? [record] : []
  })
}

export function readPortRecord(slug: string): PortRecord | null {
  const record = readRecord(recordPath('ports', slug), isPortRecord)
  return record?.slug === slug ? record : null
}

export function writePortRecord(record: PortRecord): void {
  writeRecord('ports', record.slug, record)
}

export function removePortRecord(slug: string): void {
  fs.rmSync(recordPath('ports', slug), { force: true })
}

export function listPortRecords(): PortRecord[] {
  return recordFiles('ports').flatMap((file) => {
    const record = readRecord(file, isPortRecord)
    return record && path.basename(file, '.json') === record.slug ? [record] : []
  })
}
