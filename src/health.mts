import http from 'node:http'

export const HEALTH_PATH = '/__tsb/health'
const DEFAULT_TIMEOUT_MS = 2000
const FREE_CODES = new Set(['ECONNREFUSED', 'EADDRNOTAVAIL'])

export type RouterHealth = { state: 'tsb'; pid: number } | { state: 'busy' } | { state: 'free' }

export type ProbeRouterOptions = { host?: string; timeoutMs?: number }

function parseHealth(status: number | undefined, body: string): RouterHealth {
  try {
    const parsed = JSON.parse(body) as { ok?: unknown; pid?: unknown }
    if (status === 200 && parsed.ok === true && Number.isInteger(parsed.pid)) return { state: 'tsb', pid: parsed.pid as number }
  } catch {}
  return { state: 'busy' }
}

export function probeRouter(port: number, { host = '127.0.0.1', timeoutMs = DEFAULT_TIMEOUT_MS }: ProbeRouterOptions = {}): Promise<RouterHealth> {
  return new Promise((resolve) => {
    const request = http.get({ host, port, path: HEALTH_PATH, timeout: timeoutMs, agent: false }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => (body += chunk))
      response.on('end', () => resolve(parseHealth(response.statusCode, body)))
      response.on('error', () => resolve({ state: 'busy' }))
    })
    request.on('timeout', () => request.destroy(new Error('timeout')))
    request.on('error', (error: NodeJS.ErrnoException) => resolve(FREE_CODES.has(error.code ?? '') ? { state: 'free' } : { state: 'busy' }))
  })
}
