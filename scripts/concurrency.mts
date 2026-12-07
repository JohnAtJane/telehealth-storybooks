#!/usr/bin/env node
// Five concurrent tsb stacks, each in its own live Whereby call (Chromium, fake camera and mic only).
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { chromium, type Browser, type Frame } from 'playwright'
import { isAlive, readChildGroups, readLiveStacks, readRoom, tsbHome } from '../src/state.mts'
import { getApiKey } from '../src/whereby.mts'
import { logFileOf, logPosition, readLogSince, routerLogFile, type LogPosition } from '../src/logs.mts'
import {
  APP_STORY,
  FAKE_MEDIA_ARGS,
  applyEdit,
  attributeRemoteRequests,
  isRemoteRequest,
  joinCall,
  liveStack,
  openStack,
  routerPort,
  sessionReport,
  stackUrl,
  storyFrame,
  waitForApp,
  waitForText,
  writeJson,
  type StackSession,
} from './e2eSession.mts'

const STORY_FILE = 'tools/storybook-host/modules/telehealth/App.stories.tsx'
const REMOTE_PACKAGE = 'remotes/telehealth-remote/package.json'
const WHEREBY_API = 'https://api.whereby.dev/v1'
const BROKER_PORT = 16322
const KNOWN_ADMIN_CONSOLE_ERRORS = [/Store does not have a valid reducer/]
const GUEST_CTA = /join|enter_waiting_room|enter waiting room/i
const LATENCY_PAIRS_PER_SAMPLE = 10
const THRESHOLDS = { routerRssMb: 150, routerAddedP95Ms: 50, routerLogErrorLines: 0, startSeconds: 300, hmrSeconds: 30 }
const ERROR_WORDS = /error|fail|crash|exception|unhandled|refused|reset|timed? ?out|abort|warn|denied|deprecat|stack trace|\bat .+:\d+:\d+/i
const ERRNO_CODE = /\bE[A-Z]{4,}\b/
const isErrorLike = (line: string) => ERROR_WORDS.test(line) || ERRNO_CODE.test(line)

type Fixture = { index: number; label: string; worktree: string; marker: string; buildVersion: string }

type Started = { slug: string; url: string; readyMs: number; supervisorPid: number; log: string }

type Tab = {
  fixture: Fixture
  session: StackSession
  frame: Frame
  mainNavigations: string[]
  manifests: { status: number; buildVersion: string | null; buildName: string | null }[]
}

type CallState = {
  inCall: boolean
  reconnecting: boolean
  participants: number
  names: string[]
  tiles: number
  localVideoLive: boolean
  videos: { width: number; height: number; playing: boolean; tracks: string[] }[]
  marker: string | null
  knocking: boolean
}

type Check = { step: string; name: string; pass: boolean; detail?: unknown }

type ProcessRow = { pid: number; ppid: number; pgid: number; rssKb: number; cpu: number }

type Sample = {
  at: string
  elapsedS: number
  phase: string
  stacks: { slug: string; label: string; processes: number; rssMb: number; cpu: number }[]
  router: { pid: number | null; rssMb: number; cpu: number }
  broker: { pid: number | null; rssMb: number; cpu: number }
  chrome: { processes: number; rssMb: number; cpu: number }
  latency: { slug: string; routerMs: number[]; directMs: number[]; errors: number }[]
}

const { values, positionals } = parseArgs({
  options: {
    worktrees: { type: 'boolean', default: false },
    out: { type: 'string', default: 'docs/concurrency' },
    logs: { type: 'string' },
    hold: { type: 'string', default: '600' },
    sample: { type: 'string', default: '30' },
    tsb: { type: 'string', default: 'tsb' },
  },
  allowPositionals: true,
})

if (!values.worktrees || positionals.length !== 5) {
  process.stderr.write('Usage: node scripts/concurrency.mts --worktrees <p1> <p2> <p3> <p4> <p5> [--out docs/concurrency] [--hold 600] [--sample 30]\n')
  process.exit(2)
}

const out = path.resolve(values.out)
const logs = values.logs ? path.resolve(values.logs) : fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-e2e.'))
const holdMs = Number(values.hold) * 1000
const sampleMs = Number(values.sample) * 1000
const runStartedAt = Date.now()
fs.mkdirSync(out, { recursive: true })
fs.mkdirSync(logs, { recursive: true })

const checks: Check[] = []
const samples: Sample[] = []
const timeline: { at: string; step: string; states: Record<string, CallState | string> }[] = []
const started = new Map<number, Started>()
const meetings = new Map<string, string>()
let phase = 'start'

const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`)
const elapsedS = () => Math.round((Date.now() - runStartedAt) / 1000)
const anyTempPath = (text: string) => text.replace(/(?:\/private)?\/var\/folders\/[^\s"']*/g, '<tmp-path>').replaceAll(os.homedir(), '~')

function check(step: string, name: string, pass: boolean, detail?: unknown): boolean {
  checks.push({ step, name, pass, detail })
  log(`${pass ? 'PASS' : 'FAIL'} [${step}] ${name}`)
  return pass
}

function save(file: string, value: unknown): void {
  writeJson(path.join(out, file), JSON.parse(anyTempPath(JSON.stringify(value))))
}

function readFixture(worktree: string, index: number): Fixture {
  const story = fs.readFileSync(path.join(worktree, STORY_FILE), 'utf8')
  const marker = /id="tsb-e2e-marker"[^>]*>([^<]+)</.exec(story)?.[1]
  if (!marker) throw new Error(`${worktree} has no #tsb-e2e-marker in ${STORY_FILE}; run the fixture patch first`)
  const { version } = JSON.parse(fs.readFileSync(path.join(worktree, REMOTE_PACKAGE), 'utf8')) as { version: string }
  return { index, label: `stack ${index + 1}`, worktree, marker, buildVersion: version }
}

