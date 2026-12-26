/*
 * Throwaway instance for looking at the panel with the new tunnel card.
 * Boots a gateway + admin + tunnel on a fixed loopback port against a temp
 * state dir, so the user's running bridge is untouched.
 *
 *   node scripts/panel-probe.mjs [port]
 */

import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { Store } from '../lib/store.mjs'
import { createGateway } from '../lib/gateway.mjs'
import { createAdmin } from '../lib/admin.mjs'
import { CloudflaredTunnel } from '../lib/tunnel.mjs'
import { NotifyInbox } from '../lib/notify.mjs'

const port = Number(process.argv[2] ?? 3099)
const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-panel-probe-'))
const config = {
  mode: 'persistent',
  gatewayName: 'Probe Mac',
  lanEnabled: true,
  lanHost: '127.0.0.1',
  lanPort: port,
  pairingTtlMs: 300000,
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

const stop = async () => {
  await tunnel.dispose().catch(() => {})
  await gateway.stop().catch(() => {})
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

console.log(`panel probe on http://127.0.0.1:${gateway.status().port}/  (state ${stateDir})`)

/**
 * `--pair`: start a quick tunnel and connect a fake phone through it, so the
 * panel's "which road" column has a public-path row to render.
 * `--pair-lan`: same fake phone, but over loopback (no tunnel, deterministic).
 *
 * `PANEL_PROBE_CLOSE_AFTER_MS` closes the fake phone's socket after that delay,
 * which is how the panel's poll-driven repaint can be observed.
 */
if (process.argv.includes('--pair') || process.argv.includes('--pair-lan')) {
  const { WebSocket } = await import('ws')
  const useTunnel = process.argv.includes('--pair')
  if (useTunnel) {
    await tunnel.apply({ enabled: true, mode: 'quick' })
    let url = tunnel.status().publicUrl
    for (let attempt = 0; attempt < 30 && url.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      url = tunnel.status().publicUrl
    }
  }
  const base = `http://127.0.0.1:${gateway.status().port}`
  const pairing = await fetch(`${base}/api/pairing`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scopes: ['talk', 'decide'], deviceName: 'Probe Phone' })
  }).then((response) => response.json())
  const target = useTunnel
    ? pairing.payload.publicUrl
    : `ws://127.0.0.1:${gateway.status().port}/ws/mobile`
  const socket = new WebSocket(target,
    ['dsh-mobile-v1', `dsh-pair.${pairing.payload.pairingCode}`],
    { headers: { 'X-DSH-Device-ID': 'probe-phone', 'X-DSH-Device-Platform': 'probe' } })
  socket.on('message', (data) => {
    try {
      const frame = JSON.parse(String(data))
      if (frame.kind === 'hello') console.log(`probe phone paired over ${useTunnel ? 'tunnel' : 'lan'} · ${target}`)
    } catch {}
  })
  socket.on('error', (error) => console.log('probe phone failed:', String(error?.message ?? error)))
  const keepAlive = setInterval(() => {
    try { socket.send(JSON.stringify({ kind: 'ping' })) } catch {}
  }, 20000)
  process.on('SIGINT', () => clearInterval(keepAlive))
  const closeAfter = Number(process.env.PANEL_PROBE_CLOSE_AFTER_MS || 0)
  if (closeAfter > 0) {
    setTimeout(() => {
      clearInterval(keepAlive)
      try { socket.close() } catch {}
      console.log(`probe phone closed after ${closeAfter} ms`)
    }, closeAfter)
  }
}
