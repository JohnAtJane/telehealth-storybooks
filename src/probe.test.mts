import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { probeDevServers, readRemoteName } from './probe.mts'

const REMOTE_NAME = 'TelehealthRemote'
const manifest = (name: string) => ({ metaData: { name, buildInfo: { buildName: 'telehealth-remote' } } })

describe('probeDevServers', () => {
  const servers: http.Server[] = []

  afterEach(async () => {
    for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve))
  })

  async function serve(routes: Record<string, unknown>): Promise<number> {
    const server = http.createServer((req, res) => {
      const body = routes[req.url ?? '']
      res.writeHead(body ? 200 : 404).end(JSON.stringify(body ?? {}))
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    return (server.address() as AddressInfo).port
  }

  const fast = { intervalMs: 10, timeoutMs: 300, log: () => {} }

  it('resolves once the remote reports its configured name and storybook answers', async () => {
    const remote = await serve({ '/mf-manifest.json': manifest(REMOTE_NAME) })
    const storybook = await serve({ '/index.json': { entries: {} } })
    await probeDevServers({ remote, storybook, remoteName: REMOTE_NAME }, fast)
  })

  it('rejects a manifest named after the package instead of the remote', async () => {
    const remote = await serve({ '/mf-manifest.json': manifest('telehealth-remote') })
    const storybook = await serve({ '/index.json': {} })
    await assert.rejects(
      probeDevServers({ remote, storybook, remoteName: REMOTE_NAME }, fast),
      /telehealth-remote did not become ready .* \(manifest name "telehealth-remote", expected "TelehealthRemote"\)/,
    )
  })

  it('names the remote when another remote answers on its port', async () => {
    const remote = await serve({ '/mf-manifest.json': manifest('ChartingRemote') })
    const storybook = await serve({ '/index.json': {} })
    await assert.rejects(
      probeDevServers({ remote, storybook, remoteName: REMOTE_NAME }, fast),
      /telehealth-remote did not become ready/,
    )
  })

  it('names storybook when index.json never answers', async () => {
    const remote = await serve({ '/mf-manifest.json': manifest(REMOTE_NAME) })
    const storybook = await serve({})
    await assert.rejects(
      probeDevServers({ remote, storybook, remoteName: REMOTE_NAME }, fast),
      /storybook-host did not become ready/,
    )
  })

  it('logs progress at most every 10s', async () => {
    const lines: string[] = []
    const storybook = await serve({})
    await assert.rejects(
      probeDevServers(
        { remote: storybook, storybook, remoteName: REMOTE_NAME },
        { ...fast, log: (line) => lines.push(line) },
      ),
    )
    assert.deepEqual(lines, ['tsb: waiting for telehealth-remote...'])
  })
})

describe('readRemoteName', () => {
  let worktree: string

  afterEach(() => fs.rmSync(worktree, { recursive: true, force: true }))

  function withPackage(pkg: unknown): string {
    worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-probe-'))
    fs.mkdirSync(path.join(worktree, 'remotes/telehealth-remote'), { recursive: true })
    fs.writeFileSync(path.join(worktree, 'remotes/telehealth-remote/package.json'), JSON.stringify(pkg))
    return worktree
  }

  it('reads config.remoteName from the remote package.json', () => {
    assert.equal(readRemoteName(withPackage({ name: 'telehealth-remote', config: { remoteName: REMOTE_NAME } })), REMOTE_NAME)
  })

  it('names the file when package.json is not valid JSON', () => {
    const dir = withPackage({})
    const file = path.join(dir, 'remotes/telehealth-remote/package.json')
    fs.writeFileSync(file, '{ nope')
    assert.throws(() => readRemoteName(dir), (error: Error) => error.message.startsWith(`Cannot read ${file}: `))
  })

  for (const pkg of [{ name: 'telehealth-remote' }, { config: {} }, { config: { remoteName: '' } }, { config: { remoteName: 7 } }]) {
    it(`fails clearly for ${JSON.stringify(pkg)}`, () => {
      const dir = withPackage(pkg)
      assert.throws(() => readRemoteName(dir), {
        message: `${path.join(dir, 'remotes/telehealth-remote/package.json')} has no config.remoteName, so tsb cannot tell when the telehealth dev server is ready`,
      })
    })
  }
})
