import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { WebSocket } from 'ws'
import { Store } from '../lib/store.mjs'
import { createGateway } from '../lib/gateway.mjs'
import { createAdmin } from '../lib/admin.mjs'
import { BRIDGE_VERSION, snapshotFromFrame } from '../lib/host.mjs'

async function makeGateway() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-gateway-'))
  const config = {
    mode: 'persistent',
    gatewayName: 'Test Mac',
    lanEnabled: true,
    lanHost: '127.0.0.1',
    lanPort: 0,
    pairingTtlMs: 60000,
    temporaryWaitMs: 60000,
    maxClients: 8,
    maxUploadBytes: 1024 * 1024,
    watchDebounceMs: 25,
    runTimeoutMs: 60000,
    maxRunTimeoutMs: 120000,
    denyCommands: ['sudo'],
    terminalMaxInputBytes: 1024,
    maxDownloadBytes: 1024 * 1024,
    settingsWritable: ['llm-deepseek.temperature'],
    notifyMaxItems: 20,
    stateDir: dir,
    defaultScopes: ['talk', 'decide', 'files.read', 'notify'],
    publicUrl: '',
    commandApproval: 'confirm',
    commandApprovalTtlMs: 5000,
    mdnsEnabled: false,
    panelDiscoveryEnabled: false
  }
  const store = new Store(config)
  await store.load()
  const runFixtures = {
    executions: [],
    uplink: [],
    defaultSelection: { provider: 'deepseek', model: 'deepseek-chat' }
  }
  const fakeShell = {
    resolve(request) {
      return {
        command: request.command,
        workdir: request.workdir ?? '/tmp',
        timeoutMs: request.timeoutMs ?? 60000,
        onExpiry: request.onExpiry ?? 'kill',
        ...(request.env === undefined ? {} : { env: request.env })
      }
    },
    async execute(spec) {
      // The bridge prefixes a pid-capture write; a real shell emits no output
      // for it, so the fake shell drops it before echoing the command.
      const command = String(spec.command).replace(/^printf '%s' "\$\$" > '[\s\S]*?' 2>\/dev\/null; /, '')
      const text = `ran ${command}\n`
      const execution = {
        status: 'running',
        exitCode: null,
        signal: null,
        observed: {
          stdout: {
            readFrom(from) {
              const delta = from < text.length ? text.slice(from) : ''
              return { text: delta, nextOffset: from + delta.length, lossy: false }
            }
          },
          stderr: { readFrom() { return { text: '', nextOffset: 0, lossy: false } } }
        },
        done: undefined,
        kill() {
          execution.status = 'killed'
          execution.signal = 'SIGTERM'
          execution.finish()
          return true
        }
      }
      execution.done = new Promise((resolve) => { execution.resolveDone = resolve })
      execution.finish = () => execution.resolveDone()
      setTimeout(() => {
        execution.status = 'completed'
        execution.exitCode = 0
        execution.finish()
      }, 20)
      runFixtures.executions.push(execution)
      return execution
    }
  }
  const fakeJobs = [{
    id: 'job-1',
    kind: 'bash',
    label: 'npm test',
    status: 'running',
    startedAt: 1,
    output: { total: 11, earliest: 0 }
  }]
  const fakeTerminal = {
    id: 't1',
    title: 'Terminal 1',
    shell: { path: '/bin/zsh', args: [], name: 'zsh' },
    cwd: '/tmp',
    cols: 80,
    rows: 24,
    state: 'running',
    exitCode: null
  }
  const host = {
    peer: { dispose: async () => {} },
    services: () => ({
      typertGateway: true, connection: true, fs: true, shell: true, jobs: true,
      jobController: true, terminalController: true, schedule: true, subprocess: true, tools: true,
      pluginManager: true, pluginInventory: true, settings: true, llm: true, agentDefaultModel: true, skills: true
    }),
    features: () => ({
      shell: true, jobController: true, terminalController: true, schedule: true,
      pluginManager: true, pluginInventory: true, settings: true, llm: true, agentDefaultModel: true, skills: true
    }),
    service: (name) => {
      if (name === 'agentDefaultModel') {
        return {
          currentSelection: () => runFixtures.defaultSelection,
          saveSelection: async (next) => { runFixtures.defaultSelection = next }
        }
      }
      if (name === 'skills') {
        return {
          list: async () => [{
            name: 'diagram',
            description: 'Draw diagrams',
            provider: 'filesystem',
            source: 'user-dsh',
            invocation: { modelInvocable: true, userInvocable: false }
          }]
        }
      }
      return undefined
    },
    get shell() { return fakeShell },
    modelCatalog: async () => ({
      default: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
      routableProviders: ['deepseek', 'anthropic'],
      groups: [
        {
          id: 'deepseek',
          name: 'DeepSeek',
          models: [
            {
              id: 'deepseek-chat',
              name: 'DeepSeek Chat',
              description: 'fast chat',
              reasoning: {
                efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }],
                defaultEffort: 'high'
              }
            },
            { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }
          ]
        },
        { id: 'anthropic', name: 'Anthropic', models: [{ id: 'claude', name: 'Claude' }] }
      ],
      failures: [{ id: 'broken', name: 'Broken', message: 'no key' }]
    }),
    modelSelection: async (sessionId) => sessionId === 's1'
      ? { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'max' }
      : null,
    selectModel: async (request) => ({
      selected: {
        provider: request.provider,
        model: request.model,
        ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort })
      }
    }),
    invoke: async (namespace, method, args) => {
      if (namespace === 'job' && method === 'kill') return { outcome: 'requested' }
      if (namespace === 'terminal' && method === 'list') return [fakeTerminal]
      if (namespace === 'terminal' && method === 'shells') return [fakeTerminal.shell]
      if (namespace === 'terminal' && method === 'create') {
        return {
          ...fakeTerminal,
          id: args?.request?.id ?? 't-new',
          cols: args?.request?.cols ?? 80,
          rows: args?.request?.rows ?? 24
        }
      }
      if (namespace === 'terminal' && (method === 'rename' || method === 'close')) return undefined
      if (namespace === 'schedule' && method === 'catalog') return [{ id: 'sched-1', title: 'Reminder', sessionId: 's1' }]
      if (namespace === 'schedule' && method === 'list') return [{ id: 'sched-1', title: 'Reminder', sessionId: 's1' }]
      if (namespace === 'schedule' && method === 'delete') return { deleted: true, id: args?.request?.id }
      if (namespace === 'schedule' && method === 'update') return { id: args?.request?.id, updated: true, record: { id: args?.request?.id } }
      if (namespace === 'pluginInventory' && method === 'list') {
        return {
          managementAvailable: true,
          entries: [
            { entryId: 'e1', moduleName: 'dsh-tool-todo', meta: { title: 'Todo' }, enabled: true, fiberPhase: 'active' },
            { entryId: 'e2', moduleName: 'broken-plugin', enabled: false, fiberPhase: 'failed' }
          ],
          agentPresets: [{ id: 'standard', name: 'Standard', isDefault: true, rows: [{ entryId: null, moduleName: 'x' }] }]
        }
      }
      if (namespace === 'pluginManager' && method === 'listPlugins') {
        return [{ id: 'e1', enabled: true }]
      }
      if (namespace === 'pluginManager' && method === 'listBundles') {
        return [{ name: 'dsh-base', enabled: true, installed: true, removable: false }]
      }
      if (namespace === 'pluginManager' && method === 'inspect') {
        return { status: 'accepted', kind: 'registry', name: args?.spec, version: '1.0.0' }
      }
      if (namespace === 'pluginManager' && method === 'installBundle') {
        return { name: args?.spec, changed: true }
      }
      if (namespace === 'pluginManager' && method === 'setPluginEnabled') {
        return { id: args?.id, enabled: args?.enabled, changed: true }
      }
      if (namespace === 'pluginManager' && method === 'setBundleEnabled') {
        return { name: args?.name, enabled: args?.enabled, changed: true }
      }
      if (namespace === 'pluginManager' && method === 'removeBundle') {
        return { name: args?.name, removed: true }
      }
      if (namespace === 'llm' && method === 'listProviders') {
        return [{ id: 'deepseek', name: 'DeepSeek', api: 'openai' }]
      }
      if (namespace === 'llm' && method === 'listConfigurableProviders') {
        return [{ id: 'deepseek', settingsNs: 'llm-deepseek' }]
      }
      if (namespace === 'settings' && method === 'describe') {
        return {
          writable: true,
          hasDocument: true,
          namespaces: [{
            ns: 'llm-deepseek',
            autoGenerate: true,
            schema: { type: 'object' },
            value: { temperature: 0.7, apiKey: '***' },
            user: { temperature: 0.5 },
            secrets: [{ path: ['apiKey'], set: true }]
          }]
        }
      }
      if (namespace === 'settings' && method === 'update') {
        return { ns: args?.ns, value: args?.patch, revision: 2 }
      }
      throw new Error(`unexpected invoke: ${namespace}/${method}`)
    },
    stream: async (namespace, method, args, signal, uplink) => {
      if (namespace === 'job' && method === 'list') {
        return (async function* list() {
          yield { type: 'rows', jobs: fakeJobs }
        })()
      }
      if (namespace === 'job' && method === 'follow') {
        return (async function* follow() {
          yield { type: 'opened', job: fakeJobs[0], from: args?.request?.from ?? 0 }
          yield { type: 'output', chunks: [{ at: 0, channel: 'stdout', text: 'job output\n' }], next: 11 }
        })()
      }
      if (namespace === 'terminal' && method === 'attach') {
        if (uplink !== undefined) {
          ;(async () => {
            try {
              for await (const item of uplink) runFixtures.uplink.push(item)
            } catch {
              // The attachment ended.
            }
          })()
        }
        const terminal = { ...fakeTerminal, id: args?.id ?? 't1' }
        return (async function* attach() {
          yield { type: 'snapshot', sequence: 0, screen: '$ ', info: terminal, writable: true }
          yield { type: 'output', sequence: 0, data: 'hello\n' }
          await new Promise((resolve) => {
            if (signal?.aborted === true) { resolve(); return }
            signal?.addEventListener('abort', resolve, { once: true })
          })
        })()
      }
      throw new Error(`unexpected stream: ${namespace}/${method}`)
    },
    describe: () => ({ dshVersion: '0.2.1-rc.2', node: process.version, platform: process.platform, arch: process.arch }),
    listSessions: async () => [{ sessionId: 's1', updatedAt: 1, running: false, blank: false, cwd: '/tmp', projections: { asOfSeq: 1, values: { title: 'One' } } }],
    sessionEvents: async () => ({
      complete: true,
      events: [
        { type: 'user/message', seq: 1, time: 1000, data: { text: 'hi' } },
        { type: 'request/context', seq: 2, time: 1100, data: { provider: 'deepseek', model: 'deepseek-chat' } },
        { type: 'assistant/message', seq: 3, time: 2000, data: { usage: { inputTokens: 10, outputTokens: 2 } } }
      ]
    }),
    listWorkspaces: async () => [],
    createSession: async () => ({ sessionId: 's-new', agentPreset: 'standard' }),
    prompt: async () => ({ sessionId: 's1', mode: 'queue' }),
    cancel: async () => ({ accepted: true }),
    runCommand: async (_sessionId, line) => ({ matched: true, commandId: 'cmd-1', result: { kind: 'success', line } }),
    readAttachment: async ({ sessionId, attachmentId }) => {
      if (sessionId !== 's1' || attachmentId !== 'sha256:abc') {
        throw Object.assign(new Error('Image is not referenced by this session.'), {
          code: 'session/attachment-invalid'
        })
      }
      return {
        attachment: { attachmentId, mediaType: 'image/png', bytes: 3, width: 1, height: 1, name: 'a.png' },
        data: Buffer.from('png').toString('base64')
      }
    },
    history: async () => ({ type: 'history', sessionId: 's1', historyFormatVersion: 4, cursor: 2, events: [{ type: 'user/message', seq: 1, time: 1, data: { text: 'hi' } }], hasMore: false, nextBeforeSeq: -1, bytes: 10, view: 'conversation' }),
    async *follow() {
      yield {
        type: 'snapshot', cursor: 2, hasMore: false,
        records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1, data: { text: 'hi' } } }],
        projections: { asOfSeq: 2, values: {} },
        assistantStream: { revision: 1 }
      }
      yield { type: 'event', event: { type: 'assistant/message', seq: 2, time: 2, data: { text: 'ok' } } }
      yield { type: 'assistant-stream', frame: { type: 'chunk', revision: 1, index: 0, chunk: { type: 'text', text: 'o' } } }
    },
    snapshotFromFrame
  }
  const gateway = createGateway({ config, store, host })
  gateway.setHitl({ replay: () => {}, approve: () => ({ accepted: false, reason: 'not-pending' }), answer: () => ({ accepted: false, reason: 'not-pending' }), cancelQuestion: () => ({ accepted: false, reason: 'not-pending' }), pendingCount: () => 0, delegateAll: () => {} })
  gateway.setAdminHandler(() => false)
  await gateway.start()
  const port = gateway.status().port
  const pairing = store.createPairing({ scopes: ['talk', 'decide'], deviceName: 'Test Phone' })
  return { gateway, store, host, config, port, pairing, runFixtures }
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

