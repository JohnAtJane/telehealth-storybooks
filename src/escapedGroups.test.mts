import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { listeningPorts } from './escapedGroups.mts'

const answering = (out: string | null) => () => out

describe('listeningPorts', () => {
  it('reads TCP listeners and ignores connected sockets and other protocols', () => {
    const out = ['p10', 'fcwd', 'n/w', 'f20', 'PTCP', 'n*:16322', 'f21', 'PTCP', 'n127.0.0.1:5000->127.0.0.1:16322', 'f22', 'PUDP', 'n*:5353', ''].join('\n')
    assert.deepEqual(listeningPorts([10], answering(out)), [16322])
  })

  it('is unknown when any pid is missing from the listing', () => {
    assert.equal(listeningPorts([10, 11], answering('p10\nfcwd\nn/w\n')), 'unknown')
    assert.equal(listeningPorts([10], answering('')), 'unknown')
  })

  it('is unknown for an empty pid list, never "listens on nothing"', () => {
    assert.equal(listeningPorts([], answering('')), 'unknown')
  })

  it('is unknown when lsof times out', () => {
    assert.equal(listeningPorts([10], answering(null)), 'unknown')
  })
})
