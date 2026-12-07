import { execFileSync } from 'node:child_process'
import dns from 'node:dns/promises'
import fs from 'node:fs'
import path from 'node:path'
import { probeRouter } from './health.mts'
import { routerPort } from './router.mts'
import { getApiKey } from './whereby.mts'

export type Check = { name: string; level: 'fail' | 'warn'; ok: boolean; detail: string; fix?: string }

export type PortState = 'free' | 'tsb' | 'busy'

export type DoctorDeps = {
  exec?: (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => string
  lookup?: (host: string) => Promise<{ address: string }[]>
  probePort?: (port: number) => Promise<PortState>
  env?: NodeJS.ProcessEnv
  nodeVersion?: string
  platform?: NodeJS.Platform
}

const MIN_NODE = [22, 18] as const
const isLoopback = (address: string): boolean => address === '::1' || /^(::ffff:)?127\./i.test(address)
const PNPM_TIMEOUT_MS = 10_000
const PROBE_TIMEOUT_MS = 1000

const execFile: NonNullable<DoctorDeps['exec']> = (command, args, options) =>
  execFileSync(command, args, { encoding: 'utf8', cwd: options?.cwd, timeout: options?.timeout, stdio: ['ignore', 'pipe', 'ignore'] })

const defaultLookup = (host: string) => dns.lookup(host, { all: true })

async function probeHost(host: string, port: number): Promise<PortState> {
  const { state } = await probeRouter(port, { host, timeoutMs: PROBE_TIMEOUT_MS })
  return state
}

async function defaultProbePort(port: number): Promise<PortState> {
  const states = await Promise.all([probeHost('127.0.0.1', port), probeHost('::1', port)])
  if (states.includes('busy')) return 'busy'
  return states.includes('tsb') ? 'tsb' : 'free'
}

function readAdminPackage(worktreePath: string): { packageManager?: string; engines?: { node?: string } } {
  try {
    return JSON.parse(fs.readFileSync(path.join(worktreePath, 'package.json'), 'utf8'))
  } catch {
    return {}
  }
}

const major = (version: string | undefined): number | null => {
  const match = version?.match(/\d+/)
  return match ? Number(match[0]) : null
}

function isMissingBinary(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function nodeCheck(version: string): Check {
  const [nodeMajor = 0, nodeMinor = 0] = version.split('.').map(Number)
  const ok = nodeMajor > MIN_NODE[0] || (nodeMajor === MIN_NODE[0] && nodeMinor >= MIN_NODE[1])
  return { name: `Node >= ${MIN_NODE.join('.')}`, level: 'fail', ok, detail: `v${version}`, ...(ok ? {} : { fix: 'nvm install 24' }) }
}

function pnpmCheck(worktreePath: string, exec: NonNullable<DoctorDeps['exec']>): Check {
  const name = 'pnpm matches the admin repo'
  const wanted = readAdminPackage(worktreePath).packageManager
  const wantedMajor = wanted?.startsWith('pnpm@') ? major(wanted.slice('pnpm@'.length)) : null
  let version: string
  try {
    version = exec('pnpm', ['--version'], { cwd: worktreePath, timeout: PNPM_TIMEOUT_MS }).trim()
  } catch (error) {
    const detail = isMissingBinary(error) ? 'pnpm not found on PATH' : `pnpm --version failed: ${(error as Error).message.split('\n')[0]}`
    return { name, level: 'fail', ok: false, detail, fix: 'corepack enable, or npm install -g pnpm' }
  }
  if (wantedMajor !== null && major(version) !== wantedMajor) {
    return { name, level: 'fail', ok: false, detail: `pnpm ${version}, the repo wants ${wanted}`, fix: `corepack prepare ${wanted} --activate` }
  }
  return { name, level: 'fail', ok: true, detail: `pnpm ${version}` }
}

function enginesCheck(worktreePath: string, nodeVersion: string): Check {
  const name = 'Node matches the admin repo engines'
  const range = readAdminPackage(worktreePath).engines?.node
  const wantedMajor = major(range)
  if (wantedMajor === null) return { name, level: 'warn', ok: true, detail: 'the repo declares no Node engine' }
  const ok = major(nodeVersion) === wantedMajor
  return { name, level: 'warn', ok, detail: ok ? `Node ${nodeVersion} satisfies ${range}` : `Node ${nodeVersion}, the repo wants ${range} (major ${wantedMajor})`, ...(ok ? {} : { fix: `nvm install ${wantedMajor}` }) }
}

function worktreeCheck(worktreePath: string): Check {
  const markers = [path.join('remotes', 'telehealth-remote', 'package.json'), path.join('tools', 'storybook-host', 'package.json')]
  const missing = markers.filter((marker) => !fs.existsSync(path.join(worktreePath, marker)))
  const name = 'Inside an admin-app-module-federation worktree'
  if (missing.length === 0) return { name, level: 'fail', ok: true, detail: worktreePath }
  return { name, level: 'fail', ok: false, detail: `${worktreePath} lacks ${missing.join(', ')}`, fix: 'run tsb from a worktree of admin-app-module-federation, or pass --dir <worktree>' }
}

function dependenciesCheck(worktreePath: string): Check {
  const ok = fs.existsSync(path.join(worktreePath, 'node_modules'))
  return { name: 'Dependencies installed', level: 'fail', ok, detail: ok ? 'node_modules present' : 'node_modules missing', ...(ok ? {} : { fix: `cd ${worktreePath} && pnpm install` }) }
}

async function localhostCheck(lookup: NonNullable<DoctorDeps['lookup']>): Promise<Check> {
  const host = 'tsb-doctor.localhost'
  const name = `${host} resolves to loopback`
  const fix = 'tsb needs the OS resolver to map *.localhost to 127.0.0.1; check /etc/hosts and VPN or DNS filters, then flush the resolver (macOS: sudo dscacheutil -flushcache; Linux: sudo systemctl restart systemd-resolved)'
  try {
    const addresses = (await lookup(host)).map((entry) => entry.address)
    const ok = addresses.length > 0 && addresses.every(isLoopback)
    return { name, level: 'fail', ok, detail: addresses.join(', ') || 'no address', ...(ok ? {} : { fix }) }
  } catch (error) {
    return { name, level: 'fail', ok: false, detail: (error as Error).message, fix }
  }
}

async function portCheck(port: number, probe: NonNullable<DoctorDeps['probePort']>): Promise<Check> {
  const name = `Port ${port} available`
  const state = await probe(port)
  if (state === 'free') return { name, level: 'fail', ok: true, detail: 'free' }
  if (state === 'tsb') return { name, level: 'fail', ok: true, detail: 'held by a healthy tsb router' }
  return {
    name,
    level: 'fail',
    ok: false,
    detail: 'held by another process',
    fix: `stop \`pnpm start\` first (its reverse proxy also uses ${port}; run one or the other), or the other process holding the port`,
  }
}

function apiKeyCheck(exec: NonNullable<DoctorDeps['exec']>): Check {
  const name = 'Whereby API key'
  if (getApiKey(exec)) return { name, level: 'warn', ok: true, detail: 'found' }
  return {
    name,
    level: 'warn',
    ok: false,
    detail: "not found; tsb falls back to the worktree's own .env.local room, which tsb does not lock",
    fix: 'security add-generic-password -s tsb-whereby -a "$USER" -w <key>, or export WHEREBY_API_KEY=<key>',
  }
}

function securityCheck(exec: NonNullable<DoctorDeps['exec']>, platform: NodeJS.Platform): Check {
  const name = 'macOS security binary'
  const fix = 'use WHEREBY_API_KEY instead of the Keychain'
  if (platform !== 'darwin') return { name, level: 'warn', ok: false, detail: `not macOS (${platform})`, fix }
  try {
    exec('security', ['-h'])
  } catch (error) {
    if (isMissingBinary(error)) return { name, level: 'warn', ok: false, detail: 'security not found on PATH', fix }
  }
  return { name, level: 'warn', ok: true, detail: 'present' }
}

export async function runDoctor(worktreePath: string, deps: DoctorDeps = {}): Promise<Check[]> {
  const exec = deps.exec ?? execFile
  const env = deps.env ?? process.env
  const nodeVersion = deps.nodeVersion ?? process.versions.node
  const platform = deps.platform ?? process.platform
  return [
    nodeCheck(nodeVersion),
    pnpmCheck(worktreePath, exec),
    worktreeCheck(worktreePath),
    dependenciesCheck(worktreePath),
    await localhostCheck(deps.lookup ?? defaultLookup),
    await portCheck(routerPort(env.TSB_PORT), deps.probePort ?? defaultProbePort),
    apiKeyCheck(exec),
    securityCheck(exec, platform),
    enginesCheck(worktreePath, nodeVersion),
  ]
}

export const hasFailures = (checks: Check[]): boolean => checks.some((check) => check.level === 'fail' && !check.ok)

export function formatChecks(checks: Check[]): string {
  return checks
    .map((check) => {
      const status = check.ok ? 'ok  ' : check.level === 'warn' ? 'warn' : 'FAIL'
      const fix = !check.ok && check.fix ? ` (fix: ${check.fix})` : ''
      return `${status}  ${check.name}: ${check.detail}${fix}\n`
    })
    .join('')
}