const fixtures = positionals.map((worktree, index) => readFixture(path.resolve(worktree), index))
const slugOf = (fixture: Fixture) => started.get(fixture.index)?.slug ?? null
const mainCheckout = path.dirname(execFileSync('git', ['-C', fixtures[0]!.worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim())
const gitStatus = (dir: string) => execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' })

function startTsb(fixture: Fixture, attempt: number): Promise<Started> {
  const logFile = path.join(logs, `stack${fixture.index + 1}-start${attempt}.log`)
  const fd = fs.openSync(logFile, 'a')
  const begin = Date.now()
  const child = spawn(values.tsb, ['start', '--detach', '--dir', fixture.worktree], { stdio: ['ignore', fd, fd] })
  fs.closeSync(fd)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGINT')
      reject(new Error(`${fixture.label} was not ready within ${THRESHOLDS.startSeconds}s`))
    }, THRESHOLDS.startSeconds * 1000)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      const text = fs.readFileSync(logFile, 'utf8')
      const ready = /tsb: (\S+) is ready at (http:\/\/\S+)/.exec(text)
      const supervisor = /running detached \(supervisor pid (\d+)\)/.exec(text)
      if (code === 0 && ready && supervisor) {
        resolve({ slug: ready[1]!, url: ready[2]!, readyMs: Date.now() - begin, supervisorPid: Number(supervisor[1]), log: logFile })
      } else {
        reject(new Error(`${fixture.label} tsb start --detach exited ${code ?? signal} without a fresh ready stack: ${anyTempPath(text.split('\n').slice(-15).join('\n'))}`))
      }
    })
  })
}

function tsbCli(args: string[]): string {
  return execFileSync(values.tsb, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function processTable(): ProcessRow[] {
  return execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,rss=,%cpu='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .map(([pid, ppid, pgid, rssKb, cpu]) => ({ pid: pid!, ppid: ppid!, pgid: pgid!, rssKb: rssKb!, cpu: cpu! }))
}

function subtree(rows: ProcessRow[], roots: number[], excluded: Set<number>): ProcessRow[] {
  const children = new Map<number, ProcessRow[]>()
  for (const row of rows) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row])
  const found = new Map<number, ProcessRow>()
  const queue = rows.filter((row) => roots.includes(row.pid) && !excluded.has(row.pid))
  while (queue.length > 0) {
    const row = queue.shift()!
    if (found.has(row.pid) || excluded.has(row.pid)) continue
    found.set(row.pid, row)
    queue.push(...(children.get(row.pid) ?? []))
  }
  return [...found.values()]
}

const total = (rows: ProcessRow[]) => ({
  processes: rows.length,
  rssMb: Math.round(rows.reduce((sum, row) => sum + row.rssKb, 0) / 102.4) / 10,
  cpu: Math.round(rows.reduce((sum, row) => sum + row.cpu, 0) * 10) / 10,
})

function routerPid(): number | null {
  try {
    const pid = Number.parseInt(fs.readFileSync(path.join(tsbHome(), 'router.pid'), 'utf8'), 10)
    return isAlive(pid) ? pid : null
  } catch {
    return null
  }
}

function brokerPid(): number | null {
  try {
    const pid = Number(execFileSync('lsof', ['-nP', `-iTCP:${BROKER_PORT}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' }).trim().split('\n')[0])
    return pid > 0 ? pid : null
  } catch {
    return null
  }
}

const agent = new http.Agent({ keepAlive: true })

function timedGet(port: number, requestPath: string, headers: Record<string, string>): Promise<number | null> {
  return new Promise((resolve) => {
    const begin = process.hrtime.bigint()
    const req = http.get({ host: '127.0.0.1', port, path: requestPath, headers, agent, timeout: 10_000 }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode === 200 ? Number(process.hrtime.bigint() - begin) / 1e6 : null))
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', () => resolve(null))
  })
}

async function measureLatency(slug: string, remotePort: number): Promise<Sample['latency'][number]> {
  const result = { slug, routerMs: [] as number[], directMs: [] as number[], errors: 0 }
  for (let i = 0; i < LATENCY_PAIRS_PER_SAMPLE; i++) {
    const viaRouter = await timedGet(routerPort, '/telehealth-remote/mf-manifest.json', {
      host: `localhost:${routerPort}`,
      origin: `http://${slug}.localhost:${routerPort}`,
    })
    const direct = await timedGet(remotePort, '/mf-manifest.json', { host: `localhost:${remotePort}` })
    if (viaRouter === null || direct === null) result.errors++
    else {
      result.routerMs.push(Math.round(viaRouter * 100) / 100)
      result.directMs.push(Math.round(direct * 100) / 100)
    }
  }
  return result
}

const sharedPids = () => new Set([routerPid(), brokerPid()].filter((pid): pid is number => pid !== null))

function stackProcesses(slug: string, rows: ProcessRow[], stacks: ReturnType<typeof readLiveStacks>, shared: Set<number>): ProcessRow[] {
  const live = stacks.find((stack) => stack.slug === slug)
  const groups = readChildGroups(slug)
  const groupIds = new Set([...(groups?.children ?? []), ...(groups?.descendants ?? [])].map((child) => child.pgid))
  const roots = [...(live ? [live.supervisorPid] : []), ...rows.filter((row) => groupIds.has(row.pgid)).map((row) => row.pid)]
  return subtree(rows, roots, shared)
}

async function takeSample(): Promise<void> {
  const rows = processTable()
  const router = routerPid()
  const broker = brokerPid()
  const shared = new Set([router, broker].filter((pid): pid is number => pid !== null))
  const stacks = readLiveStacks()
  const supervisors = new Set<number>()
  const stackTotals: Sample['stacks'] = []
  for (const fixture of fixtures) {
    const slug = slugOf(fixture)
    if (!slug) continue
    const live = stacks.find((stack) => stack.slug === slug)
    if (live) supervisors.add(live.supervisorPid)
    stackTotals.push({ slug, label: fixture.label, ...total(stackProcesses(slug, rows, stacks, shared)) })
  }
  const stackPids = new Set(subtree(rows, [...supervisors, ...[...started.values()].map((entry) => entry.supervisorPid)], new Set()).map((row) => row.pid))
  const chromeRows = subtree(rows, [process.pid], new Set([...shared, ...stackPids])).filter((row) => row.pid !== process.pid)
  const byPid = (pid: number | null) => {
    const row = rows.find((candidate) => candidate.pid === pid)
    return { pid, rssMb: row ? Math.round(row.rssKb / 102.4) / 10 : 0, cpu: row?.cpu ?? 0 }
  }
  const latency = []
  for (const stack of stacks.filter((candidate) => fixtures.some((fixture) => slugOf(fixture) === candidate.slug))) {
    latency.push(await measureLatency(stack.slug, stack.remotePort))
  }
  samples.push({
    at: new Date().toISOString(),
    elapsedS: elapsedS(),
    phase,
    stacks: stackTotals,
    router: byPid(router),
    broker: byPid(broker),
    chrome: total(chromeRows),
    latency,
  })
}

function startSampler(): () => Promise<void> {
  let stopped = false
  const loop = (async () => {
    while (!stopped) {
      await takeSample().catch((error: Error) => log(`sample failed: ${error.message}`))
      const until = Date.now() + sampleMs
      while (!stopped && Date.now() < until) await sleep(250)
    }
  })()
  return async () => {
    stopped = true
    await loop
  }
}

function listeningAddresses(args: string[]): string[] {
  try {
    return execFileSync('lsof', ['-nP', '-sTCP:LISTEN', ...args, '-Fn'], { encoding: 'utf8' })
      .split('\n')
      .filter((line) => line.startsWith('n'))
      .map((line) => line.slice(1))
  } catch {
    return []
  }
}

type LoopbackReport = { slug: string; storybook: string[]; remote: string[]; stackTree: string[] }

function loopbackReport(slug: string): LoopbackReport {
  const stack = liveStack(slug)
  const rows = processTable()
  const pids = stackProcesses(slug, rows, readLiveStacks(), sharedPids()).map((row) => row.pid)
  return {
    slug,
    storybook: listeningAddresses([`-iTCP:${stack.storybookPort}`]),
    remote: listeningAddresses([`-iTCP:${stack.remotePort}`]),
    stackTree: pids.length > 0 ? [...new Set(listeningAddresses(['-a', '-iTCP', '-p', pids.join(',')]))] : [],
  }
}

const loopbackOnly = (addresses: string[], port?: number) =>
  addresses.length > 0 && addresses.every((address) => (port === undefined ? address.startsWith('127.0.0.1:') : address === `127.0.0.1:${port}`))

function checkLoopback(step: string, fixture: Fixture): LoopbackReport & { beyondLoopback: string[] } {
  const report = loopbackReport(slugOf(fixture)!)
  const stack = liveStack(report.slug)
  check(step, `${fixture.label}: storybook (${stack.storybookPort}) and remote (${stack.remotePort}) dev servers listen on 127.0.0.1 only`, loopbackOnly(report.storybook, stack.storybookPort) && loopbackOnly(report.remote, stack.remotePort), report)
  return { ...report, beyondLoopback: report.stackTree.filter((address) => !address.startsWith('127.0.0.1:')) }
}

function processCwd(pid: number): string | null {
  try {
    const line = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).split('\n').find((entry) => entry.startsWith('n'))
    return line ? line.slice(1) : null
  } catch {
    return null
  }
}

