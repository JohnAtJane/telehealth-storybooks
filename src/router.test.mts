import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { errorPage } from './errorPage.mts'
import { describeProcess } from './processIdentity.mts'
import { routerPort as portFromEnv, startRouter } from './router.mts'
import { tsbHome, writeStack, type Stack } from './state.mts'

type Seen = { name: string; url: string; headers: http.IncomingHttpHeaders }
type Upstream = { server: http.Server; wss: WebSocketServer; port: number; seen: Seen[] }

const portOf = (server: http.Server) => (server.address() as AddressInfo).port

const listen = (server: http.Server) =>
  new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))

const close = (server: http.Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => resolve())
  })

async function startUpstream(name: string): Promise<Upstream> {
  const seen: Seen[] = []
  const server = http.createServer((req, res) => {
    seen.push({ name, url: req.url ?? '', headers: req.headers })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ name, url: req.url }))
  })
  const wss = new WebSocketServer({ server })
  wss.on('connection', (socket, req) => socket.send(`${name}:${req.url}`))
  await listen(server)
  return { server, wss, port: portOf(server), seen }
}

async function unusedPort(): Promise<number> {
  const server = http.createServer()
  await listen(server)
  const port = portOf(server)
  await close(server)
  return port
}

const stack = (slug: string, storybookPort: number, remotePort: number): Stack => ({
  slug,
  worktreePath: `/w/${slug}`,
  branch: slug,
  supervisorPid: process.pid,
  supervisorStartedAt: describeProcess(process.pid)!.startedAt,
  storybookPort,
  remotePort,
  startedAt: '2026-01-01T00:00:00.000Z',
})

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string }

function request(port: number, url: string, headers: Record<string, string>): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, headers, agent: false }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => (body += chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

const originalHome = process.env.TSB_HOME
let tempHome: string
let router: http.Server
let routerPort: number
let logged: string[]
const UPSTREAM_TIMEOUT_MS = 300
const startQuietRouter = (port = 0) => startRouter(port, { log: (line) => logged.push(line), upstreamTimeoutMs: UPSTREAM_TIMEOUT_MS })
let storybookA: Upstream
let remoteA: Upstream
let storybookB: Upstream
let remoteB: Upstream

beforeEach(async () => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-router-test-'))
  process.env.TSB_HOME = tempHome
  storybookA = await startUpstream('storybook-a')
  remoteA = await startUpstream('remote-a')
  storybookB = await startUpstream('storybook-b')
  remoteB = await startUpstream('remote-b')
  writeStack(stack('a', storybookA.port, remoteA.port))
  writeStack(stack('b', storybookB.port, remoteB.port))
  logged = []
  router = await startQuietRouter()
  routerPort = portOf(router)
})

