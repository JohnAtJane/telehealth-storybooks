import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import httpProxy from 'http-proxy'
import { HEALTH_PATH, probeRouter } from './health.mts'
import { redirectOutput, rotatingLog, routerLogFile } from './logs.mts'
import { errorPage, type PageError } from './errorPage.mts'
import { isLocalhostName, isRemotePath, resolveTarget, stripRemotePrefix } from './route.mts'
import { execWithin } from './processIdentity.mts'
import { ensureStateDir, LivenessCache, readLiveStacks, tsbHome, writePrivateFile } from './state.mts'

const LOOPBACK = '127.0.0.1'
export const ROUTER_PORT = 9000
const SEC_FETCH_HEADERS = ['sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest']
const UPSTREAM_RESPONSE_TIMEOUT_MS = 5 * 60_000
const ROUTER_PS_TIMEOUT_MS = 500

const routerLiveness = new LivenessCache({ exec: execWithin(ROUTER_PS_TIMEOUT_MS) })
const liveStacks = () => readLiveStacks({ cache: routerLiveness })

export type RouterOptions = { log?: (line: string) => void; upstreamTimeoutMs?: number }

const logToStderr = (line: string) => void process.stderr.write(`${line}\n`)

type Routed = { target: string; slug: string; url: string } | { error: PageError; slug: string | null; status: number }

const pidFile = () => path.join(tsbHome(), 'router.pid')

const statusFor = (error: PageError) => (error === 'no-origin' ? 421 : 502)

const firstHeader = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value)

function route(req: http.IncomingMessage): Routed {
  const url = req.url ?? '/'
  const host = req.headers.host ?? ''
  const origin = firstHeader(req.headers.origin)
  const target = resolveTarget({ host, url, origin, referer: req.headers.referer }, liveStacks())
  if ('error' in target) return { ...target, status: statusFor(target.error) }

  const upstream = `localhost:${target.port}`
  req.headers.host = upstream
  if (target.rewriteOrigin && origin) req.headers.origin = `http://${upstream}`
  if (isRemotePath(url)) req.url = stripRemotePrefix(url)
  // webpack-dev-server 5 403s cross-site no-cors loads; strip only for localhost/*.localhost callers.
  if (target.stripFetchMetadata) for (const name of SEC_FETCH_HEADERS) delete req.headers[name]
  return { target: `http://${LOOPBACK}:${target.port}`, slug: target.slug, url }
}

const proxyErrorLine = (slug: string | null, method: string | undefined, url: string | undefined, error: Error) =>
  `tsb router: ${slug ?? '?'} ${method} ${url} -> ${error.message}`

function boundResponseWait(proxyReq: http.ClientRequest, timeoutMs: number): void {
  proxyReq.setTimeout(timeoutMs, () => proxyReq.destroy(new Error(`no response within ${timeoutMs} ms`)))
  proxyReq.once('response', () => proxyReq.setTimeout(0))
}

// Only localhost pages list stacks, so a DNS-rebound page cannot read their long-lived ports.
const listedStacks = (host: string | undefined) => (isLocalhostName(host ?? '') ? liveStacks() : null)

function sendPage(res: http.ServerResponse, status: number, error: PageError, slug: string | null, port: number, host: string | undefined) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(errorPage(error, slug, listedStacks(host), port))
}

function rejectUpgrade(socket: Duplex, status: number): void {
  if (!socket.writable) return void socket.destroy()
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

function writePidFile(): void {
  ensureStateDir()
  writePrivateFile(pidFile(), `${process.pid}\n`)
}

function removePidFile(file: string): void {
  try {
    if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) fs.rmSync(file, { force: true })
  } catch {}
}