async function callState(frame: Frame): Promise<CallState | string> {
  return frame
    .evaluate(() => {
      const tiles = [...document.querySelectorAll('[data-testid="participant-tile"][role="group"]')]
      const names = [...new Set(tiles.map((tile) => tile.getAttribute('aria-label') ?? ''))]
      const labels = [...document.querySelectorAll('button')].map((button) => `${button.getAttribute('aria-label') ?? ''} ${button.textContent ?? ''}`)
      const videos = [...document.querySelectorAll('video')].map((video) => ({
        width: video.videoWidth,
        height: video.videoHeight,
        playing: !video.paused,
        tracks: video.srcObject instanceof MediaStream ? video.srcObject.getVideoTracks().map((track) => track.readyState) : [],
      }))
      const text = document.body.innerText
      return {
        inCall: Boolean(document.querySelector('[data-testid="telehealth-app"]')) && labels.some((label) => /controls\.leave|\bleave\b/i.test(label)),
        reconnecting: /connection_lost|trying to reconnect/i.test(text),
        participants: names.length,
        names,
        tiles: tiles.length,
        localVideoLive: videos.some((video) => video.width > 0 && video.playing && video.tracks.includes('live')),
        videos,
        marker: document.querySelector('#tsb-e2e-marker')?.textContent ?? null,
        knocking: /knock|waiting for the host|let you in/i.test(text),
      }
    })
    .catch((error: Error) => `evaluate failed: ${error.message}`)
}

const isConnected = (state: CallState | string): state is CallState => typeof state !== 'string' && state.inCall && !state.reconnecting

async function waitForConnected(frame: Frame, timeoutMs: number, participants?: number): Promise<CallState | string> {
  const deadline = Date.now() + timeoutMs
  let state: CallState | string = 'not checked'
  while (Date.now() < deadline) {
    state = await callState(frame)
    if (isConnected(state) && state.localVideoLive && (participants === undefined || state.participants === participants)) return state
    await sleep(1000)
  }
  return state
}

function trackTab(fixture: Fixture, session: StackSession): Omit<Tab, 'frame'> {
  const tab = { fixture, session, mainNavigations: [] as string[], manifests: [] as Tab['manifests'] }
  session.page.on('framenavigated', (frame) => {
    if (frame === session.page.mainFrame()) tab.mainNavigations.push(`${new Date().toISOString()} ${frame.url()}`)
  })
  session.page.on('response', async (response) => {
    if (!isRemoteRequest(response.url()) || !response.url().includes('/mf-manifest.json')) return
    const body = (await response.json().catch(() => null)) as { metaData?: { buildInfo?: { buildVersion?: string; buildName?: string } } } | null
    tab.manifests.push({ status: response.status(), buildVersion: body?.metaData?.buildInfo?.buildVersion ?? null, buildName: body?.metaData?.buildInfo?.buildName ?? null })
  })
  return tab
}

type WindowWithToken = Window & { __tsbToken?: string }

async function markDocuments(tab: Tab): Promise<string> {
  const token = `${Date.now()}-${Math.random()}`
  const mark = (value: string) => ((window as WindowWithToken).__tsbToken = value)
  await tab.session.page.evaluate(mark, token)
  await tab.frame.evaluate(mark, token)
  return token
}

