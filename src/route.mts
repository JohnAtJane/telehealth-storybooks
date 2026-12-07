import type { Stack } from './state.mts'

export type RouteError = 'unknown-slug' | 'no-origin'

export type Route = { port: number; slug: string; rewriteOrigin: boolean; stripFetchMetadata: boolean }

export type Target = Route | { error: RouteError; slug: string | null }

export type RouteRequest = { host: string; url: string; origin?: string; referer?: string }

const SLUG = /^[a-z0-9][a-z0-9-]*$/
const REMOTE_PREFIX = '/telehealth-remote'

function hostnameOf(hostOrUrl: string): string {
  const withoutScheme = hostOrUrl.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  const authority = withoutScheme.split(/[/?#]/, 1)[0]
  return authority.replace(/:\d*$/, '').toLowerCase()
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

function routingCaller(origin?: string, referer?: string): string | undefined {
  if (origin && !isBareLocalhost(origin)) return origin
  if (referer && !isBareLocalhost(referer)) return referer
  return undefined
}

function isLocalCaller(origin?: string, referer?: string): boolean {
  const caller = origin || referer
  if (!caller) return false
  const hostname = hostnameOf(caller)
  return hostname === 'localhost' || hostname.endsWith('.localhost')
}

export function resolveTarget(req: RouteRequest, stacks: Stack[]): Target {
  const remote = isRemotePath(req.url)
  const bareHost = isBareLocalhost(req.host)
  let slug: string | null
  if (bareHost) {
    const caller = routingCaller(req.origin, req.referer)
    if (!remote || !caller) return { error: 'no-origin', slug: null }
    slug = slugFromHost(caller)
  } else {
    slug = slugFromHost(req.host)
  }
  const stack = slug ? stacks.find((candidate) => candidate.slug === slug) : undefined
  if (!stack) return { error: 'unknown-slug', slug }
  if (!remote) return { port: stack.storybookPort, slug: stack.slug, rewriteOrigin: false, stripFetchMetadata: false }
  return {
    port: stack.remotePort,
    slug: stack.slug,
    rewriteOrigin: bareHost,
    stripFetchMetadata: isLocalCaller(req.origin, req.referer),
  }
}
