import { isReservedPort } from './ports.mts'
import type { Stack } from './state.mts'

export type RouteError = 'unknown-slug' | 'no-origin'

export type Route = { port: number; slug: string; rewriteOrigin: boolean; stripFetchMetadata: boolean }

export type Target = Route | { error: RouteError; slug: string | null }

export type RouteRequest = { host: string; url: string; origin?: string; referer?: string }

const SLUG = /^[a-z0-9][a-z0-9-]*$/
const REMOTE_PREFIX = '/telehealth-remote'

function authorityOf(hostOrUrl: string): string {
  const withoutScheme = hostOrUrl.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  return withoutScheme.split(/[/?#]/, 1)[0]!
}

const hostnameOf = (hostOrUrl: string) => authorityOf(hostOrUrl).replace(/:\d*$/, '').toLowerCase()

function portOf(hostOrUrl: string): number | null {
  const port = /:(\d+)$/.exec(authorityOf(hostOrUrl))?.[1]
  return port ? Number(port) : null
}

const isBareLocalhost = (hostOrUrl: string) => hostnameOf(hostOrUrl) === 'localhost'

export function slugFromHost(hostOrUrl: string): string | null {
  const hostname = hostnameOf(hostOrUrl)
  if (!hostname.endsWith('.localhost')) return null
  const slug = hostname.slice(0, -'.localhost'.length)
  return SLUG.test(slug) ? slug : null
}

export function isRemotePath(url: string): boolean {
  return url === REMOTE_PREFIX || url.startsWith(`${REMOTE_PREFIX}/`) || url.startsWith(`${REMOTE_PREFIX}?`)
}

export function stripRemotePrefix(url: string): string {
  const rest = url.slice(REMOTE_PREFIX.length)
  return rest.startsWith('/') ? rest : `/${rest}`
}

type Caller = { slug: string | null } | { stack: Stack }

function callerOf(url: string | undefined, stacks: Stack[]): Caller | undefined {
  if (!url) return undefined
  if (!isBareLocalhost(url)) return { slug: slugFromHost(url) }
  const port = portOf(url)
  const stack = port === null || isReservedPort(port) ? undefined : stacks.find((candidate) => candidate.storybookPort === port)
  return stack && { stack }
}

const routingCaller = (origin: string | undefined, referer: string | undefined, stacks: Stack[]) =>
  origin ? callerOf(origin, stacks) : callerOf(referer, stacks)

const remoteRoute = (stack: Stack, rewriteOrigin: boolean, stripFetchMetadata: boolean): Route => ({
  port: stack.remotePort,
  slug: stack.slug,
  rewriteOrigin,
  stripFetchMetadata,
})

export function isLocalhostName(hostOrUrl: string): boolean {
  const hostname = hostnameOf(hostOrUrl)
  return hostname === 'localhost' || hostname.endsWith('.localhost')
}

function isLocalCaller(origin?: string, referer?: string): boolean {
  const caller = origin || referer
  return caller ? isLocalhostName(caller) : false
}

export function resolveTarget(req: RouteRequest, stacks: Stack[]): Target {
  const remote = isRemotePath(req.url)
  const bareHost = isBareLocalhost(req.host)
  let slug: string | null
  if (bareHost) {
    const caller = remote ? routingCaller(req.origin, req.referer, stacks) : undefined
    if (!caller) return { error: 'no-origin', slug: null }
    if ('stack' in caller) return remoteRoute(caller.stack, true, true)
    slug = caller.slug
  } else {
    slug = slugFromHost(req.host)
  }
  const stack = slug ? stacks.find((candidate) => candidate.slug === slug) : undefined
  if (!stack) return { error: 'unknown-slug', slug }
  if (!remote) return { port: stack.storybookPort, slug: stack.slug, rewriteOrigin: false, stripFetchMetadata: false }
  return remoteRoute(stack, bareHost, isLocalCaller(req.origin, req.referer))
}
