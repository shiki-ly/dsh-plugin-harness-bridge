/*
 * End-to-end check for the managed Cloudflare Tunnel.
 *
 * Boots a throwaway bridge on a random loopback port, points a real quick
 * tunnel at it, then verifies the three things that matter from the outside:
 *
 *   1. an unauthenticated WebSocket upgrade is refused (401) — the tunnel
 *      reaches the bridge and the device gate still applies;
 *   2. the admin panel is not reachable through the tunnel (loopback-only);
 *   3. the pairing payload advertises the tunnel's wss URL.
 *
 * Requires network access and a `cloudflared` binary. Run with:
 *   node scripts/e2e-tunnel.mjs
 */

import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { WebSocket } from 'ws'
import { Store } from '../lib/store.mjs'
import { createGateway } from '../lib/gateway.mjs'
import { createAdmin } from '../lib/admin.mjs'
import { CloudflaredTunnel } from '../lib/tunnel.mjs'
import { NotifyInbox } from '../lib/notify.mjs'

const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-e2e-tunnel-'))
const config = {
  mode: 'persistent',
  gatewayName: 'E2E Mac',
  lanEnabled: true,
  lanHost: '127.0.0.1',
  lanPort: 0,
  pairingTtlMs: 120000,
  temporaryWaitMs: 60000,
  maxClients: 4,
  maxUploadBytes: 1024 * 1024,
  maxDownloadBytes: 1024 * 1024,
  watchDebounceMs: 50,
  runTimeoutMs: 60000,
  maxRunTimeoutMs: 60000,
  terminalMaxInputBytes: 1024,
  denyCommands: ['sudo'],
  stateDir,
  defaultScopes: ['talk', 'decide', 'files.read', 'notify'],
  publicUrl: '',
  commandApproval: 'confirm',
  mdnsEnabled: false,
  panelDiscoveryEnabled: false,
  cloudflaredPath: ''
}

// The tunnel test never opens a session, so the host only has to answer the
// capability probes the gateway runs while building `hello`.
const host = {
  features: () => ({}),
  services: () => ({}),
  describe: () => ({}),
  listWorkspaces: async () => [],
  listSessions: async () => []
}

const store = new Store(config)
await store.load()
const inbox = new NotifyInbox({ stateDir, maxItems: 10 })
await inbox.load()

const gateway = createGateway({ config, store, host, inbox })
const tunnel = new CloudflaredTunnel({
  config,
  store,
  target: () => {
    const status = gateway.status()
    return { host: status.host, port: status.port }
  }
})
const admin = createAdmin({ config, store, gateway, host, tunnel })
gateway.setAdminHandler((request, response) => admin.handle(request, response))
await gateway.start()
await tunnel.load()

const base = `http://127.0.0.1:${gateway.status().port}`
const api = async (route, options = {}) => {
  const response = await fetch(`${base}${route}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers ?? {}) }
  })
  const text = await response.text()
  try {
    return { status: response.status, body: JSON.parse(text) }
  } catch {
    return { status: response.status, body: text }
  }
}

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` · ${detail}` : ''}`)
}

