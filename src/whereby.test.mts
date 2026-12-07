import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { slugFor } from './slug.mts'
import { listRooms, onMalformedRecord, readRoom, tsbHome, writeRoom, type RoomRecord } from './state.mts'
import { deleteRoom, ensureRoom, gcRooms, getApiKey, RoomGuardRefusedError, type WherebyDeps } from './whereby.mts'

const refused = (pattern: RegExp) => (error: unknown) =>
  error instanceof RoomGuardRefusedError && error.name === 'RoomGuardRefusedError' && pattern.test(error.message)

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown }
type Reply = { status: number; body?: unknown }

const NOW = new Date('2026-06-01T00:00:00.000Z')
const A = 'feat-a-1a2b3c'
const UUID = '20616d12-e83c-4d32-b2f7-5b447d58e097'
const OTHER_UUID = 'fb22adad-2358-4aaf-8e22-ebf1938b33a0'

// Whereby appends a v4 UUID straight to the roomNamePrefix, with no separator.
const roomUrlOf = (slug: string, uuid = UUID) => `https://jane-dev.whereby.com/tsb-${slug.slice(-6)}-${slug.slice(0, -7)}${uuid}`
const legacyRoomUrlOf = (slug: string) => `https://jane-dev.whereby.com/tsb-${slug}${UUID}`
const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
// Whereby's roomKey is a JWT it mints again on every request, so only its iat differs between calls.
const roomKeyJwt = (claims: object, iat: number) => `${base64url({ alg: 'HS256' })}.${base64url({ ...claims, iat })}.c2lnbmF0dXJl`
const HOST_CLAIMS = { meetingId: 'm-feat-a-1a2b3c', roomReference: { roomName: '/room', organizationId: '1' }, iss: 'https://accounts.srv.whereby.com', roomKeyType: 'meetingHost' }
const hostUrl = (roomUrl: string, { key = 'key-1', meetingId = `m-${A}` } = {}) =>
  `${roomUrl}?roomKey=${roomKeyJwt({ ...HOST_CLAIMS, meetingId, roomReference: { roomName: key, organizationId: '1' } }, 1)}`
const withRoomKey = (roomUrl: string, roomKey: string) => `${roomUrl}?roomKey=${roomKey}`

const unprovableKeys = [
  ['no room key', roomUrlOf(A)],
  ['a room key that is not a JWT', withRoomKey(roomUrlOf(A), 'opaque')],
  ['a JWT whose payload is an array', withRoomKey(roomUrlOf(A), `e30.${base64url([`m-${A}`])}.c2ln`)],
  ['a JWT whose payload is null', withRoomKey(roomUrlOf(A), `e30.${Buffer.from('null').toString('base64url')}.c2ln`)],
  ['a JWT whose payload is a string', withRoomKey(roomUrlOf(A), `e30.${Buffer.from('"x"').toString('base64url')}.c2ln`)],
  ['a JWT whose payload is not JSON', withRoomKey(roomUrlOf(A), 'e30.bm9wZQ.c2ln')],
] as const

function assertNoSecrets(text: string, ...hostRoomUrls: string[]) {
  for (const hostRoomUrl of hostRoomUrls) {
    const roomKey = new URL(hostRoomUrl).searchParams.get('roomKey')
    assert.ok(!text.includes(hostRoomUrl), 'the text holds a host room URL')
    if (roomKey) assert.ok(!text.includes(roomKey), 'the text holds a room key')
  }
}

function fakeFetch(handler: (call: Call) => Reply) {
  const calls: Call[] = []
  const impl = (async (url: string, init?: RequestInit) => {
    const call: Call = {
      url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    }
    calls.push(call)
    const { status, body } = handler(call)
    return new Response(body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body), { status })
  }) as typeof fetch
  return { calls, impl }
}

type Meeting = { meetingId: string; roomUrl: string; hostRoomUrl: string; endDate: string }

const meeting = (overrides: Partial<Meeting> = {}): Meeting => ({
  meetingId: 'm1',
  roomUrl: roomUrlOf(A),
  hostRoomUrl: hostUrl(roomUrlOf(A), { meetingId: 'm1' }),
  endDate: '2026-06-15T00:00:00.000Z',
  ...overrides,
})

const owned = (slug: string, meetingId = `m-${slug}`, key = 'key-1') => meeting({ meetingId, roomUrl: roomUrlOf(slug), hostRoomUrl: hostUrl(roomUrlOf(slug), { key, meetingId }) })

// Like Whereby, GET returns hostRoomUrl only when ?fields=hostRoomUrl asks for it.
function api(known: Meeting[], override: (call: Call) => Reply | undefined = () => undefined) {
  return (call: Call): Reply => {
    const overridden = override(call)
    if (overridden) return overridden
    if (call.method === 'POST') return { status: 201, body: meeting({ meetingId: 'm2', roomUrl: roomUrlOf(A, OTHER_UUID), hostRoomUrl: hostUrl(roomUrlOf(A, OTHER_UUID), { key: 'key-new', meetingId: 'm2' }) }) }
    if (call.method === 'DELETE') return { status: 204 }
    const url = new URL(call.url)
    const found = known.find((candidate) => url.pathname.endsWith(`/meetings/${candidate.meetingId}`))
    if (!found) return { status: 404 }
    const { hostRoomUrl, ...rest } = found
    return { status: 200, body: url.searchParams.get('fields') === 'hostRoomUrl' ? found : rest }
  }
}

const methods = (calls: Call[]) => calls.map((c) => `${c.method} ${c.url.replace('https://api.whereby.dev/v1', '')}`)
const GET = (id: string) => `GET /meetings/${id}?fields=hostRoomUrl`

const record = (slug: string, overrides: Partial<RoomRecord> = {}): RoomRecord => ({
  slug,
  worktreePath: `/w/${slug}`,
  meetingId: `m-${slug}`,
  roomUrl: roomUrlOf(slug),
  hostRoomUrl: hostUrl(roomUrlOf(slug), { meetingId: `m-${slug}` }),
  endDate: '2026-06-10T00:00:00.000Z',
  locked: true,
  ...overrides,
})

