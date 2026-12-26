#!/usr/bin/env node
/**
 * Live P2 check: workspace list, directory listing, file read/search and Git
 * status/diff/log over the bridge, against a running desktop host.
 *
 *   node scripts/live-files.mjs [--port 3085] [--workspace /path/to/repo] [--cleanup]
 *
 * Picks the workspace whose path contains the requested fragment (default
 * "Harness"); falls back to the first workspace.
 */
import path from 'node:path'
import process from 'node:process'

const args = new Set(process.argv.slice(2))
const portArg = process.argv.indexOf('--port')
const PORT = portArg > 0 ? Number(process.argv[portArg + 1]) : 3085
const workspaceArg = process.argv.indexOf('--workspace')
const WANTED = workspaceArg > 0 ? process.argv[workspaceArg + 1] : 'Harness'
const CLEANUP = args.has('--cleanup')
const BASE = `http://127.0.0.1:${PORT}`

function log(step, detail) {
  console.log(`[files] ${step}${detail === undefined ? '' : ` · ${detail}`}`)
}

function fail(step, detail) {
  console.error(`[files] FAIL ${step}${detail === undefined ? '' : ` · ${detail}`}`)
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
    body: JSON.stringify({ deviceName: 'live-files', scopes: ['talk', 'files.read', 'git.read'] })
  })
  const deviceId = `live-files-${Date.now()}`
  const ws = new WebSocket(pairing.payload.publicUrl.replace(/192\.168\.\d+\.\d+/, '127.0.0.1'), ['dsh-mobile-v1', `dsh-pair.${pairing.payload.pairingCode}`], {
    headers: { 'X-DSH-Device-ID': deviceId, 'X-DSH-Device-Platform': 'macos-live-files' }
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
        const position = waiters.indexOf(waiter)
        if (position >= 0) waiters.splice(position, 1)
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

  let seq = 0
  const hb = async (method, params) => {
    seq += 1
    const id = `q${seq}`
    ws.send(JSON.stringify({ type: 'hb', id, method, params }))
    const frame = await waitFor((entry) => (entry.kind === 'hb.result' || entry.kind === 'hb.error') && entry.id === id, 20000, method)
    if (frame.kind === 'hb.error') fail(method, `${frame.error.code}: ${frame.error.message}`)
    return frame.result
  }

  const workspaces = await hb('workspace.list', {})
  if (!Array.isArray(workspaces.items) || workspaces.items.length === 0) fail('workspace.list', 'no workspaces')
  const workspace = workspaces.items.find((item) => item.path.includes(WANTED)) ?? workspaces.items[0]
  log('workspaces', `${workspaces.items.length} · using ${workspace.title} (${workspace.path})`)

  const listing = await hb('files.list', { workspaceId: workspace.workspaceId })
  log('list', `${listing.entries.length} entries · ${listing.entries.slice(0, 5).map((entry) => entry.name).join(' ')}`)

  const readmePath = listing.entries.some((entry) => entry.name === 'README.md') ? 'README.md' : listing.entries.find((entry) => entry.type === 'file')?.name
  if (readmePath === undefined) fail('files.read', 'no file to read')
  const file = await hb('files.read', { workspaceId: workspace.workspaceId, path: readmePath, length: 400 })
  log('read', `${readmePath} ${file.bytes}/${file.size} bytes · ${String(file.data).slice(0, 60).replace(/\n/g, ' ')}`)

  const search = await hb('files.search', { workspaceId: workspace.workspaceId, query: 'Harness', maxResults: 5 })
  log('search', `${search.results.length} hits / ${search.scanned} files · ${search.results[0]?.path ?? 'none'}`)

  const status = await hb('git.status', { workspaceId: workspace.workspaceId })
  log('git.status', `branch ${status.branch.head || status.branch.oid} · ${status.entries.length} changes`)

  const changed = status.entries.find((entry) => entry.kind === 'changed')
  if (changed !== undefined) {
    const diff = await hb('git.diff', { workspaceId: workspace.workspaceId, path: changed.path })
    log('git.diff', `${changed.path} · ${diff.patch.length} chars${diff.truncated ? ' (truncated)' : ''}`)
  }
  const logEntries = await hb('git.log', { workspaceId: workspace.workspaceId, limit: 3 })
  log('git.log', `${logEntries.entries.length} commits · ${logEntries.entries[0]?.subject ?? 'none'}`)

  seq += 1
  ws.send(JSON.stringify({ type: 'hb', id: `q${seq}`, method: 'files.read', params: { workspaceId: workspace.workspaceId, path: '../etc/passwd' } }))
  const escape = await waitFor((entry) => entry.kind === 'hb.error' && entry.id === `q${seq}`, 10000, 'escape')
  if (escape.error.code !== 'files/outside-workspace') fail('fence', escape.error.code)
  log('fence', `../etc/passwd rejected (${escape.error.code})`)

  ws.close(1000, 'live-files done')
  if (CLEANUP) {
    await api(`/api/devices/${encodeURIComponent(deviceId)}/revoke`, { method: 'POST', body: '{}' })
    log('cleanup', `revoked ${deviceId}`)
  }
  log('done', 'workspace/files/git read-only checks passed')
}

main().catch((error) => {
  console.error(`[files] ${error?.message ?? error}`)
  process.exit(process.exitCode || 1)
})
