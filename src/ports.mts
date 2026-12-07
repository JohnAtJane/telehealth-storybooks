import net from 'node:net'
import type { AddressInfo } from 'node:net'

function listenOnEphemeralPort(): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, () => resolve(server))
  })
}

// 9000 is the router (and the reverse proxy of `pnpm start`); 8008 is the Storybook of `pnpm start`.
const RESERVED_PORTS: readonly number[] = [9000, 8008]

export const isReservedPort = (port: number) => RESERVED_PORTS.includes(port)

const close = (server: net.Server) => new Promise<void>((resolve) => server.close(() => resolve()))

export async function freePorts(n: number): Promise<number[]> {
  const servers: net.Server[] = []
  try {
    for (let i = 0; i < n; i++) servers.push(await listenOnEphemeralPort())
    return servers.map((server) => (server.address() as AddressInfo).port)
  } finally {
    await Promise.all(servers.map(close))
  }
}

const LOOPBACK_AND_WILDCARD_HOSTS = ['127.0.0.1', '::1', '0.0.0.0', '::']
const NO_SUCH_ADDRESS = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT'])

function canBind(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', (error: NodeJS.ErrnoException) => resolve(NO_SUCH_ADDRESS.has(error.code ?? '')))
    server.listen({ port, host, ipv6Only: host === '::' }, () => server.close(() => resolve(true)))
  })
}

export async function isPortFree(port: number): Promise<boolean> {
  for (const host of LOOPBACK_AND_WILDCARD_HOSTS) if (!(await canBind(port, host))) return false
  return true
}
