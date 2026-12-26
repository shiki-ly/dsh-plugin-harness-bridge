import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { BRIDGE_VERSION, DSH_VERSION } from './host.mjs'
import { UsageIndex } from './usage.mjs'
import { systemMemory } from './metrics.mjs'

const MAX_SPEC_CHARS = 512
const MAX_LOGS = 200
const MAX_SETTINGS_NS_CHARS = 120

export class ControlError extends Error {
  constructor(code, message, data) {
    super(message)
    this.name = 'ControlError'
    this.code = code
    if (data !== undefined) this.data = data
  }
}

function text(value, limit = 240) {
  return String(value ?? '').trim().slice(0, limit)
}

function jsonSafe(value) {
  if (value === null || value === undefined) return value
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map(jsonSafe)
  if (typeof value !== 'object') return undefined
  const out = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'function') continue
    out[key] = jsonSafe(entry)
  }
  return out
}

function allowedKey(patterns, ns, key) {
  const path = `${ns}.${key}`
  for (const pattern of patterns) {
    if (pattern === path) return true
    if (pattern.endsWith('*') && path.startsWith(pattern.slice(0, -1))) return true
  }
  return false
}

/**
 * Host control surface (P5). Every read and write goes through the same Remote
 * namespaces the desktop UI uses, so the bridge never invents a second source
 * of truth. Writes stay behind `control.write` at the gateway and, for
 * settings, behind an explicit key allowlist: the settings document can hold
 * provider credentials, and a broad write scope is not a licence to rewrite it.
 */
export class ControlManager {
  constructor({ host, store, config }) {
    this.host = host
    this.store = store
    this.config = config
  }

  async hostStatus() {
    const services = this.host.services?.() ?? {}
    let sessions = { total: 0, running: 0 }
    try {
      const items = await this.host.listSessions()
      sessions = {
        total: items.length,
        running: items.filter((item) => item.running === true).length
      }
    } catch {
      sessions = { total: 0, running: 0, unavailable: true }
    }
    let disk
    try {
      const stat = await fsp.statfs(os.homedir())
      disk = {
        path: os.homedir(),
        totalBytes: Number(stat.blocks) * Number(stat.bsize),
        freeBytes: Number(stat.bavail) * Number(stat.bsize)
      }
    } catch {
      disk = undefined
    }
    const totalMemory = os.totalmem()
    const freeMemory = os.freemem()
    // Same split `control.metrics` uses, so the settings row and the monitor
    // page cannot disagree about "used".
    const usedMemory = Number((await systemMemory()).usedBytes)
    return {
      gateway: {
        id: this.store.gatewayId,
        name: this.store.gatewayName,
        mode: this.store.mode,
        version: BRIDGE_VERSION,
        uptimeMs: this.store.uptimeMs()
      },
      host: {
        hostname: os.hostname(),
        platform: process.platform,
        release: os.release(),
        arch: process.arch,
        node: process.version,
        dshVersion: DSH_VERSION,
        cpuCount: os.cpus().length,
        loadAverage: os.loadavg(),
        uptimeSeconds: Math.trunc(os.uptime()),
        memory: {
          totalBytes: totalMemory,
          freeBytes: freeMemory,
          usedBytes: usedMemory
        },
        ...(disk === undefined ? {} : { disk })
      },
      sessions,
      services
    }
  }

  logs(params = {}) {
    const source = text(params.source ?? 'bridge', 32) || 'bridge'
    const limit = Math.max(1, Math.min(MAX_LOGS, Number(params.limit) || 100))
    if (source === 'bridge') return { source, items: this.store.tailLogs(limit) }
    if (source === 'audit') return { source, items: this.store.queryAudit({ limit }) }
    throw new ControlError('control/invalid-source', `unknown log source: ${source}`, { source })
  }