const depsWith = (impl: typeof fetch, extra: WherebyDeps = {}): WherebyDeps => ({
  fetch: impl,
  now: () => NOW,
  apiKey: 'k',
  ...extra,
})

const originalHome = process.env.TSB_HOME
let tempHome: string

beforeEach(() => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-whereby-'))
  process.env.TSB_HOME = tempHome
})

afterEach(() => {
  if (originalHome === undefined) delete process.env.TSB_HOME
  else process.env.TSB_HOME = originalHome
  fs.rmSync(tempHome, { recursive: true, force: true })
})

describe('getApiKey', () => {
  const savedKey = process.env.WHEREBY_API_KEY
  afterEach(() => {
    if (savedKey === undefined) delete process.env.WHEREBY_API_KEY
    else process.env.WHEREBY_API_KEY = savedKey
  })

  it('prefers the env var', () => {
    process.env.WHEREBY_API_KEY = 'envkey'
    const exec = () => {
      throw new Error('should not be called')
    }
    assert.equal(getApiKey(exec), 'envkey')
  })

  it('reads the keychain and trims the newline', () => {
    delete process.env.WHEREBY_API_KEY
    const exec = (cmd: string, args: string[]) => {
      assert.equal(cmd, 'security')
      assert.deepEqual(args, ['find-generic-password', '-s', 'tsb-whereby', '-w'])
      return 'secret\n'
    }
    assert.equal(getApiKey(exec), 'secret')
  })

  it('returns null when the item is not found (exit 44)', () => {
    delete process.env.WHEREBY_API_KEY
    const exec = () => {
      throw Object.assign(new Error('not found'), { status: 44 })
    }
    assert.equal(getApiKey(exec), null)
  })

  it('returns null when security is missing (ENOENT)', () => {
    delete process.env.WHEREBY_API_KEY
    const exec = () => {
      throw Object.assign(new Error('spawn security ENOENT'), { code: 'ENOENT' })
    }
    assert.equal(getApiKey(exec), null)
  })
})

