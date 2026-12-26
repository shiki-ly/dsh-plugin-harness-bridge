import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { CloudflaredTunnel, normalizeHostname, resolveBinary, toWebSocketUrl } from '../lib/tunnel.mjs'
import { Store } from '../lib/store.mjs'

async function tempStore() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-tunnel-'))
  const store = new Store({
    stateDir: dir,
    gatewayName: 'Test Mac',
    mode: 'persistent',
    pairingTtlMs: 60000,
    defaultScopes: ['talk', 'decide', 'files.read', 'notify'],
    cloudflaredPath: ''
  })
  await store.load()
  return { store, dir }
}

/** A stand-in for cloudflared that prints the lines the parser cares about. */
async function stubBinary(dir, { url = 'https://stub-words-here.trycloudflare.com', ready = true } = {}) {
  const file = path.join(dir, 'fake-cloudflared.sh')
  const lines = [
    '#!/bin/sh',
    'echo "INF Requesting new quick Tunnel on trycloudflare.com..." 1>&2',
    url.length > 0 ? `echo "INF |  ${url}  |" 1>&2` : 'echo "INF no url" 1>&2',
    ready ? 'echo "INF Registered tunnel connection connIndex=0" 1>&2' : 'echo "INF connecting" 1>&2',
    'sleep 30'
  ]
  await fsp.writeFile(file, `${lines.join('\n')}\n`, { mode: 0o755 })
  return file
}

async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

test('https URLs become wss /ws/mobile, and stay idempotent', () => {
  assert.equal(toWebSocketUrl('https://a-b-c.trycloudflare.com'), 'wss://a-b-c.trycloudflare.com/ws/mobile')
  assert.equal(toWebSocketUrl('https://bridge.example.com/'), 'wss://bridge.example.com/ws/mobile')
  assert.equal(toWebSocketUrl('https://bridge.example.com/ws/mobile'), 'wss://bridge.example.com/ws/mobile')
  assert.equal(toWebSocketUrl('http://127.0.0.1:3085'), 'ws://127.0.0.1:3085/ws/mobile')
  assert.equal(toWebSocketUrl('ftp://example.com'), '')
  assert.equal(toWebSocketUrl(''), '')
})

test('hostnames are reduced to a bare DNS name or rejected', () => {
  assert.equal(normalizeHostname('Bridge.Example.COM'), 'bridge.example.com')
  assert.equal(normalizeHostname('https://bridge.example.com/ws/mobile'), 'bridge.example.com')
  assert.equal(normalizeHostname('bridge.example.com:8443'), 'bridge.example.com')
  assert.equal(normalizeHostname('localhost'), '')
  assert.equal(normalizeHostname('../../etc/passwd'), '')
  assert.equal(normalizeHostname(''), '')
})

async function withEmptyPath(run) {
  const original = process.env.PATH
  process.env.PATH = ''
  try {
    return await run()
  } finally {
    process.env.PATH = original
  }
}

test('resolveBinary honours an explicit path and ignores a missing one', async () => {
  const { dir } = await tempStore()
  const stub = await stubBinary(dir)
  assert.equal(resolveBinary(stub), stub)
  const bogus = path.join(dir, 'nope')
  assert.notEqual(resolveBinary(bogus), bogus)
  assert.equal(await withEmptyPath(() => resolveBinary(bogus, [])), '')
})

test('a quick tunnel becomes usable only once cloudflared reports the URL', async (t) => {
  const { store, dir } = await tempStore()
  const stub = await stubBinary(dir)
  const tunnel = new CloudflaredTunnel({
    config: { cloudflaredPath: stub, lanPort: 3085 },
    store,
    target: () => ({ host: '0.0.0.0', port: 3085 })
  })
  t.after(() => tunnel.dispose())
  await tunnel.load()
  await tunnel.apply({ enabled: true, mode: 'quick' })

  assert.equal(await waitFor(() => tunnel.status().state === 'running'), true)
  const status = tunnel.status()
  assert.equal(status.publicUrl, 'wss://stub-words-here.trycloudflare.com/ws/mobile')
  assert.ok(status.pid > 0)
  assert.equal(status.installed, true)

  await tunnel.stop('test')
  assert.equal(tunnel.status().state, 'stopped')
  assert.equal(tunnel.status().publicUrl, '')
  assert.equal(tunnel.status().pid, 0)
})

test('quick origin dials loopback when the listener is wildcard-bound', async () => {
  const { store, dir } = await tempStore()
  const stub = await stubBinary(dir)
  const tunnel = new CloudflaredTunnel({
    config: { cloudflaredPath: stub, lanPort: 4310 },
    store,
    target: () => ({ host: '0.0.0.0', port: 4310 })
  })
  await tunnel.load()
  assert.equal(tunnel.origin(), 'http://127.0.0.1:4310')
  assert.deepEqual(tunnel.args().slice(-2), ['--url', 'http://127.0.0.1:4310'])
})

