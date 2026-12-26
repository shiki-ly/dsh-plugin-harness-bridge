#!/usr/bin/env node
/**
 * Live P3/P4 check against a running host: write/edit/delete a probe file, run
 * a command through `ctx.shell`, probe a listening port, open a real terminal
 * and type into it, list host jobs and schedules.
 *
 *   node scripts/live-run.mjs --workspace Harness [--port 3085] [--cleanup]
 *
 * `--workspace` matches a dsh workspace by path or title substring and is
 * required: this script writes one probe file into that workspace and deletes
 * it at the end. It also creates one blank test session (the terminal Remote is
 * session-scoped) and prints its id.
 */
import path from 'node:path'
import process from 'node:process'

const args = new Set(process.argv.slice(2))
const portArg = process.argv.indexOf('--port')
const PORT = portArg > 0 ? Number(process.argv[portArg + 1]) : 3085
const workspaceArg = process.argv.indexOf('--workspace')
const WANTED = workspaceArg > 0 ? process.argv[workspaceArg + 1] : ''
const CLEANUP = args.has('--cleanup')
const BASE = `http://127.0.0.1:${PORT}`

function log(step, detail) {
  console.log(`[run] ${step}${detail === undefined ? '' : ` · ${detail}`}`)
}

function fail(step, detail) {
  console.error(`[run] FAIL ${step}${detail === undefined ? '' : ` · ${detail}`}`)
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
  if (WANTED.length === 0) {
    fail('workspace', 'pass --workspace <path-or-title-substring>; this check writes a probe file')
  }
  const { default: WebSocket } = await import('ws')
  const pairing = await api('/api/pairing', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      deviceName: 'live-run',
      scopes: ['talk', 'decide', 'files.read', 'files.write', 'git.read', 'git.write', 'run.command', 'run.terminal']
    })
  })
  const deviceId = `live-run-${Date.now()}`
  const ws = new WebSocket(pairing.payload.publicUrl.replace(/ws:\/\/[^/]+/, `ws://127.0.0.1:${PORT}`), ['dsh-mobile-v1', `dsh-pair.${pairing.payload.pairingCode}`], {
    headers: { 'X-DSH-Device-ID': deviceId, 'X-DSH-Device-Platform': process.platform }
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
  if (!hello.capabilities.includes('run-command-v1')) fail('hello', 'run-command-v1 missing; is the host v0.5.0+?')
  if (!hello.capabilities.includes('run-ports-v1')) fail('hello', 'run-ports-v1 missing; is the host v0.7.0+?')
  if (!hello.capabilities.includes('run-terminal-v1')) fail('hello', 'run-terminal-v1 missing')
  log('paired', deviceId)

  let seq = 0
  const hb = async (method, params = {}, keyed = true) => {
    seq += 1
    const id = `q${seq}`
    const frame = { type: 'hb', id, method, params }
    if (keyed) frame.idempotencyKey = `live-${id}`
    ws.send(JSON.stringify(frame))
    const reply = await waitFor((entry) => (entry.kind === 'hb.result' || entry.kind === 'hb.error') && entry.id === id, 20000, method)
    if (reply.kind === 'hb.error') fail(method, `${reply.error.code}: ${reply.error.message}`)
    return reply.result
  }

  const workspaces = await hb('workspace.list', {}, false)
  if (!Array.isArray(workspaces.items) || workspaces.items.length === 0) fail('workspace.list', 'no workspaces')
  const workspace = workspaces.items.find((item) => item.path.includes(WANTED) || item.title.includes(WANTED))
    ?? workspaces.items.find((item) => item.title === WANTED)
  if (workspace === undefined) {
    fail('workspace.list', `no workspace matches "${WANTED}"; saw ${workspaces.items.map((item) => item.title).join(', ')}`)
  }
  log('workspace', `${workspace.title} (${workspace.path})`)

  const sessionId = await (async () => {
    ws.send(JSON.stringify({ type: 'session-create', requestId: 'live-run', cwd: workspace.path }))
    const created = await waitFor((frame) => frame.kind === 'session-created', 15000, 'session-created')
    return created.sessionId
  })()
  log('session', `${sessionId} (blank; safe to archive)`)

  const probe = `.harness-bridge-probe-${Date.now()}.txt`
  const probePath = path.join(workspace.path, probe)
  let portRunId = ''
  try {
    const write = await hb('files.write', { workspaceId: workspace.workspaceId, path: probe, text: 'one\n', create: true })
    log('files.write', `v=${write.version}`)
    const update = await hb('files.write', { workspaceId: workspace.workspaceId, path: probe, text: 'two\n', expectedVersion: write.version })
    const read = await hb('files.read', { workspaceId: workspace.workspaceId, path: probe }, false)
    if (String(read.data) !== 'two\n') fail('files.read', JSON.stringify(read.data))
    const edited = await hb('files.edit', { workspaceId: workspace.workspaceId, path: probe, oldString: 'two', newString: 'three', expectedVersion: update.version })
    log('files.edit', `replacements=${edited.replacements}`)

    const run = await hb('run.commands.start', {
      workspaceId: workspace.workspaceId,
      command: 'echo hello-from-bridge && pwd',
      confirm: true,
      label: 'live-run echo'
    })
    const output = await waitFor((frame) => frame.kind === 'run.output' && frame.runId === run.runId, 20000, 'run.output')
    const state = await waitFor((frame) => frame.kind === 'run.state' && frame.runId === run.runId, 20000, 'run.state')
    log('run.commands.start', `${run.runId} · ${JSON.stringify(output.chunks.map((chunk) => chunk.text).join(''))}`)
    if (state.status !== 'completed' || state.exitCode !== 0) fail('run.state', `${state.status}/${state.exitCode}`)

    // A command that keeps a TCP listener open: the bridge writes bash's $$
    // before spawning it, then walks the process tree with lsof/ss/proc.
    const portRun = await hb('run.commands.start', {
      workspaceId: workspace.workspaceId,
      command: `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(0,'127.0.0.1',function(){console.log('PORT='+this.address().port)})"`,
      confirm: true,
      label: 'live-run port probe'
    })
    portRunId = portRun.runId
    const portOutput = await waitFor(
      (frame) => frame.kind === 'run.output' && frame.runId === portRun.runId,
      20000,
      'port probe output'
    )
    const portText = portOutput.chunks.map((chunk) => chunk.text).join('')
    const expectedPort = Number(/PORT=(\d+)/.exec(portText)?.[1])
    if (!Number.isInteger(expectedPort) || expectedPort <= 0) fail('port probe', `no PORT in ${JSON.stringify(portText)}`)
    let probed
    for (let attempt = 0; attempt < 5; attempt += 1) {
      probed = await hb('run.commands.ports', { runId: portRun.runId, waitMs: 2000 }, false)
      if (probed.ports.some((entry) => entry.port === expectedPort)) break
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    if (probed.supported !== true) log('run.commands.ports', `unsupported on this host: ${probed.error}`)
    else if (!probed.ports.some((entry) => entry.port === expectedPort)) {
      fail('run.commands.ports', `port ${expectedPort} missing from ${JSON.stringify(probed)}`)
    }
    log('run.commands.ports', `pid=${probed.pid} ports=${probed.ports.map((entry) => entry.port).join(',')} method=${probed.method}`)
    await hb('run.commands.kill', { runId: portRun.runId })
    log('run.commands.kill', portRun.runId)

    const jobs = await hb('run.jobs.list', { sessionId }, false)
    log('run.jobs.list', `type=${jobs.type} count=${jobs.jobs.length}`)
    const schedules = await hb('run.schedule.list', {}, false)
    log('run.schedule.list', `count=${schedules.items.length}`)

    const shells = await hb('run.terminal.shells', { sessionId }, false)
    const terminal = await hb('run.terminal.create', { sessionId, cols: 100, rows: 30, title: 'live-run term' })
    log('run.terminal.create', `${terminal.id} · ${terminal.shell?.name ?? ''} · ${terminal.state}`)
    const attachment = await hb('run.terminal.attach', { sessionId, terminalId: terminal.id }, false)
    const attachmentId = attachment.attachmentId
    const snapshot = await waitFor(
      (frame) => frame.kind === 'run.terminal.frame' && frame.attachmentId === attachmentId && frame.frame.type === 'snapshot',
      15000,
      'terminal snapshot'
    )
    log('run.terminal.attach', `writable=${snapshot.frame.writable} state=${snapshot.frame.info?.state}`)
    await hb('run.terminal.input', { attachmentId, data: 'echo TERM_OK_MARK\n' })
    let marker
    for (let attempt = 0; attempt < 40 && marker === undefined; attempt += 1) {
      const frame = await waitFor(
        (entry) => entry.kind === 'run.terminal.frame' && entry.attachmentId === attachmentId,
        5000,
        'terminal output'
      )
      const data = String(frame.frame.data ?? '')
      if (data.includes('TERM_OK_MARK')) marker = data
    }
    if (marker === undefined) fail('terminal output', 'marker not found')
    log('terminal output', JSON.stringify(marker.trim()))
    await hb('run.terminal.close', { sessionId, terminalId: terminal.id })
    log('run.terminal.close', 'ok')
    log('shells', shells.items.map((item) => item.name).join(', '))
  } finally {
    if (portRunId.length > 0) {
      await hb('run.commands.kill', { runId: portRunId }).catch(() => {})
    }
    await hb('files.delete', { workspaceId: workspace.workspaceId, path: probe }).catch(() => {})
    ws.close(1000, 'live-run done')
    if (CLEANUP) {
      await api(`/api/devices/${encodeURIComponent(deviceId)}/revoke`, { method: 'POST', body: '{}' }).catch(() => {})
      log('cleanup', `revoked ${deviceId}`)
    }
    log('probe', `removed ${probePath}`)
  }
  log('done', 'write/command/terminal/jobs/schedule checks passed')
}

main().catch((error) => {
  console.error(`[run] ${error?.message ?? error}`)
  process.exit(process.exitCode || 1)
})