describe('ensureRoom', () => {
  let warnings: string[]
  let malformed: string[]
  let restore: () => void
  const roomFile = (slug = A) => path.join(tsbHome(), 'rooms', `${slug}.json`)
  const asideFile = (slug = A, suffix = '') => `${roomFile(slug)}.2026-06-01T00-00-00-000Z${suffix}.bad`
  const ensure = (impl: typeof fetch, slug = A) => ensureRoom(slug, `/w/${slug}`, depsWith(impl, { warn: (line) => warnings.push(line) }))

  beforeEach(() => {
    warnings = []
    malformed = []
    restore = onMalformedRecord((file) => malformed.push(file))
  })
  afterEach(() => restore())

  it('returns null without a key and makes no calls', async () => {
    const { calls, impl } = fakeFetch(() => ({ status: 500 }))
    assert.equal(await ensureRoom(A, `/w/${A}`, depsWith(impl, { apiKey: null })), null)
    assert.equal(calls.length, 0)
  })

  it('creates a locked room with a hash-first name prefix and caches it when none exists', async () => {
    const { calls, impl } = fakeFetch(() => ({ status: 201, body: meeting() }))
    const result = await ensure(impl)
    assert.deepEqual(methods(calls), ['POST /meetings'])
    assert.equal(calls[0]!.headers.Authorization, 'Bearer k')
    assert.deepEqual(calls[0]!.body, {
      endDate: '2026-06-15T00:00:00.000Z',
      roomMode: 'group',
      roomNamePrefix: 'tsb-1a2b3c-feat-a',
      isLocked: true,
      fields: ['hostRoomUrl'],
    })
    assert.deepEqual(result, { slug: A, worktreePath: `/w/${A}`, meetingId: 'm1', roomUrl: roomUrlOf(A), hostRoomUrl: hostUrl(roomUrlOf(A), { meetingId: 'm1' }), endDate: '2026-06-15T00:00:00.000Z', locked: true })
    assert.deepEqual(readRoom(A), result)
  })

  it('truncates the branch part of the prefix to 39 chars, never the hash, without a trailing dash', async () => {
    const prefixFor = async (slug: string) => {
      fs.rmSync(roomFile(slug), { force: true })
      const { calls, impl } = fakeFetch(() => ({ status: 201, body: meeting() }))
      await ensure(impl, slug)
      return (calls[0]!.body as { roomNamePrefix: string }).roomNamePrefix
    }
    assert.equal(await prefixFor(`${'x'.repeat(40)}-abcdef`), `tsb-abcdef-${'x'.repeat(28)}`)
    assert.equal(await prefixFor(`${'x'.repeat(27)}-yyyy-abcdef`), `tsb-abcdef-${'x'.repeat(27)}`)
    assert.notEqual(await prefixFor(`${'x'.repeat(40)}-abcdef`), await prefixFor(`${'x'.repeat(40)}-fedcba`))
  })

  it('reuses a cached room once Whereby confirms its room URL and host room key', async () => {
    writeRoom(record(A))
    const { calls, impl } = fakeFetch(api([owned(A)]))
    assert.deepEqual(await ensure(impl), record(A))
    assert.deepEqual(methods(calls), [GET(`m-${A}`)])
  })

  it('accepts a host room key Whereby minted again later, when only its iat differs', async () => {
    const recorded = record(A, { hostRoomUrl: `${roomUrlOf(A)}?roomKey=${roomKeyJwt(HOST_CLAIMS, 1000)}` })
    writeRoom(recorded)
    const { calls, impl } = fakeFetch(api([meeting({ meetingId: `m-${A}`, hostRoomUrl: `${roomUrlOf(A)}?roomKey=${roomKeyJwt(HOST_CLAIMS, 2000)}` })]))
    assert.deepEqual(await ensure(impl), recorded)
    assert.deepEqual(methods(calls), [GET(`m-${A}`)])
  })

  for (const [label, claims] of [
    ['another room reference', { ...HOST_CLAIMS, roomReference: { roomName: '/other', organizationId: '1' } }],
    ['another meeting id', { ...HOST_CLAIMS, meetingId: 'm-other' }],
    ['another key type', { ...HOST_CLAIMS, roomKeyType: 'meetingGuest' }],
    ['an extra claim', { ...HOST_CLAIMS, extra: true }],
  ] as const) {
    it(`sets aside a cached room whose recorded host room key carries ${label}`, async () => {
      writeRoom(record(A, { hostRoomUrl: `${roomUrlOf(A)}?roomKey=${roomKeyJwt(HOST_CLAIMS, 1000)}` }))
      const { calls, impl } = fakeFetch(api([meeting({ meetingId: `m-${A}`, hostRoomUrl: `${roomUrlOf(A)}?roomKey=${roomKeyJwt(claims, 2000)}` })]))
      assert.equal((await ensure(impl))?.meetingId, 'm2')
      assert.deepEqual(methods(calls), [GET(`m-${A}`), 'POST /meetings'])
      assert.ok(fs.existsSync(asideFile()))
    })
  }

  it('reuses a cached room whose served host room key lists nested claims in another order', async () => {
    const recorded = record(A, { hostRoomUrl: withRoomKey(roomUrlOf(A), roomKeyJwt(HOST_CLAIMS, 1000)) })
    writeRoom(recorded)
    const reordered = { roomKeyType: HOST_CLAIMS.roomKeyType, iss: HOST_CLAIMS.iss, roomReference: { organizationId: '1', roomName: '/room' }, meetingId: HOST_CLAIMS.meetingId }
    const { calls, impl } = fakeFetch(api([meeting({ meetingId: `m-${A}`, hostRoomUrl: withRoomKey(roomUrlOf(A), roomKeyJwt(reordered, 2000)) })]))
    assert.deepEqual(await ensure(impl), recorded)
    assert.deepEqual(methods(calls), [GET(`m-${A}`)])
  })

  for (const [label, hostRoomUrl] of unprovableKeys) {
    for (const side of ['recorded', 'served', 'recorded and served'] as const) {
      it(`fails closed when the ${side} host room URL carries ${label}: set aside, no reuse, no DELETE`, async () => {
        const recorded = record(A, side === 'served' ? {} : { hostRoomUrl })
        writeRoom(recorded)
        const served = meeting({ meetingId: `m-${A}`, hostRoomUrl: side === 'recorded' ? record(A).hostRoomUrl : hostRoomUrl })
        const { calls, impl } = fakeFetch(api([served]))
        assert.equal((await ensure(impl))?.meetingId, 'm2')
        assert.deepEqual(methods(calls), [GET(`m-${A}`), 'POST /meetings'])
        assert.deepEqual(JSON.parse(fs.readFileSync(asideFile(), 'utf8')), recorded)
      })
    }
  }

  it('sets aside, without asking Whereby, a cached record that names another slug than its file', async () => {
    const foreign = record('feat-b-4d5e6f')
    fs.mkdirSync(path.dirname(roomFile()), { recursive: true })
    fs.writeFileSync(roomFile(), JSON.stringify(foreign))
    const { calls, impl } = fakeFetch(api([owned('feat-b-4d5e6f')]))
    const result = await ensure(impl)
    assert.equal(result?.slug, A)
    assert.deepEqual(methods(calls), ['POST /meetings'])
    assert.deepEqual(JSON.parse(fs.readFileSync(asideFile(), 'utf8')), foreign)
    assert.equal(fs.existsSync(roomFile('feat-b-4d5e6f')), false)
    assert.deepEqual(warnings, [`set aside room file ${roomFile()} as ${asideFile()}: it records slug "feat-b-4d5e6f", not ${A}`])
  })

  it('sets aside, without asking Whereby, a cached record whose meeting id is not a plain id', async () => {
    writeRoom(record(A, { meetingId: '../x' }))
    const { calls, impl } = fakeFetch(api([]))
    assert.equal((await ensure(impl))?.meetingId, 'm2')
    assert.deepEqual(methods(calls), ['POST /meetings'])
    assert.deepEqual(warnings, [`set aside room file ${roomFile()} as ${asideFile()}: its meeting id "../x" is not a plain id, so tsb did not look it up`])
  })

  for (const locked of [true, false]) {
    it(`sets aside, without asking Whereby, a ${locked ? 'locked' : 'unlocked'} cached record whose host room URL is off jane-dev.whereby.com`, async () => {
      const offHost = hostUrl(roomUrlOf(A)).replace('jane-dev.whereby.com', 'evil.example')
      const { locked: _locked, ...unlocked } = record(A, { hostRoomUrl: offHost })
      writeRoom(locked ? { ...unlocked, locked: true } : unlocked)
      const { calls, impl } = fakeFetch(api([meeting({ meetingId: `m-${A}`, hostRoomUrl: offHost })]))
      assert.equal((await ensure(impl))?.meetingId, 'm2')
      assert.deepEqual(methods(calls), ['POST /meetings'])
      assert.deepEqual(warnings, [`set aside room file ${roomFile()} as ${asideFile()}: its host room URL is not on jane-dev.whereby.com`])
    })
  }

  it('keeps every earlier set-aside file when the same slug is set aside again', async () => {
    const first = record(A, { meetingId: '../first' })
    const second = record(A, { meetingId: '../second' })
    for (const recorded of [first, second]) {
      writeRoom(recorded)
      await ensure(fakeFetch(api([])).impl)
      fs.rmSync(roomFile())
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(asideFile(), 'utf8')), first)
    assert.deepEqual(JSON.parse(fs.readFileSync(asideFile(A, '-1'), 'utf8')), second)
    assert.equal(fs.statSync(asideFile(A, '-1')).mode & 0o777, 0o600)
    assert.equal(warnings.at(-1), `set aside room file ${roomFile()} as ${asideFile(A, '-1')}: its meeting id "../second" is not a plain id, so tsb did not look it up`)
  })

  it('keeps room keys and host room URLs in a failed lookup body out of the error', async () => {
    writeRoom(record(A))
    const leaked = owned(A).hostRoomUrl
    const { impl } = fakeFetch(() => ({ status: 500, body: JSON.stringify({ error: 'boom', hostRoomUrl: leaked }) }))
    await assert.rejects(ensure(impl), (error: Error) => {
      assert.match(error.message, /^Whereby get failed \(500\)/)
      assertNoSecrets(error.message, leaked)
      return true
    })
  })

  it('keeps room keys in a failed create body out of the error', async () => {
    const leaked = owned(A).hostRoomUrl
    const { impl } = fakeFetch(() => ({ status: 400, body: `bad request for ${leaked}` }))
    await assert.rejects(ensure(impl), (error: Error) => {
      assert.match(error.message, /^Whereby create failed \(400\): bad request for /)
      assertNoSecrets(error.message, leaked)
      return true
    })
  })

  it('reuses a legacy room named with the old slug-first prefix when it is proven', async () => {
    const legacy = record(A, { roomUrl: legacyRoomUrlOf(A), hostRoomUrl: hostUrl(legacyRoomUrlOf(A)) })
    writeRoom(legacy)
    const { calls, impl } = fakeFetch(api([meeting({ meetingId: `m-${A}`, roomUrl: legacy.roomUrl, hostRoomUrl: legacy.hostRoomUrl })]))
    assert.deepEqual(await ensure(impl), legacy)
    assert.deepEqual(methods(calls), [GET(`m-${A}`)])
  })

  for (const [label, served] of [
    ['a teammate on the same long branch holds the meeting (other host room key)', owned(A, `m-${A}`, 'key-teammate')],
    ['both host room keys name another meeting than the record', meeting({ meetingId: `m-${A}`, hostRoomUrl: hostUrl(roomUrlOf(A), { meetingId: 'm-other' }) })],
    ['Whereby reports another room URL for the meeting', meeting({ meetingId: `m-${A}`, roomUrl: roomUrlOf(A, OTHER_UUID), hostRoomUrl: hostUrl(roomUrlOf(A, OTHER_UUID)) })],
  ] as const) {
    it(`sets the cached room aside and creates a new one, deleting nothing, when ${label}`, async () => {
      writeRoom(label.startsWith('both') ? record(A, { hostRoomUrl: served.hostRoomUrl }) : record(A))
      const { calls, impl } = fakeFetch(api([served]))
      const result = await ensure(impl)
      assert.equal(result?.meetingId, 'm2')
      assert.deepEqual(methods(calls), [GET(`m-${A}`), 'POST /meetings'])
      assert.equal(JSON.parse(fs.readFileSync(asideFile(), 'utf8')).meetingId, `m-${A}`)
      assert.equal(warnings.length, 1)
      assert.match(warnings[0]!, /^set aside room file .*\.json as .*\.json\.2026-06-01T00-00-00-000Z\.bad: Whereby does not confirm meeting m-feat-a-1a2b3c is this record's room \(.+\)$/)
      assertNoSecrets(warnings[0]!, record(A).hostRoomUrl, served.hostRoomUrl)
    })
  }

  it('sets aside a cached record whose URLs match Whereby but are not a tsb room of this slug', async () => {
    const standup = 'https://jane-dev.whereby.com/standup'
    writeRoom(record(A, { roomUrl: standup, hostRoomUrl: hostUrl(standup) }))
    const { calls, impl } = fakeFetch(api([meeting({ meetingId: `m-${A}`, roomUrl: standup, hostRoomUrl: hostUrl(standup) })]))
    assert.equal((await ensure(impl))?.meetingId, 'm2')
    assert.ok(calls.every((c) => c.method !== 'DELETE'))
    assert.ok(fs.existsSync(asideFile()))
  })

  it('replaces a proven cached room created unlocked with a locked one', async () => {
    const { locked: _locked, ...unlocked } = record(A)
    writeRoom(unlocked)
    const { calls, impl } = fakeFetch(api([owned(A)]))
    const result = await ensure(impl)
    assert.deepEqual(methods(calls), [GET(`m-${A}`), `DELETE /meetings/m-${A}`, 'POST /meetings'])
    assert.equal((calls[2]!.body as { isLocked: boolean }).isLocked, true)
    assert.deepEqual(readRoom(A), result)
  })

  it('sets aside, without a DELETE, an unlocked cached room Whereby does not confirm', async () => {
    const { locked: _locked, ...unlocked } = record(A)
    writeRoom(unlocked)
    const { calls, impl } = fakeFetch(api([owned(A, `m-${A}`, 'key-teammate')]))
    assert.equal((await ensure(impl))?.meetingId, 'm2')
    assert.deepEqual(methods(calls), [GET(`m-${A}`), 'POST /meetings'])
    assert.ok(fs.existsSync(asideFile()))
  })

  it('keeps the unlocked cache and creates nothing when deleting the unlocked room fails', async () => {
    const { locked: _locked, ...unlocked } = record(A)
    writeRoom(unlocked)
    const { calls, impl } = fakeFetch(api([owned(A)], (c) => (c.method === 'DELETE' ? { status: 500, body: 'down' } : undefined)))
    await assert.rejects(ensure(impl), /Whereby delete failed \(500\)/)
    assert.deepEqual(calls.map((c) => c.method), ['GET', 'DELETE'])
    assert.deepEqual(readRoom(A), unlocked)
  })

  it('updates the stored worktree path when reusing a room from a moved worktree', async () => {
    writeRoom(record(A))
    const { impl } = fakeFetch(api([owned(A)]))
    const result = await ensureRoom(A, '/elsewhere/a', depsWith(impl))
    assert.equal(result?.worktreePath, '/elsewhere/a')
    assert.equal(readRoom(A)?.worktreePath, '/elsewhere/a')
  })

  it('creates a new room without a DELETE when the cached one is gone (GET 404)', async () => {
    writeRoom(record(A))
    const { calls, impl } = fakeFetch(api([]))
    assert.equal((await ensure(impl))?.meetingId, 'm2')
    assert.deepEqual(methods(calls), [GET(`m-${A}`), 'POST /meetings'])
    assert.equal(readRoom(A)?.meetingId, 'm2')
  })

  it('renews without a GET when the cached room expires within 24h', async () => {
    writeRoom(record(A, { endDate: '2026-06-01T01:00:00.000Z' }))
    const { calls, impl } = fakeFetch(api([]))
    assert.equal((await ensure(impl))?.meetingId, 'm2')
    assert.deepEqual(methods(calls), ['POST /meetings'])
  })

  it('throws without recreating when the reuse GET fails with 5xx', async () => {
    writeRoom(record(A))
    const { calls, impl } = fakeFetch(() => ({ status: 503, body: 'down' }))
    await assert.rejects(ensure(impl), /503.*down/)
    assert.deepEqual(calls.map((c) => c.method), ['GET'])
    assert.deepEqual(readRoom(A), record(A))
  })

  it('refuses and deletes a just-created room outside the allowed host', async () => {
    const { calls, impl } = fakeFetch((c) =>
      c.method === 'POST' ? { status: 201, body: meeting({ roomUrl: 'https://prod.whereby.com/x', hostRoomUrl: 'https://prod.whereby.com/x?roomKey=k' }) } : { status: 204 },
    )
    await assert.rejects(ensure(impl), refused(/^Refusing room outside jane-dev\.whereby\.com$/))
    assert.deepEqual(methods(calls), ['POST /meetings', 'DELETE /meetings/m1'])
    assert.equal(readRoom(A), null)
  })

  it('refuses a lookalike host that merely ends with the allowed host', async () => {
    const { calls, impl } = fakeFetch((c) => (c.method === 'POST' ? { status: 201, body: meeting({ roomUrl: 'https://evil-jane-dev.whereby.com/x' }) } : { status: 204 }))
    await assert.rejects(ensure(impl), refused(/^Refusing room outside jane-dev\.whereby\.com$/))
    assert.equal(calls[1]!.method, 'DELETE')
  })

  it('refuses when only hostRoomUrl is outside the allowed host', async () => {
    const { calls, impl } = fakeFetch((c) => (c.method === 'POST' ? { status: 201, body: meeting({ hostRoomUrl: 'https://prod.whereby.com/x?roomKey=k' }) } : { status: 204 }))
    await assert.rejects(ensure(impl), refused(/^Refusing room outside jane-dev\.whereby\.com$/))
    assert.equal(calls[1]!.method, 'DELETE')
    assert.equal(readRoom(A), null)
  })

  it('still throws the refusal, noting cleanup failure, when the cleanup DELETE fails', async () => {
    const { impl } = fakeFetch((c) => (c.method === 'POST' ? { status: 201, body: meeting({ roomUrl: 'https://prod.whereby.com/x' }) } : { status: 500, body: 'nope' }))
    await assert.rejects(ensure(impl), refused(/^Refusing room outside jane-dev\.whereby\.com \(cleanup failed: .*500.*\)$/))
    assert.equal(readRoom(A), null)
  })

  it('never sends a cleanup DELETE for a created meeting id that is not a plain id', async () => {
    const { calls, impl } = fakeFetch(() => ({ status: 201, body: meeting({ meetingId: '../../x', roomUrl: 'https://prod.whereby.com/x' }) }))
    await assert.rejects(ensure(impl), refused(/cleanup failed: refusing to delete meeting "\.\.\/\.\.\/x": not a plain id/))
    assert.deepEqual(methods(calls), ['POST /meetings'])
  })

  it('throws with status and body on a non-2xx create, without the key', async () => {
    const { impl } = fakeFetch(() => ({ status: 403, body: 'forbidden here' }))
    await assert.rejects(ensureRoom(A, '/w/a', depsWith(impl, { apiKey: 'supersecret' })), (error: Error) => {
      assert.match(error.message, /403/)
      assert.match(error.message, /forbidden here/)
      assert.doesNotMatch(error.message, /supersecret/)
      return true
    })
  })

  it('names the operation when the network fails', async () => {
    const impl = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch
    await assert.rejects(ensure(impl), /create/)
  })

  describe('with a malformed room file', () => {
    const writeRaw = (value: unknown) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      fs.mkdirSync(path.dirname(roomFile()), { recursive: true })
      fs.writeFileSync(roomFile(), text)
      return text
    }
    const oldHostUrl = (roomUrl: string) => hostUrl(roomUrl, { meetingId: 'm-old' })
    const provable = { slug: A, meetingId: 'm-old', roomUrl: roomUrlOf(A), hostRoomUrl: oldHostUrl(roomUrlOf(A)) }

    it('deletes the meeting once Whereby confirms its room URL and host room key, then replaces it, warning once', async () => {
      writeRaw(provable)
      const { calls, impl } = fakeFetch(api([owned(A, 'm-old')]))
      assert.equal((await ensure(impl))?.meetingId, 'm2')
      assert.deepEqual(methods(calls), [GET('m-old'), 'DELETE /meetings/m-old', 'POST /meetings'])
      assert.equal(fs.existsSync(asideFile()), false)
      assert.deepEqual(warnings, [`deleted meeting m-old of malformed room file ${roomFile()}`])
      assert.deepEqual(malformed, [])
    })

    it('drops the file without a DELETE when Whereby no longer knows the meeting', async () => {
      writeRaw(provable)
      const { calls, impl } = fakeFetch(api([]))
      assert.equal((await ensure(impl))?.meetingId, 'm2')
      assert.deepEqual(methods(calls), [GET('m-old'), 'POST /meetings'])
      assert.deepEqual(warnings, [`dropped malformed room file ${roomFile()}: its meeting m-old no longer exists`])
    })

    for (const [label, value, known, calledWhereby] of [
      ['is not JSON', '{oops', [], false],
      ['names no meeting', { slug: A }, [], false],
      ['has no host room URL to prove it', { meetingId: 'm-old', roomUrl: roomUrlOf(A) }, [owned(A, 'm-old')], false],
      ['has no room URL to prove it', { meetingId: 'm-old', hostRoomUrl: oldHostUrl(roomUrlOf(A)) }, [owned(A, 'm-old')], false],
      ['names a meeting id that is not a plain id', { ...provable, meetingId: '../../meetings' }, [], false],
      ['names a meeting a teammate holds (other host room key)', provable, [owned(A, 'm-old', 'key-teammate')], true],
      ['records a room URL other than the one Whereby reports', provable, [meeting({ meetingId: 'm-old', roomUrl: roomUrlOf(A, OTHER_UUID), hostRoomUrl: oldHostUrl(roomUrlOf(A, OTHER_UUID)) })], true],
      ['names a non-tsb room, even with matching URLs', { ...provable, roomUrl: 'https://jane-dev.whereby.com/standup', hostRoomUrl: oldHostUrl('https://jane-dev.whereby.com/standup') }, [meeting({ meetingId: 'm-old', roomUrl: 'https://jane-dev.whereby.com/standup', hostRoomUrl: oldHostUrl('https://jane-dev.whereby.com/standup') })], true],
      ["names another slug's tsb room", { ...provable, roomUrl: roomUrlOf('feat-b-4d5e6f'), hostRoomUrl: oldHostUrl(roomUrlOf('feat-b-4d5e6f')) }, [owned('feat-b-4d5e6f', 'm-old')], true],
      ['records another slug than its file name', { ...provable, slug: 'feat-b-4d5e6f' }, [owned(A, 'm-old')], false],
    ] as const) {
      it(`keeps it aside as .bad, deletes nothing, and warns once when it ${label}`, async () => {
        const text = writeRaw(value)
        const { calls, impl } = fakeFetch(api([...known]))
        assert.equal((await ensure(impl))?.meetingId, 'm2')
        assert.deepEqual(methods(calls), [...(calledWhereby ? [GET('m-old')] : []), 'POST /meetings'])
        assert.equal(fs.readFileSync(asideFile(), 'utf8'), text)
        assert.equal(fs.statSync(asideFile()).mode & 0o777, 0o600)
        assert.equal(warnings.length, 1)
        assert.match(warnings[0]!, /^moved malformed room file .*\.json to .*\.json\.2026-06-01T00-00-00-000Z\.bad \(.+\); delete its meeting by hand if it is yours$/)
        assertNoSecrets(warnings[0]!, ...[value, ...known].flatMap((v) => (typeof v === 'object' && 'hostRoomUrl' in v && v.hostRoomUrl ? [v.hostRoomUrl] : [])))
        assert.deepEqual(malformed, [])
      })
    }

    for (const [label, hostRoomUrl] of unprovableKeys) {
      for (const side of ['recorded', 'served', 'recorded and served'] as const) {
        it(`fails closed when the ${side} host room URL carries ${label}: kept aside, no DELETE`, async () => {
          const text = writeRaw(side === 'served' ? provable : { ...provable, hostRoomUrl })
          const served = meeting({ meetingId: 'm-old', hostRoomUrl: side === 'recorded' ? provable.hostRoomUrl : hostRoomUrl })
          const { calls, impl } = fakeFetch(api([served]))
          assert.equal((await ensure(impl))?.meetingId, 'm2')
          assert.deepEqual(methods(calls), [GET('m-old'), 'POST /meetings'])
          assert.equal(fs.readFileSync(asideFile(), 'utf8'), text)
        })
      }
    }

    for (const [label, override] of [
      ['the ownership GET fails', (c: Call) => (c.method === 'GET' ? { status: 503, body: 'down' } : undefined)],
      ['the DELETE fails', (c: Call) => (c.method === 'DELETE' ? { status: 500, body: 'down' } : undefined)],
    ] as const) {
      it(`keeps the file and creates nothing when ${label}, so this run falls back`, async () => {
        const text = writeRaw(provable)
        const { calls, impl } = fakeFetch(api([owned(A, 'm-old')], override))
        await assert.rejects(ensure(impl), /Whereby (get|delete) failed \(5\d\d\): down/)
        assert.ok(calls.every((c) => c.method !== 'POST'))
        assert.equal(fs.readFileSync(roomFile(), 'utf8'), text)
        assert.equal(fs.existsSync(asideFile()), false)
      })
    }
  })
})