async function documentsKept(tab: Tab, token: string): Promise<boolean> {
  const read = () => (window as WindowWithToken).__tsbToken ?? null
  const [page, frame] = await Promise.all([tab.session.page.evaluate(read).catch(() => null), tab.frame.evaluate(read).catch(() => null)])
  return page === token && frame === token
}

const unexpectedConsoleErrors = (session: StackSession, from = 0) =>
  session.consoleErrors.slice(from).filter((error) => !KNOWN_ADMIN_CONSOLE_ERRORS.some((known) => known.test(error)))

async function openAndJoin(browser: Browser, fixture: Fixture): Promise<Tab> {
  const session = await openStack(browser, slugOf(fixture)!)
  const tab = trackTab(fixture, session)
  const frame = await waitForApp(session)
  await joinCall(frame)
  return { ...tab, frame }
}

async function rejoin(tab: Tab): Promise<CallState | string> {
  tab.frame = await waitForApp(tab.session)
  await joinCall(tab.frame)
  return waitForConnected(tab.frame, 90_000, 1)
}

async function snapshotStates(step: string, tabs: Tab[], guests: Tab[] = []): Promise<Record<string, CallState | string>> {
  const states: Record<string, CallState | string> = {}
  for (const tab of [...tabs, ...guests]) states[`${tab.fixture.label}${guests.includes(tab) ? ' guest' : ''}`] = await callState(tab.frame)
  timeline.push({ at: new Date().toISOString(), step, states })
  return states
}

function ownRoomOnly(tab: Tab, roomName: string): string[] {
  const others = fixtures.filter((fixture) => fixture !== tab.fixture).map((fixture) => meetings.get(`room:${slugOf(fixture)}`)).filter(Boolean) as string[]
  return [...tab.session.requests.map((record) => record.url), ...tab.session.sockets.map((socket) => socket.url)].filter(
    (url) => others.some((other) => url.includes(other)) && !url.includes(roomName),
  )
}

async function step2Start(): Promise<void> {
  phase = 'step2-start'
  const results = await Promise.allSettled(fixtures.map((fixture) => startTsb(fixture, 1)))
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') started.set(index, result.value)
  })
  const failures = results.flatMap((result, index) => (result.status === 'rejected' ? [`${fixtures[index]!.label}: ${(result.reason as Error).message}`] : []))
  const ready = [...started.values()]
  check('2', 'all five tsb start commands became ready', failures.length === 0, failures)
  check('2', `each start finished within ${THRESHOLDS.startSeconds}s`, ready.length === 5 && ready.every((entry) => entry.readyMs <= THRESHOLDS.startSeconds * 1000), ready.map((entry) => ({ slug: entry.slug, readySeconds: entry.readyMs / 1000 })))
  if (failures.length > 0) throw new Error('not all stacks started')
  const ls = tsbCli(['ls'])
  const lsJson = JSON.parse(tsbCli(['ls', '--json'])) as { slug: string; url: string; worktreePath: string; supervisorPid: number }[]
  const slugs = ready.map((entry) => entry.slug)
  const urls = ready.map((entry) => entry.url)
  check('2', 'five distinct slugs and URLs, all listed by tsb ls', new Set(slugs).size === 5 && new Set(urls).size === 5 && slugs.every((slug) => ls.includes(slug)) && urls.every((url) => ls.includes(url)), ls)
  const listedMatches = fixtures.map((fixture) => {
    const entry = started.get(fixture.index)!
    const listed = lsJson.find((candidate) => candidate.slug === entry.slug)
    return { label: fixture.label, slug: entry.slug, url: listed?.url ?? null, supervisorPid: listed?.supervisorPid ?? null, sameWorktree: listed ? fs.realpathSync(listed.worktreePath) === fs.realpathSync(fixture.worktree) : false, ok: listed?.url === entry.url && listed.supervisorPid === entry.supervisorPid && fs.realpathSync(listed.worktreePath) === fs.realpathSync(fixture.worktree) }
  })
  check('2', 'tsb ls --json lists each stack with its URL, worktree and the supervisor pid that start --detach reported', lsJson.length >= 5 && listedMatches.every((entry) => entry.ok), listedMatches)
  const urlByDir = fixtures.map((fixture) => ({ label: fixture.label, url: tsbCli(['url', '--dir', fixture.worktree]).trim(), expected: started.get(fixture.index)!.url }))
  check('2', 'tsb url --dir prints each worktree\'s own URL', urlByDir.every((entry) => entry.url === entry.expected), urlByDir)
  const loopback = fixtures.map((fixture) => checkLoopback('2', fixture))
  const rooms = slugs.map((slug) => readRoom(slug))
  for (const room of rooms) if (room) {
    meetings.set(room.slug, room.meetingId)
    meetings.set(`room:${room.slug}`, new URL(room.roomUrl).pathname.slice(1))
  }
  const hosts = rooms.flatMap((room) => (room ? [new URL(room.roomUrl).hostname, new URL(room.hostRoomUrl).hostname] : []))
  check('2', 'five distinct jane-dev.whereby.com rooms', rooms.every(Boolean) && new Set(rooms.map((room) => room?.meetingId)).size === 5 && hosts.every((host) => host === 'jane-dev.whereby.com'), rooms.map((room) => room && { slug: room.slug, meetingId: room.meetingId, room: new URL(room.roomUrl).pathname }))
  save('step2-start.json', { ls, lsJson, urlByDir, loopback, stacks: ready.map((entry, index) => ({ label: fixtures[index]!.label, marker: fixtures[index]!.marker, slug: entry.slug, url: entry.url, readySeconds: entry.readyMs / 1000, meetingId: meetings.get(entry.slug), room: meetings.get(`room:${entry.slug}`) })) })
}

