#!/usr/bin/env node
/**
 * Live end-to-end check against a running desktop bridge.
 *
 * Acts as the phone: pairs on the loopback panel API, connects over the LAN
 * gateway, lists sessions, creates one, subscribes, sends a prompt and waits
 * for the turn to settle. Prints one line per step and exits non-zero on the
 * first failure.
 *
 *   node scripts/live-check.mjs [--port 3085] [--no-send] [--cleanup]
 *
 * `--cleanup` revokes the device it just paired. The test session is left in
 * dsh on purpose (it is a real conversation), so reruns are cheap.
 */
import process from 'node:process'

const args = new Set(process.argv.slice(2))
const portArg = process.argv.indexOf('--port')
const PORT = portArg > 0 ? Number(process.argv[portArg + 1]) : 3085
const SEND = !args.has('--no-send')
const CLEANUP = args.has('--cleanup')
const BASE = `http://127.0.0.1:${PORT}`

function log(step, detail) {
  console.log(`[live] ${step}${detail === undefined ? '' : ` · ${detail}`}`)
}

function fail(step, detail) {
  console.error(`[live] FAIL ${step}${detail === undefined ? '' : ` · ${detail}`}`)
  process.exitCode = 1
  throw new Error(`${step}: ${detail ?? ''}`)
}

async function api(pathname, init) {
  const response = await fetch(`${BASE}${pathname}`, init)
  const text = await response.text()
  let value
  try {
    value = JSON.parse(text)
  } catch {
    value = text
  }
  if (!response.ok) fail(pathname, `${response.status} ${text.slice(0, 200)}`)
  return value
}

async function main() {
  const { default: WebSocket } = await import('ws')
  const status = await api('/api/status')
  log('status', `mode=${status.mode} port=${status.port} sessions ok`)

  const pairing = await api('/api/pairing', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceName: 'live-check', scopes: ['talk', 'decide', 'files.read', 'notify'] })
  })
  log('pairing', `${pairing.payload.publicUrl} scopes=${pairing.payload.scopesOffered.join(',')}`)

  const deviceId = `live-check-${Date.now()}`
  const ws = new WebSocket(pairing.payload.publicUrl.replace(/192\.168\.\d+\.\d+/, '127.0.0.1'), ['dsh-mobile-v1', `dsh-pair.${pairing.payload.pairingCode}`], {
    headers: { 'X-DSH-Device-ID': deviceId, 'X-DSH-Device-Platform': 'macos-live-check' }
  })
  const inbox = []
  const waiters = []
  ws.on('message', (data) => {
    let frame
    try { frame = JSON.parse(data.toString('utf8')) } catch { return }
    inbox.push(frame)
    for (const waiter of [...waiters]) {
      if (waiter.match(frame)) {
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.resolve(frame)
      }
    }
  })
  const opened = new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  ws.on('unexpected-response', (_request, response) => {
    let body = ''
    response.on('data', (chunk) => { body += chunk })
    response.on('end', () => fail('upgrade', `${response.statusCode} ${body}`))
  })
  const waitFor = (match, timeoutMs = 15000) => {
    const existing = inbox.find(match)
    if (existing !== undefined) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const waiter = { match, resolve }
      waiters.push(waiter)
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter)
        if (index >= 0) waiters.splice(index, 1)
        reject(new Error(`timed out waiting for ${String(match)}`))
      }, timeoutMs)
      const done = waiter.resolve
      waiter.resolve = (frame) => { clearTimeout(timer); done(frame) }
    })
  }

  await opened
  const paired = await waitFor((frame) => frame.kind === 'paired', 8000)
  const hello = await waitFor((frame) => frame.kind === 'hello', 8000)
  log('paired', `token=${String(paired.token).length} chars device=${paired.device.id}`)
  log('hello', `protocol=${hello.protocol} dsh=${hello.dshVersion} scopes=${hello.scopes.join(',')}`)

  ws.send(JSON.stringify({ type: 'sessions' }))
  const sessions = await waitFor((frame) => frame.kind === 'sessions', 20000)
  log('sessions', `${sessions.items.length} items`)

  ws.send(JSON.stringify({ type: 'session-create' }))
  const created = await waitFor((frame) => frame.kind === 'session-created', 15000)
  const sessionId = created.sessionId
  log('session', sessionId)

  ws.send(JSON.stringify({ type: 'subscribe', sessionId, assistantStream: true }))
  await waitFor((frame) => frame.kind === 'subscribed' && frame.sessionId === sessionId, 8000)
  const snapshot = await waitFor((frame) => frame.kind === 'session-snapshot' && frame.sessionId === sessionId, 20000)
  log('snapshot', `cursor=${snapshot.cursor} events=${snapshot.events.length}`)

  ws.send(JSON.stringify({ type: 'history', sessionId, maxMessages: 5 }))
  const history = await waitFor((frame) => frame.kind === 'history' && frame.sessionId === sessionId, 20000)
  log('history', `cursor=${history.cursor} events=${history.events.length}`)

  if (SEND) {
    inbox.length = 0
    ws.send(JSON.stringify({ type: 'message', sessionId, text: 'Reply with exactly: BRIDGE-LIVE-OK' }))
    const sent = await waitFor((frame) => frame.kind === 'sent', 15000)
    log('sent', `mode=${sent.mode}`)
    const settled = await waitFor((frame) => {
      if (frame.kind === 'assistant-stream') return false
      const event = frame.event
      if (event?.type === 'turn/end' || event?.type === 'turn-end') return true
      if (frame.kind === 'error') return true
      return false
    }, 180000)
    if (settled.kind === 'error') fail('turn', `${settled.code} ${settled.message}`)
    const end = settled.event
    log('turn', `seq=${end.seq} reason=${JSON.stringify(end.data?.reason ?? end.data?.status ?? 'unknown')}`)
    const text = [...inbox]
      .filter((frame) => frame.kind === 'assistant-stream')
      .map((frame) => JSON.stringify(frame.frame))
      .join(' ')
      .slice(0, 200)
    if (text.length > 0) log('stream', text)
  }

  ws.send(JSON.stringify({ type: 'unsubscribe', sessionId }))
  await new Promise((resolve) => setTimeout(resolve, 200))
  ws.close(1000, 'live-check done')

  if (CLEANUP) {
    await api(`/api/devices/${encodeURIComponent(deviceId)}/revoke`, { method: 'POST', body: '{}' })
    log('cleanup', `revoked ${deviceId}`)
  }
  log('done', 'all live checks passed')
}

main().catch((error) => {
  console.error(`[live] ${error?.message ?? error}`)
  process.exit(process.exitCode || 1)
})
