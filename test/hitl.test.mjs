import test from 'node:test'
import assert from 'node:assert/strict'
import { createHitl } from '../lib/hitl.mjs'

function harness({ decide = true, rule } = {}) {
  const listeners = new Map()
  const frames = []
  const sent = []
  const audits = []
  const gateway = {
    hasScope: () => decide,
    broadcast: (frame) => frames.push(frame),
    send: (_client, frame) => sent.push(frame)
  }
  const ctx = {
    on: (name, listener) => { listeners.set(name, listener) }
  }
  const store = {
    log: () => {},
    matchRule: () => rule,
    audit: async (entry) => { audits.push(entry) }
  }
  const hitl = createHitl({ ctx, gateway, store })
  return { hitl, frames, sent, audits, listeners, gateway }
}

const never = () => new Promise(() => {})

test('approval request races mobile against the rest of the waterfall', async () => {
  const { hitl, frames, listeners } = harness()
  const listener = listeners.get('approval/request')
  const pending = listener.call({}, {
    agent: { id: 's1' },
    toolName: 'bash',
    callId: 'c1',
    reason: 'needs approval',
    signal: new AbortController().signal
  }, never)
  const requested = frames.find((frame) => frame.kind === 'approval-requested')
  assert.ok(requested)
  assert.equal(requested.sessionId, 's1')
  const result = hitl.approve(requested.rpcId, 'allowed-once')
  assert.equal(result.accepted, true)
  assert.equal(await pending, 'allowed-once')
  const resolved = frames.find((frame) => frame.kind === 'approval-resolved')
  assert.equal(resolved.outcome, 'allowed-once')
})

test('approval delegates when no device has the decide scope', async () => {
  const { frames, listeners } = harness({ decide: false })
  const listener = listeners.get('approval/request')
  const result = await listener.call({}, {
    agent: { id: 's1' },
    toolName: 'bash',
    signal: new AbortController().signal
  }, async () => 'rejected')
  assert.equal(result, 'rejected')
  assert.equal(frames.length, 0)
})

test('question request returns the answer batch and resolves', async () => {
  const { hitl, frames, listeners } = harness()
  const listener = listeners.get('user-questions/request')
  const questions = [{ id: 'q1', question: 'Pick one', options: [{ label: 'A' }] }]
  const pending = listener.call({}, {
    agent: { id: 's2' },
    questions,
    signal: new AbortController().signal
  }, never)
  const requested = frames.find((frame) => frame.kind === 'question-requested')
  assert.ok(requested)
  const result = hitl.answer(requested.rpcId, [{ id: 'q1', selected: ['A'] }])
  assert.equal(result.accepted, true)
  const answer = await pending
  assert.deepEqual(answer.answers, [{ id: 'q1', selected: ['A'] }])
  assert.equal(frames.find((frame) => frame.kind === 'question-resolved').outcome, 'answered')
})

test('invalid answers are rejected without settling the request', async () => {
  const { hitl, frames, listeners } = harness()
  const listener = listeners.get('user-questions/request')
  const questions = [{ id: 'q1', question: 'Pick one', options: [{ label: 'A' }] }]
  const pending = listener.call({}, {
    agent: { id: 's2' },
    questions,
    signal: new AbortController().signal
  }, never)
  const requested = frames.find((frame) => frame.kind === 'question-requested')
  const result = hitl.answer(requested.rpcId, [])
  assert.equal(result.accepted, false)
  assert.equal(result.reason, 'invalid-answers')
  hitl.cancelQuestion(requested.rpcId)
  await assert.rejects(() => pending, /ASK_CANCELLED/)
})

test('replay sends pending requests with replay=true', () => {
  const { hitl, listeners, sent } = harness()
  const listener = listeners.get('approval/request')
  listener.call({}, {
    agent: { id: 's1' },
    toolName: 'bash',
    signal: new AbortController().signal
  }, never)
  hitl.replay({ scopes: ['decide'] })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].kind, 'approval-requested')
  assert.equal(sent[0].replay, true)
})

test('a matching auto-approval rule returns allowed-once without a card', async () => {
  const { frames, audits, listeners } = harness({ rule: { id: 'r1', name: 'read only', tool: 'read_file' } })
  const listener = listeners.get('approval/request')
  const result = await listener.call({}, {
    agent: { id: 's1' },
    toolName: 'read_file',
    callId: 'c9',
    signal: new AbortController().signal
  }, async () => 'rejected')
  assert.equal(result, 'allowed-once')
  assert.equal(frames.length, 0)
  assert.equal(audits.length, 1)
  assert.equal(audits[0].action, 'approval.auto')
  assert.equal(audits[0].detail.ruleId, 'r1')
})

test('auto-approval rules apply even with no decide device online', async () => {
  const { frames, listeners } = harness({ decide: false, rule: { id: 'r2', name: 'read only', tool: 'read_file' } })
  const listener = listeners.get('approval/request')
  const result = await listener.call({}, {
    agent: { id: 's1' },
    toolName: 'read_file',
    signal: new AbortController().signal
  }, async () => 'rejected')
  assert.equal(result, 'allowed-once')
  assert.equal(frames.length, 0)
})