async function step3Join(browser: Browser): Promise<Tab[]> {
  phase = 'step3-join'
  const tabs = await Promise.all(fixtures.map((fixture) => openAndJoin(browser, fixture)))
  const states = await Promise.all(tabs.map((tab) => waitForConnected(tab.frame, 90_000, 1)))
  await attributeRemoteRequests(tabs.map((tab) => tab.session))
  for (const [index, tab] of tabs.entries()) {
    const slug = slugOf(tab.fixture)!
    const state = states[index]!
    await tab.session.page.screenshot({ path: path.join(out, `stack${index + 1}-call.png`) })
    const label = tab.fixture.label
    check('3', `${label}: marker ${tab.fixture.marker} matches its worktree`, typeof state !== 'string' && state.marker === tab.fixture.marker, typeof state === 'string' ? state : state.marker)
    check('3', `${label}: call connected`, isConnected(state), state)
    check('3', `${label}: local video track live`, typeof state !== 'string' && state.localVideoLive, typeof state === 'string' ? state : state.videos)
    check('3', `${label}: no console errors beyond the known admin mock-store error`, unexpectedConsoleErrors(tab.session).length === 0, tab.session.consoleErrors)
    const remote = tab.session.requests.filter((record) => isRemoteRequest(record.url))
    const misrouted = remote.filter((record) => record.status !== 200 || !(record.answeredBy === slug || (record.answeredBy?.startsWith('ambiguous(') && record.answeredBy.includes(slug))))
    check('3', `${label}: all ${remote.length} remote responses are 200 and served by its own dev server`, remote.length > 0 && misrouted.length === 0, misrouted)
    check('3', `${label}: mf-manifest buildVersion is ${tab.fixture.buildVersion}`, tab.manifests.length > 0 && tab.manifests.every((manifest) => manifest.status === 200 && manifest.buildVersion === tab.fixture.buildVersion), tab.manifests)
    check('3', `${label}: no request touches another stack's room`, ownRoomOnly(tab, meetings.get(`room:${slug}`)!).length === 0, ownRoomOnly(tab, meetings.get(`room:${slug}`)!))
  }
  save('step3-join.json', tabs.map((tab, index) => ({ label: tab.fixture.label, marker: tab.fixture.marker, state: states[index], manifests: tab.manifests, ...sessionReport(tab.session) })))
  return tabs
}

async function step4Isolation(tabs: Tab[]): Promise<void> {
  phase = 'step4-hold'
  const baseline = await Promise.all(tabs.map(async (tab) => ({ token: await markDocuments(tab), errors: tab.session.consoleErrors.length })))
  const holdEnds = Date.now() + holdMs
  const problems: unknown[] = []
  let rounds = 0
  while (Date.now() < holdEnds) {
    const states = await snapshotStates('4-hold', tabs)
    rounds++
    for (const tab of tabs) {
      const state = states[tab.fixture.label]!
      if (!isConnected(state) || state.participants !== 1) problems.push({ at: new Date().toISOString(), tab: tab.fixture.label, state })
    }
    await sleep(Math.min(sampleMs, Math.max(holdEnds - Date.now(), 0)))
  }
  const kept = await Promise.all(tabs.map((tab, index) => documentsKept(tab, baseline[index]!.token)))
  const reloads = tabs.filter((_, index) => !kept[index])
  check('4', `all five calls connected with exactly 1 participant for ${holdMs / 60_000} min (${rounds} checks)`, problems.length === 0 && rounds > 0, problems)
  check('4', 'no tab reloaded during the hold', reloads.length === 0, reloads.map((tab) => tab.fixture.label))
  check('4', 'no new console errors during the hold', tabs.every((tab, index) => unexpectedConsoleErrors(tab.session, baseline[index]!.errors).length === 0), tabs.map((tab, index) => tab.session.consoleErrors.slice(baseline[index]!.errors)))

  phase = 'step4-hmr'
  const edited = tabs[2]!
  const others = tabs.filter((tab) => tab !== edited)
  const before = await Promise.all(tabs.map(async (tab) => ({ requests: tab.session.requests.length, token: await markDocuments(tab) })))
  const expect = `${edited.fixture.marker}-HMR`
  const startedAt = Date.now()
  const revert = applyEdit({ file: path.join(edited.fixture.worktree, STORY_FILE), from: edited.fixture.marker, to: expect, expect })
  let appeared = false
  let elapsedMs = 0
  let keptAfterEdit: boolean[] = tabs.map(() => false)
  try {
    appeared = await waitForText(edited.frame, expect, THRESHOLDS.hmrSeconds * 1000)
    elapsedMs = Date.now() - startedAt
    await sleep(5000)
    await edited.session.page.screenshot({ path: path.join(out, 'stack3-hmr.png') })
    keptAfterEdit = await Promise.all(tabs.map((tab, index) => documentsKept(tab, before[index]!.token)))
  } finally {
    revert()
  }
  const hotUpdates = (tab: Tab) => tab.session.requests.slice(before[tabs.indexOf(tab)]!.requests).filter((record) => record.url.includes('hot-update')).map((record) => `${record.status} ${record.url}`)
  const reloaded = (tab: Tab) => !keptAfterEdit[tabs.indexOf(tab)]
  const afterEdit = await snapshotStates('4-after-hmr', tabs)
  check('4', `stack 3 hot-reloaded the story edit within ${THRESHOLDS.hmrSeconds}s without a page reload`, appeared && !reloaded(edited), { appeared, seconds: elapsedMs / 1000, iframeReloaded: reloaded(edited), hotUpdates: hotUpdates(edited) })
  check('4', 'the other four tabs got no hot update and did not reload', others.every((tab) => hotUpdates(tab).length === 0 && !reloaded(tab)), others.map((tab) => ({ tab: tab.fixture.label, hotUpdates: hotUpdates(tab), reloaded: reloaded(tab) })))
  check('4', 'the other four calls stayed connected with 1 participant', others.every((tab) => { const state = afterEdit[tab.fixture.label]!; return isConnected(state) && state.participants === 1 }), others.map((tab) => afterEdit[tab.fixture.label]))
  const restored = await waitForText(edited.frame, edited.fixture.marker, THRESHOLDS.hmrSeconds * 1000)
  await sleep(3000)
  let stack3 = await callState(edited.frame)
  const stack3StayedInCall = isConnected(stack3)
  if (!stack3StayedInCall) stack3 = await rejoin(edited)
  check('4', 'stack 3 is back in its call after the edit was reverted', restored && isConnected(stack3) && stack3.participants === 1, { restored, stayedInCallThroughHmr: stack3StayedInCall, state: stack3 })
  save('step4-hmr.json', { edit: { file: STORY_FILE, from: edited.fixture.marker, to: expect }, appeared, seconds: elapsedMs / 1000, stack3StayedInCall, results: tabs.map((tab) => ({ label: tab.fixture.label, edited: tab === edited, hotUpdates: hotUpdates(tab), reloaded: reloaded(tab), stateAfterEdit: afterEdit[tab.fixture.label], hmrLogs: tab.session.hmrLogs.slice(-10) })) })
}