  async plugins(params = {}) {
    const [inventory, plugins, bundles] = await Promise.all([
      this.tryInvoke('pluginInventory', 'list', {}),
      this.tryInvoke('pluginManager', 'listPlugins', {}),
      this.tryInvoke('pluginManager', 'listBundles', {})
    ])
    // One budget across all three lists: they ride in a single response.
    const icons = new IconBudget()
    // A bundle's rows carry identity but not runtime state; the inventory has
    // the state. The desktop joins them the same way (`packageView` in
    // dsh-client-ui-plugin-manager), and doing it here means the phone never
    // has to hold both lists to answer "is this row running?".
    const live = new Map()
    for (const entry of Array.isArray(inventory?.entries) ? inventory.entries : []) {
      live.set(String(entry?.entryId ?? ''), entry)
    }
    return {
      managementAvailable: inventory?.managementAvailable === true,
      entries: Array.isArray(inventory?.entries)
        ? inventory.entries.map((entry) => ({
          entryId: String(entry?.entryId ?? ''),
          moduleName: String(entry?.moduleName ?? ''),
          title: localized(entry?.meta?.title),
          description: localized(entry?.meta?.description),
          hasIcon: typeof entry?.meta?.icon === 'string',
          icon: icons.take(entry?.meta?.icon),
          enabled: entry?.enabled === true,
          fiberPhase: entry?.fiberPhase ?? null
        }))
        : [],
      presets: Array.isArray(inventory?.agentPresets)
        ? inventory.agentPresets.map((preset) => ({
          id: String(preset?.id ?? ''),
          name: String(preset?.name ?? preset?.id ?? ''),
          isDefault: preset?.isDefault === true,
          rowCount: Array.isArray(preset?.rows) ? preset.rows.length : 0,
          ...(typeof preset?.broken === 'string' ? { broken: preset.broken } : {})
        }))
        : [],
      plugins: Array.isArray(plugins)
        ? plugins.map((plugin) => ({
          id: String(plugin?.id ?? plugin?.entryId ?? ''),
          moduleName: String(plugin?.moduleName ?? ''),
          title: localized(plugin?.meta?.title),
          description: localized(plugin?.meta?.description),
          icon: icons.take(plugin?.meta?.icon),
          enabled: plugin?.enabled === true,
          fiberPhase: plugin?.fiberPhase ?? null,
          ...(typeof plugin?.patchId === 'string' ? { patchId: plugin.patchId } : {}),
          ...(typeof plugin?.readOnlyReason === 'string' ? { readOnlyReason: plugin.readOnlyReason } : {})
        }))
        : [],
      bundles: Array.isArray(bundles)
        ? bundles.map((bundle) => ({
          name: String(bundle?.name ?? ''),
          title: localized(bundle?.meta?.title),
          icon: icons.take(bundle?.meta?.icon),
          ...(typeof bundle?.version === 'string' ? { version: bundle.version } : {}),
          enabled: bundle?.enabled === true,
          installed: bundle?.installed === true,
          official: bundle?.official === true,
          optional: bundle?.optional === true,
          removable: bundle?.removable === true,
          availability: String(bundle?.availability ?? ''),
          description: localized(bundle?.meta?.description) || String(bundle?.description ?? ''),
          ...(typeof bundle?.source === 'string' ? { source: bundle.source } : {}),
          rows: Array.isArray(bundle?.rows)
            ? bundle.rows.map((row) => {
              const entry = typeof row?.entryId === 'string' ? live.get(row.entryId) : undefined
              return {
                rowId: String(row?.rowId ?? ''),
                moduleName: String(row?.moduleName ?? ''),
                title: localized(row?.meta?.title) || localized(entry?.meta?.title),
                enabled: entry?.enabled === true,
                phase: entry?.fiberPhase ?? null,
                ...(typeof row?.entryId === 'string' ? { entryId: row.entryId } : {})
              }
            })
            : []
        }))
        : []
    }
  }

  async inspect(params = {}) {
    const spec = text(params.spec, MAX_SPEC_CHARS)
    if (spec.length === 0) throw new ControlError('control/invalid-spec', 'spec is required')
    return this.invoke('pluginManager', 'inspect', {
      spec,
      ...(params.options === undefined ? {} : { options: safeInspectOptions(params.options) })
    })
  }