test('gateway pairs, lists sessions and streams a subscribed session', async () => {
  const { gateway, port, pairing } = await makeGateway()
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`, ['dsh-mobile-v1', `dsh-pair.${pairing.code}`], {
    headers: { 'X-DSH-Device-ID': 'device-1', 'X-DSH-Device-Platform': 'test' }
  })
  try {
    const next = createInbox(ws)
    const paired = await next((frame) => frame.kind === 'paired')
    assert.equal(typeof paired.token, 'string')
    const hello = await next((frame) => frame.kind === 'hello')
    assert.equal(hello.protocol, 3)
    assert.equal(hello.gatewayName, 'Test Mac')
    assert.ok(hello.capabilities.includes('session-create'))

    ws.send(JSON.stringify({ type: 'ping' }))
    const pong = await next((frame) => frame.kind === 'pong')
    assert.ok(pong.at > 0)

    ws.send(JSON.stringify({ type: 'sessions' }))
    const sessions = await next((frame) => frame.kind === 'sessions')
    assert.equal(sessions.items[0].sessionId, 's1')
    assert.equal(sessions.items[0].projections.values.title, 'One')

    ws.send(JSON.stringify({ type: 'session-create', requestId: 'r1' }))
    const created = await next((frame) => frame.kind === 'session-created')
    assert.equal(created.sessionId, 's-new')
    assert.equal(created.requestId, 'r1')

    ws.send(JSON.stringify({ type: 'subscribe', sessionId: 's1', assistantStream: true }))
    const subscribed = await next((frame) => frame.kind === 'subscribed')
    assert.equal(subscribed.sessionId, 's1')
    const snapshot = await next((frame) => frame.kind === 'session-snapshot')
    assert.equal(snapshot.sessionId, 's1')
    assert.equal(snapshot.events.length, 1)
    const event = await next((frame) => frame.kind === 'event')
    assert.equal(event.seq, 2)
    const stream = await next((frame) => frame.kind === 'assistant-stream')
    assert.equal(stream.frame.type, 'chunk')

    ws.send(JSON.stringify({ type: 'message', sessionId: 's1', text: 'hello', mode: 'queue' }))
    const sent = await next((frame) => frame.kind === 'sent')
    assert.equal(sent.sessionId, 's1')

    ws.send(JSON.stringify({ type: 'history', sessionId: 's1' }))
    const history = await next((frame) => frame.kind === 'history')
    assert.equal(history.events.length, 1)

    ws.send(JSON.stringify({ type: 'approval-response', rpcId: 'missing', sessionId: 's1', approvalId: 'x', outcome: 'rejected' }))
    const receipt = await next((frame) => frame.kind === 'approval-response')
    assert.equal(receipt.accepted, false)
    assert.equal(receipt.reason, 'not-pending')
  } finally {
    ws.close()
    await gateway.stop()
  }
})


test('scopes gate core frames and hb methods', async () => {
  const { gateway, store, port } = await makeGateway()
  const pairing = store.createPairing({ scopes: ['notify'], deviceName: 'Notify Only' })
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`, ['dsh-mobile-v1', `dsh-pair.${pairing.code}`], {
    headers: { 'X-DSH-Device-ID': 'device-notify' }
  })
  try {
    const next = createInbox(ws)
    await next((frame) => frame.kind === 'paired')
    const hello = await next((frame) => frame.kind === 'hello')
    assert.deepEqual(hello.scopes, ['notify'])
    assert.ok(hello.capabilities.includes('hb1'))
    assert.ok(Array.isArray(hello.hbMethods))

    ws.send(JSON.stringify({ type: 'sessions' }))
    const denied = await next((frame) => frame.kind === 'error')
    assert.equal(denied.code, 'forbidden')
    assert.equal(denied.requiredScope, 'talk')
    assert.equal(denied.requestType, 'sessions')

    ws.send(JSON.stringify({ type: 'approval-response', rpcId: 'x', outcome: 'rejected' }))
    const decideDenied = await next((frame) => frame.kind === 'error')
    assert.equal(decideDenied.requiredScope, 'decide')

    ws.send(JSON.stringify({ type: 'ping' }))
    assert.ok((await next((frame) => frame.kind === 'pong')).at > 0)

    ws.send(JSON.stringify({ type: 'hb', id: 'h1', method: 'bridge.info' }))
    const info = await next((frame) => frame.kind === 'hb.result')
    assert.equal(info.id, 'h1')
    assert.equal(info.result.device.id, 'device-notify')
    assert.deepEqual(info.result.scopes, ['notify'])
    assert.ok(info.serverTime > 0)

    ws.send(JSON.stringify({ type: 'hb', id: 'h2', method: 'bridge.audit' }))
    const auditDenied = await next((frame) => frame.kind === 'hb.error')
    assert.equal(auditDenied.id, 'h2')
    assert.equal(auditDenied.error.code, 'forbidden')

    ws.send(JSON.stringify({ type: 'hb', id: 'h3', method: 'nope' }))
    const unsupported = await next((frame) => frame.kind === 'hb.error')
    assert.equal(unsupported.error.code, 'unsupported')

    ws.send(JSON.stringify({ type: 'hb', id: 'h4', method: 'bridge.devices.revoke', params: {} }))
    const keyMissing = await next((frame) => frame.kind === 'hb.error')
    assert.equal(keyMissing.error.code, 'forbidden')
  } finally {
    ws.close()
    await gateway.stop()
  }
})

