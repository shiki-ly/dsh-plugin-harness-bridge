import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { ControlManager } from '../lib/control.mjs'
import { DownloadManager } from '../lib/workspace.mjs'

function makeControl({ settingsWritable = ['llm-deepseek.temperature'] } = {}) {
  const calls = []
  let defaultSelection = { provider: 'deepseek', model: 'deepseek-chat' }
  const host = {
    services: () => ({ pluginManager: true, pluginInventory: true, settings: true, llm: true, skills: true }),
    listSessions: async () => [{ running: true }, { running: false }],
    modelCatalog: async () => ({
      default: { provider: 'deepseek', model: 'deepseek-chat' },
      routableProviders: ['deepseek'],
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' } }]
      }],
      failures: []
    }),
    service: (name) => name === 'agentDefaultModel'
      ? {
        currentSelection: () => defaultSelection,
        saveSelection: async (next) => { defaultSelection = next }
      }
      : name === 'skills'
        ? {
          list: async () => [{
            name: 'diagram',
            description: 'Draw diagrams',
            whenToUse: 'when a picture helps',
            path: '/skills/diagram/SKILL.md',
            provider: 'filesystem',
            source: 'user-dsh',
            invocation: { modelInvocable: true, userInvocable: false }
          }]
        }
        : undefined,
    invoke: async (namespace, method, args) => {
      calls.push({ namespace, method, args })
      if (namespace === 'pluginInventory' && method === 'list') {
        return {
          managementAvailable: true,
          entries: [{
            entryId: 'e1',
            moduleName: 'dsh-tool-todo',
            meta: { title: { en: 'Todo' }, description: 'List tasks' },
            enabled: true,
            fiberPhase: 'active'
          }, {
            entryId: 'e2',
            moduleName: '@deepseek-ai/dsh-agent',
            meta: { title: { en: 'Agent', zh: '智能体管理' }, description: 'Manage agents',
              icon: 'data:image/svg+xml;base64,PHN2Zy8+' },
            enabled: true,
            fiberPhase: 'active'
          }, {
            entryId: 'e3',
            moduleName: 'dsh-plugin-local',
            meta: { icon: './icon.svg' },
            enabled: true,
            fiberPhase: 'active'
          }],
          agentPresets: [{ id: 'standard', name: 'Standard', isDefault: true, rows: [] }]
        }
      }
      if (namespace === 'pluginManager' && method === 'listPlugins') return [{ id: 'e1' }]
      if (namespace === 'pluginManager' && method === 'listBundles') return [{
        name: 'dsh-base'
      }, {
        name: 'dsh-todo-bundle',
        rows: [
          { rowId: 'row-a', moduleName: 'dsh-tool-todo', entryId: 'e1' },
          { rowId: 'row-b', moduleName: 'dsh-missing', entryId: 'no-such-entry' },
          { rowId: 'row-c', moduleName: 'dsh-agent', meta: { title: { zh: '智能体' } } }
        ]
      }]
      if (namespace === 'pluginManager' && method === 'inspect') return { status: 'accepted', name: args.spec }
      if (namespace === 'pluginManager' && method === 'installBundle') return { name: args.spec, changed: true }
      if (namespace === 'pluginManager' && method === 'setPluginEnabled') return { id: args.id, enabled: args.enabled }
      if (namespace === 'pluginManager' && method === 'setBundleEnabled') return { name: args.name, enabled: args.enabled }
      if (namespace === 'pluginManager' && method === 'removeBundle') return { name: args.name, removed: true }
      if (namespace === 'llm' && method === 'listProviders') return [{ id: 'deepseek', name: 'DeepSeek' }]
      if (namespace === 'llm' && method === 'listConfigurableProviders') return [{ id: 'deepseek', settingsNs: 'llm-deepseek' }]
      if (namespace === 'settings' && method === 'describe') {
        return {
          writable: true,
          hasDocument: true,
          namespaces: [{
            ns: 'llm-deepseek',
            autoGenerate: true,
            schema: { type: 'object' },
            value: { temperature: 0.7 },
            secrets: [{ path: ['apiKey'], set: true }]
          }]
        }
      }
      if (namespace === 'settings' && method === 'update') return { ns: args.ns, value: args.patch }
      throw new Error(`unexpected invoke: ${namespace}/${method}`)
    },
    defaultSelection: () => defaultSelection
  }
  const store = {
    gatewayId: 'gw-1',
    gatewayName: 'Test Mac',
    mode: 'persistent',
    uptimeMs: () => 1234,
    publicDevices: () => [{ id: 'd1', name: 'Phone', scopes: ['notify'] }],
    queryAudit: (options) => [{ at: 1, action: 'device.paired', result: 'ok', limit: options.limit }],
    tailLogs: (limit) => [{ at: 1, level: 'info', message: 'ready', limit }]
  }
  const control = new ControlManager({ host, store, config: { settingsWritable } })
  return { control, calls, host }
}