  async install(params = {}) {
    if (params.confirm !== true) {
      throw new ControlError('control/confirmation-required', 'pass confirm:true after the user confirms the install spec')
    }
    const spec = text(params.spec, MAX_SPEC_CHARS)
    if (spec.length === 0) throw new ControlError('control/invalid-spec', 'spec is required')
    return this.invoke('pluginManager', 'installBundle', {
      spec,
      ...(params.options === undefined ? {} : { options: safeInstallOptions(params.options) })
    })
  }

  async setPluginEnabled(params = {}) {
    const id = text(params.id, MAX_SPEC_CHARS)
    if (id.length === 0) throw new ControlError('control/invalid-id', 'id is required')
    if (typeof params.enabled !== 'boolean') throw new ControlError('control/invalid-input', 'enabled must be boolean')
    return this.invoke('pluginManager', 'setPluginEnabled', { id, enabled: params.enabled })
  }

  async setBundleEnabled(params = {}) {
    const name = text(params.name, MAX_SPEC_CHARS)
    if (name.length === 0) throw new ControlError('control/invalid-name', 'name is required')
    if (typeof params.enabled !== 'boolean') throw new ControlError('control/invalid-input', 'enabled must be boolean')
    return this.invoke('pluginManager', 'setBundleEnabled', { name, enabled: params.enabled })
  }

  async remove(params = {}) {
    if (params.confirm !== true) {
      throw new ControlError('control/confirmation-required', 'pass confirm:true after the user confirms the removal')
    }
    const name = text(params.name, MAX_SPEC_CHARS)
    if (name.length === 0) throw new ControlError('control/invalid-name', 'name is required')
    return this.invoke('pluginManager', 'removeBundle', { name })
  }

  async models() {
    const catalog = await this.host.modelCatalog()
    const service = this.host.service?.('agentDefaultModel')
    let current = null
    if (service !== undefined && typeof service.currentSelection === 'function') {
      try {
        current = service.currentSelection()
      } catch {
        current = null
      }
    }
    return {
      default: catalog?.default ?? null,
      current: current ?? null,
      routableProviders: Array.isArray(catalog?.routableProviders) ? catalog.routableProviders : [],
      providers: Array.isArray(catalog?.groups)
        ? catalog.groups.map((group) => ({
          id: String(group?.id ?? ''),
          name: String(group?.name ?? group?.id ?? ''),
          models: (Array.isArray(group?.models) ? group.models : []).map((model) => ({
            id: String(model?.id ?? ''),
            name: String(model?.name ?? model?.id ?? ''),
            ...(typeof model?.description === 'string' ? { description: model.description } : {}),
            ...(Array.isArray(model?.reasoning?.efforts)
              ? {
                reasoning: {
                  efforts: model.reasoning.efforts
                    .map((effort) => String(effort?.id ?? ''))
                    .filter((id) => id.length > 0),
                  ...(typeof model.reasoning.defaultEffort === 'string'
                    ? { defaultEffort: model.reasoning.defaultEffort }
                    : {})
                }
              }
              : {})
          })).filter((model) => model.id.length > 0)
        })).filter((group) => group.id.length > 0)
        : [],
      failures: Array.isArray(catalog?.failures)
        ? catalog.failures.map((failure) => ({
          id: String(failure?.id ?? ''),
          name: String(failure?.name ?? failure?.id ?? ''),
          message: String(failure?.message ?? '')
        }))
        : []
    }
  }

