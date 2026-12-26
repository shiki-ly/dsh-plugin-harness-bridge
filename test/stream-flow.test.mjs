import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { WebSocket } from 'ws'
import { Store } from '../lib/store.mjs'
import { createGateway } from '../lib/gateway.mjs'
import { snapshotFromFrame } from '../lib/host.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitUntilAborted = (signal) => new Promise((resolve) => {
  if (signal?.aborted === true) { resolve(); return }
  signal?.addEventListener('abort', resolve, { once: true })
})

function chunkFrame(index, bytes, random = false) {
  // permessage-deflate crushes repeated text, so backlog tests need data
  // that stays big on the wire.
  const text = random ? crypto.randomBytes(bytes).toString('base64') : 'x'.repeat(bytes)
  return { type: 'assistant-stream', frame: { type: 'chunk', revision: 1, index, chunk: { type: 'text', text } } }
}

/**
 * A fake host whose session follow plays a caller-supplied script. The script
 * is a function receiving the abort signal and returning an async generator
 * over follow frames (snapshot / event / assistant-stream).
 */
async function makeGateway({ config: extraConfig = {}, follow } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-stream-'))
  const config = {
    mode: 'persistent',
    gatewayName: 'Stream Test Mac',
    lanEnabled: true,
    lanHost: '127.0.0.1',
    lanPort: 0,
    pairingTtlMs: 60000,
    temporaryWaitMs: 60000,
    maxClients: 8,
    commandApproval: 'confirm',
    commandApprovalTtlMs: 5000,
    mdnsEnabled: false,
    panelDiscoveryEnabled: false,
    defaultScopes: ['talk', 'decide'],
    settingsWritable: [],
    stateDir: dir,
    ...extraConfig
  }
  const store = new Store(config)
  await store.load()
  const host = {
    peer: { dispose: async () => {} },
    services: () => ({}),
    features: () => ({}),
    describe: () => ({ dshVersion: '0.2.1-rc.2', node: process.version, platform: process.platform, arch: process.arch }),
    listSessions: async () => [{ sessionId: 's1', updatedAt: 1, running: false, blank: false, cwd: '/tmp' }],
    invoke: async () => { throw new Error('unexpected invoke') },
    stream: async () => { throw new Error('unexpected stream') },
    follow: follow ?? (async function* () { await waitUntilAborted() }),
    snapshotFromFrame
  }
  const gateway = createGateway({ config, store, host })
  gateway.setHitl({
    replay: () => {},
    approve: () => ({ accepted: false, reason: 'not-pending' }),
    answer: () => ({ accepted: false, reason: 'not-pending' }),
    cancelQuestion: () => ({ accepted: false, reason: 'not-pending' }),
    pendingCount: () => 0,
    delegateAll: () => {}
  })
  gateway.setAdminHandler(() => false)
  await gateway.start()
  const port = gateway.status().port
  const pairing = store.createPairing({ scopes: ['talk'], deviceName: 'Test Phone' })
  return { gateway, store, port, pairing }
}

function createInbox(ws) {
  const frames = []
  const waiters = []
  ws.on('message', (data) => {
    const frame = JSON.parse(data.toString())
    const index = waiters.findIndex((waiter) => waiter.predicate(frame))
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1)
      clearTimeout(waiter.timer)
      waiter.resolve(frame)
      return
    }
    frames.push(frame)
  })
  return function next(predicate, timeoutMs = 4000) {
    const index = frames.findIndex(predicate)
    if (index >= 0) return Promise.resolve(frames.splice(index, 1)[0])
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: undefined }
      waiter.timer = setTimeout(() => {
        const position = waiters.indexOf(waiter)
        if (position >= 0) waiters.splice(position, 1)
        reject(new Error(`timed out; saw ${frames.map((item) => item.kind).join(', ')}`))
      }, timeoutMs)
      waiters.push(waiter)
    })
  }
}

