import fs from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { tsbHome } from './state.mts'

export const LOG_MAX_BYTES = 5 * 1024 * 1024

export const routerLogFile = () => path.join(tsbHome(), 'router.log')

export const logFileOf = (slug: string) => path.join(tsbHome(), 'logs', `${slug}.log`)

export function rotateIfFull(file: string, maxBytes = LOG_MAX_BYTES): void {
  let size: number
  try {
    size = fs.statSync(file).size
  } catch {
    return
  }
  if (size >= maxBytes) fs.renameSync(file, `${file}.1`)
}

export function rotatingLog(file: string, maxBytes = LOG_MAX_BYTES): (line: string) => void {
  return (line) => {
    rotateIfFull(file, maxBytes)
    fs.appendFileSync(file, `${line}\n`, { mode: 0o600 })
  }
}

export type LogPosition = { ino: number | null; size: number }

function statOrNull(file: string): fs.Stats | null {
  try {
    return fs.statSync(file)
  } catch {
    return null
  }
}

export function logPosition(file: string): LogPosition {
  const stats = statOrNull(file)
  return stats ? { ino: stats.ino, size: stats.size } : { ino: null, size: 0 }
}

function readFrom(file: string, offset: number): string {
  try {
    return fs.readFileSync(file).subarray(offset).toString('utf8')
  } catch (error) {
    throw new Error(`cannot read ${file}: ${(error as Error).message}`)
  }
}

export function readLogSince(file: string, position: LogPosition): string {
  const current = statOrNull(file)
  if (position.ino === null || current?.ino === position.ino) return readFrom(file, position.ino === null ? 0 : position.size)
  const rotatedOnce = statOrNull(`${file}.1`)?.ino === position.ino
  if (!rotatedOnce && !current) throw new Error(`cannot read ${file}: it no longer exists`)
  if (!rotatedOnce) {
    throw new Error(`${file} rotated more than once since byte ${position.size}, so part of it is lost`)
  }
  return readFrom(`${file}.1`, position.size) + (current ? readFrom(file, 0) : '')
}

// The spawn-time stdout/stderr fd keeps pointing at the rotated log after a rotation, so all output goes through the log.
export function redirectOutput(log: (line: string) => void): void {
  let logging = false
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream) as (text: string) => boolean
    const decoder = new StringDecoder('utf8')
    let pending = ''
    const emit = (line: string) => {
      if (logging) return void original(`${line}\n`)
      logging = true
      try {
        log(line)
      } catch {
        original(`${line}\n`)
      } finally {
        logging = false
      }
    }
    stream.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) => {
      pending += typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk))
      const lines = pending.split('\n')
      pending = lines.pop()!
      for (const line of lines) emit(line)
      const done = typeof encoding === 'function' ? encoding : callback
      if (done) process.nextTick(done)
      return true
    }) as typeof stream.write
    process.once('exit', () => {
      const rest = pending + decoder.end()
      if (rest) emit(rest)
    })
  }
}
