#!/usr/bin/env node
/**
 * Live check for `control.usage` (bridge 0.8.0).
 *
 * Pairs a throwaway device with `control.read`, calls the usage fold until the
 * bridge reports `complete`, and prints what the phone's 电脑 › 统计 page will
 * receive: the row count, the per-session sum, the per-model breakdown, and how
 * long the warm-up took (the first run scans every session log; later runs only
 * rescan sessions whose `updatedAt` moved).
 *
 * The comparison that matters: `Σ entries` must not exceed the projection's own
 * per-session `tokenUsage` totals — the difference is steps that reported no
 * usage, never extra tokens. The device is revoked on exit.
 *
 *   node scripts/live-usage.mjs [--port 3085] [--rounds 8]
 */
import process from 'node:process'

const portArg = process.argv.indexOf('--port')
const PORT = portArg > 0 ? Number(process.argv[portArg + 1]) : 3085
const roundsArg = process.argv.indexOf('--rounds')
const ROUNDS = roundsArg > 0 ? Number(process.argv[roundsArg + 1]) : 8
const BASE = `http://127.0.0.1:${PORT}`
const DEVICE_ID = `live-usage-${Date.now()}`

function log(step, detail) {
  console.log(`[live-usage] ${step}${detail === undefined ? '' : ` · ${detail}`}`)
}

function fail(step, detail) {
  console.error(`[live-usage] FAIL ${step}${detail === undefined ? '' : ` · ${detail}`}`)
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
  if (!response.ok) fail(pathname, `${response.status} ${String(text).slice(0, 200)}`)
  return value
}

function rowsTotal(rows) {
  let total = 0
  for (const row of rows) {
    const parts = (row.inputTokens ?? 0) + (row.outputTokens ?? 0)
    total += row.totalTokens ?? parts
  }
  return total
}

async function main() {
  const { default: WebSocket } = await import('ws')
  const status = await api('/api/status')
  log('status', `mode=${status.mode} port=${status.port} bridge=${status.version ?? '?'}`)
  if (!status.hbMethods.some((entry) => entry.method === 'control.usage')) {
    fail('capability', 'control.usage is not advertised — restart dsh (or run hbdev) so the linked plugin reloads')
  }

  const pairing = await api('/api/pairing', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceName: 'live-usage', scopes: ['control.read', 'talk'] })
  })
  log('pairing', pairing.payload.publicUrl)

  const url = pairing.payload.publicUrl.replace(/192\.168\.\d+\.\d+/, '127.0.0.1')
  const ws = new WebSocket(url, ['dsh-mobile-v1', `dsh-pair.${pairing.payload.pairingCode}`], {
    headers: { 'X-DSH-Device-ID': DEVICE_ID, 'X-DSH-Device-Platform': 'macos-live-usage' }
  })

  const inbox = []
  const waiters = []
  ws.on('message', (raw) => {
    const frame = JSON.parse(String(raw))
    const index = waiters.findIndex((waiter) => waiter.predicate(frame))
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1)
      clearTimeout(waiter.timer)
      waiter.resolve(frame)
      return
    }
    inbox.push(frame)
  })
  const next = (predicate, timeoutMs = 60000) => {
    const index = inbox.findIndex(predicate)
    if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0])
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: undefined }
      waiter.timer = setTimeout(() => reject(new Error('timed out waiting for a frame')), timeoutMs)
      waiters.push(waiter)
    })
  }
  let requestId = 0
  const hb = async (method, params) => {
    const id = `u${++requestId}`
    ws.send(JSON.stringify({ type: 'hb', id, method, params }))
    const frame = await next((entry) => entry.id === id && (entry.kind === 'hb.result' || entry.kind === 'hb.error'))
    if (frame.kind === 'hb.error') fail(method, frame.error?.message ?? frame.error?.code ?? 'error')
    return frame.result
  }

  let deviceId = ''
  try {
    const paired = await next((frame) => frame.kind === 'paired')
    deviceId = paired.device?.id ?? ''
    log('paired', `${paired.device?.name ?? '?'} scopes=${(paired.scopes ?? []).join(',')}`)

    let usage
    let started = Date.now()
    for (let round = 1; round <= ROUNDS; round++) {
      usage = await hb('control.usage', { budgetMs: 12000 })
      log(`round ${round}`,
        `complete=${usage.complete} scanned=${usage.scannedSessions}/${usage.sessionsTotal} ` +
        `pending=${usage.pendingSessions} rows=${usage.entries.length} ` +
        `elapsed=${usage.elapsedMs}ms wall=${Date.now() - started}ms failures=${usage.failures.length}`)
      if (usage.failures.length > 0) {
        for (const failure of usage.failures.slice(0, 5)) {
          log('failure', `${failure.sessionId} · ${failure.message}`)
        }
      }
      if (usage.complete) break
    }

    const models = new Map()
    let users = 0
    let assistants = 0
    for (const row of usage.entries) {
      if (row.role === 'user') users++
      else assistants++
      const key = `${row.provider ?? ''}/${row.model ?? ''}`
      models.set(key, (models.get(key) ?? 0) + (row.totalTokens
        ?? ((row.inputTokens ?? 0) + (row.outputTokens ?? 0))))
    }
    log('rows', `user=${users} assistant=${assistants} totalTokens=${rowsTotal(usage.entries)}`)

    // The projection is the independent reading: fold it from the session list.
    ws.send(JSON.stringify({ type: 'sessions' }))
    const sessions = await next((frame) => frame.kind === 'sessions')
    let projected = 0
    for (const item of sessions.items) {
      const totals = item.projections?.values?.tokenUsage
      if (totals === undefined) continue
      projected += (totals.uncachedInputTokens ?? 0) + (totals.outputTokens ?? 0)
        + (totals.cacheReadTokens ?? 0) + (totals.cacheWriteTokens ?? 0)
    }
    log('projection', `Σ tokenUsage = ${projected}`)
    const folded = rowsTotal(usage.entries)
    if (projected > 0 && folded > projected * 1.001) {
      fail('cross-check', `folded ${folded} exceeds the projection's ${projected}`)
    }
    log('cross-check ok', `folded ${folded} ≤ projection ${projected}`)

    const top = [...models.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
    for (const [key, tokens] of top) log('model', `${key || '(unknown)'} · ${tokens}`)
  } finally {
    try { ws.close() } catch { /* already closed */ }
    if (deviceId.length > 0) {
      const revoked = await api(`/api/devices/${encodeURIComponent(deviceId)}/revoke`, { method: 'POST' })
      log('revoked', JSON.stringify(revoked))
    }
  }
}

main().catch((error) => {
  console.error(String(error?.message ?? error))
  process.exitCode = 1
})
