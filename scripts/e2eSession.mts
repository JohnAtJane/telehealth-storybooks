// Shared Playwright helpers for driving live tsb stacks (fake camera and mic only).
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Browser, BrowserContext, Frame, Page } from 'playwright'
import { redactEvidence } from '../src/redactEvidence.mts'
import { readLiveStacks, type Stack } from '../src/state.mts'

export const APP_STORY = 'telehealth-remote-modules-telehealth--app-story'
export const MARKER = '#tsb-e2e-marker'
export const READY_TIMEOUT_MS = 180_000
export const FAKE_MEDIA_ARGS = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']

export type RequestRecord = {
  url: string
  method: string
  resourceType: string
  status: number | null
  failure: string | null
  origin: string | null
  referer: string | null
  secFetchMode: string | null
  secFetchSite: string | null
  bodySha: string | null
  answeredBy: string | null
}

export type SocketRecord = { url: string; status: number | null; error: string | null }

export type StackSession = {
  slug: string
  context: BrowserContext
  page: Page
  requests: RequestRecord[]
  sockets: SocketRecord[]
  consoleErrors: string[]
  iframeNavigations: string[]
  hmrStreams: string[]
  hmrLogs: string[]
}

export const routerPort = Number(process.env.TSB_PORT ?? 9000)
export const baseUrls = new Map<string, string>()
export const stackUrl = (slug: string) => baseUrls.get(slug) ?? `http://${slug}.localhost:${routerPort}`
export const appStoryUrl = (slug: string) => `${stackUrl(slug)}/?path=/story/${APP_STORY}`
export const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex').slice(0, 16)
export const isRemoteRequest = (url: string) => new URL(url).host === `localhost:${routerPort}` && new URL(url).pathname.startsWith('/telehealth-remote')

export function liveStack(slug: string): Stack {
  const stack = readLiveStacks().find((candidate) => candidate.slug === slug)
  if (!stack) throw new Error(`No live tsb stack "${slug}"`)
  return stack
}

