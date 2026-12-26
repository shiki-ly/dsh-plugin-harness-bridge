#!/usr/bin/env node
/**
 * Live approval check against a running desktop bridge.
 *
 * Warms a fresh session, switches it to `workspace-write`, then asks the model
 * to escalate a bash call to `danger-full-access`. The bridge should broadcast
 * `approval-requested`; this script answers from the "phone" side and verifies
 * the turn continues and the command actually ran.
 *
 *   node scripts/live-approval.mjs [--port 3085] [--reject] [--cleanup]
 *
 * `--reject` answers `rejected` instead (the command must NOT run).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

const args = new Set(process.argv.slice(2))
const portArg = process.argv.indexOf('--port')
const PORT = portArg > 0 ? Number(process.argv[portArg + 1]) : 3085
const REJECT = args.has('--reject')
const CLEANUP = args.has('--cleanup')
const BASE = `http://127.0.0.1:${PORT}`
const TARGET = path.join(os.homedir(), 'harness-bridge-approval.txt')

function log(step, detail) {
  console.log(`[approval] ${step}${detail === undefined ? '' : ` · ${detail}`}`)
}

function fail(step, detail) {
  console.error(`[approval] FAIL ${step}${detail === undefined ? '' : ` · ${detail}`}`)
  process.exitCode = 1
  throw new Error(`${step}: ${detail ?? ''}`)
}

async function api(pathname, init) {
  const response = await fetch(`${BASE}${pathname}`, init)
  const text = await response.text()
  if (!response.ok) fail(pathname, `${response.status} ${text.slice(0, 200)}`)
  return JSON.parse(text)
}

async function main() {
  const { default: WebSocket } = await import('ws')
  fs.rmSync(TARGET, { force: true })
  const pairing = await api('/api/pairing', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceName: 'live-approval', scopes: ['talk', 'decide'] })
  })
  const deviceId = `live-approval-${Date.now()}`
  const ws = new WebSocket(pairing.payload.publicUrl.replace(/192\.168\.\d+\.\d+/, '127.0.0.1'), ['dsh-mobile-v1', `dsh-pair.${pairing.payload.pairingCode}`], {
    headers: { 'X-DSH-Device-ID': deviceId, 'X-DSH-Device-Platform': 'macos-live-approval' }
  })
  const inbox = []
  const waiters = []
  ws.on('message', (data) => {
    let frame
    try { frame = JSON.parse(data.toString('utf8')) } catch { return }
    for (const waiter of [...waiters]) {
      if (waiter.match(frame)) {
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.resolve(frame)
        return
      }
    }
    inbox.push(frame)
  })
  const waitFor = (match, timeoutMs, label) => {
    const index = inbox.findIndex(match)
    if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0])
    return new Promise((resolve, reject) => {
      const waiter = { match, resolve }
      waiters.push(waiter)
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter)
        if (index >= 0) waiters.splice(index, 1)
        reject(new Error(`timed out waiting for ${label ?? String(match)}`))
      }, timeoutMs)
      const done = waiter.resolve
      waiter.resolve = (frame) => { clearTimeout(timer); done(frame) }
    })
  }
  ws.on('unexpected-response', (_request, response) => {
    let body = ''
    response.on('data', (chunk) => { body += chunk })
    response.on('end', () => fail('upgrade', `${response.statusCode} ${body}`))
  })
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  await waitFor((frame) => frame.kind === 'hello', 8000, 'hello')
  log('paired', deviceId)

  ws.send(JSON.stringify({ type: 'session-create' }))
  const created = await waitFor((frame) => frame.kind === 'session-created', 15000, 'session-created')
  const sessionId = created.sessionId
  log('session', sessionId)
  ws.send(JSON.stringify({ type: 'subscribe', sessionId, assistantStream: true }))
  await waitFor((frame) => frame.kind === 'subscribed', 8000, 'subscribed')

  // The command service resolves a live agent; one ordinary turn materializes it.
  ws.send(JSON.stringify({ type: 'message', sessionId, text: 'Reply with exactly OK' }))
  await waitFor((frame) => frame.event?.type === 'turn/end' && frame.sessionId === sessionId, 120000, 'warm-up turn/end')
  log('warm-up', 'turn completed')

  ws.send(JSON.stringify({
    type: 'hb', id: 'perm', method: 'session.command',
    params: { sessionId, line: '/permission workspace-write' },
    idempotencyKey: `perm-${sessionId}`
  }))
  const perm = await waitFor((frame) => frame.kind === 'hb.result' && frame.id === 'perm', 15000, 'permission command')
  log('permission', JSON.stringify(perm.result?.result ?? perm.result).slice(0, 200))

  const prompt = 'Use the bash tool to run exactly: `touch ' + TARGET + '`. The sandbox may block it; if it does, request the escalation to danger-full-access. Do not use any other tool.'
  ws.send(JSON.stringify({ type: 'message', sessionId, text: prompt }))

  const requested = await waitFor((frame) => frame.kind === 'approval-requested' && frame.sessionId === sessionId, 180000, 'approval-requested')
  log('requested', `tool=${requested.toolName} reason=${requested.reason || requested.displayReason || ''}`.slice(0, 240))

  const outcome = REJECT ? 'rejected' : 'allowed-once'
  ws.send(JSON.stringify({ type: 'approval-response', rpcId: requested.rpcId, sessionId, approvalId: requested.approvalId, outcome }))
  const receipt = await waitFor((frame) => frame.kind === 'approval-response' && frame.rpcId === requested.rpcId, 10000, 'approval-response')
  if (receipt.accepted !== true) fail('answer', JSON.stringify(receipt))
  log('answer', `accepted=${receipt.accepted} outcome=${outcome}`)
  const resolved = await waitFor((frame) => frame.kind === 'approval-resolved' && frame.rpcId === requested.rpcId, 10000, 'approval-resolved')
  log('resolved', resolved.outcome)

  const settled = await waitFor((frame) => frame.event?.type === 'turn/end' && frame.sessionId === sessionId, 180000, 'turn/end')
  log('turn', `reason=${JSON.stringify(settled.event.data?.reason ?? {})}`)
  const exists = fs.existsSync(TARGET)
  log('file', `${TARGET} ${exists ? 'exists' : 'absent'}`)
  if (REJECT && exists) fail('reject', 'the command ran even though the approval was rejected')
  if (!REJECT && !exists) fail('approve', 'the command did not run after allowed-once')

  ws.close(1000, 'live-approval done')
  fs.rmSync(TARGET, { force: true })
  if (CLEANUP) {
    await api(`/api/devices/${encodeURIComponent(deviceId)}/revoke`, { method: 'POST', body: '{}' })
    log('cleanup', `revoked ${deviceId}`)
  }
  log('done', `approval round-trip passed (${outcome})`)
}

main().catch((error) => {
  console.error(`[approval] ${error?.message ?? error}`)
  process.exit(process.exitCode || 1)
})