test('models.catalog and session.selectModel mirror the desktop model surface', async () => {
  const { gateway, store, port } = await makeGateway()
  const device = await store.createDevice({ deviceId: 'dev-models', name: 'Models', scopes: ['talk'] })
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`, ['dsh-mobile-v1'], {
    headers: { 'Authorization': `Bearer ${device.token}`, 'X-DSH-Device-ID': 'dev-models' }
  })
  try {
    const next = createInbox(ws)
    const hello = await next((frame) => frame.kind === 'hello')
    assert.ok(hello.capabilities.includes('models-catalog-v1'))
    assert.ok(hello.hbMethods.some((entry) => entry.method === 'models.catalog' && entry.scope === 'talk'))
    assert.ok(hello.hbMethods.some((entry) => entry.method === 'session.selectModel' && entry.mutating))

    ws.send(JSON.stringify({ type: 'hb', id: 'm1', method: 'models.catalog', params: { sessionId: 's1' } }))
    const catalog = await next((frame) => frame.kind === 'hb.result' && frame.id === 'm1')
    assert.equal(catalog.result.default.model, 'deepseek-chat')
    assert.equal(catalog.result.selection.model, 'deepseek-reasoner')
    assert.equal(catalog.result.providers[0].models[0].reasoning.efforts.length, 2)
    assert.equal(catalog.result.providers[1].models[0].reasoning, undefined)
    assert.deepEqual(catalog.result.failures, [{ id: 'broken', name: 'Broken', message: 'no key' }])

    ws.send(JSON.stringify({ type: 'hb', id: 'm2', method: 'models.catalog' }))
    const bare = await next((frame) => frame.kind === 'hb.result' && frame.id === 'm2')
    assert.equal(bare.result.selection, null)

    ws.send(JSON.stringify({ type: 'hb', id: 'm3', method: 'session.selectModel', params: { sessionId: 's1', provider: 'anthropic', model: 'claude' } }))
    const keyMissing = await next((frame) => frame.kind === 'hb.error' && frame.id === 'm3')
    assert.equal(keyMissing.error.code, 'bad-request')

    ws.send(JSON.stringify({ type: 'hb', id: 'm4', method: 'session.selectModel', params: { sessionId: 's1', provider: 'anthropic', model: 'claude', reasoningEffort: 'max' }, idempotencyKey: 'pick-1' }))
    const picked = await next((frame) => frame.kind === 'hb.result' && frame.id === 'm4')
    assert.deepEqual(picked.result.selected, { provider: 'anthropic', model: 'claude', reasoningEffort: 'max' })

    ws.send(JSON.stringify({ type: 'hb', id: 'm5', method: 'session.selectModel', params: { sessionId: 's1', provider: '', model: 'claude' }, idempotencyKey: 'pick-2' }))
    const bad = await next((frame) => frame.kind === 'hb.error' && frame.id === 'm5')
    assert.equal(bad.error.code, 'bad-request')
  } finally {
    ws.close()
    await gateway.stop()
  }
})

test('panel scope edits hit live clients and hb revoke is idempotent', async () => {
  const { gateway, store, port } = await makeGateway()
  const control = await store.createDevice({ deviceId: 'dev-control', name: 'Control', scopes: ['control.write', 'talk'] })
  await store.createDevice({ deviceId: 'dev-target', name: 'Target', scopes: ['talk'] })
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`, ['dsh-mobile-v1'], {
    headers: { 'Authorization': `Bearer ${control.token}`, 'X-DSH-Device-ID': 'dev-control' }
  })
  try {
    const next = createInbox(ws)
    const hello = await next((frame) => frame.kind === 'hello')
    assert.deepEqual(hello.scopes, ['control.write', 'talk'])

    ws.send(JSON.stringify({ type: 'hb', id: 'c1', method: 'session.command', params: { sessionId: 's1', line: '/permission ask' }, idempotencyKey: 'cmd-1' }))
    const command = await next((frame) => frame.kind === 'hb.result')
    assert.equal(command.result.matched, true)
    assert.equal(command.result.commandId, 'cmd-1')

    ws.send(JSON.stringify({ type: 'hb', id: 'c2', method: 'session.command', params: { sessionId: 's1', line: 'not a command' }, idempotencyKey: 'cmd-2' }))
    const badCommand = await next((frame) => frame.kind === 'hb.error')
    assert.equal(badCommand.error.code, 'bad-request')

    await gateway.updateDevice('dev-control', { scopes: ['control.write'] })
    const updated = await next((frame) => frame.kind === 'scopes-updated')
    assert.deepEqual(updated.scopes, ['control.write'])
    ws.send(JSON.stringify({ type: 'sessions' }))
    const denied = await next((frame) => frame.kind === 'error')
    assert.equal(denied.requiredScope, 'talk')

    ws.send(JSON.stringify({ type: 'hb', id: 'r1', method: 'bridge.devices.revoke', params: { deviceId: 'dev-target' }, idempotencyKey: 'k1' }))
    const first = await next((frame) => frame.kind === 'hb.result')
    assert.equal(first.result.revoked, true)
    ws.send(JSON.stringify({ type: 'hb', id: 'r2', method: 'bridge.devices.revoke', params: { deviceId: 'dev-target' }, idempotencyKey: 'k1' }))
    const second = await next((frame) => frame.kind === 'hb.result')
    assert.equal(second.replayed, true)
    assert.deepEqual(second.result, first.result)

    ws.send(JSON.stringify({ type: 'hb', id: 'r3', method: 'bridge.devices.revoke', params: { deviceId: 'dev-target' }, idempotencyKey: 'k2' }))
    const third = await next((frame) => frame.kind === 'hb.result')
    assert.equal(third.result.revoked, false)
    assert.equal(third.result.reason, 'not-found')
  } finally {
    ws.close()
    await gateway.stop()
  }
})