  /**
   * Per-message token usage across the host's sessions (`control.usage`).
   * The fold and its cache live in `usage.mjs`; this only wires the host's two
   * reads together and keeps the index alive for the plugin's lifetime.
   */
  async usage(params = {}) {
    if (typeof this.host.sessionEvents !== 'function') {
      throw new ControlError('control/unsupported', 'this host cannot read session logs')
    }
    if (this.usageIndex === undefined) {
      this.usageIndex = new UsageIndex({
        listSessions: () => this.host.listSessions(),
        scanSession: (summary, options) => this.host.sessionEvents(summary, options),
        budgetMs: this.config.usageBudgetMs ?? undefined,
        maxEntries: this.config.usageMaxEntries ?? undefined,
        statePath: typeof this.config.stateDir === 'string' && this.config.stateDir.length > 0
          ? path.join(this.config.stateDir, 'usage-index.json')
          : ''
      })
    }
    return this.usageIndex.snapshot({
      since: Number.isSafeInteger(params.since) ? params.since : 0,
      refresh: params.refresh === true,
      budgetMs: params.budgetMs
    })
  }

  async setDefaultModel(params = {}) {
    const provider = text(params.provider, 120)
    const model = text(params.model, 240)
    const reasoningEffort = text(params.reasoningEffort, 80)
    if (provider.length === 0 || model.length === 0) {
      throw new ControlError('control/invalid-input', 'provider and model are required')
    }
    const service = this.host.service?.('agentDefaultModel')
    if (service === undefined || typeof service.saveSelection !== 'function') {
      throw new ControlError('control/unsupported', 'this host does not expose a default-model service')
    }
    const selection = {
      provider,
      model,
      ...(reasoningEffort.length > 0 ? { reasoningEffort } : {})
    }
    await service.saveSelection(selection)
    return { saved: true, selection }
  }

  async providers() {
    const [providers, configurable] = await Promise.all([
      this.tryInvoke('llm', 'listProviders', {}),
      this.tryInvoke('llm', 'listConfigurableProviders', {})
    ])
    return {
      // Both shapes are already redacted; the LLM service never puts an API
      // key on a provider descriptor.
      providers: Array.isArray(providers) ? providers.map((entry) => jsonSafe(entry)) : [],
      configurable: Array.isArray(configurable) ? configurable.map((entry) => jsonSafe(entry)) : []
    }
  }

  async skills() {
    const service = this.host.service?.('skills')
    if (service === undefined || typeof service.list !== 'function') {
      throw new ControlError('control/unsupported', 'this host does not expose the skill registry')
    }
    const items = await service.list({})
    return {
      items: (Array.isArray(items) ? items : []).map((skill) => ({
        name: String(skill?.name ?? ''),
        description: String(skill?.description ?? ''),
        ...(typeof skill?.whenToUse === 'string' ? { whenToUse: skill.whenToUse } : {}),
        ...(typeof skill?.path === 'string' ? { path: skill.path } : {}),
        provider: String(skill?.provider ?? ''),
        source: String(skill?.source ?? ''),
        modelInvocable: skill?.invocation?.modelInvocable === true,
        userInvocable: skill?.invocation?.userInvocable === true
      })).filter((skill) => skill.name.length > 0)
    }
  }

  async describeSettings() {
    const value = await this.invoke('settings', 'describe', {})
    const allowlist = [...(this.config.settingsWritable ?? [])]
    return {
      writable: value?.writable === true,
      hasDocument: value?.hasDocument === true,
      allowlist,
      namespaces: Array.isArray(value?.namespaces)
        ? value.namespaces.map((entry) => ({
          ns: String(entry?.ns ?? ''),
          autoGenerate: entry?.autoGenerate === true,
          schema: jsonSafe(entry?.schema) ?? {},
          value: jsonSafe(entry?.value) ?? {},
          ...(entry?.base === undefined ? {} : { base: jsonSafe(entry.base) }),
          ...(entry?.user === undefined ? {} : { user: jsonSafe(entry.user) }),
          secrets: Array.isArray(entry?.secrets)
            ? entry.secrets.map((secret) => ({
              path: Array.isArray(secret?.path) ? secret.path.map(String) : [],
              set: secret?.set === true
            }))
            : []
        }))
        : []
    }
  }

