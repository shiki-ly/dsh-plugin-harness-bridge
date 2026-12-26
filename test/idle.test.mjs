import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { WebSocket } from 'ws'
import { Store } from '../lib/store.mjs'
import { createGateway } from '../lib/gateway.mjs'
import { NotifyInbox } from '../lib/notify.mjs'

/**
 * A phone that switches networks leaves a half-open socket: no close event, so
 * the server would keep it "online" forever. The sweep drops silent clients and
 * must never touch one that is still pinging.
 */
async function makeGateway(idleMs) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-idle-'))
  const config = {
    mode: 'persistent',
    gatewayName: 'Idle Mac',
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
    denyCommands: [],
    stateDir: dir,
    defaultScopes: ['talk'],
    publicUrl: '',
    commandApproval: 'confirm',
    mdnsEnabled: false,
    panelDiscoveryEnabled: false,
    clientIdleMs: idleMs
  }
  const store = new Store(config)
  await store.load()
  const inbox = new NotifyInbox({ stateDir: dir, maxItems: 10 })
  await inbox.load()
  const host = {
    features: () => ({}),
    services: () => ({}),
    describe: () => ({}),
    listWorkspaces: async () => [],
    listSessions: async () => []
  }
  const gateway = createGateway({ config, store, host, inbox })
  await gateway.start()
  return { gateway, store, port: gateway.status().port }
}

function connectOnce(port, store, deviceId, options = {}) {
  const pairing = store.createPairing({ scopes: ['talk'], deviceName: deviceId })
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`,
      ['dsh-mobile-v1', `dsh-pair.${pairing.code}`],
      { headers: { 'X-DSH-Device-ID': deviceId, 'X-DSH-Device-Platform': 'test' }, ...options })
    socket.on('message', (data) => {
      try {
        const frame = JSON.parse(String(data))
        if (frame.kind === 'hello') resolve(socket)
      } catch {}
    })
    socket.on('error', reject)
    setTimeout(() => reject(new Error('hello timeout')), 5000)
  })
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('a client that stops answering WS pings is dropped', async () => {
  // `autoPong: false` is what a half-open TCP socket looks like to the server:
  // the connection object is still there, nothing ever comes back.
  const { gateway, store, port } = await makeGateway(300)
  const sockets = []
  try {
    const dead = await connectOnce(port, store, 'dead-phone', { autoPong: false })
    sockets.push(dead)
    assert.equal(gateway.status().clients.length, 1)

    await wait(1200)
    assert.equal(gateway.status().clients.length, 0, 'a silent peer must be swept')
  } finally {
    for (const socket of sockets) {
      try { socket.terminate() } catch {}
    }
    await gateway.stop()
  }
})

test('an idle but responsive client is kept', async () => {
  const { gateway, store, port } = await makeGateway(300)
  const sockets = []
  try {
    const quiet = await connectOnce(port, store, 'quiet-phone')
    sockets.push(quiet)
    // No app-level pings at all: the server's own WS ping/pong keeps it alive.
    await wait(1200)
    assert.equal(gateway.status().clients.length, 1, 'pongs are proof of life')
  } finally {
    for (const socket of sockets) {
      try { socket.terminate() } catch {}
    }
    await gateway.stop()
  }
})

test('a second connection for the same device replaces the first', async () => {
  const { gateway, store, port } = await makeGateway(60000)
  const sockets = []
  try {
    const first = await connectOnce(port, store, 'roaming-phone', { autoPong: false })
    sockets.push(first)
    const closed = new Promise((resolve) => first.once('close', () => resolve(true)))

    const second = await connectOnce(port, store, 'roaming-phone')
    sockets.push(second)

    assert.equal(await closed, true, 'the stale twin is terminated')
    const clients = gateway.status().clients
    assert.equal(clients.length, 1, 'only the new connection remains')
  } finally {
    for (const socket of sockets) {
      try { socket.terminate() } catch {}
    }
    await gateway.stop()
  }
})