let failures = 0
try {
  const started = await api('/api/network/tunnel', {
    method: 'POST',
    body: JSON.stringify({ enabled: true, mode: 'quick' })
  })
  check('tunnel endpoint accepts the start request', started.status === 200, `HTTP ${started.status}`)

  let status = started.body.tunnel
  for (let attempt = 0; attempt < 40 && status.state === 'starting'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const polled = await api('/api/network')
    status = polled.body.tunnel
  }
  check('quick tunnel reports running', status.state === 'running', status.lastError || status.state)
  check('public URL is a wss /ws/mobile address', /^wss:\/\/[^/]+\/ws\/mobile$/.test(status.publicUrl || ''), status.publicUrl)
  if (status.state !== 'running') throw new Error('tunnel did not come up; aborting the outside checks')

  const publicHost = status.publicUrl.replace(/^wss:\/\//, '').replace(/\/ws\/mobile$/, '')

  // The edge can take a few seconds to start answering the new hostname; a
  // transport failure here is "not yet", not a verdict.
  let edge = { status: 0 }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    edge = await fetch(`https://${publicHost}/`).catch(() => ({ status: 0 }))
    if (edge.status > 0) break
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  check('the tunnel hostname answers over HTTPS', edge.status > 0, `HTTP ${edge.status}`)

  const upgradeOnce = () => new Promise((resolve) => {
    const socket = new WebSocket(status.publicUrl, ['dsh-mobile-v1'])
    const done = (result) => {
      try { socket.terminate() } catch {}
      resolve(result)
    }
    socket.on('unexpected-response', (_request, response) => done({ status: response.statusCode }))
    socket.on('open', () => done({ status: 101 }))
    socket.on('error', (error) => done({ status: 0, error: String(error?.message ?? error) }))
    setTimeout(() => done({ status: 0, error: 'timeout' }), 15000)
  })
  let unauthenticated = await upgradeOnce()
  for (let attempt = 0; attempt < 3 && unauthenticated.status === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000))
    unauthenticated = await upgradeOnce()
  }
  check('unauthenticated upgrade over the tunnel is refused', unauthenticated.status === 401,
    `HTTP ${unauthenticated.status}${unauthenticated.error ? ` · ${unauthenticated.error}` : ''}`)

  const panel = await fetch(`https://${publicHost}/`).catch((error) => ({ status: 0, text: async () => String(error) }))
  const panelText = panel.status === 0 ? '' : await panel.text()
  check('admin panel is not exposed through the tunnel',
    panel.status > 0 && (panel.status !== 200 || !panelText.includes('Harness Bridge')),
    `HTTP ${panel.status}`)

  const pairing = await api('/api/pairing', {
    method: 'POST',
    body: JSON.stringify({ scopes: ['talk', 'decide'], deviceName: 'E2E Phone' })
  })
  const payload = pairing.body.payload ?? {}
  check('pairing payload advertises the tunnel URL',
    payload.publicUrl === status.publicUrl, payload.publicUrl || `HTTP ${pairing.status}`)
  check('pairing payload still lists LAN candidates',
    (payload.endpoints || []).some((entry) => entry.startsWith('ws://127.0.0.1')), `${(payload.endpoints || []).length} endpoints`)

  // The real thing a phone does: pair through the tunnel and reach `hello`.
  // The socket stays open until the status checks below, because a closed
  // connection is no longer in `/api/status.clients`.
  const held = { socket: undefined, token: '', helloEndpoints: [] }
  const hello = await new Promise((resolve) => {
    const socket = new WebSocket(payload.publicUrl,
      ['dsh-mobile-v1', `dsh-pair.${payload.pairingCode}`],
      { headers: { 'X-DSH-Device-ID': 'e2e-device', 'X-DSH-Device-Platform': 'e2e' } })
    const done = (result) => {
      if (result.ok !== true) {
        try { socket.close() } catch {}
      } else {
        held.socket = socket
      }
      resolve(result)
    }
    socket.on('message', (data) => {
      try {
        const frame = JSON.parse(String(data))
        if (frame.kind === 'paired') held.token = String(frame.token ?? '')
        if (frame.kind === 'hello') {
          held.helloEndpoints = Array.isArray(frame.endpoints) ? frame.endpoints : []
          done({ ok: true, protocol: frame.protocol, route: frame.route })
        }
      } catch {}
    })
    socket.on('unexpected-response', (_request, response) => done({ ok: false, detail: `HTTP ${response.statusCode}` }))
    socket.on('error', (error) => done({ ok: false, detail: String(error?.message ?? error) }))
    setTimeout(() => done({ ok: false, detail: 'timeout' }), 25000)
  })
  check('pairing over the tunnel reaches hello.protocol = 3',
    hello.ok === true && hello.protocol === 3, hello.ok ? `protocol ${hello.protocol}` : hello.detail)

  // The panel's whole point: it must be able to say which road this is.
  const afterPair = await api('/api/status')
  const tunnelClient = (afterPair.body.clients || []).find((entry) => entry.route === 'tunnel')
  check('the panel sees the connection as a tunnel', tunnelClient !== undefined,
    (afterPair.body.clients || []).map((entry) => `${entry.deviceName}:${entry.route}`).join(', ') || 'no clients')
  if (tunnelClient !== undefined) {
    check('the tunnel client reports its public endpoint',
      /^wss:\/\/[^/]+\/ws\/mobile$/.test(tunnelClient.endpoint || ''), tunnelClient.endpoint || '')
    check('the tunnel client reports the phone address, not loopback',
      tunnelClient.peer !== '127.0.0.1' && tunnelClient.peer !== '::1', String(tunnelClient.peer))
  }
  const device = (afterPair.body.devices || []).find((entry) => entry.id === 'e2e-device')
  check('the paired device remembers the road it used', (device?.lastRoute || '') === 'tunnel',
    `${device?.lastRoute || 'none'}`)
  check('hello carries the address list',
    held.helloEndpoints.includes(status.publicUrl)
      && held.helloEndpoints.some((entry) => entry.startsWith('ws://127.0.0.1')),
    `${held.helloEndpoints.length} endpoints`)
  check('hello reports the tunnel route', hello.route === 'tunnel', String(hello.route))

  // v0.11.0: a rotated tunnel URL must reach a phone that is *not* riding that
  // tunnel — a tunnel-connected socket dies when cloudflared restarts. The
  // home case is exactly this: LAN socket alive, tunnel rotates underneath.
  const lanClient = await new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${gateway.status().port}/ws/mobile`, ['dsh-mobile-v1'], {
      headers: { Authorization: `Bearer ${held.token}`, 'X-DSH-Device-ID': 'e2e-device' }
    })
    socket.on('message', (data) => {
      try {
        const frame = JSON.parse(String(data))
        if (frame.kind === 'hello') resolve({ socket, route: frame.route, endpoints: frame.endpoints || [] })
      } catch {}
    })
    socket.on('error', (error) => resolve({ socket: undefined, error: String(error?.message ?? error) }))
    setTimeout(() => resolve({ socket: undefined, error: 'timeout' }), 12000)
  })
  check('a second phone reaches the bridge over LAN', lanClient.socket !== undefined,
    lanClient.error || `route ${lanClient.route}`)

  if (lanClient.socket !== undefined) {
    const pushed = new Promise((resolve) => {
      lanClient.socket.on('message', (data) => {
        try {
          const frame = JSON.parse(String(data))
          if (frame.kind !== 'gateway-endpoints') return
          const next = (frame.endpoints || []).find((entry) => entry.includes('trycloudflare.com'))
          if (next !== undefined && next !== status.publicUrl) resolve(frame)
        } catch {}
      })
      setTimeout(() => resolve(undefined), 45000)
    })
    await api('/api/network/tunnel/restart', { method: 'POST', body: '{}' })
    const push = await pushed
    const pushedTunnel = (push?.endpoints || []).find((entry) => entry.includes('trycloudflare.com'))
    check('a rotated tunnel URL is pushed to the LAN phone',
      pushedTunnel !== undefined && pushedTunnel !== status.publicUrl,
      `${pushedTunnel || 'no push'} (was ${status.publicUrl})`)
    check('the pushed list still carries the LAN address',
      (push?.endpoints || []).some((entry) => entry.startsWith('ws://127.0.0.1')), `${(push?.endpoints || []).length} endpoints`)
    try { lanClient.socket.close() } catch {}
  }
  try { held.socket?.close() } catch {}
} catch (error) {
  console.error('E2E aborted:', error?.message ?? error)
  failures += 1
} finally {
  await tunnel.dispose().catch(() => {})
  await gateway.stop().catch(() => {})
}

for (const result of results) if (!result.ok) failures += 1
console.log(`\n${results.length - failures}/${results.length} checks passed`)
process.exit(failures === 0 ? 0 : 1)
