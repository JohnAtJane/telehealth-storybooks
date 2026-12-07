#!/usr/bin/env node
// Drives live tsb stacks in Chromium (fake camera and mic only) and writes JSON evidence.
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { chromium, type Page } from 'playwright'
import {
  FAKE_MEDIA_ARGS,
  applyEdit,
  attributeRemoteRequests,
  baseUrls,
  frameSummary,
  joinCall,
  openStack,
  sessionReport,
  storyFrame,
  waitForApp,
  waitForText,
  writeJson,
  type Edit,
  type FrameSummary,
} from './e2eSession.mts'

async function load(slugs: string[], out: string, join: boolean): Promise<void> {
  const browser = await chromium.launch({ args: FAKE_MEDIA_ARGS })
  try {
    const sessions = await Promise.all(slugs.map((slug) => openStack(browser, slug)))
    const results: { precall: FrameSummary; inCall: FrameSummary | null }[] = []
    for (const session of sessions) {
      const frame = await waitForApp(session)
      await session.page.screenshot({ path: path.join(out, `${session.slug}-precall.png`) })
      const precall = await frameSummary(frame)
      let inCall: FrameSummary | null = null
      if (join) {
        await joinCall(frame)
        await session.page.screenshot({ path: path.join(out, `${session.slug}-call.png`) })
        inCall = await frameSummary(frame)
      }
      results.push({ precall, inCall })
    }
    await attributeRemoteRequests(sessions)
    writeJson(path.join(out, 'load.json'), sessions.map((session, index) => ({ ...sessionReport(session), ...results[index] })))
  } finally {
    await browser.close()
  }
}

async function remountShows(page: Page, text: string): Promise<boolean> {
  await page.getByRole('link', { name: /AI Scribe at the usage limit/ }).click()
  await page.waitForTimeout(3000)
  await page.getByRole('link', { name: /App \(room from/ }).click()
  return waitForText(await storyFrame(page), text, 30_000)
}

async function hmr(slugs: string[], editedSlug: string, edit: Edit, out: string, label: string, timeoutMs: number): Promise<void> {
  const browser = await chromium.launch({ args: FAKE_MEDIA_ARGS })
  let revert: (() => void) | null = null
  try {
    const sessions = await Promise.all(slugs.map((slug) => openStack(browser, slug)))
    const frames = await Promise.all(sessions.map(waitForApp))
    const before = sessions.map((session) => ({ requests: session.requests.length, navigations: session.iframeNavigations.length }))
    const editedIndex = slugs.indexOf(editedSlug)
    const startedAt = Date.now()
    revert = applyEdit(edit)
    const appeared = await waitForText(frames[editedIndex]!, edit.expect, timeoutMs)
    const elapsedMs = Date.now() - startedAt
    await sessions[0]!.page.waitForTimeout(5000)
    const afterRemount = appeared ? null : await remountShows(sessions[editedIndex]!.page, edit.expect)
    for (const session of sessions) await session.page.screenshot({ path: path.join(out, `${session.slug}-hmr-${label}.png`) })
    const results = await Promise.all(
      sessions.map(async (session, index) => ({
        slug: session.slug,
        edited: session.slug === editedSlug,
        showsNewText: await frames[index]!.evaluate((wanted) => document.body.innerText.includes(wanted), edit.expect).catch(() => null),
        iframeReloaded: session.iframeNavigations.length > before[index]!.navigations,
        hotUpdateRequests: session.requests
          .slice(before[index]!.requests)
          .filter((record) => record.url.includes('hot-update'))
          .map((record) => `${record.status} ${record.url}`),
      })),
    )
    writeJson(path.join(out, `hmr-${label}.json`), { edit, timeoutMs, appeared, elapsedMs, afterRemount, results, sessions: sessions.map(sessionReport) })
  } finally {
    revert?.()
    await browser.close()
  }
}

async function visit(url: string, out: string, label: string): Promise<void> {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const response = await page.goto(url)
    await page.screenshot({ path: path.join(out, `${label}.png`) })
    writeJson(path.join(out, `${label}.json`), {
      url,
      status: response?.status() ?? null,
      contentType: response?.headers()['content-type'] ?? null,
      title: await page.title(),
      text: (await page.locator('body').innerText()).slice(0, 2000),
    })
  } finally {
    await browser.close()
  }
}

async function record(slugs: string[], out: string, seconds: number): Promise<void> {
  const videoDir = path.join(out, 'video-raw')
  fs.rmSync(videoDir, { recursive: true, force: true })
  const browser = await chromium.launch({ args: FAKE_MEDIA_ARGS })
  const sessions = await Promise.all(slugs.map((slug) => openStack(browser, slug, videoDir)))
  try {
    const frames = await Promise.all(sessions.map(waitForApp))
    await Promise.all(frames.map(joinCall))
    await sessions[0]!.page.waitForTimeout(seconds * 1000)
  } finally {
    const videos = []
    for (const session of sessions) {
      await session.context.close()
      const video = session.page.video()
      if (video) videos.push({ slug: session.slug, path: await video.path() })
    }
    await browser.close()
    writeJson(path.join(out, 'video.json'), videos)
  }
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    slug: { type: 'string', multiple: true, default: [] },
    out: { type: 'string', default: 'docs/e2e' },
    join: { type: 'boolean', default: false },
    'edit-slug': { type: 'string' },
    file: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    expect: { type: 'string' },
    label: { type: 'string', default: 'run' },
    url: { type: 'string' },
    seconds: { type: 'string', default: '10' },
    timeout: { type: 'string', default: '30' },
    base: { type: 'string' },
  },
})

if (values.base) for (const slug of values.slug) baseUrls.set(slug, values.base)

const out = path.resolve(values.out)
fs.mkdirSync(out, { recursive: true })
switch (positionals[0]) {
  case 'load':
    await load(values.slug, out, values.join)
    break
  case 'hmr':
    if (!values['edit-slug'] || !values.file || !values.from || !values.to || !values.expect) {
      throw new Error('hmr needs --edit-slug --file --from --to --expect')
    }
    await hmr(values.slug, values['edit-slug'], { file: values.file, from: values.from, to: values.to, expect: values.expect }, out, values.label, Number(values.timeout) * 1000)
    break
  case 'visit':
    if (!values.url) throw new Error('visit needs --url')
    await visit(values.url, out, values.label)
    break
  case 'record':
    await record(values.slug, out, Number(values.seconds))
    break
  default:
    process.stderr.write('Usage: node scripts/e2e.mts load|hmr|visit|record --slug <slug>... [--out docs/e2e]\n')
    process.exit(2)
}
