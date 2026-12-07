import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { LaunchConfigError, upsertLaunchConfig } from './launchConfig.mts'
import { slugFor } from './slug.mts'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' })

describe('upsertLaunchConfig', () => {
  let root: string
  let main: string
  let linked: string

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-launch-')))
    main = path.join(root, 'main')
    linked = path.join(root, 'linked')
    fs.mkdirSync(main)
    git(main, 'init', '-q', '-b', 'main')
    fs.writeFileSync(path.join(main, '.gitignore'), '/.claude/launch.json\n')
    git(main, 'add', '.')
    git(main, 'commit', '-q', '-m', 'init')
    git(main, 'worktree', 'add', '-q', '-b', 'feat/x', linked)
  })

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  const launchFile = () => path.join(main, '.claude', 'launch.json')
  const slug = () => slugFor(linked, 'feat/x')
  const entry = () => ({
    name: `tsb-${slug()}`,
    runtimeExecutable: 'tsb',
    runtimeArgs: ['start', '--dir', linked],
    url: `http://${slug()}.localhost:9000`,
    port: 9000,
  })

  it('creates the file and directory when missing', () => {
    assert.equal(upsertLaunchConfig(linked), entry().name)
    const text = fs.readFileSync(launchFile(), 'utf8')
    assert.deepEqual(JSON.parse(text), { version: '0.0.1', configurations: [entry()] })
    assert.ok(text.endsWith('}\n'))
  })

  it('adds once and updates in place on rerun', () => {
    upsertLaunchConfig(linked)
    const first = fs.readFileSync(launchFile(), 'utf8')
    upsertLaunchConfig(linked)
    assert.equal(fs.readFileSync(launchFile(), 'utf8'), first)
  })

  it('replaces a stale entry in place and preserves everything else', () => {
    const other = { name: 'dev', runtimeExecutable: 'pnpm', runtimeArgs: ['start'], port: 3000 }
    const original = { version: '0.0.1', extra: { keep: [1, 2] }, configurations: [other, { ...entry(), port: 1, url: 'old' }, { name: 'z' }] }
    fs.mkdirSync(path.dirname(launchFile()))
    fs.writeFileSync(launchFile(), JSON.stringify(original, null, 2) + '\n')
    upsertLaunchConfig(linked)
    assert.deepEqual(JSON.parse(fs.readFileSync(launchFile(), 'utf8')), { ...original, configurations: [other, entry(), { name: 'z' }] })
  })

  it('refuses to overwrite invalid JSON', () => {
    fs.mkdirSync(path.dirname(launchFile()))
    fs.writeFileSync(launchFile(), '{ not json')
    assert.throws(() => upsertLaunchConfig(linked), LaunchConfigError)
    assert.equal(fs.readFileSync(launchFile(), 'utf8'), '{ not json')
  })

  it('refuses when launch.json is not gitignored', () => {
    fs.writeFileSync(path.join(main, '.gitignore'), '')
    assert.throws(() => upsertLaunchConfig(linked), /not gitignored/)
    assert.equal(fs.existsSync(launchFile()), false)
  })

  it('refuses outside a git repository', () => {
    assert.throws(() => upsertLaunchConfig(root), LaunchConfigError)
  })
})