test('control reports host status, logs and devices', async () => {
  const { control } = makeControl()
  const status = await control.hostStatus()
  assert.equal(status.gateway.id, 'gw-1')
  assert.equal(status.gateway.uptimeMs, 1234)
  assert.equal(status.host.hostname, os.hostname())
  assert.equal(status.host.dshVersion, '0.2.1-rc.2')
  assert.equal(status.sessions.total, 2)
  assert.equal(status.sessions.running, 1)
  assert.equal(status.services.pluginManager, true)

  const logs = control.logs({ limit: 10 })
  assert.equal(logs.source, 'bridge')
  assert.equal(logs.items[0].limit, 10)
  assert.equal(control.logs({ source: 'audit', limit: 5 }).items[0].action, 'device.paired')
  assert.throws(() => control.logs({ source: 'nope' }), /unknown log source/)
  assert.deepEqual(control.devices().devices[0].id, 'd1')
  assert.equal(control.audit({ limit: 3 }).items[0].limit, 3)
})

test('control normalizes plugins and gates installs on confirmation', async () => {
  const { control, calls } = makeControl()
  const plugins = await control.plugins()
  assert.equal(plugins.managementAvailable, true)
  assert.deepEqual(plugins.entries[0], {
    entryId: 'e1',
    moduleName: 'dsh-tool-todo',
    title: 'Todo',
    description: 'List tasks',
    hasIcon: false,
    icon: '',
    enabled: true,
    fiberPhase: 'active'
  })
  assert.equal(plugins.presets[0].isDefault, true)
  // A localized title is resolved to one string, Chinese first: the phone's
  // UI is Chinese, and a package that ships locale/zh.json should not be
  // reduced to its English half. A map with no zh still answers in en.
  assert.equal(plugins.entries[1].title, '智能体管理')
  // Artwork rides along as the data URL the host composed; anything that is not
  // one (a bare path, a value over the cap) is dropped so the client draws its
  // own glyph instead of an <Image> that cannot load.
  assert.equal(plugins.entries[1].icon, 'data:image/svg+xml;base64,PHN2Zy8+')
  assert.equal(plugins.entries[2].icon, '')
  assert.equal(plugins.entries[0].icon, '')
  assert.deepEqual(plugins.bundles[0], {
    name: 'dsh-base',
    title: '',
    icon: '',
    enabled: false,
    installed: false,
    official: false,
    optional: false,
    removable: false,
    availability: '',
    description: '',
    rows: []
  })
  // A bundle's rows are joined with the inventory: the row carries identity,
  // the entry carries the runtime state (the desktop's `packageView` join).
  assert.deepEqual(plugins.bundles[1].rows[0], {
    rowId: 'row-a',
    moduleName: 'dsh-tool-todo',
    title: 'Todo',
    enabled: true,
    phase: 'active',
    entryId: 'e1'
  })
  // A row pointing at an entry the inventory does not have reports off/idle
  // rather than inheriting the bundle's state.
  assert.deepEqual(plugins.bundles[1].rows[1], {
    rowId: 'row-b',
    moduleName: 'dsh-missing',
    title: '',
    enabled: false,
    phase: null,
    entryId: 'no-such-entry'
  })
  // No entryId at all (a row the loader has not mounted) is the same answer.
  assert.deepEqual(plugins.bundles[1].rows[2], {
    rowId: 'row-c',
    moduleName: 'dsh-agent',
    title: '智能体',
    enabled: false,
    phase: null
  })

  assert.deepEqual(await control.inspect({ spec: 'dsh-plugin-x', options: { registry: 'https://r', extra: true } }), { status: 'accepted', name: 'dsh-plugin-x' })
  await assert.rejects(() => control.install({ spec: 'dsh-plugin-x' }), /confirm:true/)
  assert.deepEqual(await control.install({
    spec: 'dsh-plugin-x',
    confirm: true,
    options: { enabled: true, saveExact: true, registry: 'https://r', approvedBuilds: ['evil'], requestId: 'r1' }
  }), { name: 'dsh-plugin-x', changed: true })
  const installCall = calls.find((call) => call.method === 'installBundle')
  assert.deepEqual(installCall.args.options, { enabled: true, saveExact: true, registry: 'https://r' })
  const inspectCall = calls.find((call) => call.method === 'inspect')
  assert.deepEqual(inspectCall.args.options, { registry: 'https://r' })
  assert.deepEqual(await control.setPluginEnabled({ id: 'e1', enabled: false }), { id: 'e1', enabled: false })
  assert.deepEqual(await control.setBundleEnabled({ name: 'dsh-base', enabled: false }), { name: 'dsh-base', enabled: false })
  await assert.rejects(() => control.remove({ name: 'dsh-base' }), /confirm:true/)
  assert.deepEqual(await control.remove({ name: 'dsh-base', confirm: true }), { name: 'dsh-base', removed: true })
})