describe('deleteRoom', () => {
  it('deletes the meeting once Whereby confirms its room URL and host room key, then the record', async () => {
    writeRoom(record(A))
    const { calls, impl } = fakeFetch(api([owned(A)]))
    await deleteRoom(A, depsWith(impl))
    assert.deepEqual(methods(calls), [GET(`m-${A}`), `DELETE /meetings/m-${A}`])
    assert.equal(readRoom(A), null)
  })

  it('deletes a proven legacy room named with the old slug-first prefix', async () => {
    const legacy = record(A, { roomUrl: legacyRoomUrlOf(A), hostRoomUrl: hostUrl(legacyRoomUrlOf(A)) })
    writeRoom(legacy)
    const { calls, impl } = fakeFetch(api([meeting({ meetingId: `m-${A}`, roomUrl: legacy.roomUrl, hostRoomUrl: legacy.hostRoomUrl })]))
    await deleteRoom(A, depsWith(impl))
    assert.deepEqual(methods(calls), [GET(`m-${A}`), `DELETE /meetings/m-${A}`])
  })

  it('treats a meeting Whereby no longer knows as deleted, without a DELETE', async () => {
    writeRoom(record(A))
    const { calls, impl } = fakeFetch(api([]))
    await deleteRoom(A, depsWith(impl))
    assert.deepEqual(methods(calls), [GET(`m-${A}`)])
    assert.equal(readRoom(A), null)
  })

  it('keeps the record and throws on other failures', async () => {
    writeRoom(record(A))
    const { impl } = fakeFetch(api([owned(A)], (c) => (c.method === 'DELETE' ? { status: 500, body: 'boom' } : undefined)))
    await assert.rejects(deleteRoom(A, depsWith(impl)), /500.*boom/)
    assert.notEqual(readRoom(A), null)
  })

  for (const [label, served] of [
    ['a teammate holds (other host room key)', owned(A, `m-${A}`, 'key-teammate')],
    ['another slug', meeting({ meetingId: `m-${A}`, roomUrl: roomUrlOf('feat-b-4d5e6f'), hostRoomUrl: hostUrl(roomUrlOf('feat-b-4d5e6f')) })],
    ['another host', meeting({ meetingId: `m-${A}`, roomUrl: `https://prod.whereby.com/tsb-1a2b3c-feat-a${UUID}`, hostRoomUrl: hostUrl(`https://prod.whereby.com/tsb-1a2b3c-feat-a${UUID}`) })],
    ['a room URL other than the recorded one', meeting({ meetingId: `m-${A}`, roomUrl: roomUrlOf(A, OTHER_UUID), hostRoomUrl: hostUrl(roomUrlOf(A, OTHER_UUID)) })],
  ] as const) {
    it(`refuses to delete a meeting of ${label}, keeping the record`, async () => {
      writeRoom(record(A))
      const { calls, impl } = fakeFetch(api([served]))
      await assert.rejects(deleteRoom(A, depsWith(impl)), (error: Error) => {
        assert.match(error.message, /^refusing to delete meeting m-feat-a-1a2b3c: .+; remove .*\.json by hand$/)
        assertNoSecrets(error.message, record(A).hostRoomUrl, served.hostRoomUrl)
        return true
      })
      assert.deepEqual(methods(calls), [GET(`m-${A}`)])
      assert.deepEqual(readRoom(A), record(A))
    })
  }

  for (const [label, hostRoomUrl] of unprovableKeys) {
    it(`refuses to delete, keeping the record, when both host room URLs carry ${label}`, async () => {
      writeRoom(record(A, { hostRoomUrl }))
      const { calls, impl } = fakeFetch(api([meeting({ meetingId: `m-${A}`, hostRoomUrl })]))
      await assert.rejects(deleteRoom(A, depsWith(impl)), (error: Error) => /^refusing to delete meeting m-feat-a-1a2b3c: .+; remove .*\.json by hand$/.test(error.message))
      assert.deepEqual(methods(calls), [GET(`m-${A}`)])
      assert.deepEqual(readRoom(A), record(A, { hostRoomUrl }))
    })
  }

  it('refuses, without asking Whereby, to delete a record that names another slug than its file', async () => {
    const foreign = record('feat-b-4d5e6f')
    const file = path.join(tsbHome(), 'rooms', `${A}.json`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(foreign))
    const { calls, impl } = fakeFetch(api([owned('feat-b-4d5e6f')]))
    await assert.rejects(deleteRoom(A, depsWith(impl)), (error: Error) =>
      new RegExp(`^refusing to delete meeting m-feat-b-4d5e6f: it records slug "feat-b-4d5e6f", not ${A}; remove .*${A}\\.json by hand$`).test(error.message),
    )
    assert.equal(calls.length, 0)
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(foreign))
  })

  it('does nothing for an unknown slug', async () => {
    const { calls, impl } = fakeFetch(() => ({ status: 204 }))
    await deleteRoom('nope-000000', depsWith(impl))
    assert.equal(calls.length, 0)
  })
})

