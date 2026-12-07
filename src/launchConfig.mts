import fs from 'node:fs'
import path from 'node:path'
import { gitToplevel, isGitIgnored, mainCheckout } from './git.mts'
import { stackUrl, worktreeSlug } from './slug.mts'

const LAUNCH_FILE = path.join('.claude', 'launch.json')
const ROUTER_PORT = 9000

export class LaunchConfigError extends Error {}

type LaunchFile = { configurations?: { name?: string }[]; [key: string]: unknown }

function readLaunchFile(file: string): LaunchFile {
  if (!fs.existsSync(file)) return { version: '0.0.1', configurations: [] }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')
    return parsed as LaunchFile
  } catch {
    throw new LaunchConfigError(`${file} is not valid JSON; fix it by hand, tsb will not overwrite it`)
  }
}

export function upsertLaunchConfig(dir: string): string {
  const worktree = gitToplevel(dir)
  const main = mainCheckout(dir)
  if (!worktree || !main) throw new LaunchConfigError(`${dir} is not inside a git repository`)
  if (!isGitIgnored(main, LAUNCH_FILE)) {
    throw new LaunchConfigError(`${path.join(main, LAUNCH_FILE)} is not gitignored; tsb never writes tracked repo files`)
  }

  const slug = worktreeSlug(worktree)
  const entry = {
    name: `tsb-${slug}`,
    runtimeExecutable: 'tsb',
    runtimeArgs: ['start', '--dir', worktree],
    url: stackUrl(slug, ROUTER_PORT),
    port: ROUTER_PORT,
  }

  const file = path.join(main, LAUNCH_FILE)
  const launch = readLaunchFile(file)
  const configurations = Array.isArray(launch.configurations) ? [...launch.configurations] : []
  const index = configurations.findIndex((existing) => existing?.name === entry.name)
  if (index >= 0) configurations[index] = entry
  else configurations.push(entry)

  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ ...launch, configurations }, null, 2) + '\n')
  return entry.name
}
