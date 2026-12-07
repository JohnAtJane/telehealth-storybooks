import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseArgs } from './cli.mts'

const REPO = path.dirname(import.meta.dirname)
const DOCS = ['README.md', 'AGENTS.md', 'skills/telehealth-storybooks/SKILL.md']
const SYNOPSIS = /[[\]|]/

function documentedCommands(text: string): string[] {
  const inline = [...text.matchAll(/`(tsb [^`]+)`/g)].map((match) => match[1]!)
  const shellBlocks = [...text.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((match) => match[1]!.split('\n'))
  const shellLines = shellBlocks.map((line) => line.replace(/#.*/, '').trim()).filter((line) => line.startsWith('tsb '))
  return [...inline, ...shellLines].filter((command) => !SYNOPSIS.test(command))
}

function argv(command: string): string[] {
  return command
    .replace(/<slug>/g, 'feat-a-1a2b3c')
    .replace(/<[^>]+>/g, 'x')
    .split(/\s+/)
    .slice(1)
}

describe('documented tsb commands', () => {
  for (const doc of DOCS) {
    it(`${doc} only shows commands the CLI accepts`, () => {
      const commands = documentedCommands(fs.readFileSync(path.join(REPO, doc), 'utf8'))
      assert.ok(commands.length > 3)
      const rejected = commands.filter((command) => {
        try {
          parseArgs(argv(command))
          return false
        } catch {
          return true
        }
      })
      assert.deepEqual(rejected, [])
    })

    it(`${doc} documents the localhost URL for browsers that block *.localhost`, () => {
      const commands = documentedCommands(fs.readFileSync(path.join(REPO, doc), 'utf8'))
      assert.ok(commands.some((command) => /^tsb url --localhost --dir <[^>]+>$/.test(command)), 'tsb url --localhost --dir')
      assert.ok(commands.some((command) => /^tsb url --localhost --dir <[^>]+> --story <[^>]+>$/.test(command)), 'tsb url --localhost --story')
      const localhost = parseArgs(argv('tsb url --localhost --dir <worktree> --story <story-id>'))
      assert.deepEqual(localhost, { name: 'url', target: { dir: 'x' }, story: 'x', localhost: true })
    })
  }
})