export function startRouter(port: number, { log = logToStderr, upstreamTimeoutMs = UPSTREAM_RESPONSE_TIMEOUT_MS }: RouterOptions = {}): Promise<http.Server> {
  const logProxyError = (...args: Parameters<typeof proxyErrorLine>) => log(proxyErrorLine(...args))
  const proxy = httpProxy.createProxyServer({ ws: true })
  proxy.on('error', (error, req) => logProxyError(null, req.method, req.url, error))
  proxy.on('proxyReq', (proxyReq) => boundResponseWait(proxyReq, upstreamTimeoutMs))
  const upgraded = new Set<Duplex>()
  const answered = new WeakSet<Duplex>()
  proxy.on('proxyReqWs', (proxyReq, _req, socket) => {
    const markAnswered = () => answered.add(socket)
    proxyReq.once('response', markAnswered)
    proxyReq.once('upgrade', markAnswered)
  })

  const server = http.createServer((req, res) => {
    const listeningPort = (server.address() as AddressInfo).port
    if (req.method === 'GET' && req.url === HEALTH_PATH) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      return void res.end(JSON.stringify({ ok: true, pid: process.pid, rss: process.memoryUsage().rss }))
    }
    const host = req.headers.host
    const routed = route(req)
    if ('error' in routed) return sendPage(res, routed.status, routed.error, routed.slug, listeningPort, host)
    proxy.web(req, res, { target: routed.target }, (error) => {
      logProxyError(routed.slug, req.method, routed.url, error)
      if (res.headersSent) return void res.destroy()
      sendPage(res, 502, 'upstream-unreachable', routed.slug, listeningPort, host)
    })
  })

  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy())
    const routed = route(req)
    if ('error' in routed) return rejectUpgrade(socket, routed.status)
    upgraded.add(socket)
    socket.once('close', () => upgraded.delete(socket))
    proxy.ws(req, socket, head, { target: routed.target }, (error) => {
      logProxyError(routed.slug, req.method, routed.url, error)
      if (answered.has(socket)) socket.destroy()
      else rejectUpgrade(socket, 502)
    })
  })

  const file = pidFile()
  const closeServer = server.close.bind(server)
  server.close = (callback) => {
    for (const socket of upgraded) socket.destroy()
    server.closeAllConnections()
    return closeServer(callback)
  }
  server.on('close', () => {
    proxy.close()
    removePidFile(file)
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, LOOPBACK, () => {
      server.off('error', reject)
      writePidFile()
      resolve(server)
    })
  })
}

export function routerPort(value: string | undefined): number {
  if (!value) return ROUTER_PORT
  const port = Number(value)
  if (!/^\d+$/.test(value) || port > 65535) throw new Error(`TSB_PORT must be an integer port (0-65535), got "${value}"`)
  return port
}

async function anotherRouterServes(port: number, error: NodeJS.ErrnoException): Promise<boolean> {
  return error.code === 'EADDRINUSE' && (await probeRouter(port)).state === 'tsb'
}

export async function main(log: (line: string) => void = rotatingLog(routerLogFile())): Promise<void> {
  const port = routerPort(process.env.TSB_PORT)
  let server: http.Server
  try {
    server = await startRouter(port, { log })
  } catch (error) {
    if (await anotherRouterServes(port, error as NodeJS.ErrnoException)) return
    throw error
  }
  const { port: listening } = server.address() as AddressInfo
  log(`tsb router: listening on http://${LOOPBACK}:${listening} (pid ${process.pid})`)
  const stop = () => server.close(() => process.exit(0))
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}

export function installCrashLogging(log: (line: string) => void, exit: (code: number) => void = process.exit): void {
  const crash = (error: unknown) => {
    log(`tsb router: crashed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    exit(1)
  }
  process.on('uncaughtException', crash)
  process.on('unhandledRejection', crash)
}

if (import.meta.main) {
  const log = rotatingLog(routerLogFile())
  redirectOutput(log)
  installCrashLogging(log)
  main(log).catch((error: Error) => {
    log(`tsb router: ${error.message}`)
    process.exit(1)
  })
}
