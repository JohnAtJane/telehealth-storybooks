import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const WRAPPER = require.resolve('./remoteDevServer.cjs')
const originalCwd = process.cwd()
let remote: string

function loadWith(config: string): unknown {
  fs.writeFileSync(path.join(remote, 'rspack.config.js'), config)
  delete require.cache[WRAPPER]
  delete require.cache[path.join(remote, 'rspack.config.js')]
  process.chdir(remote)
  return require(WRAPPER)
}

beforeEach(() => {
  remote = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-remote-')))
})

afterEach(() => {
  process.chdir(originalCwd)
  fs.rmSync(remote, { recursive: true, force: true })
})

describe('remoteDevServer.cjs', () => {
  it("keeps the remote's config and points the HMR client at the page hostname", () => {
    const config = loadWith(`module.exports = { name: 'r', devServer: { hot: true, client: { overlay: false, webSocketURL: { pathname: '/ws' } } } }`)
    assert.deepEqual(config, {
      name: 'r',
      devServer: { hot: true, client: { overlay: false, webSocketURL: { pathname: '/ws', hostname: '0.0.0.0' } } },
    })
  })

  it('adds devServer settings when the remote has none, and wraps config functions', () => {
    assert.deepEqual(loadWith('module.exports = {}'), { devServer: { client: { webSocketURL: { hostname: '0.0.0.0' } } } })
    const factory = loadWith('module.exports = (env) => ({ mode: env.mode })') as (env: { mode: string }) => unknown
    assert.deepEqual(factory({ mode: 'development' }), { mode: 'development', devServer: { client: { webSocketURL: { hostname: '0.0.0.0' } } } })
  })

  it("unwraps an ES module namespace's default export", () => {
    fs.writeFileSync(path.join(remote, 'package.json'), '{"type":"module"}')
    assert.deepEqual(loadWith("export default { name: 'esm' }"), { name: 'esm', devServer: { client: { webSocketURL: { hostname: '0.0.0.0' } } } })
  })

  it('keeps a CommonJS config that merely has a default key', () => {
    assert.deepEqual(loadWith("module.exports = { default: 1 }"), { default: 1, devServer: { client: { webSocketURL: { hostname: '0.0.0.0' } } } })
  })

  for (const [shape, config, message] of [
    ['an array of configs', 'module.exports = [{}, {}]', /an array of configs/],
    ['a non-object', 'module.exports = 42', /a number/],
    ['a disabled HMR client', 'module.exports = { devServer: { client: false } }', /devServer\.client is false/],
    ['a string webSocketURL', "module.exports = { devServer: { client: { webSocketURL: 'ws://x:1/ws' } } }", /webSocketURL is a string/],
  ] as const) {
    it(`throws a clear error for ${shape}`, () => {
      assert.throws(() => loadWith(config), (error: Error) => /^tsb: cannot point the HMR client of .*rspack\.config\.js at the page hostname: /.test(error.message) && message.test(error.message))
    })
  }

  it('throws a clear error when a config function returns a Promise or an array', async () => {
    const promised = loadWith('module.exports = async () => ({})') as () => unknown
    assert.throws(() => promised(), /a Promise/)
    const many = loadWith('module.exports = () => [{}]') as () => unknown
    assert.throws(() => many(), /an array of configs/)
  })
})
