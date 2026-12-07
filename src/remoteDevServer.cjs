// The dev server binds 127.0.0.1, but webpack-dev-server rejects HMR sockets whose Host differs from the
// page Origin, so 0.0.0.0 tells the client to connect to the page's own hostname instead.
const path = require('node:path')

const ANY_ADDRESS = '0.0.0.0'

function describeShape(value) {
  if (Array.isArray(value)) return 'it exports an array of configs (multi-compiler), which tsb does not support'
  if (value === null) return 'it exports null'
  if (typeof value.then === 'function') return 'it returns a Promise, which tsb does not support'
  return `it exports a ${typeof value}`
}

function withPageHostname(config, file) {
  const unsupported = (reason) => new Error(`tsb: cannot point the HMR client of ${file} at the page hostname: ${reason}`)
  if (config === null || typeof config !== 'object' || Array.isArray(config) || typeof config.then === 'function') {
    throw unsupported(describeShape(config))
  }
  const devServer = config.devServer ?? {}
  if (devServer.client === false) throw unsupported('devServer.client is false, so there is no HMR client to point')
  const client = devServer.client ?? {}
  if (typeof client.webSocketURL === 'string') throw unsupported('devServer.client.webSocketURL is a string; use an object')
  const webSocketURL = client.webSocketURL ?? {}
  return { ...config, devServer: { ...devServer, client: { ...client, webSocketURL: { ...webSocketURL, hostname: ANY_ADDRESS } } } }
}

const isModuleNamespace = (value) => Object.prototype.toString.call(value) === '[object Module]' || value?.__esModule === true

const configFile = path.join(process.cwd(), 'rspack.config.js')
const loaded = require(configFile)
const remoteConfig = isModuleNamespace(loaded) && 'default' in loaded ? loaded.default : loaded

module.exports =
  typeof remoteConfig === 'function'
    ? (...args) => withPageHostname(remoteConfig(...args), configFile)
    : withPageHostname(remoteConfig, configFile)
