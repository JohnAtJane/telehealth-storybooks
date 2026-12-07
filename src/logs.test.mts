import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { logPosition, readLogSince, rotateIfFull, rotatingLog } from './logs.mts'

let dir: string
let file: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-log-'))
  file = path.join(dir, 'router.log')
})

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('rotatingLog', () => {
  it('appends lines owner-only', () => {
    const log = rotatingLog(file, 1000)
    log('one')
    log('two')
    assert.equal(fs.readFileSync(file, 'utf8'), 'one\ntwo\n')
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  })

  it('moves a full log to router.log.1, replacing the previous one', () => {
    fs.writeFileSync(`${file}.1`, 'oldest\n')
    const log = rotatingLog(file, 10)
    log('0123456789')
    log('next')
    assert.equal(fs.readFileSync(`${file}.1`, 'utf8'), '0123456789\n')
    assert.equal(fs.readFileSync(file, 'utf8'), 'next\n')
  })
})

describe('rotateIfFull', () => {
  it('leaves a small or missing log alone', () => {
    rotateIfFull(file, 10)
    fs.writeFileSync(file, 'tiny')
    rotateIfFull(file, 10)
    assert.equal(fs.readFileSync(file, 'utf8'), 'tiny')
    assert.equal(fs.existsSync(`${file}.1`), false)
  })
})

describe('readLogSince', () => {
  it('reads what was appended after a recorded position', () => {
    fs.writeFileSync(file, 'old\n')
    const position = logPosition(file)
    fs.appendFileSync(file, 'é new\n')
    assert.equal(readLogSince(file, position), 'é new\n')
  })

  it('starts from the beginning of a log that did not exist yet', () => {
    const position = logPosition(file)
    fs.writeFileSync(file, 'first\n')
    assert.equal(readLogSince(file, position), 'first\n')
  })

  it('reads the rotated log from the position, then the current log, when the log rotated once since', () => {
    fs.writeFileSync(file, '0123456789')
    const position = logPosition(file)
    fs.appendFileSync(file, 'before rotation\n')
    fs.renameSync(file, `${file}.1`)
    fs.writeFileSync(file, 'after\n')
    assert.equal(readLogSince(file, position), 'before rotation\nafter\n')
  })

  it('throws instead of guessing when the log rotated more than once', () => {
    fs.writeFileSync(file, '0123456789')
    const position = logPosition(file)
    for (const text of ['a much longer second log\n', 'third\n']) {
      fs.renameSync(file, `${file}.1`)
      fs.writeFileSync(file, text)
    }
    assert.throws(() => readLogSince(file, position), /rotated more than once/)
  })

  it('throws when the log cannot be read', () => {
    fs.writeFileSync(file, 'x')
    const position = logPosition(file)
    fs.rmSync(file)
    assert.throws(() => readLogSince(file, position), /cannot read/)
  })
})
