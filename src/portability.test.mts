import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { currentBranch } from './git.mts'
import { upsertLaunchConfig } from './launchConfig.mts'
import { slugFor } from './slug.mts'
import { describeProcess } from './processIdentity.mts'
import { readLiveStacks, tsbHome, writeStack } from './state.mts'

const SRC = import.meta.dirname
const REPO = path.dirname(SRC)
const SELF = path.basename(import.meta.filename)

const MIN_HOMEDIR_NEEDLE = 4
const FORBIDDEN = ['/Users/', '/home/', 'john', ...(os.homedir().length >= MIN_HOMEDIR_NEEDLE ? [os.homedir()] : []), REPO]

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(path.join(dir, entry.name)) : [path.join(dir, entry.name)]))
}

describe('portability', () => {
  it('contains no machine-specific paths or names in sources, tests, README, AGENTS.md, skills or docs', () => {
    const docs = fs.readdirSync(path.join(REPO, 'docs')).filter((name) => name.endsWith('.md')).map((name) => path.join(REPO, 'docs', name))
    assert.ok(docs.some((file) => path.basename(file) === 'plan.md'))
    const agentDocs = [path.join(REPO, 'README.md'), path.join(REPO, 'AGENTS.md'), ...files(path.join(REPO, 'skills'))]
    const scanned = [...files(SRC).filter((file) => path.basename(file) !== SELF), ...agentDocs, ...docs]
    assert.ok(scanned.length > 10)
    const hits = scanned.flatMap((file) => {
      const text = fs.readFileSync(file, 'utf8').toLowerCase()
      return FORBIDDEN.filter((needle) => text.includes(needle.toLowerCase())).map((needle) => `${path.relative(REPO, file)}: ${needle}`)
    })
    assert.deepEqual(hits, [])
  })

  it('derives the state directory from TSB_HOME or os.homedir()', () => {
    const saved = process.env.TSB_HOME
    try {
      delete process.env.TSB_HOME
      assert.equal(tsbHome(), path.join(os.homedir(), '.tsb'))
      process.env.TSB_HOME = '/elsewhere'
      assert.equal(tsbHome(), '/elsewhere')
    } finally {
      if (saved === undefined) delete process.env.TSB_HOME
      else process.env.TSB_HOME = saved
    }
  })

  describe('with a worktree outside the main checkout', () => {
    let root: string
    let main: string
    let outside: string
    let savedHome: string | undefined
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' })

    beforeEach(() => {
      savedHome = process.env.TSB_HOME
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-port-')))
      process.env.TSB_HOME = path.join(root, 'home')
      main = path.join(root, 'main')
      outside = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-outside-'))), 'wt')
      fs.mkdirSync(main)
      git(main, 'init', '-q', '-b', 'main')
      fs.writeFileSync(path.join(main, '.gitignore'), '/.claude/launch.json\n')
      git(main, 'add', '.')
      git(main, 'commit', '-q', '-m', 'init')
      git(main, 'worktree', 'add', '-q', '--detach', outside)
    })

    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(path.dirname(outside), { recursive: true, force: true })
      if (savedHome === undefined) delete process.env.TSB_HOME
      else process.env.TSB_HOME = savedHome
    })

    it('computes a slug from the directory name when detached', () => {
      assert.equal(currentBranch(outside), null)
      assert.match(slugFor(outside, null), /^wt-[0-9a-f]{6}$/)
    })

    it('records state under TSB_HOME', () => {
      const slug = slugFor(outside, null)
      writeStack({ slug, worktreePath: outside, branch: null, supervisorPid: process.pid, supervisorStartedAt: describeProcess(process.pid)!.startedAt, storybookPort: 1, remotePort: 2, startedAt: new Date().toISOString() })
      assert.deepEqual(readLiveStacks().map((stack) => stack.slug), [slug])
      assert.ok(fs.existsSync(path.join(process.env.TSB_HOME as string, 'stacks', `${slug}.json`)))
    })

    it('writes the launch config into the main checkout', () => {
      const name = upsertLaunchConfig(outside)
      assert.equal(name, `tsb-${slugFor(outside, null)}`)
      const written = JSON.parse(fs.readFileSync(path.join(main, '.claude', 'launch.json'), 'utf8'))
      assert.deepEqual(written.configurations[0].runtimeArgs, ['start', '--dir', outside])
    })
  })
})
