const ESCAPEE = `
const net = require('node:net')
if (process.env.ESCAPEE_LISTEN) {
  net.createServer((socket) => socket.on('error', () => {})).listen(0, '127.0.0.1', function () { console.log(this.address().port) })
} else console.log(0)
setInterval(() => {}, 1e3)
`

export const SPAWN_ESCAPEE = `
function spawnEscapee(listen, onReady) {
  const escapee = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(ESCAPEE)}], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, ESCAPEE_LISTEN: listen ? '1' : '' },
  })
  escapee.stdout.once('data', (chunk) => onReady('escapee ' + escapee.pid + ' ' + String(chunk).trim()))
}
`

export const ESCAPING_LEADER = `
${SPAWN_ESCAPEE}
spawnEscapee(process.env.ESCAPEE_LISTEN, (line) => console.log(line))
setInterval(() => {}, 1e3)
`

export type Escapee = { pid: number; port: number }

export const parseEscapee = (text: string): Escapee | null => {
  const match = text.match(/escapee (\d+) (\d+)/)
  return match ? { pid: Number(match[1]), port: Number(match[2]) } : null
}