test('files methods are workspace-fenced and git needs its own scope', async () => {
  const { gateway, store, host, port } = await makeGateway()
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-files-'))
  await fsp.mkdir(path.join(dir, 'sub'))
  await fsp.writeFile(path.join(dir, 'a.txt'), 'hello needle\nsecond needle line\n')
  await fsp.writeFile(path.join(dir, 'sub', 'b.md'), 'nothing here\n')
  host.listWorkspaces = async () => [{ workspaceId: 'w1', title: 'Tmp', path: dir, sessionIds: ['s1', 's2'] }]
  const pairing = store.createPairing({ scopes: ['files.read'], deviceName: 'Files' })
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`, ['dsh-mobile-v1', `dsh-pair.${pairing.code}`], {
    headers: { 'X-DSH-Device-ID': 'device-files' }
  })
  try {
    const next = createInbox(ws)
    await next((frame) => frame.kind === 'hello')
    ws.send(JSON.stringify({ type: 'hb', id: 'w1', method: 'workspace.list' }))
    const workspaces = await next((frame) => frame.kind === 'hb.result' && frame.id === 'w1')
    assert.equal(workspaces.result.items[0].workspaceId, 'w1')
    assert.equal(workspaces.result.items[0].sessions, 2)
    assert.deepEqual(workspaces.result.items[0].sessionIds, ['s1', 's2'])

    ws.send(JSON.stringify({ type: 'hb', id: 'l1', method: 'files.list', params: { workspaceId: 'w1' } }))
    const listing = await next((frame) => frame.kind === 'hb.result' && frame.id === 'l1')
    assert.deepEqual(listing.result.entries.map((entry) => entry.name), ['sub', 'a.txt'])
    assert.equal(listing.result.entries[1].type, 'file')

    ws.send(JSON.stringify({ type: 'hb', id: 'r1', method: 'files.read', params: { workspaceId: 'w1', path: 'a.txt' } }))
    const read = await next((frame) => frame.kind === 'hb.result' && frame.id === 'r1')
    assert.match(read.result.data, /hello needle/)

    ws.send(JSON.stringify({ type: 'hb', id: 's1', method: 'files.search', params: { workspaceId: 'w1', query: 'needle' } }))
    const search = await next((frame) => frame.kind === 'hb.result' && frame.id === 's1')
    assert.equal(search.result.results.length, 2)
    assert.equal(search.result.results[0].path, 'a.txt')

    ws.send(JSON.stringify({ type: 'hb', id: 'e1', method: 'files.read', params: { workspaceId: 'w1', path: '../etc/passwd' } }))
    const escape = await next((frame) => frame.kind === 'hb.error' && frame.id === 'e1')
    assert.equal(escape.error.code, 'files/outside-workspace')

    ws.send(JSON.stringify({ type: 'hb', id: 'g1', method: 'git.status', params: { workspaceId: 'w1' } }))
    const denied = await next((frame) => frame.kind === 'hb.error' && frame.id === 'g1')
    assert.equal(denied.error.code, 'forbidden')

    await gateway.updateDevice('device-files', { scopes: ['files.read', 'git.read'] })
    await next((frame) => frame.kind === 'scopes-updated')
    ws.send(JSON.stringify({ type: 'hb', id: 'g2', method: 'git.status', params: { workspaceId: 'w1' } }))
    const status = await next((frame) => (frame.kind === 'hb.result' || frame.kind === 'hb.error') && frame.id === 'g2', 8000)
    // A plain temp directory is not a repository; either an empty clean status
    // or a git failure is acceptable, but it must not be a scope denial.
    assert.ok(status.kind === 'hb.result' || status.error.code === 'git/failed')
  } finally {
    ws.close()
    await gateway.stop()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})


test('session media reads are session-scoped, read-only and fenced', async () => {
  const { gateway, store, host, port } = await makeGateway()
  const dir = await fsp.mkdtemp(path.join('/tmp', 'hb-session-media-'))
  const svg = path.join(dir, 'chart.svg')
  await fsp.writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg"/>')
  // The fake session's cwd is /tmp: a presented file there is authorized by
  // the session's own working directory, not by a registered workspace.
  host.listWorkspaces = async () => []
  host.listSessions = async () => [{
    sessionId: 's1', updatedAt: 1, running: false, blank: false, cwd: '/tmp',
    projections: { asOfSeq: 1, values: { title: 'One' } }
  }]
  const pairing = store.createPairing({ scopes: ['files.read'], deviceName: 'Media' })
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`, ['dsh-mobile-v1', `dsh-pair.${pairing.code}`], {
    headers: { 'X-DSH-Device-ID': 'device-media' }
  })
  try {
    const next = createInbox(ws)
    const hello = await next((frame) => frame.kind === 'hello')
    assert.ok(hello.hbMethods.some((entry) => entry.method === 'session.files.read'
      && entry.scope === 'files.read'))
    assert.ok(hello.hbMethods.some((entry) => entry.method === 'session.attachment'
      && entry.mutating === false))

    ws.send(JSON.stringify({
      type: 'hb', id: 'a1', method: 'session.attachment',
      params: { sessionId: 's1', attachmentId: 'sha256:abc' }
    }))
    const image = await next((frame) => frame.kind === 'hb.result' && frame.id === 'a1')
    assert.equal(image.result.attachment.mediaType, 'image/png')
    assert.equal(Buffer.from(image.result.data, 'base64').toString(), 'png')

    ws.send(JSON.stringify({
      type: 'hb', id: 'a2', method: 'session.attachment',
      params: { sessionId: 's1', attachmentId: 'sha256:nope' }
    }))
    const missing = await next((frame) => frame.kind === 'hb.error' && frame.id === 'a2')
    assert.equal(missing.error.code, 'session/attachment-invalid')

    ws.send(JSON.stringify({
      type: 'hb', id: 'f1', method: 'session.files.read', params: { sessionId: 's1', path: svg }
    }))
    const file = await next((frame) => frame.kind === 'hb.result' && frame.id === 'f1')
    assert.equal(file.result.name, 'chart.svg')
    assert.match(Buffer.from(file.result.data, 'base64').toString(), /<svg/)

    ws.send(JSON.stringify({
      type: 'hb', id: 'f2', method: 'session.files.read', params: { sessionId: 's1', path: '/etc/hosts' }
    }))
    const outside = await next((frame) => frame.kind === 'hb.error' && frame.id === 'f2')
    assert.equal(outside.error.code, 'files/outside-workspace')
  } finally {
    ws.close()
    await gateway.stop()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('P3 writes, uploads, watch and git commit stay behind their scopes', async () => {
  const { gateway, store, host, port } = await makeGateway()
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-write-'))
  host.listWorkspaces = async () => [{ workspaceId: 'w2', title: 'Write', path: dir, sessionIds: [] }]
  const pairing = store.createPairing({ scopes: ['files.read'], deviceName: 'Writer' })
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`, ['dsh-mobile-v1', `dsh-pair.${pairing.code}`], {
    headers: { 'X-DSH-Device-ID': 'device-writer' }
  })
  try {
    const next = createInbox(ws)
    const hello = await next((frame) => frame.kind === 'hello')
    assert.ok(hello.capabilities.includes('files-write-v1'))
    assert.ok(hello.capabilities.includes('files-watch-v1'))
    assert.ok(hello.capabilities.includes('git-write-v1'))
    assert.ok(hello.hbMethods.some((entry) => entry.method === 'files.write' && entry.scope === 'files.write'))

    const send = (frame) => ws.send(JSON.stringify(frame))
    send({ type: 'hb', id: 'd1', method: 'files.write', params: { workspaceId: 'w2', path: 'note.txt', text: 'nope', create: true }, idempotencyKey: 'k-deny' })
    const denied = await next((frame) => frame.kind === 'hb.error' && frame.id === 'd1')
    assert.equal(denied.error.code, 'forbidden')

    await gateway.updateDevice('device-writer', { scopes: ['files.read', 'files.write'] })
    await next((frame) => frame.kind === 'scopes-updated')

    send({ type: 'hb', id: 'w1', method: 'files.write', params: { workspaceId: 'w2', path: 'note.txt', text: 'v1', create: true }, idempotencyKey: 'k-w1' })
    const created = await next((frame) => frame.kind === 'hb.result' && frame.id === 'w1')
    assert.equal(created.result.created, true)
    assert.match(created.result.version, /^\d+:\d+$/)
    assert.equal(await fsp.readFile(path.join(dir, 'note.txt'), 'utf8'), 'v1')

    send({ type: 'hb', id: 'w2', method: 'files.write', params: { workspaceId: 'w2', path: 'note.txt', text: 'stale' }, idempotencyKey: 'k-w2' })
    const required = await next((frame) => frame.kind === 'hb.error' && frame.id === 'w2')
    assert.equal(required.error.code, 'files/version-required')
    assert.equal(required.error.data.currentVersion, created.result.version)

    send({
      type: 'hb', id: 'w3', method: 'files.write',
      params: { workspaceId: 'w2', path: 'note.txt', text: 'v2', expectedVersion: created.result.version },
      idempotencyKey: 'k-w3'
    })
    const written = await next((frame) => frame.kind === 'hb.result' && frame.id === 'w3')
    assert.equal(written.result.created, false)

    send({
      type: 'hb', id: 'e1', method: 'files.edit',
      params: { workspaceId: 'w2', path: 'note.txt', oldString: 'v2', newString: 'v3', expectedVersion: written.result.version },
      idempotencyKey: 'k-e1'
    })
    const edited = await next((frame) => frame.kind === 'hb.result' && frame.id === 'e1')
    assert.equal(edited.result.replacements, 1)
    assert.equal(await fsp.readFile(path.join(dir, 'note.txt'), 'utf8'), 'v3')

    const body = 'upload body'
    const digest = createHash('sha256').update(body).digest('hex')
    send({
      type: 'hb', id: 'u1', method: 'files.upload.begin',
      params: { workspaceId: 'w2', path: 'up.txt', size: body.length, sha256: digest },
      idempotencyKey: 'k-u1'
    })
    const begun = await next((frame) => frame.kind === 'hb.result' && frame.id === 'u1')
    const uploadId = begun.result.uploadId
    send({
      type: 'hb', id: 'u2', method: 'files.upload.chunk',
      params: { uploadId, offset: 0, data: Buffer.from(body).toString('base64') },
      idempotencyKey: 'k-u2'
    })
    const chunked = await next((frame) => frame.kind === 'hb.result' && frame.id === 'u2')
    assert.equal(chunked.result.received, body.length)
    send({
      type: 'hb', id: 'u3', method: 'files.upload.finish',
      params: { uploadId, sha256: digest },
      idempotencyKey: 'k-u3'
    })
    const finished = await next((frame) => frame.kind === 'hb.result' && frame.id === 'u3')
    assert.equal(finished.result.path, 'up.txt')
    assert.equal(await fsp.readFile(path.join(dir, 'up.txt'), 'utf8'), body)

    send({ type: 'hb', id: 'r1', method: 'files.rename', params: { workspaceId: 'w2', from: 'up.txt', to: 'moved.txt' }, idempotencyKey: 'k-r1' })
    const renamed = await next((frame) => frame.kind === 'hb.result' && frame.id === 'r1')
    assert.equal(renamed.result.to, 'moved.txt')
    send({ type: 'hb', id: 'x1', method: 'files.delete', params: { workspaceId: 'w2', path: 'moved.txt' }, idempotencyKey: 'k-x1' })
    const deleted = await next((frame) => frame.kind === 'hb.result' && frame.id === 'x1')
    assert.equal(deleted.result.deleted, true)

    send({ type: 'hb', id: 'v1', method: 'files.watch', params: { workspaceId: 'w2', paths: [''] } })
    const watch = await next((frame) => frame.kind === 'hb.result' && frame.id === 'v1')
    assert.ok(watch.result.watchId.length > 0)
    await fsp.writeFile(path.join(dir, 'watched.txt'), 'observed')
    const changed = await next((frame) => frame.kind === 'files.changed' && frame.path === 'watched.txt', 5000)
    assert.equal(changed.watchId, watch.result.watchId)
    assert.equal(changed.workspaceId, 'w2')
    assert.equal(changed.exists, true)
    send({ type: 'hb', id: 'v2', method: 'files.unwatch', params: { watchId: watch.result.watchId } })
    const unwatched = await next((frame) => frame.kind === 'hb.result' && frame.id === 'v2')
    assert.equal(unwatched.result.removed, true)

    try {
      execFileSync('git', ['init', '--quiet'], { cwd: dir })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
    } catch {
      // git is optional for the rest of this test.
    }
    send({ type: 'hb', id: 'g0', method: 'git.commit', params: { workspaceId: 'w2', message: 'initial' }, idempotencyKey: 'k-g0' })
    const gitDenied = await next((frame) => frame.kind === 'hb.error' && frame.id === 'g0')
    assert.equal(gitDenied.error.code, 'forbidden')

    await gateway.updateDevice('device-writer', { scopes: ['files.read', 'files.write', 'git.read', 'git.write'] })
    await next((frame) => frame.kind === 'scopes-updated')
    send({ type: 'hb', id: 'g1', method: 'git.commit', params: { workspaceId: 'w2', message: 'initial' }, idempotencyKey: 'k-g1' })
    const committed = await next((frame) => (frame.kind === 'hb.result' || frame.kind === 'hb.error') && frame.id === 'g1', 8000)
    if (committed.kind === 'hb.result') {
      assert.equal(committed.result.committed, true)
      send({ type: 'hb', id: 'g2', method: 'git.commit', params: { workspaceId: 'w2', message: 'again' }, idempotencyKey: 'k-g2' })
      const again = await next((frame) => frame.kind === 'hb.result' && frame.id === 'g2', 8000)
      assert.equal(again.result.committed, false)
      assert.equal(again.result.reason, 'nothing-to-commit')
    }

    const writes = store.queryAudit({ action: 'files.write', limit: 20 })
    assert.ok(writes.some((entry) => entry.result === 'ok' && entry.target === 'note.txt'))
    assert.ok(writes.some((entry) => entry.result === 'error'))
  } finally {
    ws.close()
    await gateway.stop()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

function waitForValue(check, timeoutMs = 3000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      const value = check()
      if (value !== undefined) { resolve(value); return }
      if (Date.now() - started > timeoutMs) { reject(new Error('timed out waiting for value')); return }
      setTimeout(tick, 20)
    }
    tick()
  })
}

test('P4 commands, host jobs, terminals and schedules bridge the host', async () => {
  const { gateway, store, host, port, runFixtures } = await makeGateway()
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-run-'))
  host.listWorkspaces = async () => [{ workspaceId: 'w3', title: 'Run', path: dir, sessionIds: ['s1'] }]
  const pairing = store.createPairing({ scopes: ['talk', 'run.command', 'run.terminal'], deviceName: 'Runner' })
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`, ['dsh-mobile-v1', `dsh-pair.${pairing.code}`], {
    headers: { 'X-DSH-Device-ID': 'device-runner' }
  })
  try {
    const next = createInbox(ws)
    const hello = await next((frame) => frame.kind === 'hello')
    assert.ok(hello.capabilities.includes('run-command-v1'))
    assert.ok(hello.capabilities.includes('run-ports-v1'))
    assert.ok(hello.capabilities.includes('run-jobs-v1'))
    assert.ok(hello.capabilities.includes('run-terminal-v1'))
    assert.ok(hello.capabilities.includes('run-schedule-v1'))
    assert.ok(hello.hbMethods.some((entry) => entry.method === 'run.commands.start' && entry.scope === 'run.command'))
    assert.ok(hello.hbMethods.some((entry) => entry.method === 'run.commands.ports' && entry.mutating === false))
    const send = (frame) => ws.send(JSON.stringify(frame))

    send({ type: 'hb', id: 'q1', method: 'run.commands.start', params: { workspaceId: 'w3', command: 'echo hi' }, idempotencyKey: 'rq1' })
    const needsConfirm = await next((frame) => frame.kind === 'hb.error' && frame.id === 'q1')
    assert.equal(needsConfirm.error.code, 'run/confirmation-required')

    send({ type: 'hb', id: 'q2', method: 'run.commands.start', params: { workspaceId: 'w3', command: 'sudo ls', confirm: true }, idempotencyKey: 'rq2' })
    const deniedCommand = await next((frame) => frame.kind === 'hb.error' && frame.id === 'q2')
    assert.equal(deniedCommand.error.code, 'run/command-denied')

    send({ type: 'hb', id: 'q2a', method: 'run.commands.start', params: { command: 'echo hi', confirm: true }, idempotencyKey: 'rq2a' })
    const cwdRequired = await next((frame) => frame.kind === 'hb.error' && frame.id === 'q2a')
    assert.equal(cwdRequired.error.code, 'run/cwd-required')
    send({ type: 'hb', id: 'q2b', method: 'run.commands.start', params: { cwd: '/etc', command: 'echo hi', confirm: true }, idempotencyKey: 'rq2b' })
    const outside = await next((frame) => frame.kind === 'hb.error' && frame.id === 'q2b')
    assert.equal(outside.error.code, 'run/outside-workspace')

    send({ type: 'hb', id: 'q3', method: 'run.commands.start', params: { workspaceId: 'w3', command: 'echo hi', confirm: true }, idempotencyKey: 'rq3' })
    const started = await next((frame) => frame.kind === 'hb.result' && frame.id === 'q3')
    const runId = started.result.runId
    assert.ok(runId.startsWith('run-'))
    const output = await next((frame) => frame.kind === 'run.output' && frame.runId === runId, 5000)
    assert.equal(output.chunks[0].text, 'ran echo hi\n')
    assert.equal(output.chunks[0].channel, 'stdout')
    const state = await next((frame) => frame.kind === 'run.state' && frame.runId === runId, 5000)
    assert.equal(state.status, 'completed')
    assert.equal(state.exitCode, 0)

    send({ type: 'hb', id: 'q4', method: 'run.commands.logs', params: { runId } })
    const logs = await next((frame) => frame.kind === 'hb.result' && frame.id === 'q4')
    assert.equal(logs.result.chunks[0].text, 'ran echo hi\n')
    assert.equal(logs.result.status, 'completed')
    send({ type: 'hb', id: 'q5', method: 'run.commands.list', params: {} })
    const runList = await next((frame) => frame.kind === 'hb.result' && frame.id === 'q5')
    assert.equal(runList.result.items[0].runId, runId)
    send({ type: 'hb', id: 'q6', method: 'run.commands.ports', params: { runId, waitMs: 0 } })
    const ports = await next((frame) => frame.kind === 'hb.result' && frame.id === 'q6')
    assert.equal(ports.result.runId, runId)
    assert.equal(ports.result.supported, false)
    assert.equal(ports.result.pid, null)

    send({ type: 'hb', id: 'j1', method: 'run.jobs.list', params: { sessionId: 's1' } })
    const jobs = await next((frame) => frame.kind === 'hb.result' && frame.id === 'j1')
    assert.equal(jobs.result.jobs[0].id, 'job-1')
    send({ type: 'hb', id: 'j2', method: 'run.jobs.logs', params: { sessionId: 's1', jobId: 'job-1' } })
    const jobLogs = await next((frame) => frame.kind === 'hb.result' && frame.id === 'j2', 8000)
    assert.equal(jobLogs.result.chunks[0].text, 'job output\n')
    assert.equal(jobLogs.result.next, 11)
    send({ type: 'hb', id: 'j3', method: 'run.jobs.kill', params: { sessionId: 's1', jobId: 'job-1' }, idempotencyKey: 'rk3' })
    const killed = await next((frame) => frame.kind === 'hb.result' && frame.id === 'j3')
    assert.equal(killed.result.outcome, 'requested')

    send({ type: 'hb', id: 't1', method: 'run.terminal.list', params: { sessionId: 's1' } })
    const terminals = await next((frame) => frame.kind === 'hb.result' && frame.id === 't1')
    assert.equal(terminals.result.items[0].id, 't1')
    send({ type: 'hb', id: 't2', method: 'run.terminal.shells', params: { sessionId: 's1' } })
    const shells = await next((frame) => frame.kind === 'hb.result' && frame.id === 't2')
    assert.equal(shells.result.items[0].name, 'zsh')
    send({ type: 'hb', id: 't3', method: 'run.terminal.create', params: { sessionId: 's1', cols: 100, rows: 30, title: 'My Term' }, idempotencyKey: 'rt3' })
    const created = await next((frame) => frame.kind === 'hb.result' && frame.id === 't3')
    assert.ok(created.result.id.startsWith('hb-'))
    assert.equal(created.result.title, 'My Term')

    send({ type: 'hb', id: 't4', method: 'run.terminal.attach', params: { sessionId: 's1', terminalId: 't1' } })
    const attached = await next((frame) => frame.kind === 'hb.result' && frame.id === 't4')
    const attachmentId = attached.result.attachmentId
    const snapshot = await next((frame) => frame.kind === 'run.terminal.frame' && frame.attachmentId === attachmentId)
    assert.equal(snapshot.frame.type, 'snapshot')
    const terminalOutput = await next((frame) => frame.kind === 'run.terminal.frame' && frame.attachmentId === attachmentId)
    assert.equal(terminalOutput.frame.data, 'hello\n')

    send({ type: 'hb', id: 't5', method: 'run.terminal.input', params: { attachmentId, data: 'ls\n' }, idempotencyKey: 'rt5' })
    const input = await next((frame) => frame.kind === 'hb.result' && frame.id === 't5')
    assert.equal(input.result.sequence, 1)
    const write = await waitForValue(() => runFixtures.uplink.find((item) => item.type === 'write'))
    assert.deepEqual(write, { type: 'write', sequence: 1, data: 'ls\n' })
    send({ type: 'hb', id: 't6', method: 'run.terminal.resize', params: { attachmentId, cols: 120, rows: 40 }, idempotencyKey: 'rt6' })
    const resize = await next((frame) => frame.kind === 'hb.result' && frame.id === 't6')
    assert.equal(resize.result.sequence, 2)
    const resized = await waitForValue(() => runFixtures.uplink.find((item) => item.type === 'resize'))
    assert.equal(resized.cols, 120)
    assert.equal(resized.rows, 40)
    send({ type: 'hb', id: 't7', method: 'run.terminal.detach', params: { attachmentId } })
    const detached = await next((frame) => frame.kind === 'hb.result' && frame.id === 't7')
    assert.equal(detached.result.detached, true)

    send({ type: 'hb', id: 's1', method: 'run.schedule.list', params: {} })
    const schedules = await next((frame) => frame.kind === 'hb.result' && frame.id === 's1')
    assert.equal(schedules.result.items[0].id, 'sched-1')
    send({ type: 'hb', id: 's2', method: 'run.schedule.delete', params: { sessionId: 's1', id: 'sched-1' }, idempotencyKey: 'rs2' })
    const scheduleDeleted = await next((frame) => frame.kind === 'hb.result' && frame.id === 's2')
    assert.equal(scheduleDeleted.result.deleted, true)

    await gateway.updateDevice('device-runner', { scopes: ['talk', 'run.terminal'] })
    await next((frame) => frame.kind === 'scopes-updated')
    send({ type: 'hb', id: 'q9', method: 'run.commands.list', params: {} })
    const revoked = await next((frame) => frame.kind === 'hb.error' && frame.id === 'q9')
    assert.equal(revoked.error.code, 'forbidden')

    const audit = store.queryAudit({ action: 'run.commands.start' })
    assert.ok(audit.some((entry) => entry.result === 'ok'))
  } finally {
    ws.close()
    await gateway.stop()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('admin panel serves the UI and pairing API', async () => {
  const { gateway, store, host, config, port } = await makeGateway()
  const admin = createAdmin({ config, store, gateway, host })
  gateway.setAdminHandler((request, response) => admin.handle(request, response))
  try {
    const page = await fetch(`http://127.0.0.1:${port}/`)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.ok(html.includes('Harness Bridge'))
    assert.ok(html.includes('/api/status'))

    const status = await fetch(`http://127.0.0.1:${port}/api/status`).then((response) => response.json())
    assert.equal(status.mode, 'persistent')
    assert.equal(status.gatewayName, 'Test Mac')

    const workspaces = await fetch(`http://127.0.0.1:${port}/api/workspaces`).then((response) => response.json())
    assert.deepEqual(workspaces.items, [])

    const pairing = await fetch(`http://127.0.0.1:${port}/api/pairing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scopes: ['talk', 'decide'], deviceName: 'Panel Phone' })
    }).then((response) => response.json())
    assert.equal(pairing.payload.version, 2)
    assert.equal(pairing.payload.gatewayName, 'Test Mac')
    assert.ok(pairing.encoded.length > 40)
    assert.ok(pairing.qr.startsWith('data:image/png;base64,'))
    const decoded = JSON.parse(Buffer.from(pairing.encoded, 'base64url').toString('utf8'))
    assert.equal(decoded.pairingCode, pairing.payload.pairingCode)

    const mode = await fetch(`http://127.0.0.1:${port}/api/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'temporary' })
    }).then((response) => response.json())
    assert.equal(mode.mode, 'temporary')

    const createdRule = await fetch(`http://127.0.0.1:${port}/api/rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '只读', tool: 'read_file' })
    }).then((response) => response.json())
    assert.equal(createdRule.rule.tool, 'read_file')
    const rules = await fetch(`http://127.0.0.1:${port}/api/rules`).then((response) => response.json())
    assert.equal(rules.rules.length, 1)

    const unknownScope = await fetch(`http://127.0.0.1:${port}/api/pairing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scopes: ['talk', 'everything'], deviceName: 'Scoped' })
    }).then((response) => response.json())
    assert.deepEqual(unknownScope.scopes, ['talk'])

    const device = await store.createDevice({ deviceId: 'dev-patch', name: 'Patch', scopes: ['talk', 'decide'] })
    assert.ok(device.token.length > 20)
    const patched = await fetch(`http://127.0.0.1:${port}/api/devices/dev-patch`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scopes: ['notify', 'everything', 'admin'] })
    }).then((response) => response.json())
    assert.deepEqual(patched.device.scopes, ['notify'])

    const audit = await fetch(`http://127.0.0.1:${port}/api/audit?action=rule.created`).then((response) => response.json())
    assert.ok(audit.items.length >= 1)
    assert.ok(audit.actions.includes('rule.created'))

    const deleted = await fetch(`http://127.0.0.1:${port}/api/rules/${encodeURIComponent(createdRule.rule.id)}`, { method: 'DELETE' })
      .then((response) => response.json())
    assert.equal(deleted.ok, true)

    // Audit export honours the same filters and is a real JSONL attachment.
    const auditExport = await fetch(`http://127.0.0.1:${port}/api/audit/export?action=rule.created`)
    assert.equal(auditExport.status, 200)
    assert.match(auditExport.headers.get('content-disposition') ?? '', /^attachment;/)
    const auditLines = (await auditExport.text()).trim().split('\n').filter(Boolean)
    assert.ok(auditLines.length >= 1)
    assert.equal(JSON.parse(auditLines[0]).action, 'rule.created')

    // Diagnostics bundle is redacted and downloadable.
    const diagnosticsExport = await fetch(`http://127.0.0.1:${port}/api/diagnostics/export`)
    assert.equal(diagnosticsExport.status, 200)
    assert.match(diagnosticsExport.headers.get('content-disposition') ?? '', /^attachment;/)
    const bundleText = await diagnosticsExport.text()
    const bundle = JSON.parse(bundleText)
    assert.equal(bundle.versions.bridge, BRIDGE_VERSION)
    assert.ok(bundle.exportedAt.length > 0)
    assert.ok(!bundleText.includes('tokenHash'))
    assert.ok(!bundleText.includes('"salt"'))

    // Log view and export share level + text filtering.
    store.log('warn', 'probe needle line')
    const logs = await fetch(`http://127.0.0.1:${port}/api/logs?level=warn&q=needle`)
      .then((response) => response.json())
    assert.ok(logs.items.some((entry) => entry.message.includes('probe needle line')))
    const logsExport = await fetch(`http://127.0.0.1:${port}/api/logs/export?level=warn&q=needle`)
    assert.equal(logsExport.status, 200)
    assert.match(await logsExport.text(), /probe needle line/)

    // A probe performs an unauthenticated handshake; 401 means the listener is
    // up and auth is enforced. It must not create a device or a session.
    const before = store.publicDevices().length
    const probe = await fetch(`http://127.0.0.1:${port}/api/diagnostics/probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'local' })
    }).then((response) => response.json())
    assert.equal(probe.target, 'local')
    assert.equal(probe.results.length, 1)
    assert.equal(probe.results[0].ok, true)
    assert.equal(probe.results[0].status, 401)
    assert.equal(store.publicDevices().length, before)

    // Danger zone: typed keywords are mandatory.
    const refusedRevokeAll = await fetch(`http://127.0.0.1:${port}/api/devices/revoke-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: 'nope' })
    })
    assert.equal(refusedRevokeAll.status, 400)
    const revokedAll = await fetch(`http://127.0.0.1:${port}/api/devices/revoke-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: 'REVOKE' })
    }).then((response) => response.json())
    assert.equal(revokedAll.ok, true)
    assert.ok(revokedAll.revoked.length >= 1)
    assert.equal(store.publicDevices().length, 0)

    const oldGatewayId = store.gatewayId
    const refusedReset = await fetch(`http://127.0.0.1:${port}/api/identity/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: 'nope' })
    })
    assert.equal(refusedReset.status, 400)
    const resetIdentity = await fetch(`http://127.0.0.1:${port}/api/identity/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: 'RESET' })
    }).then((response) => response.json())
    assert.equal(resetIdentity.ok, true)
    assert.notEqual(resetIdentity.gatewayId, oldGatewayId)
    assert.equal(store.gatewayId, resetIdentity.gatewayId)
  } finally {
    await gateway.stop()
  }
})

test('the panel reads the same metrics and usage the phone already could', async () => {
  const { gateway, store, host, config, port } = await makeGateway()
  const admin = createAdmin({ config, store, gateway, host })
  gateway.setAdminHandler((request, response) => admin.handle(request, response))
  try {
    // Metrics: the desktop gets the sampler the phone talks to, not a second
    // implementation that could drift from it.
    const metrics = await fetch(`http://127.0.0.1:${port}/api/metrics`).then((response) => response.json())
    assert.ok(Number.isFinite(metrics.cpu?.usagePct), 'cpu usage is a percentage, not a ratio')
    assert.ok(Array.isArray(metrics.series?.cpu))
    assert.ok(metrics.processes !== undefined)

    const ranged = await fetch(`http://127.0.0.1:${port}/api/metrics?range=5m`)
      .then((response) => response.json())
    assert.equal(ranged.range, '5m')

    // Usage: same fold the phone reads, joined with the host's session titles
    // so the table shows conversations instead of hex ids.
    const usage = await fetch(`http://127.0.0.1:${port}/api/usage`)
      .then((response) => response.json())
    assert.ok(Array.isArray(usage.entries))
    assert.ok(Array.isArray(usage.sessions))
    assert.ok(Number.isFinite(usage.elapsedMs))
    assert.equal(typeof usage.complete, 'boolean')

    // Both are read-only. A non-GET must not fall through to some other branch.
    const post = await fetch(`http://127.0.0.1:${port}/api/metrics`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    })
    assert.equal(post.status, 404)
  } finally {
    await gateway.stop()
  }
})

test('P5 host control and P6 notifications stay scoped and audited', async () => {
  const { gateway, store, host, port, runFixtures } = await makeGateway()
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-control-'))
  const fileText = 'download me\n'
  await fsp.writeFile(path.join(dir, 'report.txt'), fileText)
  host.listWorkspaces = async () => [{ workspaceId: 'w3', title: 'Control', path: dir, sessionIds: [] }]
  const device = await store.createDevice({
    deviceId: 'dev-control-p5',
    name: 'Control phone',
    scopes: ['control.read', 'control.write', 'notify', 'files.read']
  })
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`, ['dsh-mobile-v1'], {
    headers: { 'Authorization': `Bearer ${device.token}`, 'X-DSH-Device-ID': 'dev-control-p5' }
  })
  try {
    const next = createInbox(ws)
    const hello = await next((frame) => frame.kind === 'hello')
    assert.ok(hello.capabilities.includes('control-v1'))
    assert.ok(hello.capabilities.includes('notify-v1'))
    assert.ok(hello.capabilities.includes('files-download-v1'))
    assert.ok(hello.capabilities.includes('usage-stats-v1'))
    assert.ok(hello.hbMethods.some((entry) => entry.method === 'control.plugins.install' && entry.scope === 'control.write'))
    assert.ok(hello.hbMethods.some((entry) => entry.method === 'notify.list' && entry.scope === 'notify'))
    assert.ok(hello.hbMethods.some((entry) => entry.method === 'files.download.chunk' && entry.scope === 'files.read'))

    const send = (frame) => ws.send(JSON.stringify(frame))

    send({ type: 'hb', id: 'h1', method: 'control.host' })
    const hostStatus = await next((frame) => frame.kind === 'hb.result' && frame.id === 'h1')
    assert.equal(hostStatus.result.gateway.name, 'Test Mac')
    assert.equal(hostStatus.result.host.hostname, os.hostname())
    assert.equal(hostStatus.result.sessions.total, 1)
    assert.equal(hostStatus.result.services.pluginManager, true)

    send({ type: 'hb', id: 'h2', method: 'control.logs.tail', params: { limit: 5 } })
    const logs = await next((frame) => frame.kind === 'hb.result' && frame.id === 'h2')
    assert.equal(logs.result.source, 'bridge')
    assert.ok(Array.isArray(logs.result.items))

    // Live resource read against the test machine: the envelope and the
    // sampler wiring are what this asserts, not the machine's numbers.
    assert.ok(hello.capabilities.includes('metrics-v1'))
    assert.ok(hello.hbMethods.some((entry) => entry.method === 'control.metrics' && entry.scope === 'control.read'))
    send({ type: 'hb', id: 'h3', method: 'control.metrics', params: { range: '1m' } })
    const metrics = await next((frame) => frame.kind === 'hb.result' && frame.id === 'h3')
    assert.equal(metrics.result.range, '1m')
    assert.equal(typeof metrics.result.cpu.usagePct, 'number')
    assert.ok(Array.isArray(metrics.result.series.cpu))
    assert.ok(Array.isArray(metrics.result.processes.memory))

    send({ type: 'hb', id: 'p1', method: 'control.plugins.list' })
    const plugins = await next((frame) => frame.kind === 'hb.result' && frame.id === 'p1')
    assert.equal(plugins.result.managementAvailable, true)
    assert.equal(plugins.result.entries[0].title, 'Todo')
    assert.equal(plugins.result.entries[1].fiberPhase, 'failed')
    assert.equal(plugins.result.presets[0].rowCount, 1)
    assert.equal(plugins.result.bundles[0].name, 'dsh-base')

    send({ type: 'hb', id: 'p2', method: 'control.plugins.inspect', params: { spec: 'dsh-plugin-x' } })
    const inspected = await next((frame) => frame.kind === 'hb.result' && frame.id === 'p2')
    assert.equal(inspected.result.status, 'accepted')
    assert.equal(inspected.result.name, 'dsh-plugin-x')

    send({ type: 'hb', id: 'p3', method: 'control.plugins.install', params: { spec: 'dsh-plugin-x' }, idempotencyKey: 'install-no-confirm' })
    const unconfirmed = await next((frame) => frame.kind === 'hb.error' && frame.id === 'p3')
    assert.equal(unconfirmed.error.code, 'control/confirmation-required')

    send({ type: 'hb', id: 'p4', method: 'control.plugins.install', params: { spec: 'dsh-plugin-x', confirm: true }, idempotencyKey: 'install-1' })
    const installed = await next((frame) => frame.kind === 'hb.result' && frame.id === 'p4')
    assert.equal(installed.result.name, 'dsh-plugin-x')

    send({ type: 'hb', id: 'p5', method: 'control.plugins.setEnabled', params: { id: 'e1', enabled: false }, idempotencyKey: 'enable-1' })
    const toggled = await next((frame) => frame.kind === 'hb.result' && frame.id === 'p5')
    assert.equal(toggled.result.enabled, false)

    send({ type: 'hb', id: 'm1', method: 'control.models.list' })
    const models = await next((frame) => frame.kind === 'hb.result' && frame.id === 'm1')
    assert.equal(models.result.current.model, 'deepseek-chat')
    assert.equal(models.result.providers.length, 2)

    send({ type: 'hb', id: 'm2', method: 'control.models.setDefault', params: { provider: 'anthropic', model: 'claude', reasoningEffort: 'max' }, idempotencyKey: 'default-1' })
    const saved = await next((frame) => frame.kind === 'hb.result' && frame.id === 'm2')
    assert.equal(saved.result.saved, true)
    assert.deepEqual(runFixtures.defaultSelection, { provider: 'anthropic', model: 'claude', reasoningEffort: 'max' })

    assert.ok(hello.hbMethods.some((entry) => entry.method === 'control.usage' && entry.scope === 'control.read'))
    send({ type: 'hb', id: 'u1', method: 'control.usage' })
    const usage = await next((frame) => frame.kind === 'hb.result' && frame.id === 'u1')
    assert.equal(usage.result.complete, true)
    assert.equal(usage.result.sessionsTotal, 1)
    assert.deepEqual(usage.result.entries.map((row) => row.role), ['user', 'assistant'])
    assert.equal(usage.result.entries[1].model, 'deepseek-chat')
    assert.equal(usage.result.entries[1].inputTokens, 10)

    send({ type: 'hb', id: 'v1', method: 'control.providers.list' })
    const providers = await next((frame) => frame.kind === 'hb.result' && frame.id === 'v1')
    assert.equal(providers.result.providers[0].id, 'deepseek')
    assert.equal(providers.result.configurable[0].settingsNs, 'llm-deepseek')

    send({ type: 'hb', id: 'v2', method: 'control.skills.list' })
    const skills = await next((frame) => frame.kind === 'hb.result' && frame.id === 'v2')
    assert.equal(skills.result.items[0].name, 'diagram')
    assert.equal(skills.result.items[0].modelInvocable, true)

    send({ type: 'hb', id: 's1', method: 'control.settings.describe' })
    const settings = await next((frame) => frame.kind === 'hb.result' && frame.id === 's1')
    assert.equal(settings.result.writable, true)
    assert.deepEqual(settings.result.allowlist, ['llm-deepseek.temperature'])
    assert.equal(settings.result.namespaces[0].secrets[0].set, true)

    send({ type: 'hb', id: 's2', method: 'control.settings.update', params: { ns: 'llm-deepseek', patch: { temperature: 0.2 } }, idempotencyKey: 'settings-1' })
    const updated = await next((frame) => frame.kind === 'hb.result' && frame.id === 's2')
    assert.equal(updated.result.value.temperature, 0.2)

    send({ type: 'hb', id: 's3', method: 'control.settings.update', params: { ns: 'llm-deepseek', patch: { apiKey: 'stolen' } }, idempotencyKey: 'settings-2' })
    const deniedKey = await next((frame) => frame.kind === 'hb.error' && frame.id === 's3')
    assert.equal(deniedKey.error.code, 'control/settings-key-denied')
    assert.deepEqual(deniedKey.error.data.denied, ['apiKey'])

    send({ type: 'hb', id: 'd1', method: 'control.devices.list' })
    const devices = await next((frame) => frame.kind === 'hb.result' && frame.id === 'd1')
    assert.ok(devices.result.devices.some((entry) => entry.id === 'dev-control-p5'))

    send({ type: 'hb', id: 'd2', method: 'control.audit.tail', params: { action: 'control.plugins.install' } })
    const audit = await next((frame) => frame.kind === 'hb.result' && frame.id === 'd2')
    assert.ok(audit.result.items.some((entry) => entry.action === 'control.plugins.install'))

    send({ type: 'hb', id: 'n1', method: 'notify.raise', params: { title: 'Build done', body: 'tests passed', level: 'success' }, idempotencyKey: 'notify-1' })
    const raised = await next((frame) => frame.kind === 'hb.result' && frame.id === 'n1')
    assert.equal(raised.result.title, 'Build done')
    assert.equal(raised.result.delivered, 1)
    const pushed = await next((frame) => frame.kind === 'notify.raised')
    assert.equal(pushed.notification.id, raised.result.id)

    send({ type: 'hb', id: 'n2', method: 'notify.list', params: { unreadOnly: true } })
    const inbox = await next((frame) => frame.kind === 'hb.result' && frame.id === 'n2')
    assert.equal(inbox.result.unread, 1)
    assert.equal(inbox.result.items[0].title, 'Build done')

    send({ type: 'hb', id: 'n3', method: 'notify.ack', params: { id: raised.result.id }, idempotencyKey: 'ack-1' })
    const acked = await next((frame) => frame.kind === 'hb.result' && frame.id === 'n3')
    assert.equal(acked.result.acked, true)
    assert.equal(acked.result.unread, 0)

    send({ type: 'hb', id: 'f1', method: 'files.download.begin', params: { workspaceId: 'w3', path: 'report.txt' } })
    const begun = await next((frame) => frame.kind === 'hb.result' && frame.id === 'f1')
    assert.equal(begun.result.name, 'report.txt')
    assert.equal(begun.result.size, Buffer.byteLength(fileText))
    assert.equal(begun.result.sha256, createHash('sha256').update(fileText).digest('hex'))

    send({ type: 'hb', id: 'f2', method: 'files.download.chunk', params: { transferId: begun.result.transferId, offset: 0 } })
    const chunk = await next((frame) => frame.kind === 'hb.result' && frame.id === 'f2')
    assert.equal(Buffer.from(chunk.result.data, 'base64').toString('utf8'), fileText)
    assert.equal(chunk.result.eof, true)

    send({ type: 'hb', id: 'f3', method: 'files.download.finish', params: { transferId: begun.result.transferId } })
    const finished = await next((frame) => frame.kind === 'hb.result' && frame.id === 'f3')
    assert.equal(finished.result.completed, true)

    send({ type: 'hb', id: 'f4', method: 'files.download.begin', params: { workspaceId: 'w3', path: '../escape.txt' } })
    const escaped = await next((frame) => frame.kind === 'hb.error' && frame.id === 'f4')
    assert.equal(escaped.error.code, 'files/outside-workspace')

    const shared = await gateway.shareFile({ workspaceId: 'w3', path: 'report.txt' })
    assert.equal(shared.workspaceId, 'w3')
    assert.equal(shared.transferId.length > 10, true)
    const absoluteShared = await gateway.shareFile({ path: path.join(dir, 'report.txt') })
    assert.equal(absoluteShared.path, 'report.txt')
    await gateway.downloads.cancel({ transferId: shared.transferId })
    await gateway.downloads.cancel({ transferId: absoluteShared.transferId })

    const status = gateway.status()
    assert.equal(status.notifications.total >= 1, true)
    assert.equal(typeof status.downloads, 'number')
    assert.deepEqual(status.settingsWritable, ['llm-deepseek.temperature'])
  } finally {
    ws.close()
    await gateway.stop()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('device presence is broadcast to control readers', async () => {
  const { gateway, store, port } = await makeGateway()
  const watcher = await store.createDevice({ deviceId: 'dev-watch', name: 'Watcher', scopes: ['control.read'] })
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`, ['dsh-mobile-v1'], {
    headers: { 'Authorization': `Bearer ${watcher.token}`, 'X-DSH-Device-ID': 'dev-watch' }
  })
  const pairing = store.createPairing({ scopes: ['talk'], deviceName: 'Arrival' })
  let guest
  try {
    const next = createInbox(ws)
    await next((frame) => frame.kind === 'hello')
    guest = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`, ['dsh-mobile-v1', `dsh-pair.${pairing.code}`], {
      headers: { 'X-DSH-Device-ID': 'device-arrival' }
    })
    guest.on('error', () => {})
    await new Promise((resolve, reject) => {
      guest.once('open', resolve)
      guest.once('error', reject)
    })
    const online = await next((frame) => frame.kind === 'device.presence' && frame.online === true && frame.deviceId === 'device-arrival')
    assert.equal(online.deviceId, 'device-arrival')
    guest.close()
    const offline = await next((frame) => frame.kind === 'device.presence' && frame.online === false && frame.deviceId === 'device-arrival')
    assert.equal(offline.deviceName, 'Arrival')
  } finally {
    try { guest?.close() } catch {}
    ws.close()
    await gateway.stop()
  }
})

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

async function waitFor(check, timeoutMs = 4000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value !== undefined && value !== false) return value
      last = value
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`condition was not met: ${String(last?.message ?? last ?? 'timeout')}`)
}

test('desktop command approval parks a command until the local panel decides', async () => {
  const { gateway, store, host, config, port } = await makeGateway()
  const admin = createAdmin({ config, store, gateway, host })
  gateway.setAdminHandler((request, response) => admin.handle(request, response))
  config.commandApproval = 'desktop'
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-approval-'))
  host.listWorkspaces = async () => [{ workspaceId: 'w-approval', title: 'Approval', path: dir, sessionIds: [] }]
  const pairing = store.createPairing({ scopes: ['talk', 'run.command'], deviceName: 'Phone' })
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`, ['dsh-mobile-v1', `dsh-pair.${pairing.code}`], {
    headers: { 'X-DSH-Device-ID': 'device-approval' }
  })
  try {
    const next = createInbox(ws)
    await next((frame) => frame.kind === 'hello')
    const send = (frame) => ws.send(JSON.stringify(frame))

    send({ type: 'hb', id: 'a1', method: 'run.commands.start', params: { workspaceId: 'w-approval', command: 'echo approved', confirm: true }, idempotencyKey: 'ra1' })
    const requested = await next((frame) => frame.kind === 'run.approval-requested')
    assert.equal(requested.command, 'echo approved')
    assert.equal(requested.deviceName, 'Phone')

    // The shell has not seen the command yet.
    send({ type: 'hb', id: 'a2', method: 'run.commands.list', params: {} })
    const before = await next((frame) => frame.kind === 'hb.result' && frame.id === 'a2')
    assert.equal(before.result.items.length, 0)

    const list = await fetch(`http://127.0.0.1:${port}/api/approvals`).then((response) => response.json())
    assert.equal(list.items.length, 1)
    assert.equal(list.items[0].approvalId, requested.approvalId)
    assert.equal(list.commandApproval, 'desktop')

    const approved = await fetch(`http://127.0.0.1:${port}/api/approvals/${encodeURIComponent(requested.approvalId)}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    }).then((response) => response.json())
    assert.equal(approved.ok, true)
    const resolved = await next((frame) => frame.kind === 'run.approval-resolved')
    assert.equal(resolved.approved, true)

    const started = await next((frame) => frame.kind === 'hb.result' && frame.id === 'a1')
    assert.ok(started.result.runId.startsWith('run-'))
    const output = await next((frame) => frame.kind === 'run.output' && frame.runId === started.result.runId)
    assert.equal(output.chunks[0].text, 'ran echo approved\n')

    // Denial never reaches the shell.
    send({ type: 'hb', id: 'a3', method: 'run.commands.start', params: { workspaceId: 'w-approval', command: 'echo denied', confirm: true }, idempotencyKey: 'ra3' })
    const second = await next((frame) => frame.kind === 'run.approval-requested' && frame.command === 'echo denied')
    const denied = await fetch(`http://127.0.0.1:${port}/api/approvals/${encodeURIComponent(second.approvalId)}/deny`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    }).then((response) => response.json())
    assert.equal(denied.ok, true)
    const rejected = await next((frame) => frame.kind === 'hb.error' && frame.id === 'a3')
    assert.equal(rejected.error.code, 'run/approval-rejected')

    // Switching the mode back to confirm releases anything still parked.
    send({ type: 'hb', id: 'a4', method: 'run.commands.start', params: { workspaceId: 'w-approval', command: 'echo mode-switch', confirm: true }, idempotencyKey: 'ra4' })
    await next((frame) => frame.kind === 'run.approval-requested' && frame.command === 'echo mode-switch')
    const switched = await fetch(`http://127.0.0.1:${port}/api/approval-mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'confirm' })
    }).then((response) => response.json())
    assert.equal(switched.mode, 'confirm')
    const modeRejected = await next((frame) => frame.kind === 'hb.error' && frame.id === 'a4')
    assert.equal(modeRejected.error.code, 'run/approval-rejected')
    assert.equal(modeRejected.error.data?.reason, 'approval-mode-changed')

    const after = await fetch(`http://127.0.0.1:${port}/api/approvals`).then((response) => response.json())
    assert.equal(after.items.length, 0)
    assert.ok(store.queryAudit({ action: 'run.approval.requested' }).length >= 2)
    assert.ok(store.queryAudit({ action: 'run.approval.approved' }).length >= 1)
    assert.ok(store.queryAudit({ action: 'run.approval.denied' }).length >= 1)
  } finally {
    ws.close()
    await gateway.stop()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('network API rebinds the listener, persists settings and validates the public URL', async () => {
  const { gateway, store, host, config, port } = await makeGateway()
  const admin = createAdmin({ config, store, gateway, host })
  gateway.setAdminHandler((request, response) => admin.handle(request, response))
  const nextPort = await freePort()
  try {
    const network = await fetch(`http://127.0.0.1:${port}/api/network`).then((response) => response.json())
    assert.equal(network.port, port)
    assert.equal(network.commandApproval, 'confirm')

    // A loopback page gets its own origin echoed (the dsh sidebar's case); the
    // old wildcard let any site read the discovery payload (AUDIT P3-8).
    const discoveryResponse = await fetch(`http://127.0.0.1:${port}/__bridge`, {
      headers: { origin: 'http://localhost:5173' }
    })
    assert.equal(discoveryResponse.headers.get('access-control-allow-origin'),
      'http://localhost:5173')
    const foreign = await fetch(`http://127.0.0.1:${port}/__bridge`, {
      headers: { origin: 'https://evil.example' }
    })
    assert.equal(foreign.headers.get('access-control-allow-origin'), null)
    // A foreign Origin is refused on reads too, not just writes.
    const foreignRead = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { origin: 'https://evil.example' }
    })
    assert.equal(foreignRead.status, 403)
    const discovery = await discoveryResponse.json()
    assert.equal(discovery.panelUrl, `http://127.0.0.1:${port}/`)

    const refused = await fetch(`http://127.0.0.1:${port}/api/network`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lanEnabled: false, lanPort: nextPort })
    })
    assert.equal(refused.status, 400)

    const rebound = await fetch(`http://127.0.0.1:${port}/api/network`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lanEnabled: false, lanHost: '127.0.0.1', lanPort: nextPort, confirm: true })
    }).then((response) => response.json())
    assert.equal(rebound.ok, true)
    assert.equal(rebound.panelUrl, `http://127.0.0.1:${nextPort}/`)

    const status = await waitFor(async () => {
      const value = await fetch(`http://127.0.0.1:${nextPort}/api/status`).then((response) => response.json())
      return value.port === nextPort ? value : undefined
    })
    assert.equal(status.host, '127.0.0.1')
    assert.equal(status.network.publicUrl, '')
    assert.equal(store.networkSettings().lanPort, nextPort)
    assert.equal(config.lanPort, nextPort)

    await new Promise((resolve) => setTimeout(resolve, 120))
    await assert.rejects(fetch(`http://127.0.0.1:${port}/api/status`))

    // Public URL is persisted and used by the pairing payload; non-private
    // plain ws is refused because the client will not accept a downgraded link.
    const badPublic = await fetch(`http://127.0.0.1:${nextPort}/api/network/public-url`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publicUrl: 'ws://example.com/ws/mobile' })
    })
    assert.equal(badPublic.status, 400)
    const goodPublic = await fetch(`http://127.0.0.1:${nextPort}/api/network/public-url`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publicUrl: 'wss://example.ts.net/ws/mobile' })
    }).then((response) => response.json())
    assert.equal(goodPublic.publicUrl, 'wss://example.ts.net/ws/mobile')
    const pair = await fetch(`http://127.0.0.1:${nextPort}/api/pairing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scopes: ['talk'] })
    }).then((response) => response.json())
    assert.equal(pair.payload.publicUrl, 'wss://example.ts.net/ws/mobile')

    const mdnsOn = await fetch(`http://127.0.0.1:${nextPort}/api/network/mdns`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true })
    }).then((response) => response.json())
    assert.equal(mdnsOn.enabled, true)
    const mdnsOff = await fetch(`http://127.0.0.1:${nextPort}/api/network/mdns`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    }).then((response) => response.json())
    assert.equal(mdnsOff.enabled, false)

    const approval = await fetch(`http://127.0.0.1:${nextPort}/api/approval-mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'desktop' })
    }).then((response) => response.json())
    assert.equal(approval.mode, 'desktop')
    assert.equal(store.approvalMode(), 'desktop')
    assert.equal(store.networkSettings().publicUrl, 'wss://example.ts.net/ws/mobile')
  } finally {
    await gateway.stop()
  }
})

test('temporary mode re-arms its expiry window when the last client leaves', async () => {
  const { gateway, store, port, pairing } = await makeGateway()
  try {
    await gateway.setMode('temporary')
    assert.ok(gateway.status().temporaryRemainingMs > 0, 'the window arms on mode switch')

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/mobile`,
      ['dsh-mobile-v1', `dsh-pair.${pairing.code}`],
      { headers: { 'X-DSH-Device-ID': 'device-temp', 'X-DSH-Device-Platform': 'test' } })
    try {
      const next = createInbox(ws)
      await next((frame) => frame.kind === 'paired')
      // Connected: the first client stops the countdown.
      assert.equal(gateway.status().temporaryRemainingMs, 0)
    } finally {
      ws.close()
    }
    // Disconnected: with no client left the gateway must not stay open forever
    // (AUDIT 2026-11-04 P2-23). The window arms again.
    for (let i = 0; i < 40 && gateway.status().temporaryRemainingMs === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.ok(gateway.status().temporaryRemainingMs > 0,
      'the expiry window arms again after the last client leaves')
    assert.equal(store.mode, 'temporary')
  } finally {
    await gateway.stop()
  }
})