async function pairConnected({ port, pairing }, deviceId = 'device-stream') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`, ['dsh-mobile-v1', `dsh-pair.${pairing.code}`], {
    headers: { 'X-DSH-Device-ID': deviceId }
  })
  const next = createInbox(ws)
  const paired = await next((frame) => frame.kind === 'paired')
  await next((frame) => frame.kind === 'hello')
  return { ws, next, token: paired.token }
}

test('permessage-deflate is only negotiated when the client offers it', async () => {
  const ctx = await makeGateway()
  try {
    const { ws, next, token } = await pairConnected(ctx)
    ws.close()

    const upgrade = (offerExtensions) => new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64')
      const request = http.request({
        host: '127.0.0.1',
        port: ctx.port,
        path: '/ws/mobile',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Protocol': `dsh-mobile-v1, dsh-auth.${token}`,
          ...(offerExtensions ? { 'Sec-WebSocket-Extensions': 'permessage-deflate; client_max_window_bits' } : {})
        }
      })
      request.on('upgrade', (res, socket) => {
        resolve({ extensions: res.headers['sec-websocket-extensions'] })
        socket.destroy()
      })
      request.on('response', (res) => reject(new Error(`no upgrade: ${res.statusCode}`)))
      request.on('error', reject)
      request.end()
    })

    const offered = await upgrade(true)
    assert.match(String(offered.extensions), /permessage-deflate/)
    const plain = await upgrade(false)
    assert.equal(plain.extensions, undefined)
  } finally {
    await ctx.gateway.stop()
  }
})

test('afterSeq delivers a delta snapshot and falls back to full', async () => {
  const follow = async function* (sessionId, signal) {
    yield {
      type: 'snapshot', cursor: 4, hasMore: false,
      records: [1, 2, 3, 4].map((seq) => ({ type: 'event', event: { type: 'user/message', seq, time: seq * 10, data: { text: `m${seq}` } } })),
      assistantStream: { revision: 1 }
    }
    await waitUntilAborted(signal)
  }
  const ctx = await makeGateway({ follow })
  try {
    const { ws, next } = await pairConnected(ctx)

    ws.send(JSON.stringify({ type: 'subscribe', sessionId: 's1', assistantStream: true, afterSeq: 2 }))
    await next((frame) => frame.kind === 'subscribed')
    const delta = await next((frame) => frame.kind === 'session-snapshot')
    assert.equal(delta.mode, 'delta')
    assert.equal(delta.fromSeq, 2)
    assert.deepEqual(delta.events.map((event) => event.seq), [3, 4])

    ws.send(JSON.stringify({ type: 'subscribe', sessionId: 's1', assistantStream: true, afterSeq: 99 }))
    await next((frame) => frame.kind === 'subscribed')
    const ahead = await next((frame) => frame.kind === 'session-snapshot')
    assert.equal(ahead.mode, 'full')
    assert.equal(ahead.events.length, 4)

    ws.send(JSON.stringify({ type: 'subscribe', sessionId: 's1', assistantStream: true }))
    await next((frame) => frame.kind === 'subscribed')
    const legacy = await next((frame) => frame.kind === 'session-snapshot')
    assert.equal(legacy.mode, 'full')
    assert.equal(legacy.events.length, 4)

    ws.close()
  } finally {
    await ctx.gateway.stop()
  }
})

test('coalesceMs batches stream frames and never reorders them behind other frames', async () => {
  const follow = async function* (sessionId, signal) {
    yield {
      type: 'snapshot', cursor: 2, hasMore: false,
      records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1, data: { text: 'hi' } } }],
      assistantStream: { revision: 1 }
    }
    yield chunkFrame(0, 8)
    yield chunkFrame(1, 8)
    await sleep(5)
    yield { type: 'event', event: { type: 'turn/end', seq: 2, time: 2, data: {} } }
    yield chunkFrame(2, 8)
    await waitUntilAborted(signal)
  }
  const ctx = await makeGateway({ follow })
  try {
    const { ws, next } = await pairConnected(ctx)

    ws.send(JSON.stringify({ type: 'subscribe', sessionId: 's1', assistantStream: true, coalesceMs: 200 }))
    await next((frame) => frame.kind === 'subscribed')
    await next((frame) => frame.kind === 'session-snapshot')

    // The turn-end event is sent straight away, so the two buffered chunks
    // must reach the wire first, merged into one batch.
    const batch = await next((frame) => frame.kind === 'assistant-stream.batch')
    assert.equal(batch.frames.length, 2)
    assert.deepEqual(batch.frames.map((frame) => frame.index), [0, 1])
    const end = await next((frame) => frame.kind === 'event')
    assert.equal(end.seq, 2)

    // A lone chunk after the batch keeps the legacy single-frame shape.
    const single = await next((frame) => frame.kind === 'assistant-stream', 2000)
    assert.equal(single.frame.index, 2)

    ws.close()
  } finally {
    await ctx.gateway.stop()
  }
})

test('lossy subscribers get stream-backlog on a stalled socket and stream-resync after it drains', async () => {
  let index = 0
  const follow = async function* (sessionId, signal) {
    yield {
      type: 'snapshot', cursor: 1, hasMore: false,
      records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1, data: { text: 'hi' } } }],
      assistantStream: { revision: 1 }
    }
    while (signal?.aborted !== true) {
      yield chunkFrame(index++, 256 * 1024, true)
      await sleep(40)
    }
  }
  const ctx = await makeGateway({ follow, config: { streamBacklogBytes: 64 * 1024 } })
  try {
    const { ws, next } = await pairConnected(ctx, 'device-lossy')

    ws.send(JSON.stringify({ type: 'subscribe', sessionId: 's1', assistantStream: true, lossy: true }))
    await next((frame) => frame.kind === 'subscribed')
    await next((frame) => frame.kind === 'session-snapshot')

    // Stall the receiver so the server's bufferedAmount climbs past the
    // limit; the next produced chunk must be dropped, not queued. The notice
    // itself travels on the stalled socket, so degradation is confirmed via
    // the status counter and the frames are read after the drain.
    ws._socket.pause()
    let droppedTotal = 0
    for (let i = 0; i < 100 && droppedTotal === 0; i++) {
      await sleep(80)
      droppedTotal = ctx.gateway.status().streamDropped
    }
    assert.ok(droppedTotal >= 1, 'gateway never entered stream backlog')

    ws._socket.resume()
    const backlog = await next((frame) => frame.kind === 'stream-backlog', 8000)
    assert.ok(backlog.at > 0)
    const resync = await next((frame) => frame.kind === 'stream-resync', 8000)
    assert.ok(resync.dropped >= 1)

    ws.close()
  } finally {
    await ctx.gateway.stop()
  }
})
