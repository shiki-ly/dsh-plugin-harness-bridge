#!/usr/bin/env node
/**
 * Live end-to-end check for the desktop model surface.
 *
 * Pairs a throwaway device, reads `models.catalog`, creates one blank session,
 * installs the catalog's default selection on it through `session.selectModel`,
 * then re-reads the catalog to prove the durable projection came back. The
 * session is left behind (like `live-check.mjs`); the device is revoked.
 *
 *   node scripts/live-models.mjs [--port 3085]
 */
import process from 'node:process'

const portArg = process.argv.indexOf('--port')
const PORT = portArg > 0 ? Number(process.argv[portArg + 1]) : 3085
const BASE = `http://127.0.0.1:${PORT}`
const DEVICE_ID = `live-models-${Date.now()}`

function log(step, detail) {
  console.log(`[live-models] ${step}${detail === undefined ? '' : ` · ${detail}`}`)
}

function fail(step, detail) {
  console.error(`[live-models] FAIL ${step}${detail === undefined ? '' : ` · ${detail}`}`)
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
  log('status', `mode=${status.mode} port=${status.port}`)
  if (!status.hbMethods.some((entry) => entry.method === 'models.catalog')) {
    fail('capability', 'models.catalog is not advertised by the running bridge')
  }

  const pairing = await api('/api/pairing', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceName: 'live-models', scopes: ['talk'] })
  })
  log('pairing', pairing.payload.publicUrl)

  const ws = new WebSocket(pairing.payload.publicUrl.replace(/192\.168\.\d+\.\d+/, '127.0.0.1'), ['dsh-mobile-v1', `dsh-pair.${pairing.payload.pairingCode}`], {
    headers: { 'X-DSH-Device-ID': DEVICE_ID, 'X-DSH-Device-Platform': 'macos-live-models' }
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
      setTimeout(() => {
        const index = waiters.indexOf(waiter)
        if (index >= 0) waiters.splice(index, 1)
        reject(new Error('timeout waiting for frame'))
      }, timeoutMs)
    })
  }
  const send = (frame) => ws.send(JSON.stringify(frame))
  const hb = async (id, method, params, key) => {
    const request = { type: 'hb', id, method }
    if (params !== undefined) request.params = params
    if (key !== undefined) request.idempotencyKey = key
    send(request)
    const reply = await waitFor((frame) => (frame.kind === 'hb.result' || frame.kind === 'hb.error') && frame.id === id)
    if (reply.kind === 'hb.error') fail(method, `${reply.error.code} ${reply.error.message}`)
    return reply.result
  }

  await opened
  const hello = await waitFor((frame) => frame.kind === 'hello')
  log('hello', `bridge=${hello.bridgeVersion ?? '?'} dsh=${hello.dshVersion} capabilities=${hello.capabilities.join(',')}`)
  if (!hello.capabilities.includes('models-catalog-v1')) {
    fail('hello', 'models-catalog-v1 capability missing')
  }

  const catalog = await hb('m1', 'models.catalog', {})
  const providers = Array.isArray(catalog.providers) ? catalog.providers : []
  if (providers.length === 0) fail('catalog', 'no routable providers')
  log('catalog', providers.map((provider) => `${provider.id}:${provider.models.length}`).join(' '))
  const firstProvider = providers[0]
  const firstModel = firstProvider.models[0]
  log('default', `${catalog.default?.provider ?? '?'}/${catalog.default?.model ?? '?'} first=${firstProvider.id}/${firstModel.id}`)

  const requestId = `live-models-${Date.now()}`
  send({ type: 'session-create', requestId })
  const created = await waitFor((frame) => frame.kind === 'session-created' && frame.requestId === requestId)
  log('session', created.sessionId)

  const before = await hb('m2', 'models.catalog', { sessionId: created.sessionId })
  log('selection-before', JSON.stringify(before.selection))

  const provider = catalog.default?.provider ?? firstProvider.id
  const model = catalog.default?.model ?? firstModel.id
  const effort = catalog.default?.reasoningEffort ?? ''
  const params = { sessionId: created.sessionId, provider, model }
  if (typeof effort === 'string' && effort.length > 0) params.reasoningEffort = effort
  const selected = await hb('m3', 'session.selectModel', params, `pick-${Date.now()}`)
  log('selected', JSON.stringify(selected.selected))
  if (selected.selected?.provider !== provider || selected.selected?.model !== model) {
    fail('select', `desktop normalized to ${JSON.stringify(selected.selected)}`)
  }

  const after = await hb('m4', 'models.catalog', { sessionId: created.sessionId })
  log('selection-after', JSON.stringify(after.selection))
  if (after.selection?.provider !== provider || after.selection?.model !== model) {
    fail('projection', 'durable model selection did not come back')
  }

  await api(`/api/devices/${encodeURIComponent(DEVICE_ID)}/revoke`, { method: 'POST', body: '{}' })
  log('cleanup', `revoked ${DEVICE_ID}`)
  ws.close()
  log('ok', 'catalog + selection round trip')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