test('named mode refuses to start without a token or a hostname', async (t) => {
  const { store, dir } = await tempStore()
  const stub = await stubBinary(dir)
  const tunnel = new CloudflaredTunnel({
    config: { cloudflaredPath: stub, lanPort: 3085 },
    store,
    target: () => ({ host: '127.0.0.1', port: 3085 })
  })
  t.after(() => tunnel.dispose())
  await tunnel.load()
  const missingToken = await tunnel.apply({ enabled: true, mode: 'named', hostname: 'bridge.example.com' })
  assert.equal(missingToken.state, 'error')
  assert.match(missingToken.lastError, /token/)

  await tunnel.apply({ token: 'secret-token-value' })
  const missingHost = await tunnel.apply({ enabled: true, mode: 'named', hostname: '' })
  assert.equal(missingHost.state, 'error')
  assert.match(missingHost.lastError, /域名/)
})

test('named mode advertises the stable wss URL and never logs the token', async (t) => {
  const { store, dir } = await tempStore()
  const stub = await stubBinary(dir, { url: '' })
  const tunnel = new CloudflaredTunnel({
    config: { cloudflaredPath: stub, lanPort: 3085 },
    store,
    target: () => ({ host: '127.0.0.1', port: 3085 })
  })
  t.after(() => tunnel.dispose())
  await tunnel.load()
  await tunnel.apply({ mode: 'named', hostname: 'bridge.example.com', token: 'super-secret' })
  const started = await tunnel.apply({ enabled: true })
  assert.equal(started.publicUrl, 'wss://bridge.example.com/ws/mobile')
  assert.equal(await waitFor(() => tunnel.status().state === 'running'), true)
  assert.equal(tunnel.status().publicUrl, 'wss://bridge.example.com/ws/mobile')
  assert.ok(!tunnel.status().log.join('\n').includes('super-secret'))
  await tunnel.stop('test')
})

test('a missing binary surfaces as `missing`, not a crash', async () => {
  const { store } = await tempStore()
  const tunnel = new CloudflaredTunnel({
    config: { cloudflaredPath: path.join(os.tmpdir(), 'definitely-not-cloudflared'), lanPort: 3085 },
    store,
    target: () => ({ host: '127.0.0.1', port: 3085 }),
    binaryFallback: []
  })
  await withEmptyPath(async () => {
    await tunnel.load()
    const status = await tunnel.apply({ enabled: true, mode: 'quick' })
    assert.equal(status.installed, false)
    assert.equal(status.state, 'missing')
    assert.match(status.lastError, /cloudflared/)
  })
})

test('tunnel settings and the token survive a store reload', async () => {
  const { store, dir } = await tempStore()
  await store.saveTunnelSettings({ enabled: true, mode: 'named', hostname: 'Bridge.Example.com' })
  await store.saveTunnelToken('token-abc')

  const settings = store.tunnelSettings()
  assert.equal(settings.enabled, true)
  assert.equal(settings.mode, 'named')
  assert.equal(settings.hostname, 'bridge.example.com')
  assert.equal(settings.hasToken, true)

  const reloaded = new Store({ stateDir: dir, gatewayName: 'Test Mac', mode: 'persistent' })
  await reloaded.load()
  assert.deepEqual(reloaded.tunnelSettings(), settings)
  assert.equal(await reloaded.readTunnelToken(), 'token-abc')

  const raw = JSON.parse(await fsp.readFile(path.join(dir, 'state.json'), 'utf8'))
  assert.ok(!JSON.stringify(raw).includes('token-abc'), 'token must not land in state.json')
  const mode = (await fsp.stat(path.join(dir, 'tunnel-token'))).mode & 0o777
  assert.equal(mode, 0o600)

  await reloaded.clearTunnelToken()
  assert.equal(reloaded.tunnelSettings().hasToken, false)
})

test('automatic restarts stop after a bounded number of attempts', async (t) => {
  // AUDIT 2026-11-04 P2-24: the backoff was capped but the count never was, so
  // a wrong token / wrong hostname respawned cloudflared forever.
  const { store } = await tempStore()
  const tunnel = new CloudflaredTunnel({
    config: { cloudflaredPath: '/nonexistent/cloudflared', lanPort: 3085 },
    store,
    target: () => ({ host: '127.0.0.1', port: 3085 }),
    binaryFallback: []
  })
  t.after(() => tunnel.dispose())
  await tunnel.load()
  tunnel.settings = { enabled: true, mode: 'quick', hostname: '' }

  tunnel.attempts = 4
  tunnel.scheduleRestart()
  assert.ok(tunnel.restartTimer !== undefined, 'a retry is still scheduled below the ceiling')
  clearTimeout(tunnel.restartTimer)
  tunnel.restartTimer = undefined

  tunnel.attempts = 5
  tunnel.scheduleRestart()
  assert.equal(tunnel.restartTimer, undefined, 'no sixth restart is scheduled')
  assert.equal(tunnel.status().state, 'error')
  assert.match(tunnel.status().lastError, /反复失败/)

  // A manual start is the reader saying "try again": fresh budget.
  tunnel.state = 'stopped'
  tunnel.attempts = 5
  await tunnel.start('manual')
  assert.equal(tunnel.attempts, 0)
})
