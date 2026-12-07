import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { redactEvidence } from './redactEvidence.mts'

describe('redactEvidence', () => {
  it('redacts secret query param values and keeps the rest of the URL', () => {
    assert.equal(
      redactEvidence('wss://sfu.example/?eventClaim=abc.def&roomKey=k1&keep=1'),
      'wss://sfu.example/?eventClaim=REDACTED&roomKey=REDACTED&keep=1',
    )
    assert.equal(redactEvidence('ws://localhost:8008/storybook-server-channel?token=4d121e25-96a0'), 'ws://localhost:8008/storybook-server-channel?token=REDACTED')
  })

  it('stops a param value at a JSON string quote', () => {
    assert.equal(redactEvidence('{"url":"ws://h/?token=abc"}'), '{"url":"ws://h/?token=REDACTED"}')
  })

  it('redacts bare JWTs', () => {
    assert.equal(redactEvidence('claim eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln_-x done'), 'claim REDACTED done')
  })

  it('replaces the absolute temp worktree prefix', () => {
    assert.equal(
      redactEvidence('/var/folders/tf/dw9v772j1gx/T//tsb-e2e.xuzoIK/wt-b/remotes/a.tsx'),
      '<tmp>/wt-b/remotes/a.tsx',
    )
  })

  it('leaves unrelated text alone', () => {
    const text = 'http://localhost:9000/telehealth-remote/main.js tokenizer=1'
    assert.equal(redactEvidence(text), text)
  })
})
