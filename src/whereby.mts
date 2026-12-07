import { execFileSync } from 'node:child_process'
import { branchState, worktreeLiveness, type Liveness } from './git.mts'
import { slugFor } from './slug.mts'
import { redactEvidence } from './redactEvidence.mts'
import { heldSlugLocks } from './slugLock.mts'
import { inspectRoomFile, listRooms, readLiveStacks, readRoom, removeRoom, roomFile, setAsideRoom, writeRoom, type RoomRecord } from './state.mts'

export const ALLOWED_ROOM_HOST = 'jane-dev.whereby.com'
export const ROOM_TTL_DAYS = 14
export const RENEW_BEFORE_HOURS = 24

const API_BASE = 'https://api.whereby.dev/v1'

export class RoomGuardRefusedError extends Error {
  override name = 'RoomGuardRefusedError'
}
const MS_PER_HOUR = 60 * 60 * 1000

export type WherebyDeps = {
  fetch?: typeof fetch
  now?: () => Date
  apiKey?: string | null
  worktreeLiveness?: (path: string) => Liveness
  currentSlug?: (worktreePath: string) => string | 'unknown'
  heldSlugs?: () => Set<string>
  warn?: (message: string) => void
}

type Exec = (command: string, args: string[]) => string

const execSecurity: Exec = (command, args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

export function getApiKey(exec: Exec = execSecurity): string | null {
  const fromEnv = process.env.WHEREBY_API_KEY?.trim()
  if (fromEnv) return fromEnv
  try {
    return exec('security', ['find-generic-password', '-s', 'tsb-whereby', '-w']).trim() || null
  } catch {
    return null
  }
}

type Meeting = { meetingId: string; roomUrl: string; hostRoomUrl: string; endDate: string }

type Client = {
  request: (operation: string, method: string, path: string, body?: unknown) => Promise<Response>
  now: () => Date
}

function createClient(apiKey: string, deps: WherebyDeps): Client {
  const doFetch = deps.fetch ?? fetch
  return {
    now: deps.now ?? (() => new Date()),
    async request(operation, method, path, body) {
      try {
        return await doFetch(`${API_BASE}${path}`, {
          method,
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      } catch (error) {
        throw new Error(`Whereby ${operation} request failed: ${redactEvidence((error as Error).message)}`)
      }
    },
  }
}

async function failure(operation: string, response: Response): Promise<Error> {
  return new Error(`Whereby ${operation} failed (${response.status}): ${redactEvidence(await response.text())}`)
}

function isAllowedHost(url: string): boolean {
  try {
    return new URL(url).hostname === ALLOWED_ROOM_HOST
  } catch {
    return false
  }
}

const MAX_PREFIX_LENGTH = 39
const SLUG_HASH = /-([0-9a-f]{6})$/
const UUID_V4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const MEETING_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

const trimPrefix = (text: string) => text.slice(0, MAX_PREFIX_LENGTH).replace(/-+$/, '')
const legacyRoomNamePrefix = (slug: string) => trimPrefix(`tsb-${slug}`)

function roomNamePrefix(slug: string): string {
  const hash = slug.match(SLUG_HASH)?.[1]
  return hash ? trimPrefix(`tsb-${hash}-${slug.slice(0, -hash.length - 1)}`) : legacyRoomNamePrefix(slug)
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function isTsbRoomOf(roomUrl: string, slug: string): boolean {
  try {
    const url = new URL(roomUrl)
    const prefixes = [roomNamePrefix(slug), legacyRoomNamePrefix(slug)]
    return url.hostname === ALLOWED_ROOM_HOST && prefixes.some((prefix) => new RegExp(`^/${escapeRegExp(prefix)}${UUID_V4}$`).test(url.pathname))
  } catch {
    return false
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype

const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : isPlainObject(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
      : value

// Whereby mints the roomKey JWT afresh on every request, so only its claims other than iat identify the room.
function roomKeyIdentity(hostRoomUrl: string | undefined, meetingId: string): string | null {
  try {
    const parts = new URL(hostRoomUrl ?? '').searchParams.get('roomKey')?.split('.') ?? []
    if (parts.length !== 3) return null
    const payload: unknown = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString())
    if (!isPlainObject(payload) || payload.meetingId !== meetingId) return null
    const { iat: _issuedAt, ...claims } = payload
    return JSON.stringify(canonical(claims))
  } catch {
    return null
  }
}

const notPlainId = (meetingId: string) => `refusing to delete meeting ${JSON.stringify(meetingId)}: not a plain id`

type Unproven = { reason: string; askedWhereby: boolean }

class NotOwnedError extends Error {
  readonly unproven: Unproven
  constructor(meetingId: string, unproven: Unproven) {
    super(`refusing to delete meeting ${MEETING_ID_PATTERN.test(meetingId) ? meetingId : JSON.stringify(meetingId)}: ${unproven.reason}`)
    this.unproven = unproven
  }
}

async function deleteCreatedMeeting(client: Client, meetingId: string): Promise<void> {
  if (!MEETING_ID_PATTERN.test(meetingId)) throw new Error(notPlainId(meetingId))
  const response = await client.request('delete', 'DELETE', `/meetings/${meetingId}`)
  if (!response.ok && response.status !== 404) throw await failure('delete', response)
}

async function fetchMeeting(client: Client, meetingId: string): Promise<Partial<Meeting> | 'gone'> {
  const response = await client.request('get', 'GET', `/meetings/${meetingId}?fields=hostRoomUrl`)
  if (response.status === 404) return 'gone'
  if (!response.ok) throw await failure('get', response)
  return (await response.json().catch(() => ({}))) as Partial<Meeting>
}

type Proof = { slug: string | null; meetingId: string; roomUrl: string; hostRoomUrl: string }

function unlookedUp(slug: string, recorded: Proof): Unproven | null {
  if (recorded.slug !== null && recorded.slug !== slug) return { reason: `it records slug ${JSON.stringify(recorded.slug)}, not ${slug}`, askedWhereby: false }
  if (!MEETING_ID_PATTERN.test(recorded.meetingId)) return { reason: 'not a plain id', askedWhereby: false }
  return null
}

// The jane-dev org is shared by the team: only the creator's record holds the meeting's exact room URL and room key.
function disproof(slug: string, recorded: Proof, meeting: Partial<Meeting>): Unproven | null {
  const unproven = (reason: string) => ({ reason, askedWhereby: true })
  if (recorded.roomUrl !== meeting.roomUrl) return unproven('Whereby reports a different room URL than the one recorded')
  const identity = roomKeyIdentity(recorded.hostRoomUrl, recorded.meetingId)
  if (!identity || identity !== roomKeyIdentity(meeting.hostRoomUrl, recorded.meetingId)) return unproven("the recorded host room key does not match Whereby's")
  if (!isTsbRoomOf(meeting.roomUrl, slug)) return unproven(`its room is not a tsb room of ${slug} on ${ALLOWED_ROOM_HOST}`)
  return null
}

type Ownership = 'owned' | 'gone'

async function verifyOwnership(client: Client, slug: string, recorded: Proof): Promise<Ownership> {
  const skipped = unlookedUp(slug, recorded)
  if (skipped) throw new NotOwnedError(recorded.meetingId, skipped)
  const meeting = await fetchMeeting(client, recorded.meetingId)
  if (meeting === 'gone') return 'gone'
  const unproven = disproof(slug, recorded, meeting)
  if (unproven) throw new NotOwnedError(recorded.meetingId, unproven)
  return 'owned'
}

async function deleteOwnedMeeting(client: Client, slug: string, recorded: Proof): Promise<Ownership> {
  const ownership = await verifyOwnership(client, slug, recorded)
  if (ownership === 'owned') await deleteCreatedMeeting(client, recorded.meetingId)
  return ownership
}

async function deleteRecordedMeeting(client: Client, slug: string, room: RoomRecord): Promise<void> {
  try {
    await deleteOwnedMeeting(client, slug, room)
  } catch (error) {
    if (error instanceof NotOwnedError) throw new Error(`${error.message}; remove ${roomFile(slug)} by hand`)
    throw error
  }
}

async function createRoom(client: Client, slug: string, worktreePath: string): Promise<RoomRecord> {
  const endDate = new Date(client.now().getTime() + ROOM_TTL_DAYS * 24 * MS_PER_HOUR).toISOString()
  const response = await client.request('create', 'POST', '/meetings', {
    endDate,
    roomMode: 'group',
    roomNamePrefix: roomNamePrefix(slug),
    isLocked: true,
    fields: ['hostRoomUrl'],
  })
  if (!response.ok) throw await failure('create', response)
  const meeting = (await response.json()) as Meeting
  if (!isAllowedHost(meeting.roomUrl) || !isAllowedHost(meeting.hostRoomUrl)) {
    const refusal = `Refusing room outside ${ALLOWED_ROOM_HOST}`
    try {
      await deleteCreatedMeeting(client, meeting.meetingId)
    } catch (error) {
      throw new RoomGuardRefusedError(`${refusal} (cleanup failed: ${(error as Error).message})`)
    }
    throw new RoomGuardRefusedError(refusal)
  }
  const room: RoomRecord = {
    slug,
    worktreePath,
    meetingId: meeting.meetingId,
    roomUrl: meeting.roomUrl,
    hostRoomUrl: meeting.hostRoomUrl,
    endDate: meeting.endDate,
    locked: true,
  }
  writeRoom(room)
  return room
}

type CacheVerdict = 'reuse' | 'replace' | 'unlocked' | { foreign: Unproven }

async function judgeCached(client: Client, slug: string, cached: RoomRecord): Promise<CacheVerdict> {
  const skipped = unlookedUp(slug, cached)
  if (skipped) return { foreign: skipped }
  if (!isAllowedHost(cached.hostRoomUrl)) return { foreign: { reason: `its host room URL is not on ${ALLOWED_ROOM_HOST}`, askedWhereby: false } }
  if (cached.locked !== true) return 'unlocked'
  const hoursLeft = (new Date(cached.endDate).getTime() - client.now().getTime()) / MS_PER_HOUR
  if (!(hoursLeft > RENEW_BEFORE_HOURS)) return 'replace'
  const meeting = await fetchMeeting(client, cached.meetingId)
  if (meeting === 'gone') return 'replace'
  const unproven = disproof(slug, cached, meeting)
  return unproven ? { foreign: unproven } : 'reuse'
}

type MalformedFields = { slug: string | null; meetingId: string | null; roomUrl: string | null; hostRoomUrl: string | null }

function parsedFields(text: string): MalformedFields {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const field = (name: string) => (typeof parsed?.[name] === 'string' ? (parsed[name] as string) : null)
    return { slug: field('slug'), meetingId: field('meetingId'), roomUrl: field('roomUrl'), hostRoomUrl: field('hostRoomUrl') }
  } catch {
    return { slug: null, meetingId: null, roomUrl: null, hostRoomUrl: null }
  }
}

const warnOnStderr = (message: string) => void process.stderr.write(`tsb: ${message}\n`)

async function retireMalformedRoom(client: Client, slug: string, text: string, warn: (message: string) => void): Promise<void> {
  const { slug: recordedSlug, meetingId, roomUrl, hostRoomUrl } = parsedFields(text)
  let reason = 'it names no meeting'
  if (meetingId !== null && (roomUrl === null || hostRoomUrl === null)) reason = 'it lacks the room URL and host room URL that prove whose meeting it is'
  else if (meetingId !== null && roomUrl !== null && hostRoomUrl !== null) {
    try {
      const ownership = await deleteOwnedMeeting(client, slug, { slug: recordedSlug, meetingId, roomUrl, hostRoomUrl })
      removeRoom(slug)
      return warn(
        ownership === 'gone'
          ? `dropped malformed room file ${roomFile(slug)}: its meeting ${meetingId} no longer exists`
          : `deleted meeting ${meetingId} of malformed room file ${roomFile(slug)}`,
      )
    } catch (error) {
      if (!(error instanceof NotOwnedError)) throw error
      reason = error.message
    }
  }
  const aside = setAsideRoom(slug, client.now())
  warn(`moved malformed room file ${roomFile(slug)} to ${aside} (${reason}); delete its meeting by hand if it is yours`)
}

function unprovenSentence(room: RoomRecord, { reason, askedWhereby }: Unproven): string {
  if (askedWhereby) return `Whereby does not confirm meeting ${room.meetingId} is this record's room (${reason})`
  if (reason === 'not a plain id') return `its meeting id ${JSON.stringify(room.meetingId)} is not a plain id, so tsb did not look it up`
  return reason
}

function setAsideUnconfirmed(client: Client, slug: string, room: RoomRecord, unproven: Unproven, warn: (message: string) => void): void {
  const aside = setAsideRoom(slug, client.now())
  warn(`set aside room file ${roomFile(slug)} as ${aside}: ${unprovenSentence(room, unproven)}`)
}

async function replaceUnlocked(client: Client, slug: string, cached: RoomRecord, warn: (message: string) => void): Promise<void> {
  try {
    await deleteOwnedMeeting(client, slug, cached)
    removeRoom(slug)
  } catch (error) {
    if (!(error instanceof NotOwnedError)) throw error
    setAsideUnconfirmed(client, slug, cached, error.unproven, warn)
  }
}

export async function ensureRoom(slug: string, worktreePath: string, deps: WherebyDeps = {}): Promise<RoomRecord | null> {
  const apiKey = deps.apiKey === undefined ? getApiKey() : deps.apiKey
  if (!apiKey) return null
  const client = createClient(apiKey, deps)
  const warn = deps.warn ?? warnOnStderr
  const file = inspectRoomFile(slug)
  if (file && 'malformed' in file) await retireMalformedRoom(client, slug, file.malformed, warn)
  const cached = file && 'room' in file ? file.room : null
  const verdict = cached ? await judgeCached(client, slug, cached) : 'replace'
  if (cached && verdict === 'reuse') {
    if (cached.worktreePath === worktreePath) return cached
    const moved = { ...cached, worktreePath }
    writeRoom(moved)
    return moved
  }
  if (cached && verdict === 'unlocked') await replaceUnlocked(client, slug, cached, warn)
  if (cached && typeof verdict === 'object') setAsideUnconfirmed(client, slug, cached, verdict.foreign, warn)
  return createRoom(client, slug, worktreePath)
}

export async function deleteRoom(slug: string, deps: WherebyDeps = {}): Promise<void> {
  const cached = readRoom(slug)
  if (!cached) return
  const apiKey = deps.apiKey === undefined ? getApiKey() : deps.apiKey
  if (!apiKey) throw new Error('No Whereby API key available to delete the room')
  await deleteRecordedMeeting(createClient(apiKey, deps), slug, cached)
  removeRoom(slug)
}

function currentSlugOf(worktreePath: string): string | 'unknown' {
  const state = branchState(worktreePath)
  return state === 'unknown' ? 'unknown' : slugFor(worktreePath, state.branch)
}

const heldSlugs = () => new Set([...readLiveStacks().map((stack) => stack.slug), ...heldSlugLocks()])

type StaleCheck = Required<Pick<WherebyDeps, 'worktreeLiveness' | 'currentSlug'>> & { held: Set<string> }

function isStale(room: RoomRecord, { worktreeLiveness: liveness, currentSlug, held }: StaleCheck): boolean {
  const state = liveness(room.worktreePath)
  if (state !== 'alive') return state === 'gone'
  if (held.has(room.slug)) return false
  const current = currentSlug(room.worktreePath)
  return current !== 'unknown' && current !== room.slug
}

export async function gcRooms(deps: WherebyDeps = {}): Promise<string[]> {
  const apiKey = deps.apiKey === undefined ? getApiKey() : deps.apiKey
  if (!apiKey) return []
  const check: StaleCheck = {
    worktreeLiveness: deps.worktreeLiveness ?? ((worktreePath) => worktreeLiveness(worktreePath)),
    currentSlug: deps.currentSlug ?? currentSlugOf,
    held: (deps.heldSlugs ?? heldSlugs)(),
  }
  const resolved = { ...deps, apiKey }
  const deleted: string[] = []
  const failures: { slug: string; error: unknown }[] = []
  for (const room of listRooms().filter((candidate) => isStale(candidate, check))) {
    try {
      await deleteRoom(room.slug, resolved)
      deleted.push(room.slug)
    } catch (error) {
      failures.push({ slug: room.slug, error })
    }
  }
  if (failures.length > 0) {
    const details = failures.map(({ slug, error }) => `${slug}: ${(error as Error).message}`).join('; ')
    throw Object.assign(
      new AggregateError(
        failures.map((failure) => failure.error),
        `Failed to delete ${failures.length} stale room(s): ${details}`,
      ),
      { deleted },
    )
  }
  return deleted
}
