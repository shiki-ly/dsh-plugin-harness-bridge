#!/usr/bin/env node
/**
 * Live P5/P6 check against a running host: host status, plugin inventory,
 * models/providers, redacted settings, notifications, chunked downloads and —
 * with `--tool` — a real agent turn that calls `notify_phone` and
 * `send_file_to_phone`.
 *
 *   node scripts/live-control.mjs [--port 3085] [--workspace Harness] [--tool] [--cleanup]
 *
 * Read-only apart from one notification (acknowledged at the end), one
 * download session (finished), and, with `--tool`, one blank test session.
 */
import process from 'node:process'
import { createHash } from 'node:crypto'

const args = new Set(process.argv.slice(2))
const portArg = process.argv.indexOf('--port')
const PORT = portArg > 0 ? Number(process.argv[portArg + 1]) : 3085
const workspaceArg = process.argv.indexOf('--workspace')
const WANTED = workspaceArg > 0 ? process.argv[workspaceArg + 1] : ''
const CLEANUP = args.has('--cleanup')
const RUN_TOOL = args.has('--tool')
const BASE = `http://127.0.0.1:${PORT}`

function log(step, detail) {
  console.log(`[control] ${step}${detail === undefined ? '' : ` · ${detail}`}`)
}

function fail(step, detail) {
  console.error(`[control] FAIL ${step}${detail === undefined ? '' : ` · ${detail}`}`)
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
  const status = await api('/api/status')
  log('panel', `bridge v${status.version} · clients=${status.clients.length}`)
  if (!status.hbMethods.some((entry) => entry.method === 'control.host')) {
    fail('hello', 'control.host missing; restart the desktop host so the plugin reloads')
  }

  const { default: WebSocket } = await import('ws')
  const pairing = await api('/api/pairing', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      deviceName: 'live-control',
      scopes: ['talk', 'notify', 'files.read', 'control.read', 'control.write']
    })
  })
  const deviceId = `live-control-${Date.now()}`
  const ws = new WebSocket(
    pairing.payload.publicUrl.replace(/ws:\/\/[^/]+/, `ws://127.0.0.1:${PORT}`),
    ['dsh-mobile-v1', `dsh-pair.${pairing.payload.pairingCode}`],
    { headers: { 'X-DSH-Device-ID': deviceId, 'X-DSH-Device-Platform': process.platform } }
  )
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
        const position = waiters.indexOf(waiter)
        if (position >= 0) waiters.splice(position, 1)
        reject(new Error(`timed out waiting for ${label ?? String(match)}; saw ${inbox.map((item) => item.kind).join(',')}`))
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
  const hello = await waitFor((frame) => frame.kind === 'hello', 8000, 'hello')
  for (const capability of ['control-v1', 'notify-v1', 'files-download-v1']) {
    if (!hello.capabilities.includes(capability)) fail('hello', `${capability} missing`)
  }
  log('paired', `${deviceId} · ${hello.capabilities.length} capabilities`)

  let seq = 0
  const hb = async (method, params = {}, keyed = true) => {
    seq += 1
    const id = `q${seq}`
    const frame = { type: 'hb', id, method, params }
    if (keyed) frame.idempotencyKey = `live-control-${id}`
    ws.send(JSON.stringify(frame))
    const reply = await waitFor((entry) => (entry.kind === 'hb.result' || entry.kind === 'hb.error') && entry.id === id, 30000, method)
    if (reply.kind === 'hb.error') fail(method, `${reply.error.code}: ${reply.error.message}`)
    return reply.result
  }

  const hostStatus = await hb('control.host', {}, false)
  log('host', `${hostStatus.host.hostname} · dsh ${hostStatus.host.dshVersion} · ${hostStatus.sessions.total} sessions (${hostStatus.sessions.running} running)`)
  const logs = await hb('control.logs.tail', { limit: 3 }, false)
  log('logs', `${logs.items.length} lines · ${logs.items.at(-1)?.message ?? ''}`)
  const plugins = await hb('control.plugins.list', {}, false)
  log('plugins', `${plugins.entries.length} entries · ${plugins.bundles.length} bundles · management=${plugins.managementAvailable}`)
  if (plugins.entries.length === 0) fail('plugins', 'plugin inventory is empty')
  const models = await hb('control.models.list', {}, false)
  log('models', `${models.providers.length} providers · current=${models.current?.provider ?? '?'}/${models.current?.model ?? '?'}`)
  const providers = await hb('control.providers.list', {}, false)
  log('providers', `${providers.providers.length} declared · ${providers.configurable.length} configurable`)
  const skills = await hb('control.skills.list', {}, false)
  log('skills', `${skills.items.length} skills · ${skills.items.slice(0, 3).map((skill) => skill.name).join(', ')}`)
  const settings = await hb('control.settings.describe', {}, false)
  log('settings', `${settings.namespaces.length} namespaces · writable=${settings.writable} · allowlist=${settings.allowlist.length}`)
  const leaked = JSON.stringify(settings).match(/"(apiKey|api_key|token)"\s*:\s*"[^*"]{4,}"/)
  if (leaked !== null) fail('settings', `a secret-looking field was not redacted: ${leaked[1]}`)
  if (settings.namespaces.some((entry) => entry.secrets.some((secret) => secret.set === true))) {
    log('settings', 'secrets are reported as set/not-set, never as values')
  }

  const workspaces = await hb('workspace.list', {}, false)
  const workspace = WANTED.length > 0
    ? workspaces.items.find((entry) => entry.path.includes(WANTED) || entry.title.includes(WANTED))
    : workspaces.items[0]
  if (workspace === undefined) fail('workspace', WANTED.length > 0 ? `no workspace matches "${WANTED}"` : 'no workspace exists')
  log('workspace', `${workspace.title} · ${workspace.path}`)

  const listing = await hb('files.list', { workspaceId: workspace.workspaceId, path: '' }, false)
  const candidate = listing.entries.find((entry) => entry.type === 'file' && entry.size <= 256 * 1024 && entry.size > 0)
  if (candidate === undefined) fail('download', 'no small file at the workspace root')
  const begun = await hb('files.download.begin', { workspaceId: workspace.workspaceId, path: candidate.path }, false)
  const first = await hb('files.download.chunk', { transferId: begun.transferId, offset: 0 }, false)
  let bytes = Buffer.from(first.data, 'base64')
  if (first.eof !== true) {
    const tail = await hb('files.download.chunk', { transferId: begun.transferId, offset: first.nextOffset }, false)
    bytes = Buffer.concat([bytes, Buffer.from(tail.data, 'base64')])
  }
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (digest !== begun.sha256) fail('download', `sha256 mismatch for ${begun.path}`)
  const read = await hb('files.read', {
    workspaceId: workspace.workspaceId,
    path: candidate.path,
    offset: 0,
    length: Math.min(bytes.length, 256 * 1024),
    encoding: 'base64'
  }, false)
  const readBytes = Buffer.from(read.data, 'base64')
  if (!readBytes.equals(bytes.subarray(0, readBytes.length))) {
    fail('download', 'chunked bytes differ from files.read')
  }
  await hb('files.download.finish', { transferId: begun.transferId }, false)
  log('download', `${begun.path} · ${begun.size} bytes · sha256 ok`)

  const raised = await hb('notify.raise', { title: 'Bridge live check', body: 'P6 loopback', level: 'success' })
  log('notify', `raised ${raised.id} · delivered=${raised.delivered}`)
  const pushed = await waitFor((frame) => frame.kind === 'notify.raised' && frame.notification?.id === raised.id, 4000, 'notify.raised')
  log('notify', `pushed to this connection at ${pushed.at}`)
  const beforeAck = await hb('notify.list', { unreadOnly: true }, false)
  if (!beforeAck.items.some((item) => item.id === raised.id)) fail('notify', 'raised item missing from notify.list')
  const acked = await hb('notify.ack', { id: raised.id })
  log('notify', `acked · unread=${acked.unread}`)

  if (RUN_TOOL) {
    const created = await (async () => {
      ws.send(JSON.stringify({ type: 'session-create', workspaceId: workspace.workspaceId }))
      const frame = await waitFor((entry) => entry.kind === 'session-created', 20000, 'session-created')
      return frame
    })()
    const sessionId = created.sessionId
    log('tool-session', sessionId)
    ws.send(JSON.stringify({ type: 'subscribe', sessionId, assistantStream: false }))
    await waitFor((frame) => frame.kind === 'subscribed' && frame.sessionId === sessionId, 8000)
    await waitFor((frame) => frame.kind === 'session-snapshot' && frame.sessionId === sessionId, 20000)
    inbox.length = 0
    const prompt = [
      `Call the tool notify_phone with title "BRIDGE-TOOL-NOTIFY" and body "tool path ok".`,
      `Then call send_file_to_phone with workspaceId "${workspace.workspaceId}", path "${candidate.path}", title "BRIDGE-TOOL-FILE".`,
      'Then reply with exactly: TOOL-DONE'
    ].join(' ')
    ws.send(JSON.stringify({ type: 'message', sessionId, text: prompt }))
    await waitFor((frame) => frame.kind === 'sent', 15000)
    const settled = await waitFor((frame) => {
      if (frame.kind === 'assistant-stream') return false
      const event = frame.event
      if (event?.type === 'turn/end' || event?.type === 'turn-end') return true
      return frame.kind === 'error'
    }, 240000, 'turn/end')
    if (settled.kind === 'error') fail('turn', `${settled.code} ${settled.message}`)
    log('turn', `settled seq=${settled.event?.seq ?? '?'}`)
    await new Promise((resolve) => setTimeout(resolve, 500))
    const after = await hb('notify.list', { limit: 20 }, false)
    const notifyItem = after.items.find((item) => item.title === 'BRIDGE-TOOL-NOTIFY')
    const fileItem = after.items.find((item) => item.title === 'BRIDGE-TOOL-FILE')
    if (notifyItem === undefined) fail('tool', 'notify_phone did not create an inbox item')
    if (fileItem === undefined) fail('tool', 'send_file_to_phone did not create an inbox item')
    log('tool', `notify_phone ok (${notifyItem.id}) · send_file_to_phone ok (${fileItem.file?.transferId ?? 'no transfer'})`)
    if (fileItem.file?.transferId !== undefined) {
      await hb('files.download.cancel', { transferId: fileItem.file.transferId }, false)
    }
    await hb('notify.ackAll')
  }

  ws.close(1000, 'live-control done')
  await new Promise((resolve) => setTimeout(resolve, 200))
  if (CLEANUP) {
    await api(`/api/devices/${encodeURIComponent(deviceId)}/revoke`, { method: 'POST', body: '{}' })
    log('cleanup', `revoked ${deviceId}`)
  }
  log('done', 'all live control checks passed')
}

main().catch((error) => {
  console.error(`[control] ${error?.message ?? error}`)
  process.exit(process.exitCode || 1)
})