describe('gcRooms', () => {
  const KEEP = 'keep-111111'
  const GONE = 'gone-222222'
  const UNSURE = 'unsure-333333'

  it('deletes only rooms whose worktree is gone, keeping live and unverifiable ones', async () => {
    for (const slug of [KEEP, GONE, UNSURE]) writeRoom(record(slug))
    const liveness = { [`/w/${KEEP}`]: 'alive', [`/w/${GONE}`]: 'gone', [`/w/${UNSURE}`]: 'unknown' } as const
    const { calls, impl } = fakeFetch(api([KEEP, GONE, UNSURE].map((slug) => owned(slug))))
    const deleted = await gcRooms(depsWith(impl, { worktreeLiveness: (p) => liveness[p as keyof typeof liveness] }))
    assert.deepEqual(deleted, [GONE])
    assert.deepEqual(methods(calls), [GET(`m-${GONE}`), `DELETE /meetings/m-${GONE}`])
    assert.deepEqual(listRooms().map((r) => r.slug).sort(), [KEEP, UNSURE])
  })

  it('skips, without asking Whereby, a stale record filed under another slug', async () => {
    const file = path.join(tsbHome(), 'rooms', `${GONE}.json`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(record(UNSURE)))
    const { calls, impl } = fakeFetch(api([owned(UNSURE)]))
    assert.deepEqual(await gcRooms(depsWith(impl, { worktreeLiveness: () => 'gone' })), [])
    assert.equal(calls.length, 0)
    assert.equal(fs.existsSync(file), true)
  })

  it('deletes rooms of a live worktree whose branch moved on, unless a stack or lock still holds the slug', async () => {
    const [current, old, running, unsure] = ['current-111111', 'old-222222', 'running-333333', 'unsure-444444']
    writeRoom(record(current, { worktreePath: '/w/current' }))
    writeRoom(record(old, { worktreePath: '/w/current' }))
    writeRoom(record(running, { worktreePath: '/w/current' }))
    writeRoom(record(unsure, { worktreePath: '/w/unsure' }))
    const { calls, impl } = fakeFetch(api([current, old, running, unsure].map((slug) => owned(slug))))
    const deleted = await gcRooms(
      depsWith(impl, {
        worktreeLiveness: () => 'alive',
        currentSlug: (worktreePath) => (worktreePath === '/w/current' ? current : 'unknown'),
        heldSlugs: () => new Set([running]),
      }),
    )
    assert.deepEqual(deleted, [old])
    assert.deepEqual(methods(calls), [GET(`m-${old}`), `DELETE /meetings/m-${old}`])
    assert.deepEqual(listRooms().map((r) => r.slug).sort(), [current, running, unsure])
  })

  it('by default keeps rooms of a live worktree on its current branch and deletes those of its old branch', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-gc-branch-')))
    try {
      execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'feature/new'])
      const [fresh, stale] = [slugFor(dir, 'feature/new'), slugFor(dir, 'feature/old')]
      writeRoom(record(fresh, { worktreePath: dir }))
      writeRoom(record(stale, { worktreePath: dir }))
      const { impl } = fakeFetch(api([owned(fresh), owned(stale)]))
      assert.deepEqual(await gcRooms(depsWith(impl)), [stale])
      assert.deepEqual(listRooms().map((r) => r.slug), [fresh])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('by default deletes rooms whose directory is gone or is no longer a git worktree', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-gc-leftover-')))
    try {
      writeRoom(record('leftover-111111', { worktreePath: dir }))
      writeRoom(record('missing-222222', { worktreePath: path.join(dir, 'missing') }))
      const { impl } = fakeFetch(api([owned('leftover-111111'), owned('missing-222222')]))
      assert.deepEqual((await gcRooms(depsWith(impl))).sort(), ['leftover-111111', 'missing-222222'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('attempts every delete and throws an AggregateError after one fails', async () => {
    const [bad, good] = ['bad-111111', 'good-222222']
    writeRoom(record(bad))
    writeRoom(record(good))
    const { calls, impl } = fakeFetch(api([owned(bad), owned(good)], (c) => (c.method === 'DELETE' && c.url.endsWith(`m-${bad}`) ? { status: 500, body: 'x' } : undefined)))
    await assert.rejects(gcRooms(depsWith(impl, { worktreeLiveness: () => 'gone' })), (error: unknown) => {
      assert.ok(error instanceof AggregateError)
      assert.equal(error.errors.length, 1)
      assert.match(error.message, /bad-111111: .*500/)
      assert.deepEqual((error as AggregateError & { deleted: string[] }).deleted, [good])
      return true
    })
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 2)
    assert.deepEqual(listRooms().map((r) => r.slug), [bad])
  })

  it('refuses to delete a stale room whose meeting Whereby does not confirm, keeping it and reporting it', async () => {
    writeRoom(record(GONE))
    const { calls, impl } = fakeFetch(api([owned(GONE, `m-${GONE}`, 'key-teammate')]))
    await assert.rejects(gcRooms(depsWith(impl, { worktreeLiveness: () => 'gone' })), /gone-222222: refusing to delete meeting m-gone-222222/)
    assert.deepEqual(methods(calls), [GET(`m-${GONE}`)])
    assert.deepEqual(listRooms().map((r) => r.slug), [GONE])
  })

  it('skips malformed room files silently, leaving them to the next tsb start of that slug', async () => {
    const malformed: string[] = []
    const restore = onMalformedRecord((file) => malformed.push(file))
    try {
      fs.mkdirSync(path.join(tsbHome(), 'rooms'), { recursive: true })
      fs.writeFileSync(path.join(tsbHome(), 'rooms', `${GONE}.json`), '{oops')
      const { calls, impl } = fakeFetch(api([]))
      assert.deepEqual(await gcRooms(depsWith(impl, { worktreeLiveness: () => 'gone' })), [])
      assert.deepEqual(calls, [])
      assert.deepEqual(malformed, [])
    } finally {
      restore()
    }
  })

  for (const [label, hostRoomUrl] of unprovableKeys) {
    for (const side of ['recorded', 'served', 'recorded and served'] as const) {
      it(`fails closed when the ${side} host room URL of a stale room carries ${label}: kept, no DELETE`, async () => {
        const recorded = record(GONE, side === 'served' ? {} : { hostRoomUrl })
        writeRoom(recorded)
        const served = meeting({ meetingId: `m-${GONE}`, roomUrl: roomUrlOf(GONE), hostRoomUrl: side === 'recorded' ? record(GONE).hostRoomUrl : hostRoomUrl })
        const { calls, impl } = fakeFetch(api([served]))
        await assert.rejects(gcRooms(depsWith(impl, { worktreeLiveness: () => 'gone' })), /gone-222222: refusing to delete meeting m-gone-222222/)
        assert.deepEqual(methods(calls), [GET(`m-${GONE}`)])
        assert.deepEqual(listRooms(), [recorded])
      })
    }
  }

  it('keeps room keys and host room URLs in a network error out of its report', async () => {
    writeRoom(record(GONE))
    const leaked = record(GONE).hostRoomUrl
    const impl = (async () => {
      throw new TypeError(`fetch failed: connect ECONNREFUSED while opening ${leaked}`)
    }) as unknown as typeof fetch
    await assert.rejects(gcRooms(depsWith(impl, { worktreeLiveness: () => 'gone' })), (error: Error) => {
      assert.match(error.message, /gone-222222: Whereby get request failed: fetch failed: connect ECONNREFUSED while opening /)
      assertNoSecrets(error.message, leaked)
      return true
    })
  })

  it('keeps room keys and host room URLs in a failed delete body out of its report', async () => {
    writeRoom(record(GONE))
    const leaked = owned(GONE).hostRoomUrl
    const { impl } = fakeFetch(api([owned(GONE)], (c) => (c.method === 'DELETE' ? { status: 500, body: JSON.stringify({ error: 'boom', hostRoomUrl: leaked }) } : undefined)))
    await assert.rejects(gcRooms(depsWith(impl, { worktreeLiveness: () => 'gone' })), (error: Error) => {
      assert.match(error.message, /gone-222222: Whereby delete failed \(500\): /)
      assertNoSecrets(error.message, leaked)
      return true
    })
  })

  it('makes no calls without a key', async () => {
    writeRoom(record(GONE))
    const { calls, impl } = fakeFetch(() => ({ status: 204 }))
    assert.deepEqual(await gcRooms(depsWith(impl, { apiKey: null, worktreeLiveness: () => 'gone' })), [])
    assert.equal(calls.length, 0)
  })
})
