// Preloaded through NODE_OPTIONS into the remote's processes: servers that name no host (the DTS
// types broker and worker) bind 127.0.0.1 instead of every interface.
const net = require('node:net')

const LOOPBACK = '127.0.0.1'

const isPort = (value) => typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))

const isPlainObject = (value) => {
  if (typeof value !== 'object' || value === null) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const namesNoAddress = (options) => options.host == null && options.path == null && options.handle == null && options.fd == null && !('_handle' in options)

function withLoopbackHost(args) {
  const [first, second] = args
  if (args.length === 0 || typeof first === 'function') return [0, LOOPBACK, ...args]
  if (isPort(first)) return typeof second === 'string' ? args : [first, LOOPBACK, ...args.slice(1)]
  if (isPlainObject(first) && namesNoAddress(first)) return [{ ...first, host: LOOPBACK }, ...args.slice(1)]
  return args
}

const listen = net.Server.prototype.listen
if (!listen.tsbLoopback) {
  const loopbackListen = function (...args) {
    return listen.apply(this, withLoopbackHost(args))
  }
  loopbackListen.tsbLoopback = true
  net.Server.prototype.listen = loopbackListen
}

module.exports = { withLoopbackHost, LOOPBACK }