  async updateSettings(params = {}) {
    const ns = text(params.ns, MAX_SETTINGS_NS_CHARS)
    if (ns.length === 0) throw new ControlError('control/invalid-input', 'ns is required')
    const patch = params.patch
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new ControlError('control/invalid-input', 'patch must be an object')
    }
    const keys = Object.keys(patch)
    if (keys.length === 0) throw new ControlError('control/invalid-input', 'patch must not be empty')
    const allowlist = this.config.settingsWritable ?? []
    if (allowlist.length === 0) {
      throw new ControlError('control/settings-disabled', 'settings writes are disabled; add settingsWritable to the plugin config')
    }
    const denied = keys.filter((key) => !allowedKey(allowlist, ns, key))
    if (denied.length > 0) {
      throw new ControlError('control/settings-key-denied', `settings keys are not on the bridge allowlist: ${denied.join(', ')}`, { denied })
    }
    const args = { ns, patch }
    if (Number.isSafeInteger(params.expectedRevision)) args.expectedRevision = params.expectedRevision
    return this.invoke('settings', 'update', args)
  }

  devices() {
    return { devices: this.store.publicDevices() }
  }

  audit(params = {}) {
    return {
      items: this.store.queryAudit({
        limit: params.limit,
        action: params.action,
        result: params.result,
        q: params.q,
        since: params.since
      })
    }
  }

  invoke(namespace, method, args = {}) {
    if (typeof this.host.invoke !== 'function') {
      throw new ControlError('control/unsupported', 'the host Remote Gateway is unavailable')
    }
    return this.host.invoke(namespace, method, args).catch((error) => {
      if (error instanceof ControlError) throw error
      const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'control/host-error'
      throw new ControlError(code, String(error?.message ?? error), error?.data)
    })
  }

  async tryInvoke(namespace, method, args) {
    try {
      return await this.invoke(namespace, method, args)
    } catch {
      return undefined
    }
  }
}

/**
 * Package artwork, handed out under a ceiling.
 *
 * The host composes `meta.icon` into a base64 data URL, and the manifest allows
 * up to 256 KiB per package while one response carries ~250 of them. The
 * shipped artwork is SVG and tiny (the 14 packages that declare one here total
 * 11 KB), so a per-icon cap plus a per-response budget forwards all of it in
 * practice and quietly refuses the pathological profile instead of building a
 * multi-megabyte reply: `take` returns '' and the client draws its own glyph.
 */
class IconBudget {
  constructor(perIconChars = 64 * 1024, totalChars = 512 * 1024) {
    this.perIconChars = perIconChars
    this.totalChars = totalChars
    this.used = 0
  }

  take(value) {
    if (typeof value !== 'string' || !value.startsWith('data:image/')) return ''
    if (value.length > this.perIconChars) return ''
    if (this.used + value.length > this.totalChars) return ''
    this.used += value.length
    return value
  }
}

/**
 * Pick one display string out of a package's `LocalizedText` — either a plain
 * string (the package publishes no translations) or a locale map with a
 * required `en` fallback.
 *
 * `zh` wins: this bridge's only consumer is the phone's Chinese UI, and a
 * package that shipped `locale/zh.json` should not be shown to it in English.
 * Any other locale beats a blank line; a missing title is what makes the
 * caller fall back to the technical package name.
 */
function localized(value) {
  if (typeof value === 'string') return value
  if (value === null || typeof value !== 'object') return ''
  if (typeof value.zh === 'string' && value.zh.trim().length > 0) return value.zh
  if (typeof value.en === 'string' && value.en.trim().length > 0) return value.en
  for (const key of Object.keys(value)) {
    const text = value[key]
    if (typeof text === 'string' && text.trim().length > 0) return text
  }
  return ''
}

function safeInspectOptions(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  return typeof value.registry === 'string' ? { registry: value.registry } : {}
}

/**
 * Forward only the options a remote installer may safely choose. In particular
 * `approvedBuilds` is dropped: approving a package's lifecycle scripts is a
 * local decision, not something a `control.write` phone call should carry.
 */
function safeInstallOptions(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const out = {}
  if (typeof value.enabled === 'boolean') out.enabled = value.enabled
  if (typeof value.saveExact === 'boolean') out.saveExact = value.saveExact
  if (typeof value.registry === 'string') out.registry = value.registry
  return out
}
