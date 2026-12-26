#!/usr/bin/env node
/**
 * Live HITL check: makes a real agent call `ask_user`, answers from the
 * "phone" side over the gateway, and verifies the turn continues and settles.
 *
 *   node scripts/live-hitl.mjs [--port 3085] [--cleanup]
 *
 * Requires a working provider on the desktop side. The device is left paired
 * unless `--cleanup` is passed.
 */
import process from 'node:process'

const args = new Set(process.argv.slice(2))
const portArg = process.argv.indexOf('--port')
const PORT = portArg > 0 ? Number(process.argv[portArg + 1]) : 3085
const CLEANUP = args.has('--cleanup')
const BASE = `http://127.0.0.1:${PORT}`

function log(step, detail) {
  console.log(`[hitl] ${step}${detail === undefined ? '' : ` · ${detail}`}`)
}

function fail(step, detail) {
  console.error(`[hitl] FAIL ${step}${detail === undefined ? '' : ` · ${detail}`}`)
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
  const pairing = await api('/api/pairing', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceName: 'live-hitl', scopes: ['talk', 'decide'] })
  })
  const deviceId = `live-hitl-${Date.now()}`
  const ws = new WebSocket(pairing.payload.publicUrl.replace(/192\.168\.\d+\.\d+/, '127.0.0.1'), ['dsh-mobile-v1', `dsh-pair.${pairing.payload.pairingCode}`], {
    headers: { 'X-DSH-Device-ID': deviceId, 'X-DSH-Device-Platform': 'macos-live-hitl' }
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
  const waitFor = (match, timeoutMs, label) => {
    const existing = inbox.find(match)
    if (existing !== undefined) return Promise.resolve(existing)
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
  await waitFor((frame) => frame.kind === 'paired', 8000, 'paired')
  await waitFor((frame) => frame.kind === 'hello', 8000, 'hello')
  log('paired', deviceId)

  ws.send(JSON.stringify({ type: 'session-create' }))
  const created = await waitFor((frame) => frame.kind === 'session-created', 15000, 'session-created')
  const sessionId = created.sessionId
  log('session', sessionId)
  ws.send(JSON.stringify({ type: 'subscribe', sessionId, assistantStream: true }))
  await waitFor((frame) => frame.kind === 'subscribed', 8000, 'subscribed')

  const prompt = 'Call the ask_user tool exactly once. Ask a single question with header "Bridge check" and two options: "Yes" and "No". Do not use any other tool. After the tool returns, reply with the selected option only.'
  ws.send(JSON.stringify({ type: 'message', sessionId, text: prompt }))
  await waitFor((frame) => frame.kind === 'sent', 15000, 'sent')

  const requested = await waitFor((frame) => frame.kind === 'question-requested' && frame.sessionId === sessionId, 120000, 'question-requested')
  const questions = Array.isArray(requested.questions) ? requested.questions : []
  if (questions.length === 0) fail('question', 'requested frame carried no questions')
  const first = questions[0]
  const options = Array.isArray(first.options) ? first.options : []
  log('question', `${questions.length} question(s) · ${String(first.question)} · options=${options.map((option) => option.label).join('/')}`)
  if (options.length === 0) fail('question', 'question carried no options')

  const answers = questions.map((question) => ({
    id: question.id,
    selected: [question.options[0].label]
  }))
  ws.send(JSON.stringify({ type: 'question-answer', rpcId: requested.rpcId, sessionId, answers }))
  const receipt = await waitFor((frame) => frame.kind === 'question-response' && frame.rpcId === requested.rpcId, 10000, 'question-response')
  if (receipt.accepted !== true) fail('answer', JSON.stringify(receipt))
  log('answer', `accepted=${receipt.accepted}`)
  const resolved = await waitFor((frame) => frame.kind === 'question-resolved' && frame.rpcId === requested.rpcId, 10000, 'question-resolved')
  log('resolved', resolved.outcome)

  const settled = await waitFor((frame) => {
    if (frame.kind === 'error') return true
    const event = frame.event
    return event?.type === 'turn/end' && frame.sessionId === sessionId
  }, 180000, 'turn/end')
  if (settled.kind === 'error') fail('turn', `${settled.code} ${settled.message}`)
  log('turn', `seq=${settled.event.seq} end=${JSON.stringify(settled.event.data ?? {})}`.slice(0, 300))

  const assistantText = [...inbox]
    .filter((frame) => frame.kind === 'assistant-stream')
    .flatMap((frame) => {
      const chunks = frame.frame?.chunks ?? []
      return Array.isArray(chunks) ? chunks.map((chunk) => String(chunk.text ?? '')).join('') : []
    })
    .join('')
    .trim()
  if (assistantText.length > 0) log('assistant', assistantText.slice(0, 200))

  ws.close(1000, 'live-hitl done')
  if (CLEANUP) {
    await api(`/api/devices/${encodeURIComponent(deviceId)}/revoke`, { method: 'POST', body: '{}' })
    log('cleanup', `revoked ${deviceId}`)
  }
  log('done', 'HITL round-trip passed')
}

main().catch((error) => {
  console.error(`[hitl] ${error?.message ?? error}`)
  process.exit(process.exitCode || 1)
})