const ADMIT_ACTION_NAME = /^(Admit|\[missing "en\.views\.telehealth\.call\.admit\.action" translation\])$/

async function admitGuest(host: Tab): Promise<{ admitted: boolean; label: string | null }> {
  const deadline = Date.now() + 60_000
  let openedPeople = false
  while (Date.now() < deadline) {
    const admit = host.frame.getByRole('button', { name: ADMIT_ACTION_NAME })
    if (await admit.isVisible().catch(() => false)) {
      const label = `${(await admit.getAttribute('aria-label').catch(() => null)) ?? ''} ${(await admit.innerText().catch(() => '')).trim()}`.trim()
      await admit.click()
      return { admitted: true, label }
    }
    if (!openedPeople && Date.now() > deadline - 45_000) {
      const people = host.frame.getByRole('button', { name: /people|participants/i }).first()
      if (await people.isVisible().catch(() => false)) {
        await people.click()
        openedPeople = true
      }
    }
    await sleep(1000)
  }
  return { admitted: false, label: null }
}

type RoomJson = { slug: string; worktreePath: string; roomUrl: string; hostRoomUrl: string; endDate: string }

async function step5Guests(browser: Browser, tabs: Tab[]): Promise<Tab[]> {
  phase = 'step5-guests'
  const guests: Tab[] = []
  const admissions: unknown[] = []
  for (const host of [tabs[0]!, tabs[4]!]) {
    const slug = slugOf(host.fixture)!
    const guestName = `Guest ${host.fixture.index + 1}`
    const room = readRoom(slug)!
    const fromCli = JSON.parse(tsbCli(['room', '--dir', host.fixture.worktree, '--json'])) as RoomJson
    check('5', `${host.fixture.label}: tsb room --dir --json prints the recorded guest roomUrl and host room for this worktree`, fromCli.slug === slug && fromCli.roomUrl === room.roomUrl && fromCli.hostRoomUrl === room.hostRoomUrl && fs.realpathSync(fromCli.worktreePath) === fs.realpathSync(host.fixture.worktree), { slug: fromCli.slug, roomPath: new URL(fromCli.roomUrl).pathname })
    const session = await openStack(browser, slug)
    const tracked = trackTab(host.fixture, session)
    const query = new URLSearchParams({ id: APP_STORY, viewMode: 'story', roomUrl: fromCli.roomUrl, displayName: guestName })
    await session.page.goto(`${stackUrl(slug)}/iframe.html?${query}`, { waitUntil: 'domcontentloaded' })
    const frame = await storyFrame(session.page)
    const enter = frame.getByRole('button', { name: GUEST_CTA }).first()
    await enter.waitFor({ timeout: 60_000 }).catch(async (error: Error) => {
      await session.page.screenshot({ path: path.join(out, `stack${host.fixture.index + 1}-guest-no-cta.png`) })
      throw new Error(`${error.message}; guest buttons: ${JSON.stringify(await frame.locator('button').allInnerTexts())}`)
    })
    await enter.click()
    await sleep(8000)
    const guest: Tab = { ...tracked, frame }
    guests.push(guest)
    const guestBeforeAdmit = await callState(frame)
    const hostBeforeAdmit = await callState(host.frame)
    await session.page.screenshot({ path: path.join(out, `stack${host.fixture.index + 1}-guest-knocking.png`) })
    const knocked = !isConnected(guestBeforeAdmit) && isConnected(hostBeforeAdmit) && hostBeforeAdmit.participants === 1
    check('5', `${host.fixture.label}: the guest knocks and waits; the host still has 1 participant`, knocked, { guestBeforeAdmit, hostBeforeAdmit })
    const admission = await admitGuest(host)
    check('5', `${host.fixture.label}: the host tab admitted the guest`, admission.admitted, admission)
    const [hostState, joinedState] = await Promise.all([waitForConnected(host.frame, 60_000, 2), waitForConnected(frame, 60_000, 2)])
    await session.page.screenshot({ path: path.join(out, `stack${host.fixture.index + 1}-guest.png`) })
    await host.session.page.screenshot({ path: path.join(out, `stack${host.fixture.index + 1}-host-with-guest.png`) })
    check('5', `${host.fixture.label}: host and guest both see 2 participants`, isConnected(hostState) && hostState.participants === 2 && isConnected(joinedState) && joinedState.participants === 2, { host: hostState, guest: joinedState })
    admissions.push({ label: host.fixture.label, guestName, knocked, admission, guestBeforeAdmit, hostBeforeAdmit, host: hostState, guest: joinedState })
  }
  const states = await snapshotStates('5-guests', tabs, guests)
  const expected = (tab: Tab) => (tab === tabs[0] || tab === tabs[4] ? 2 : 1)
  check('5', 'stacks 1 and 5 show 2 participants, stacks 2-4 still 1', tabs.every((tab) => { const state = states[tab.fixture.label]!; return isConnected(state) && state.participants === expected(tab) }), states)
  save('step5-guests.json', { admissions, states, guests: guests.map((guest) => ({ label: `${guest.fixture.label} guest`, ...sessionReport(guest.session) })) })
  return guests
}