async function directSha(port: number, pathname: string): Promise<string | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`)
    return response.ok ? sha(Buffer.from(await response.arrayBuffer())) : null
  } catch {
    return null
  }
}

export async function attributeRemoteRequests(sessions: StackSession[]): Promise<void> {
  const stacks = sessions.map((session) => liveStack(session.slug))
  for (const session of sessions) {
    for (const record of session.requests.filter((candidate) => isRemoteRequest(candidate.url) && candidate.bodySha)) {
      const upstreamPath = new URL(record.url).pathname.slice('/telehealth-remote'.length) + new URL(record.url).search
      const matches: string[] = []
      for (const stack of stacks) if ((await directSha(stack.remotePort, upstreamPath)) === record.bodySha) matches.push(stack.slug)
      record.answeredBy = matches.length === 1 ? matches[0]! : matches.length === 0 ? 'none' : `ambiguous(${matches.join('|')})`
    }
  }
}

export async function openStack(browser: Browser, slug: string, videoDir?: string): Promise<StackSession> {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    ...(videoDir ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 800 } } } : {}),
  })
  await context.grantPermissions(['camera', 'microphone'], { origin: stackUrl(slug) })
  const page = await context.newPage()
  const session: StackSession = { slug, context, page, requests: [], sockets: [], consoleErrors: [], iframeNavigations: [], hmrStreams: [], hmrLogs: [] }

  page.on('console', (message) => {
    if (/\[(HMR|webpack-dev-server|Fast Refresh)\]|hot update/i.test(message.text())) {
      session.hmrLogs.push(`${new Date().toISOString()} ${message.type()} ${message.text()}`)
    }
    if (message.type() === 'error') session.consoleErrors.push(`${message.text()} @ ${message.location().url}`)
  })
  page.on('pageerror', (error) => session.consoleErrors.push(`pageerror: ${error.message}`))
  page.on('framenavigated', (frame) => {
    if (frame.url().includes('/iframe.html')) session.iframeNavigations.push(`${new Date().toISOString()} ${frame.url()}`)
  })
  page.on('response', (response) => {
    if (response.url().includes('/__webpack_hmr')) session.hmrStreams.push(`${response.status()} ${response.headers()['content-type']} ${response.url()}`)
  })
  page.on('requestfinished', async (request) => {
    const response = await request.response()
    const headers = await request.allHeaders()
    let bodySha: string | null = null
    if (response && isRemoteRequest(request.url()) && response.status() < 300) {
      bodySha = await response.body().then(sha, () => null)
    }
    session.requests.push({
      url: request.url(),
      method: request.method(),
      resourceType: request.resourceType(),
      status: response?.status() ?? null,
      failure: null,
      origin: headers.origin ?? null,
      referer: headers.referer ?? null,
      secFetchMode: headers['sec-fetch-mode'] ?? null,
      secFetchSite: headers['sec-fetch-site'] ?? null,
      bodySha,
      answeredBy: null,
    })
  })
  page.on('requestfailed', async (request) => {
    const headers = await request.allHeaders().catch(() => ({}) as Record<string, string>)
    session.requests.push({
      url: request.url(),
      method: request.method(),
      resourceType: request.resourceType(),
      status: null,
      failure: request.failure()?.errorText ?? 'failed',
      origin: headers.origin ?? null,
      referer: headers.referer ?? null,
      secFetchMode: headers['sec-fetch-mode'] ?? null,
      secFetchSite: headers['sec-fetch-site'] ?? null,
      bodySha: null,
      answeredBy: null,
    })
  })

  const cdp = await context.newCDPSession(page)
  await cdp.send('Network.enable')
  const socketUrls = new Map<string, SocketRecord>()
  cdp.on('Network.webSocketCreated', ({ requestId, url }) => {
    const record = { url, status: null, error: null }
    socketUrls.set(requestId, record)
    session.sockets.push(record)
  })
  cdp.on('Network.webSocketHandshakeResponseReceived', ({ requestId, response }) => {
    const record = socketUrls.get(requestId)
    if (record) record.status = response.status
  })
  cdp.on('Network.webSocketFrameError', ({ requestId, errorMessage }) => {
    const record = socketUrls.get(requestId)
    if (record) record.error = errorMessage
  })
  return session
}

export async function storyFrame(page: Page): Promise<Frame> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    const frame = page.frames().find((candidate) => candidate.url().includes('/iframe.html'))
    if (frame && (await frame.locator(MARKER).count().catch(() => 0)) > 0) return frame
    await page.waitForTimeout(500)
  }
  throw new Error(`App story iframe with ${MARKER} did not render`)
}

export async function waitForApp(session: StackSession): Promise<Frame> {
  await session.page.goto(appStoryUrl(session.slug), { waitUntil: 'domcontentloaded' })
  const frame = await storyFrame(session.page)
  await frame
    .getByRole('button', { name: /join/i })
    .first()
    .waitFor({ timeout: 60_000 })
    .catch(() => session.consoleErrors.push('e2e: no visible Join button within 60s'))
  await session.page.waitForTimeout(5000)
  return frame
}

export async function frameSummary(frame: Frame) {
  return frame.evaluate(() => ({
    marker: document.querySelector('#tsb-e2e-marker')?.textContent ?? null,
    buttons: [...document.querySelectorAll('button')].map((button) => (button.getAttribute('aria-label') || button.textContent || '').trim()).filter(Boolean),
    videos: [...document.querySelectorAll('video')].map((video) => ({ width: video.videoWidth, height: video.videoHeight, playing: !video.paused })),
    text: document.body.innerText.slice(0, 2000),
  }))
}

export function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, redactEvidence(`${JSON.stringify(value, null, 2)}\n`))
}

export function sessionReport(session: StackSession) {
  return {
    slug: session.slug,
    consoleErrors: session.consoleErrors,
    failedRequests: session.requests.filter((record) => record.failure || (record.status ?? 0) >= 400),
    remoteRequests: session.requests.filter((record) => isRemoteRequest(record.url)),
    sockets: session.sockets,
    hmrStreams: session.hmrStreams,
    hmrLogs: session.hmrLogs,
    wherebyRequests: session.requests.filter((record) => record.url.includes('whereby')).map((record) => `${record.status} ${record.url}`),
    iframeNavigations: session.iframeNavigations,
  }
}

export async function joinCall(frame: Frame): Promise<void> {
  const join = frame.getByRole('button', { name: /join/i }).first()
  if (await join.count()) await join.click()
  await frame.page().waitForTimeout(8000)
}

export type FrameSummary = Awaited<ReturnType<typeof frameSummary>>

export type Edit = { file: string; from: string; to: string; expect: string }

export function applyEdit(edit: Edit): () => void {
  const original = fs.readFileSync(edit.file, 'utf8')
  if (!original.includes(edit.from)) throw new Error(`"${edit.from}" not found in ${edit.file}`)
  fs.writeFileSync(edit.file, original.replaceAll(edit.from, edit.to))
  return () => fs.writeFileSync(edit.file, original)
}

export async function waitForText(frame: Frame, text: string, timeoutMs: number): Promise<boolean> {
  return frame
    .waitForFunction((wanted) => document.body.innerText.includes(wanted), text, { timeout: timeoutMs, polling: 100 })
    .then(() => true, () => false)
}
