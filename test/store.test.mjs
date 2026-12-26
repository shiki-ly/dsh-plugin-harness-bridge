import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { Store } from '../lib/store.mjs'
import { mapSessionSummary, snapshotFromFrame } from '../lib/host.mjs'

async function tempStore() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-store-'))
  const store = new Store({
    stateDir: dir,
    gatewayName: 'Test Mac',
    mode: 'persistent',
    pairingTtlMs: 60000,
    defaultScopes: ['talk', 'decide', 'files.read', 'notify']
  })
  await store.load()
  return { store, dir }
}

test('pairing codes are one-shot and expire', async () => {
  const { store } = await tempStore()
  const pairing = store.createPairing({ scopes: ['talk', 'decide'], deviceName: 'Pixel' })
  assert.ok(pairing.code.length > 20)
  const consumed = store.consumePairing(pairing.code)
  assert.equal(consumed.deviceName, 'Pixel')
  assert.deepEqual(consumed.scopes, ['talk', 'decide'])
  assert.equal(store.consumePairing(pairing.code), undefined)
  const expired = store.createPairing({ ttlMs: -1 })
  assert.equal(store.consumePairing(expired.code), undefined)
})

test('device tokens are hashed, resolved and revoked', async () => {
  const { store } = await tempStore()
  const created = await store.createDevice({ deviceId: 'dev-1', name: 'Phone', platform: 'android', scopes: ['talk'] })
  assert.equal(created.device.id, 'dev-1')
  assert.equal(created.device.name, 'Phone')
  assert.equal(created.device.tokenHash.length, 64)
  assert.ok(!JSON.stringify(store.state).includes(created.token))
  assert.equal(store.findByToken(created.token)?.id, 'dev-1')
  assert.equal(store.findByToken('wrong'), undefined)
  assert.equal(store.publicDevices()[0].tokenHash, undefined)
  assert.equal(await store.revokeDevice('dev-1'), true)
  assert.equal(store.findByToken(created.token), undefined)
})

test('session summary is mapped to the mobile wire shape', () => {
  const mapped = mapSessionSummary({
    sessionId: 's1',
    updatedAt: 123,
    running: true,
    blank: false,
    cwd: '/Users/me/code/app',
    projections: {
      asOfSeq: 9,
      values: { title: 'Hello', agentPreset: 'standard', sessionStats: { turns: 3 } }
    }
  })
  assert.equal(mapped.sessionId, 's1')
  assert.equal(mapped.running, true)
  assert.equal(mapped.projections.asOfSeq, 9)
  assert.equal(mapped.projections.values.title, 'Hello')
  assert.equal(mapped.projections.values.sessionStats.turns, 3)
})

test('snapshot maps records to events and computes the page cursor', () => {
  const snapshot = snapshotFromFrame({
    type: 'snapshot',
    cursor: 7,
    hasMore: true,
    records: [
      { type: 'event', event: { type: 'user/message', seq: 5, time: 1, data: { text: 'hi' } } },
      { type: 'event', event: { type: 'assistant/message', seq: 7, time: 2, data: { text: 'ok' } } }
    ],
    projections: { asOfSeq: 7, values: { title: 't' } },
    assistantStream: { revision: 2 }
  })
  assert.equal(snapshot.cursor, 7)
  assert.equal(snapshot.events.length, 2)
  assert.equal(snapshot.events[0].seq, 5)
  assert.equal(snapshot.nextBeforeSeq, 4)
  assert.equal(snapshot.assistantStream.revision, 2)
})

test('mode change persists and rejects unknown modes', async () => {
  const { store } = await tempStore()
  await store.setMode('temporary')
  assert.equal(store.mode, 'temporary')
  await assert.rejects(() => store.setMode('on'), /unsupported gateway mode/)
})

test('auto-approval rules match exact names and trailing wildcards', async () => {
  const { store } = await tempStore()
  const exact = await store.createRule({ name: 'reads', tool: 'read_file' })
  const prefix = await store.createRule({ name: 'mcp files', tool: 'mcp__files__*' })
  assert.equal(store.matchRule('read_file')?.id, exact.id)
  assert.equal(store.matchRule('read_file_extra'), undefined)
  assert.equal(store.matchRule('mcp__files__read')?.id, prefix.id)
  assert.equal(store.matchRule('mcp__shell__run'), undefined)
  assert.equal(await store.deleteRule(exact.id), true)
  assert.equal(store.matchRule('read_file'), undefined)
  await assert.rejects(() => store.createRule({ tool: 'bad tool name' }), /tool must be a tool name/)
  const persisted = JSON.parse(await fsp.readFile(path.join(store.stateDir, 'state.json'), 'utf8'))
  assert.equal(persisted.rules.length, 1)
})

test('audit queries filter by action, result and free text', async () => {
  const { store } = await tempStore()
  await store.audit({ actor: 'gateway', deviceName: 'Phone', action: 'scope.denied', target: 'talk', result: 'denied' })
  await store.audit({ actor: 'local-panel', action: 'device.paired', target: 'talk', result: 'ok' })
  assert.equal(store.queryAudit({ action: 'scope.denied' }).length, 1)
  assert.equal(store.queryAudit({ result: 'ok' }).length, 1)
  assert.equal(store.queryAudit({ q: 'phone' }).length, 1)
  assert.equal(store.queryAudit({ q: 'nothing' }).length, 0)
  assert.ok(store.auditActions().includes('scope.denied'))
})