async function step6Churn(tabs: Tab[], guests: Tab[]): Promise<void> {
  phase = 'step6-kill'
  const target = tabs[1]!
  const slug = slugOf(target.fixture)!
  const before = { url: started.get(1)!.url, meetingId: meetings.get(slug) }
  const supervisor = liveStack(slug).supervisorPid
  if (supervisor !== started.get(1)!.supervisorPid) throw new Error(`stack 2 supervisor ${supervisor} is not the process this run started`)
  const command = execFileSync('ps', ['-o', 'command=', '-p', String(supervisor)], { encoding: 'utf8' }).trim()
  const cwd = processCwd(supervisor)
  const verified = command.includes('supervise.mts') && (command.includes(target.fixture.worktree) || command.includes(fs.realpathSync(target.fixture.worktree))) && cwd !== null && fs.realpathSync(cwd) === fs.realpathSync(tsbHome())
  check('6', 'stack 2 supervisor pid, command and cwd verified before kill -9', verified, { supervisor, cwd: cwd === fs.realpathSync(tsbHome()) ? '~/.tsb' : cwd, supervise: command.includes('supervise.mts') })
  if (!verified) throw new Error('refusing to kill an unverified process')
  process.kill(supervisor, 'SIGKILL')
  await sleep(2000)
  const others = tabs.filter((tab) => tab !== target)
  const expected = (tab: Tab) => (tab === tabs[0] || tab === tabs[4] ? 2 : 1)
  const response = await target.session.page.goto(stackUrl(slug), { waitUntil: 'domcontentloaded' })
  const body = await target.session.page.locator('body').innerText()
  await target.session.page.screenshot({ path: path.join(out, 'stack2-after-kill9.png') })
  check('6', 'stack 2 shows the tsb error page after kill -9 of its supervisor', response?.status() === 502 && body.includes(`No stack for ${slug}`), { status: response?.status(), text: body.slice(0, 500) })
  await sleep(20_000)
  const afterKill = await snapshotStates('6-after-kill', others, guests)
  check('6', 'the other four calls stayed connected after the kill', others.every((tab) => { const state = afterKill[tab.fixture.label]!; return isConnected(state) && state.participants === expected(tab) }), afterKill)

  phase = 'step6-restart'
  const supervisorLog = logFileOf(slug)
  const supervisorLogStart = logPosition(supervisorLog)
  const restarted = await startTsb(target.fixture, 2)
  started.set(1, restarted)
  const restartLog = fs.readFileSync(restarted.log, 'utf8') + readLogSince(supervisorLog, supervisorLogStart)
  const room = readRoom(slug)
  check('6', 'tsb start for stack 2 came back on the same URL and room', restarted.slug === slug && restarted.url === before.url && room?.meetingId === before.meetingId, { readySeconds: restarted.readyMs / 1000, url: restarted.url, meetingId: room?.meetingId, reaped: restartLog.split('\n').filter((line) => /orphaned|stale lock/.test(line)) })
  const loopbackAfterRestart = checkLoopback('6', target.fixture)
  const rejoined = await rejoin(target)
  await target.session.page.screenshot({ path: path.join(out, 'stack2-rejoined.png') })
  check('6', 'stack 2 rejoined its call with its own marker', isConnected(rejoined) && rejoined.participants === 1 && rejoined.marker === target.fixture.marker, rejoined)
  const afterRestart = await snapshotStates('6-after-restart', tabs, guests)
  check('6', 'all five calls connected after the restart (1 and 5 still with their guest)', tabs.every((tab) => { const state = afterRestart[tab.fixture.label]!; return isConnected(state) && state.participants === expected(tab) }), afterRestart)
  save('step6-churn.json', { killedSupervisor: supervisor, restartReadySeconds: restarted.readyMs / 1000, restartLogTsbLines: restartLog.split('\n').filter((line) => line.startsWith('tsb:')), loopbackAfterRestart, afterKill, afterRestart, stack2: sessionReport(target.session) })
}

const percentile = (list: number[], p: number) => {
  if (list.length === 0) return NaN
  const sorted = [...list].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!
}
const round = (value: number) => Math.round(value * 10) / 10

function step7Metrics() {
  const routerMs = samples.flatMap((sample) => sample.latency.flatMap((entry) => entry.routerMs))
  const directMs = samples.flatMap((sample) => sample.latency.flatMap((entry) => entry.directMs))
  const pairedAdded = samples.flatMap((sample) => sample.latency.flatMap((entry) => entry.routerMs.map((value, i) => value - entry.directMs[i]!)))
  const routerRss = samples.map((sample) => sample.router.rssMb)
  const perStack = fixtures.map((fixture) => {
    const rows = samples.flatMap((sample) => sample.stacks.filter((stack) => stack.label === fixture.label))
    return { label: fixture.label, slug: slugOf(fixture), maxRssMb: Math.max(...rows.map((row) => row.rssMb)), avgRssMb: round(rows.reduce((sum, row) => sum + row.rssMb, 0) / rows.length), avgCpu: round(rows.reduce((sum, row) => sum + row.cpu, 0) / rows.length), maxProcesses: Math.max(...rows.map((row) => row.processes)) }
  })
  const steady = samples.filter((sample) => sample.stacks.length === 5)
  const metrics = {
    samples: samples.length,
    sampleIntervalS: sampleMs / 1000,
    perStack,
    allStacksMaxRssMb: Math.max(...steady.map((sample) => sample.stacks.reduce((sum, stack) => sum + stack.rssMb, 0))),
    router: { maxRssMb: Math.max(...routerRss), avgCpu: round(samples.reduce((sum, sample) => sum + sample.router.cpu, 0) / samples.length) },
    broker: { pids: [...new Set(samples.map((sample) => sample.broker.pid))], maxRssMb: Math.max(...samples.map((sample) => sample.broker.rssMb)) },
    chrome: { maxRssMb: Math.max(...samples.map((sample) => sample.chrome.rssMb)), avgCpu: round(samples.reduce((sum, sample) => sum + sample.chrome.cpu, 0) / samples.length) },
    latency: {
      requests: routerMs.length,
      errors: samples.reduce((sum, sample) => sum + sample.latency.reduce((inner, entry) => inner + entry.errors, 0), 0),
      routerP50Ms: round(percentile(routerMs, 50)),
      routerP95Ms: round(percentile(routerMs, 95)),
      directP50Ms: round(percentile(directMs, 50)),
      directP95Ms: round(percentile(directMs, 95)),
      addedP95Ms: round(percentile(routerMs, 95) - percentile(directMs, 95)),
      pairedAddedP95Ms: round(percentile(pairedAdded, 95)),
    },
  }
  const added = Math.max(metrics.latency.addedP95Ms, metrics.latency.pairedAddedP95Ms)
  check('7', `router RSS stayed under ${THRESHOLDS.routerRssMb} MB`, metrics.router.maxRssMb > 0 && metrics.router.maxRssMb < THRESHOLDS.routerRssMb, metrics.router)
  check('7', `router p95 added latency for mf-manifest.json under ${THRESHOLDS.routerAddedP95Ms} ms`, Number.isFinite(added) && added < THRESHOLDS.routerAddedP95Ms && metrics.latency.errors === 0, metrics.latency)
  return metrics
}