afterEach(async () => {
  await close(router)
  for (const upstream of [storybookA, remoteA, storybookB, remoteB]) {
    upstream.wss.close()
    await close(upstream.server)
  }
  fs.rmSync(tempHome, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.TSB_HOME
  else process.env.TSB_HOME = originalHome
})

describe('startRouter', () => {
  it('listens on 127.0.0.1 only', () => {
    assert.equal((router.address() as AddressInfo).address, '127.0.0.1')
  })

  it('writes its pid file and removes it on close', async () => {
    const pidFile = path.join(tsbHome(), 'router.pid')
    assert.equal(fs.readFileSync(pidFile, 'utf8').trim(), String(process.pid))
    await close(router)
    assert.equal(fs.existsSync(pidFile), false)
    router = await startQuietRouter()
  })

  it('serves health', async () => {
    const reply = await request(routerPort, '/__tsb/health', { host: 'localhost:9000' })
    assert.equal(reply.status, 200)
    const { ok, pid, rss } = JSON.parse(reply.body)
    assert.deepEqual({ ok, pid }, { ok: true, pid: process.pid })
    assert.ok(Number.isInteger(rss) && rss > 0, `rss ${rss}`)
  })

  it('routes each slug host to its own Storybook with Host rewritten', async () => {
    const a = await request(routerPort, '/iframe.html', { host: 'a.localhost:9000' })
    const b = await request(routerPort, '/index.html', { host: 'b.localhost:9000' })
    assert.deepEqual(JSON.parse(a.body), { name: 'storybook-a', url: '/iframe.html' })
    assert.deepEqual(JSON.parse(b.body), { name: 'storybook-b', url: '/index.html' })
    assert.equal(storybookA.seen[0].headers.host, `localhost:${storybookA.port}`)
  })

  it('routes bare-host remote requests by origin, stripping the prefix and rewriting Origin', async () => {
    const reply = await request(routerPort, '/telehealth-remote/mf-manifest.json', {
      host: 'localhost:9000',
      origin: 'http://b.localhost:9000',
    })
    assert.deepEqual(JSON.parse(reply.body), { name: 'remote-b', url: '/mf-manifest.json' })
    assert.equal(remoteB.seen[0].headers.host, `localhost:${remoteB.port}`)
    assert.equal(remoteB.seen[0].headers.origin, `http://localhost:${remoteB.port}`)
  })

  it('routes bare-host remote requests by referer', async () => {
    const reply = await request(routerPort, '/telehealth-remote/remoteEntry.js', {
      host: 'localhost:9000',
      referer: 'http://a.localhost:9000/iframe.html?id=x',
    })
    assert.deepEqual(JSON.parse(reply.body), { name: 'remote-a', url: '/remoteEntry.js' })
  })

  it('routes remote requests from a localhost Storybook page by its port, like a slug caller', async () => {
    const byOrigin = await request(routerPort, '/telehealth-remote/mf-manifest.json', {
      host: 'localhost:9000',
      origin: `http://localhost:${storybookB.port}`,
      'sec-fetch-site': 'same-site',
    })
    assert.deepEqual(JSON.parse(byOrigin.body), { name: 'remote-b', url: '/mf-manifest.json' })
    assert.equal(remoteB.seen[0].headers.origin, `http://localhost:${remoteB.port}`)
    assert.equal(remoteB.seen[0].headers['sec-fetch-site'], undefined)
    const byReferer = await request(routerPort, '/telehealth-remote/remoteEntry.js', {
      host: 'localhost:9000',
      referer: `http://localhost:${storybookA.port}/`,
    })
    assert.deepEqual(JSON.parse(byReferer.body), { name: 'remote-a', url: '/remoteEntry.js' })
  })

  it('never routes remote requests by a 127.0.0.1 caller or a port no live stack serves', async () => {
    const loopback = await request(routerPort, '/telehealth-remote/a.js', { host: 'localhost:9000', origin: `http://127.0.0.1:${storybookA.port}` })
    const remotePort = await request(routerPort, '/telehealth-remote/a.js', { host: 'localhost:9000', origin: `http://localhost:${remoteA.port}` })
    assert.equal(loopback.status, 502)
    assert.equal(remotePort.status, 421)
    assert.deepEqual([...remoteA.seen, ...remoteB.seen], [])
  })

  it('drops sec-fetch headers on remote-bound requests', async () => {
    await request(routerPort, '/telehealth-remote/remoteEntry.js', {
      host: 'localhost:9000',
      referer: 'http://a.localhost:9000/iframe.html',
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'no-cors',
      'sec-fetch-dest': 'script',
    })
    const forwarded = Object.keys(remoteA.seen[0].headers).filter((name) => name.startsWith('sec-fetch-'))
    assert.deepEqual(forwarded, [])
  })

  it('never sets a Referrer-Policy header', async () => {
    const reply = await request(routerPort, '/iframe.html', { host: 'a.localhost:9000' })
    assert.equal(reply.headers['referrer-policy'], undefined)
  })

  it('proxies websocket upgrades to the slug Storybook', async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${routerPort}/storybook-server-channel`, {
      headers: { host: 'b.localhost:9000' },
    })
    const message = await new Promise<string>((resolve, reject) => {
      socket.on('message', (data) => resolve(String(data)))
      socket.on('error', reject)
    })
    assert.equal(message, 'storybook-b:/storybook-server-channel')
    await new Promise((resolve) => {
      socket.on('close', resolve)
      socket.close()
    })
  })

  it('rejects websocket upgrades for unknown slugs without crashing', async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${routerPort}/storybook-server-channel`, {
      headers: { host: 'zzz.localhost:9000' },
    })
    const status = await new Promise<number>((resolve) => {
      socket.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0)
        res.resume()
        socket.terminate()
      })
      socket.on('error', () => {})
    })
    assert.equal(status, 502)
  })

  it('streams SSE events before the upstream ends', async () => {
    let finish = () => {}
    storybookA.server.removeAllListeners('request')
    storybookA.server.on('request', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: first\n\n')
      finish = () => res.end()
    })
    const firstChunk = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: routerPort, path: '/__webpack_hmr', headers: { host: 'a.localhost:9000' }, agent: false },
        (res) => {
          res.setEncoding('utf8')
          res.once('data', (chunk: string) => resolve(chunk))
        },
      )
      req.on('error', reject)
      req.end()
    })
    assert.equal(firstChunk, 'data: first\n\n')
    finish()
  })

  it('renders an unknown-slug page listing live slugs with status 502', async () => {
    const reply = await request(routerPort, '/', { host: 'zzz.localhost:9000' })
    assert.equal(reply.status, 502)
    assert.match(reply.body, /No stack for/)
    assert.match(reply.body, /zzz/)
    assert.match(reply.body, new RegExp(`href="http://a\\.localhost:${routerPort}/"`))
    assert.match(reply.body, new RegExp(`href="http://b\\.localhost:${routerPort}/"`))
    assert.match(reply.body, new RegExp(`href="http://localhost:${storybookA.port}/"`))
    assert.match(reply.body, new RegExp(`href="http://localhost:${storybookB.port}/"`))
  })

  it('lists no stacks on an error page served for a Host that is not localhost', async () => {
    for (const host of ['127.0.0.1:9000', 'rebound.example:9000']) {
      const reply = await request(routerPort, '/', { host })
      assert.equal(reply.status, 502, host)
      assert.doesNotMatch(reply.body, /href=|Running stacks|No stacks are running/, host)
      assert.match(reply.body, /Run <code>tsb ls<\/code> to list running stacks/, host)
      assert.doesNotMatch(reply.body, new RegExp(String(storybookA.port)), host)
    }
  })

  it('renders a no-origin page with status 421', async () => {
    const reply = await request(routerPort, '/telehealth-remote/a.js', { host: 'localhost:9000' })
    assert.equal(reply.status, 421)
  })

  it('returns 502 naming the slug when the upstream refuses, and keeps serving', async () => {
    writeStack(stack('dead', await unusedPort(), await unusedPort()))
    const reply = await request(routerPort, '/', { host: 'dead.localhost:9000' })
    assert.equal(reply.status, 502)
    assert.match(reply.body, /dead/)
    const health = await request(routerPort, '/__tsb/health', { host: 'localhost:9000' })
    assert.equal(health.status, 200)
    assert.equal(logged.length, 1)
    assert.match(logged[0]!, /^tsb router: dead GET \/ -> connect ECONNREFUSED/)
  })

  it('re-reads stacks per request', async () => {
    const storybookC = await startUpstream('storybook-c')
    try {
      writeStack(stack('c', storybookC.port, storybookC.port))
      const reply = await request(routerPort, '/', { host: 'c.localhost:9000' })
      assert.equal(JSON.parse(reply.body).name, 'storybook-c')
    } finally {
      storybookC.wss.close()
      await close(storybookC.server)
    }
  })

  it('ignores a slug Referer when Origin is foreign', async () => {
    const reply = await request(routerPort, '/telehealth-remote/remoteEntry.js', {
      host: 'localhost:9000',
      origin: 'https://evil.example',
      referer: 'http://a.localhost:9000/iframe.html',
    })
    assert.equal(reply.status, 502)
    assert.deepEqual(remoteA.seen, [])
  })

  it('keeps the query and Origin on slug-host remote requests', async () => {
    const reply = await request(routerPort, '/telehealth-remote/x?y=1', {
      host: 'a.localhost:9000',
      origin: 'http://a.localhost:9000',
    })
    assert.deepEqual(JSON.parse(reply.body), { name: 'remote-a', url: '/x?y=1' })
    assert.equal(remoteA.seen[0].headers.origin, 'http://a.localhost:9000')
  })

  it('routes an uppercase Host', async () => {
    const reply = await request(routerPort, '/iframe.html', { host: 'A.LOCALHOST:9000' })
    assert.equal(JSON.parse(reply.body).name, 'storybook-a')
  })

  it('strips sec-fetch headers on slug-host remote requests only for localhost callers', async () => {
    const secFetch = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' }
    await request(routerPort, '/telehealth-remote/a.js', {
      host: 'a.localhost:9000',
      referer: 'http://a.localhost:9000/iframe.html',
      ...secFetch,
    })
    await request(routerPort, '/telehealth-remote/a.js', {
      host: 'a.localhost:9000',
      origin: 'https://evil.example',
      ...secFetch,
    })
    const forwarded = remoteA.seen.map(({ headers }) => headers['sec-fetch-site'])
    assert.deepEqual(forwarded, [undefined, 'cross-site'])
  })

  it('logs the original request URL when the upstream refuses', async () => {
    writeStack(stack('dead', await unusedPort(), await unusedPort()))
    await request(routerPort, '/telehealth-remote/remoteEntry.js', { host: 'dead.localhost:9000' })
    assert.equal(logged.length, 1)
    assert.match(logged[0]!, /dead GET \/telehealth-remote\/remoteEntry\.js -> /)
  })

  it('answers 502 when an upstream sends no response in time', async () => {
    const hung = http.createServer(() => {})
    await listen(hung)
    try {
      writeStack(stack('hung', portOf(hung), portOf(hung)))
      const began = Date.now()
      const reply = await request(routerPort, '/iframe.html', { host: 'hung.localhost:9000' })
      assert.equal(reply.status, 502)
      assert.ok(Date.now() - began < UPSTREAM_TIMEOUT_MS * 10)
      assert.match(logged.join('\n'), /hung GET \/iframe\.html -> /)
    } finally {
      await close(hung)
    }
  })

  it('keeps an event stream open past the upstream timeout', async () => {
    const sse = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: first\n\n')
      setTimeout(() => res.end('data: second\n\n'), UPSTREAM_TIMEOUT_MS * 3)
    })
    await listen(sse)
    try {
      writeStack(stack('sse', portOf(sse), portOf(sse)))
      const reply = await request(routerPort, '/__webpack_hmr', { host: 'sse.localhost:9000' })
      assert.equal(reply.status, 200)
      assert.equal(reply.body, 'data: first\n\ndata: second\n\n')
      assert.deepEqual(logged, [])
    } finally {
      await close(sse)
    }
  })

  it('keeps an idle websocket open past the upstream timeout', async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${routerPort}/storybook-server-channel`, { headers: { host: 'a.localhost:9000' } })
    const messages: string[] = []
    socket.on('message', (data) => messages.push(String(data)))
    await new Promise((resolve) => socket.once('open', resolve))
    await new Promise((resolve) => setTimeout(resolve, UPSTREAM_TIMEOUT_MS * 3))
    for (const client of storybookA.wss.clients) client.send('late')
    await new Promise<void>((resolve) => socket.on('message', (data) => String(data) === 'late' && resolve()))
    assert.deepEqual(messages, ['storybook-a:/storybook-server-channel', 'late'])
    socket.close()
    await new Promise((resolve) => socket.once('close', resolve))
  })

  it('never writes an HTTP status into a websocket that already upgraded', async () => {
    const flaky = http.createServer()
    flaky.on('upgrade', (_req, socket: net.Socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nhello')
      setTimeout(() => socket.resetAndDestroy(), 20)
    })
    await listen(flaky)
    try {
      writeStack(stack('flaky', portOf(flaky), portOf(flaky)))
      const received = await new Promise<string>((resolve) => {
        let data = ''
        const client = net.connect(routerPort, '127.0.0.1', () => {
          client.write(
            'GET /storybook-server-channel HTTP/1.1\r\nHost: flaky.localhost:9000\r\n' +
              'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
          )
        })
        client.on('data', (chunk) => (data += chunk))
        client.on('error', () => {})
        client.on('close', () => resolve(data))
      })
      assert.match(received, /^HTTP\/1\.1 101/)
      assert.doesNotMatch(received, /502/)
      assert.match(logged.join('\n'), /^tsb router: flaky GET \/storybook-server-channel -> read ECONNRESET$/)
    } finally {
      await close(flaky)
    }
  })
})

describe('router process', () => {
  const ROUTER = fileURLToPath(new URL('./router.mts', import.meta.url))
  const LOGS = fileURLToPath(new URL('./logs.mts', import.meta.url))
  const staleStderr = () => path.join(tempHome, 'stale-stderr.log')

  function runNode(args: string[], env: NodeJS.ProcessEnv) {
    const stale = fs.openSync(staleStderr(), 'a')
    try {
      return spawnSync(process.execPath, ['--disable-warning=DEP0060', ...args], { env: { ...process.env, ...env }, stdio: ['ignore', stale, stale], timeout: 10_000 })
    } finally {
      fs.closeSync(stale)
    }
  }

  it('writes a startup failure to the current router.log, not to the stderr it was spawned with', () => {
    const result = runNode([ROUTER], { TSB_HOME: tempHome, TSB_PORT: 'abc' })
    assert.equal(result.status, 1)
    assert.match(fs.readFileSync(path.join(tempHome, 'router.log'), 'utf8'), /tsb router: TSB_PORT must be an integer port/)
    assert.equal(fs.readFileSync(staleStderr(), 'utf8'), '')
  })

  it('sends its own stdout and stderr, Node warnings included, through the rotating log', () => {
    const script = `import { redirectOutput, rotatingLog, routerLogFile } from ${JSON.stringify(LOGS)}
redirectOutput(rotatingLog(routerLogFile()))
process.emitWarning('careful now')
console.error('to stderr')
console.log('to stdout')
process.stdout.write('unterminated')`
    const result = runNode(['--input-type=module', '-e', script], { TSB_HOME: tempHome })
    assert.equal(result.status, 0)
    const log = fs.readFileSync(path.join(tempHome, 'router.log'), 'utf8')
    assert.match(log, /Warning: careful now\n/)
    assert.match(log, /^to stderr$/m)
    assert.match(log, /^to stdout$/m)
    assert.match(log, /^unterminated$/m)
    assert.equal(fs.readFileSync(staleStderr(), 'utf8'), '')
  })

  it('keeps a UTF-8 character split across writes intact', () => {
    const script = `import { redirectOutput, rotatingLog, routerLogFile } from ${JSON.stringify(LOGS)}
redirectOutput(rotatingLog(routerLogFile()))
const bytes = Buffer.from('caf\u00e9 ok\\n')
process.stderr.write(bytes.subarray(0, 4))
process.stderr.write(bytes.subarray(4))`
    const result = runNode(['--input-type=module', '-e', script], { TSB_HOME: tempHome })
    assert.equal(result.status, 0)
    assert.equal(fs.readFileSync(path.join(tempHome, 'router.log'), 'utf8'), 'caf\u00e9 ok\n')
  })

  for (const [label, sink] of [
    ['fails', "() => { throw new Error('disk full') }"],
    ['itself writes to stderr', "(line) => process.stderr.write('inner ' + line + '\\n')"],
  ] as const) {
    it(`falls back to the original stream, without recursing, when the log ${label}`, () => {
      const script = `import { redirectOutput } from ${JSON.stringify(LOGS)}
redirectOutput(${sink})
console.error('fallback line')`
      const result = runNode(['--input-type=module', '-e', script], { TSB_HOME: tempHome })
      assert.equal(result.status, 0)
      assert.match(fs.readFileSync(staleStderr(), 'utf8'), /fallback line\n/)
    })
  }

  for (const [kind, crash] of [
    ['an uncaught exception', "setTimeout(() => { throw new Error('kaboom') })"],
    ['an unhandled rejection', "Promise.reject(new Error('kaboom'))"],
  ]) {
    it(`writes ${kind} trace to the current router.log and exits 1`, () => {
      const script = `import { installCrashLogging } from ${JSON.stringify(ROUTER)}
import { rotatingLog, routerLogFile } from ${JSON.stringify(LOGS)}
installCrashLogging(rotatingLog(routerLogFile()))
${crash}`
      const result = runNode(['--input-type=module', '-e', script], { TSB_HOME: tempHome })
      assert.equal(result.status, 1)
      assert.match(fs.readFileSync(path.join(tempHome, 'router.log'), 'utf8'), /tsb router: crashed: Error: kaboom\n\s+at /)
      assert.equal(fs.readFileSync(staleStderr(), 'utf8'), '')
    })
  }
})

describe('routerPort', () => {
  it('defaults to 9000 when unset or empty', () => {
    assert.equal(portFromEnv(undefined), 9000)
    assert.equal(portFromEnv(''), 9000)
  })

  it('accepts integer ports', () => {
    assert.equal(portFromEnv('0'), 0)
    assert.equal(portFromEnv('9100'), 9100)
  })

  it('rejects non-integer values', () => {
    for (const value of ['abc', '12.5', '-1', '70000', ' 9000x']) {
      assert.throws(() => portFromEnv(value), /TSB_PORT must be an integer port/)
    }
  })
})

describe('errorPage', () => {
  it('escapes HTML and links live slugs on the given port', () => {
    const html = errorPage('unknown-slug', '<x>', [stack('a', 1, 2)], 9123)
    assert.doesNotMatch(html, /<x>/)
    assert.match(html, /&lt;x&gt;/)
    assert.match(html, /href="http:\/\/a\.localhost:9123\/"/)
    assert.match(html, /href="http:\/\/localhost:1\/"/)
  })
})