test('control reads models and writes only the default selection', async () => {
  const { control, host } = makeControl()
  const models = await control.models()
  assert.equal(models.current.model, 'deepseek-chat')
  assert.equal(models.providers[0].models[0].reasoning.defaultEffort, 'high')
  assert.deepEqual(await control.setDefaultModel({ provider: 'anthropic', model: 'claude', reasoningEffort: 'max' }), {
    saved: true,
    selection: { provider: 'anthropic', model: 'claude', reasoningEffort: 'max' }
  })
  assert.deepEqual(host.defaultSelection(), { provider: 'anthropic', model: 'claude', reasoningEffort: 'max' })
  await assert.rejects(() => control.setDefaultModel({ provider: '' }), /provider and model/)
  const providers = await control.providers()
  assert.equal(providers.providers[0].id, 'deepseek')
  assert.equal(providers.configurable[0].settingsNs, 'llm-deepseek')
  const skills = await control.skills()
  assert.deepEqual(skills.items[0], {
    name: 'diagram',
    description: 'Draw diagrams',
    whenToUse: 'when a picture helps',
    path: '/skills/diagram/SKILL.md',
    provider: 'filesystem',
    source: 'user-dsh',
    modelInvocable: true,
    userInvocable: false
  })
})

test('control settings describe redacts secrets and enforces the key allowlist', async () => {
  const { control } = makeControl()
  const described = await control.describeSettings()
  assert.equal(described.writable, true)
  assert.deepEqual(described.allowlist, ['llm-deepseek.temperature'])
  assert.equal(described.namespaces[0].secrets[0].path[0], 'apiKey')
  assert.equal(described.namespaces[0].value.temperature, 0.7)

  assert.deepEqual(
    await control.updateSettings({ ns: 'llm-deepseek', patch: { temperature: 0.2 }, expectedRevision: 4 }),
    { ns: 'llm-deepseek', value: { temperature: 0.2 } }
  )
  await assert.rejects(
    () => control.updateSettings({ ns: 'llm-deepseek', patch: { apiKey: 'x' } }),
    (error) => error.code === 'control/settings-key-denied' && error.data.denied[0] === 'apiKey'
  )
  await assert.rejects(() => control.updateSettings({ ns: '', patch: {} }), /ns is required/)
  await assert.rejects(() => control.updateSettings({ ns: 'x', patch: [] }), /patch must be an object/)

  const disabled = makeControl({ settingsWritable: [] }).control
  await assert.rejects(
    () => disabled.updateSettings({ ns: 'llm-deepseek', patch: { temperature: 0.2 } }),
    (error) => error.code === 'control/settings-disabled'
  )
})

test('download manager pages bytes, checksums and fences paths', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-download-'))
  const text = 'hello download\n'
  await fsp.writeFile(path.join(dir, 'a.txt'), text)
  await fsp.mkdir(path.join(dir, 'sub'))
  const manager = new DownloadManager({ chunkBytes: 4 })
  try {
    const begun = await manager.begin({ root: dir, relative: 'a.txt', workspaceId: 'w1' })
    assert.equal(begun.size, Buffer.byteLength(text))
    assert.equal(begun.sha256, createHash('sha256').update(text).digest('hex'))
    assert.equal(begun.chunkBytes, 4)

    const chunks = []
    let offset = 0
    for (;;) {
      const chunk = await manager.chunk({ transferId: begun.transferId, offset })
      assert.equal(chunk.offset, offset)
      chunks.push(Buffer.from(chunk.data, 'base64'))
      offset = chunk.nextOffset
      if (chunk.eof) break
    }
    assert.equal(Buffer.concat(chunks).toString('utf8'), text)
    assert.equal((await manager.finish({ transferId: begun.transferId })).completed, true)
    await assert.rejects(() => manager.chunk({ transferId: begun.transferId, offset: 0 }), /not found or expired/)

    const again = await manager.begin({ root: dir, relative: 'a.txt' })
    await assert.rejects(() => manager.chunk({ transferId: again.transferId, offset: 999 }), /past the end/)
    assert.deepEqual(await manager.cancel({ transferId: again.transferId }), { transferId: again.transferId, cancelled: true })

    await assert.rejects(() => manager.begin({ root: dir, relative: 'sub' }), /is a directory/)
    await assert.rejects(() => manager.begin({ root: dir, relative: '../evil' }), /outside the workspace/)
    await assert.rejects(() => manager.begin({ root: dir, relative: 'missing.txt' }), /does not exist/)
  } finally {
    manager.close()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})