function checkRouterLog(routerLogStart: LogPosition) {
  let lines: string[] = []
  let readError: string | null = null
  try {
    lines = readLogSince(routerLogFile(), routerLogStart).split('\n').filter((line) => line.trim() !== '')
  } catch (error) {
    readError = (error as Error).message
  }
  const errorLike = lines.filter(isErrorLike)
  const routers = lines.filter((line) => /^tsb router: listening on /.test(line))
  check('7', 'router.log was read in full across any rotation since the run started', readError === null, readError)
  check('7', 'zero error-like lines (any format, EADDRINUSE included) in router.log written during the run', readError === null && errorLike.length === THRESHOLDS.routerLogErrorLines, errorLike)
  check('7', 'exactly one router started during the run', routers.length === 1, routers)
  return { start: routerLogStart, rotated: logPosition(routerLogFile()).ino !== routerLogStart.ino, lines, errorLike }
}

async function wherebyStatus(apiKey: string, meetingId: string): Promise<number> {
  const response = await fetch(`${WHEREBY_API}/meetings/${meetingId}`, { headers: { Authorization: `Bearer ${apiKey}` } })
  await response.body?.cancel()
  return response.status
}

async function step8Teardown(statusBefore: string): Promise<void> {
  phase = 'step8-teardown'
  const stopOutput: Record<string, string> = {}
  for (const fixture of fixtures) {
    const slug = slugOf(fixture)
    if (!slug) continue
    try {
      stopOutput[slug] = tsbCli(['stop', '--dir', fixture.worktree, '--purge']).trim()
    } catch (error) {
      stopOutput[slug] = `failed: ${(error as { stderr?: string }).stderr ?? (error as Error).message}`
    }
  }
  const supervisors = [...started.values()].map((entry) => entry.supervisorPid)
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline && supervisors.some(isAlive)) await sleep(500)
  check('8', 'tsb stop --purge succeeded for all five', Object.keys(stopOutput).length === 5 && Object.values(stopOutput).every((text) => text.includes('Deleted room')), stopOutput)
  check('8', 'all supervisors exited', !supervisors.some(isAlive), supervisors.filter(isAlive))
  const apiKey = getApiKey()
  const statuses: Record<string, number | string> = {}
  for (const [slug, meetingId] of meetings) {
    if (slug.startsWith('room:')) continue
    statuses[meetingId] = apiKey ? await wherebyStatus(apiKey, meetingId).catch((error: Error) => error.message) : 'no key'
  }
  check('8', 'GET /v1/meetings/{id} returns 404 for every room', Object.keys(statuses).length === 5 && Object.values(statuses).every((status) => status === 404), statuses)
  const stacksDir = path.join(tsbHome(), 'stacks')
  const leftovers = fs.existsSync(stacksDir) ? fs.readdirSync(stacksDir) : []
  check('8', '~/.tsb/stacks is empty', leftovers.length === 0, leftovers)
  const health = await timedGet(routerPort, '/__tsb/health', {})
  check('8', 'the router keeps running', health !== null && routerPid() !== null, { pid: routerPid() })
  let broker = brokerPid()
  const brokerDeadline = Date.now() + 30_000
  while (broker !== null && Date.now() < brokerDeadline) {
    await sleep(1000)
    broker = brokerPid()
  }
  check('8', 'the DTS broker on port 16322 was reaped after the last stack stopped', broker === null, { broker })
  check('8', 'git status of the main admin checkout is unchanged', gitStatus(mainCheckout) === statusBefore)
}

async function main(): Promise<number> {
  const statusBefore = gitStatus(mainCheckout)
  const routerLogStart = logPosition(routerLogFile())
  let browser: Browser | null = null
  let stopSampler: (() => Promise<void>) | null = null
  let metrics: ReturnType<typeof step7Metrics> | null = null
  let routerLog: ReturnType<typeof checkRouterLog> | null = null
  let failure: string | null = null
  try {
    await step2Start()
    stopSampler = startSampler()
    browser = await chromium.launch({ args: FAKE_MEDIA_ARGS })
    const tabs = await step3Join(browser)
    await step4Isolation(tabs)
    const guests = await step5Guests(browser, tabs)
    await step6Churn(tabs, guests)
    phase = 'final'
    await snapshotStates('final', tabs, guests)
  } catch (error) {
    failure = (error as Error).stack ?? String(error)
    log(`aborted: ${failure}`)
  } finally {
    await stopSampler?.()
    const chromeVersion = browser?.version() ?? null
    await browser?.close().catch(() => {})
    if (samples.length > 0) metrics = step7Metrics()
    await step8Teardown(statusBefore).catch((error: Error) => check('8', 'teardown completed', false, error.message))
    routerLog = checkRouterLog(routerLogStart)
    save('results.json', {
      ranAt: new Date(runStartedAt).toISOString(),
      durationS: elapsedS(),
      environment: { node: process.version, chrome: chromeVersion, platform: `${os.type()} ${os.release()}` },
      fixtures: fixtures.map((fixture) => ({ label: fixture.label, marker: fixture.marker, buildVersion: fixture.buildVersion, slug: slugOf(fixture) })),
      thresholds: THRESHOLDS,
      failure,
      checks,
      metrics,
      routerLog,
      timeline,
    })
    save('samples.json', samples)
  }
  const failed = checks.filter((entry) => !entry.pass)
  log(`${checks.length - failed.length}/${checks.length} checks passed${failure ? ', run aborted' : ''}`)
  return failed.length === 0 && !failure ? 0 : 1
}

process.exitCode = await main()
agent.destroy()
