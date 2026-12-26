import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const MODES = new Set(['disabled', 'temporary', 'persistent'])
const APPROVAL_MODES = new Set(['confirm', 'desktop'])
const STATE_VERSION = 1
const RULE_PATTERN = /^[A-Za-z0-9_.:/-]+\*?$/

function toolMatches(pattern, toolName) {
  if (pattern.endsWith('*')) return toolName.startsWith(pattern.slice(0, -1))
  return pattern === toolName
}

function now() {
  return Date.now()
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url')
}

function hashToken(token, salt) {
  return crypto.createHash('sha256').update(token, 'utf8').update(salt, 'utf8').digest('hex')
}

function secureEqual(a, b) {
  const left = Buffer.from(String(a), 'hex')
  const right = Buffer.from(String(b), 'hex')
  return left.length === right.length && crypto.timingSafeEqual(left, right)
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16)
}

function uniqueStrings(value) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text.length === 0 || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

/** Keep a hand-edited state.json from widening a listener or breaking startup. */
function normalizeSettings(value, config) {
  const raw = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const network = raw.network !== null && typeof raw.network === 'object' && !Array.isArray(raw.network)
    ? raw.network
    : {}
  const port = Number(network.lanPort)
  const lanHost = typeof network.lanHost === 'string' && network.lanHost.trim().length > 0
    ? network.lanHost.trim()
    : String(config.lanHost || '0.0.0.0')
  const loopback = lanHost === '127.0.0.1' || lanHost === '::1'
  const lanEnabled = typeof network.lanEnabled === 'boolean'
    ? network.lanEnabled && !loopback
    : (config.lanEnabled !== false && !loopback)
  const tunnel = raw.tunnel !== null && typeof raw.tunnel === 'object' && !Array.isArray(raw.tunnel)
    ? raw.tunnel
    : {}
  const hostname = typeof tunnel.hostname === 'string' ? tunnel.hostname.trim().toLowerCase() : ''
  return {
    network: {
      lanEnabled,
      lanHost,
      lanPort: Number.isInteger(port) && port >= 0 && port <= 65535
        ? port
        : (Number.isInteger(Number(config.lanPort)) ? Number(config.lanPort) : 3085),
      publicUrl: typeof network.publicUrl === 'string'
        ? network.publicUrl.trim()
        : String(config.publicUrl || '')
    },
    // A hand-edited state.json must not be able to point the tunnel anywhere:
    // the mode is a closed set and the hostname is a bare DNS name.
    tunnel: {
      enabled: typeof tunnel.enabled === 'boolean' ? tunnel.enabled : config.tunnelEnabled === true,
      mode: tunnel.mode === 'named' ? 'named' : tunnel.mode === 'quick' ? 'quick'
        : (config.tunnelMode === 'named' ? 'named' : 'quick'),
      hostname: /^[a-z0-9.-]+\.[a-z]{2,}$/.test(hostname) ? hostname : ''
    },
    commandApproval: APPROVAL_MODES.has(raw.commandApproval)
      ? raw.commandApproval
      : (config.commandApproval === 'desktop' ? 'desktop' : 'confirm'),
    mdnsEnabled: typeof raw.mdnsEnabled === 'boolean' ? raw.mdnsEnabled : config.mdnsEnabled === true
  }
}

/**
 * Devices, pairing codes, audit and the small amount of runtime state the
 * panel needs. This is the plugin's only durable store; sessions and files
 * stay authoritative in dsh.
 */
export class Store {
  constructor(config) {
    this.config = config
    this.stateDir = config.stateDir
    this.stateFile = path.join(this.stateDir, 'state.json')
    this.auditFile = path.join(this.stateDir, 'audit.jsonl')
    /** The Cloudflare tunnel token is a secret: file, 0600, never in state.json. */
    this.tunnelTokenFile = path.join(this.stateDir, 'tunnel-token')
    this.tunnelTokenCache = ''
    this.pairings = new Map()
    this.auditRing = []
    this.logRing = []
    this.auditChain = Promise.resolve()
    this.saveChain = Promise.resolve()
    this.startedAt = now()
    this.state = undefined
  }

  async load() {
    await fsp.mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    let state
    try {
      state = JSON.parse(await fsp.readFile(this.stateFile, 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        const backup = `${this.stateFile}.corrupt-${now()}`
        await fsp.rename(this.stateFile, backup).catch(() => {})
        this.log('warn', `state file was unreadable; moved to ${backup}`)
      }
      state = undefined
    }
    if (state === undefined || typeof state !== 'object' || state === null) {
      state = {
        version: STATE_VERSION,
        gatewayId: crypto.randomUUID(),
        gatewayName: this.config.gatewayName,
        mode: this.config.mode,
        createdAt: now(),
        devices: [],
        defaultScopes: this.config.defaultScopes
      }
    }
    state.version = STATE_VERSION
    if (typeof state.gatewayId !== 'string' || state.gatewayId.length === 0) {
      state.gatewayId = crypto.randomUUID()
    }
    if (typeof state.gatewayName !== 'string' || state.gatewayName.length === 0) {
      state.gatewayName = this.config.gatewayName
    }
    if (!MODES.has(state.mode)) state.mode = this.config.mode
    if (!Array.isArray(state.devices)) state.devices = []
    if (!Array.isArray(state.rules)) state.rules = []
    state.defaultScopes = uniqueStrings(state.defaultScopes?.length ? state.defaultScopes : this.config.defaultScopes)
    state.settings = normalizeSettings(state.settings, this.config)
    this.state = state
    this.applySettingsToConfig()
    await this.loadTunnelToken()
    await this.save()
    await this.loadAudit()
    return state
  }

  /**
   * Panel-owned runtime settings live in `state.json` so a port or public URL
   * change survives a plugin restart. The resolved config object stays the one
   * the gateway and admin routes read, which keeps a single source of truth at
   * runtime.
   */
  applySettingsToConfig() {
    const settings = normalizeSettings(this.state?.settings, this.config)
    this.config.lanEnabled = settings.network.lanEnabled
    this.config.lanHost = settings.network.lanHost
    this.config.lanPort = settings.network.lanPort
    this.config.publicUrl = settings.network.publicUrl
    this.config.commandApproval = settings.commandApproval
    this.config.mdnsEnabled = settings.mdnsEnabled
    this.config.tunnelEnabled = settings.tunnel.enabled
    this.config.tunnelMode = settings.tunnel.mode
    this.config.tunnelHostname = settings.tunnel.hostname
    return settings
  }

  networkSettings() {
    const port = Number(this.config.lanPort)
    return {
      lanEnabled: this.config.lanEnabled !== false,
      lanHost: String(this.config.lanHost || '0.0.0.0'),
      lanPort: Number.isInteger(port) ? port : 3085,
      publicUrl: String(this.config.publicUrl || '')
    }
  }

  async saveNetworkSettings(patch = {}) {
    const before = this.networkSettings()
    const next = { ...before }
    if (typeof patch.lanHost === 'string' && patch.lanHost.trim().length > 0) next.lanHost = patch.lanHost.trim()
    if (typeof patch.lanEnabled === 'boolean') {
      next.lanEnabled = patch.lanEnabled
      if (!patch.lanEnabled) next.lanHost = '127.0.0.1'
      else if (next.lanHost === '127.0.0.1' || next.lanHost === '::1') next.lanHost = '0.0.0.0'
    }
    if (patch.lanPort !== undefined) {
      const port = Number(patch.lanPort)
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('监听端口必须是 0–65535 的整数')
      next.lanPort = port
    }
    if (typeof patch.publicUrl === 'string') next.publicUrl = patch.publicUrl.trim()
    this.state.settings = normalizeSettings({
      ...this.state.settings,
      network: next
    }, this.config)
    this.applySettingsToConfig()
    await this.save()
    await this.audit({
      actor: 'local-panel',
      action: 'network.updated',
      target: `${next.lanHost}:${next.lanPort}`,
      result: 'ok',
      detail: {
        ...(next.publicUrl !== before.publicUrl ? { publicUrl: next.publicUrl } : {}),
        ...(next.lanEnabled !== before.lanEnabled ? { lanEnabled: next.lanEnabled } : {})
      }
    })
    return this.networkSettings()
  }

  approvalMode() {
    return this.config.commandApproval === 'desktop' ? 'desktop' : 'confirm'
  }

  tunnelSettings() {
    const settings = normalizeSettings(this.state?.settings, this.config)
    return {
      enabled: settings.tunnel.enabled,
      mode: settings.tunnel.mode,
      hostname: settings.tunnel.hostname,
      hasToken: this.tunnelTokenCache.length > 0
    }
  }

  async saveTunnelSettings(patch = {}) {
    const before = this.tunnelSettings()
    const next = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : before.enabled,
      mode: patch.mode === 'named' ? 'named' : patch.mode === 'quick' ? 'quick' : before.mode,
      hostname: typeof patch.hostname === 'string' ? patch.hostname.trim().toLowerCase() : before.hostname
    }
    this.state.settings = normalizeSettings({
      ...this.state.settings,
      tunnel: next
    }, this.config)
    this.applySettingsToConfig()
    await this.save()
    if (before.enabled !== next.enabled || before.mode !== next.mode || before.hostname !== next.hostname) {
      await this.audit({
        actor: 'local-panel',
        action: 'tunnel.updated',
        target: next.mode,
        result: 'ok',
        detail: {
          ...(before.enabled !== next.enabled ? { enabled: next.enabled } : {}),
          ...(before.hostname !== next.hostname ? { hostname: next.hostname } : {})
        }
      })
    }
    return this.tunnelSettings()
  }

  async loadTunnelToken() {
    try {
      this.tunnelTokenCache = (await fsp.readFile(this.tunnelTokenFile, 'utf8')).trim()
    } catch (error) {
      if (error?.code !== 'ENOENT') this.log('warn', `tunnel token unreadable: ${String(error?.message ?? error)}`)
      this.tunnelTokenCache = ''
    }
    return this.tunnelTokenCache
  }

  async readTunnelToken() {
    if (this.tunnelTokenCache.length > 0) return this.tunnelTokenCache
    return this.loadTunnelToken()
  }

  async saveTunnelToken(token) {
    const text = String(token ?? '').trim()
    if (text.length === 0) throw new Error('tunnel token 不能为空')
    await fsp.writeFile(this.tunnelTokenFile, text, { mode: 0o600 })
    await fsp.chmod(this.tunnelTokenFile, 0o600).catch(() => {})
    this.tunnelTokenCache = text
    await this.audit({ actor: 'local-panel', action: 'tunnel.token', target: 'named', result: 'ok' })
    return text
  }

  async clearTunnelToken() {
    await fsp.rm(this.tunnelTokenFile, { force: true }).catch(() => {})
    this.tunnelTokenCache = ''
    await this.audit({ actor: 'local-panel', action: 'tunnel.token', target: 'named', result: 'cleared' })
  }

  async setApprovalMode(mode) {
    if (!APPROVAL_MODES.has(mode)) throw new Error(`unsupported command approval mode: ${String(mode)}`)
    this.state.settings = normalizeSettings({ ...this.state.settings, commandApproval: mode }, this.config)
    this.applySettingsToConfig()
    await this.save()
    await this.audit({ actor: 'local-panel', action: 'approval.mode', target: mode, result: 'ok' })
    return mode
  }

  mdnsEnabled() {
    return this.config.mdnsEnabled === true
  }

  async setMdnsEnabled(enabled) {
    const next = enabled === true
    this.state.settings = normalizeSettings({ ...this.state.settings, mdnsEnabled: next }, this.config)
    this.applySettingsToConfig()
    await this.save()
    await this.audit({ actor: 'local-panel', action: 'mdns.updated', target: next ? 'on' : 'off', result: 'ok' })
    return next
  }

  async save() {
    if (this.state === undefined) return
    // Serialize writers: two mutations in the same millisecond would otherwise
    // share one temp name and the second rename would fail with ENOENT.
    const run = this.saveChain.then(() => this.writeState())
    this.saveChain = run.catch(() => {})
    return run
  }

  async writeState() {
    if (this.state === undefined) return
    const temp = `${this.stateFile}.${process.pid}.${crypto.randomUUID()}.tmp`
    const text = `${JSON.stringify(this.state, undefined, 2)}\n`
    await fsp.writeFile(temp, text, { mode: 0o600 })
    await fsp.rename(temp, this.stateFile)
    await fsp.chmod(this.stateFile, 0o600).catch(() => {})
  }

  async loadAudit() {
    try {
      const text = await fsp.readFile(this.auditFile, 'utf8')
      for (const line of text.split('\n')) {
        if (line.trim().length === 0) continue
        try {
          this.auditRing.push(JSON.parse(line))
        } catch {
          // Ignore a torn tail; the next append starts a new line.
        }
      }
      if (this.auditRing.length > 500) this.auditRing.splice(0, this.auditRing.length - 500)
      await fsp.chmod(this.auditFile, 0o600).catch(() => {})
    } catch (error) {
      if (error?.code !== 'ENOENT') this.log('warn', `audit file unreadable: ${String(error?.message ?? error)}`)
    }
  }

  get mode() {
    return this.state?.mode ?? this.config.mode
  }

  get gatewayId() {
    return this.state?.gatewayId ?? ''
  }

  get gatewayName() {
    return this.state?.gatewayName ?? this.config.gatewayName
  }

  get defaultScopes() {
    return this.state?.defaultScopes?.length ? this.state.defaultScopes : this.config.defaultScopes
  }

  async setMode(mode) {
    if (!MODES.has(mode)) throw new Error(`unsupported gateway mode: ${String(mode)}`)
    this.state.mode = mode
    await this.save()
    await this.audit({ actor: 'local-panel', action: 'gateway.mode', target: mode, result: 'ok' })
    return mode
  }

  async setGatewayName(name) {
    const text = String(name ?? '').trim()
    if (text.length === 0) throw new Error('gateway name must not be empty')
    this.state.gatewayName = text.slice(0, 80)
    await this.save()
    return this.state.gatewayName
  }

  async setDefaultScopes(scopes) {
    const next = uniqueStrings(scopes).filter((scope) => scope !== 'admin')
    if (next.length === 0) throw new Error('at least one default scope is required')
    this.state.defaultScopes = next
    await this.save()
    await this.audit({ actor: 'local-panel', action: 'capabilities.default', target: next.join(','), result: 'ok' })
    return next
  }

  createPairing({ scopes, deviceName, ttlMs } = {}) {
    const code = randomToken(32)
    const expiresAt = now() + (Number(ttlMs) || this.config.pairingTtlMs)
    const granted = uniqueStrings(scopes?.length ? scopes : this.defaultScopes).filter((scope) => scope !== 'admin')
    const pairing = {
      code,
      expiresAt,
      scopes: granted,
      deviceName: String(deviceName ?? '').trim().slice(0, 60) || 'Harness 客户端'
    }
    this.pairings.set(code, pairing)
    // Keep the in-memory table small even if nobody consumes old codes. The
    // code just created is never pruned, even when a test uses a negative TTL.
    for (const [key, value] of this.pairings) {
      if (key !== code && value.expiresAt <= now()) this.pairings.delete(key)
    }
    return { code, expiresAt, scopes: granted, deviceName: pairing.deviceName }
  }

  consumePairing(code) {
    const pairing = this.pairings.get(String(code ?? ''))
    if (pairing === undefined) return undefined
    this.pairings.delete(String(code))
    if (pairing.expiresAt <= now()) return undefined
    return pairing
  }

  async createDevice({ deviceId, name, platform, scopes } = {}) {
    const id = String(deviceId ?? '').trim() || crypto.randomUUID()
    const existing = this.state.devices.find((device) => device.id === id)
    if (existing !== undefined) {
      // Re-pairing the same installation rotates its credential and scopes.
      this.state.devices = this.state.devices.filter((device) => device.id !== id)
    }
    const token = randomToken(32)
    const salt = crypto.randomBytes(16).toString('hex')
    const device = {
      id,
      name: String(name ?? '').trim().slice(0, 60) || 'Harness 客户端',
      platform: String(platform ?? '').trim().slice(0, 40) || 'unknown',
      scopes: uniqueStrings(scopes?.length ? scopes : this.defaultScopes).filter((scope) => scope !== 'admin'),
      tokenHash: hashToken(token, salt),
      salt,
      createdAt: now(),
      lastSeenAt: now(),
      lastIp: ''
    }
    this.state.devices.push(device)
    await this.save()
    await this.audit({
      actor: 'local-panel',
      deviceId: device.id,
      deviceName: device.name,
      action: 'device.paired',
      target: device.scopes.join(','),
      result: 'ok',
      detail: { platform: device.platform }
    })
    return { device, token }
  }

  findByToken(token) {
    if (typeof token !== 'string' || token.length === 0) return undefined
    for (const device of this.state.devices) {
      const candidate = hashToken(token, device.salt)
      if (secureEqual(candidate, device.tokenHash)) return device
    }
    return undefined
  }

  findById(id) {
    return this.state.devices.find((device) => device.id === id)
  }

  async touchDevice(id, ip, meta = {}) {
    const device = this.findById(id)
    if (device === undefined) return undefined
    device.lastSeenAt = now()
    device.lastIp = String(ip ?? '')
    // Remember the road, not just the fact of a connection: an offline device
    // whose last endpoint no longer exists is a re-pair candidate, and the
    // panel can only say that if the endpoint was recorded.
    if (typeof meta.route === 'string' && meta.route.length > 0) device.lastRoute = meta.route
    if (typeof meta.endpoint === 'string' && meta.endpoint.length > 0) device.lastEndpoint = meta.endpoint
    await this.save()
    return device
  }

  async updateDevice(id, patch = {}) {
    const device = this.findById(id)
    if (device === undefined) throw new Error('device not found')
    if (typeof patch.name === 'string' && patch.name.trim().length > 0) {
      device.name = patch.name.trim().slice(0, 60)
    }
    if (Array.isArray(patch.scopes)) {
      device.scopes = uniqueStrings(patch.scopes).filter((scope) => scope !== 'admin')
    }
    await this.save()
    await this.audit({
      actor: 'local-panel',
      deviceId: device.id,
      deviceName: device.name,
      action: 'device.updated',
      target: device.scopes.join(','),
      result: 'ok'
    })
    return device
  }

  async revokeDevice(id) {
    const device = this.findById(id)
    if (device === undefined) return false
    this.state.devices = this.state.devices.filter((entry) => entry.id !== id)
    await this.save()
    await this.audit({
      actor: 'local-panel',
      deviceId: device.id,
      deviceName: device.name,
      action: 'device.revoked',
      target: device.id,
      result: 'ok'
    })
    return true
  }

  /** Danger zone: revoke every device in one step; one audit entry with the count. */
  async revokeAllDevices() {
    const devices = [...this.state.devices]
    if (devices.length === 0) return []
    this.state.devices = []
    await this.save()
    await this.audit({
      actor: 'local-panel',
      action: 'device.revoked-all',
      target: devices.map((device) => device.name).join(',').slice(0, 400),
      result: 'ok',
      detail: { count: devices.length }
    })
    return devices.map((device) => ({ id: device.id, name: device.name }))
  }

  /**
   * Danger zone: rotate the gateway identity. Every device token and pending
   * pairing code belongs to the old identity, so both are dropped.
   */
  async resetIdentity() {
    const revokedDevices = this.state.devices.length
    this.state.gatewayId = crypto.randomUUID()
    this.state.devices = []
    this.pairings.clear()
    await this.save()
    await this.audit({
      actor: 'local-panel',
      action: 'gateway.identity.reset',
      target: this.state.gatewayId,
      result: 'ok',
      detail: { revokedDevices }
    })
    return this.state.gatewayId
  }

  publicDevices() {
    return this.state.devices.map((device) => ({
      id: device.id,
      name: device.name,
      platform: device.platform,
      scopes: [...device.scopes],
      createdAt: device.createdAt,
      lastSeenAt: device.lastSeenAt,
      lastIp: device.lastIp,
      lastRoute: typeof device.lastRoute === 'string' ? device.lastRoute : '',
      lastEndpoint: typeof device.lastEndpoint === 'string' ? device.lastEndpoint : ''
    }))
  }

  /**
   * Auto-approval rules. A rule matches a tool name exactly, or by a trailing
   * `*` prefix (`mcp__files__*`). Rules never inspect tool arguments: the
   * approval seam does not carry them, so matching on a human-readable reason
   * would be spoofable.
   */
  listRules() {
    return this.state.rules.map((rule) => ({ ...rule }))
  }

  async createRule({ name, tool } = {}) {
    const pattern = String(tool ?? '').trim()
    if (!RULE_PATTERN.test(pattern)) {
      throw new Error('tool must be a tool name, optionally ending with * (letters, digits, _ . : / -)')
    }
    const label = String(name ?? '').trim().slice(0, 80) || pattern
    if (this.state.rules.length >= 50) throw new Error('too many auto-approval rules')
    const rule = {
      id: crypto.randomUUID(),
      name: label,
      tool: pattern,
      enabled: true,
      createdAt: now()
    }
    this.state.rules.push(rule)
    await this.save()
    await this.audit({ actor: 'local-panel', action: 'rule.created', target: pattern, result: 'ok', detail: { ruleId: rule.id, name: label } })
    return rule
  }

  async deleteRule(id) {
    const rule = this.state.rules.find((entry) => entry.id === String(id ?? ''))
    if (rule === undefined) return false
    this.state.rules = this.state.rules.filter((entry) => entry.id !== rule.id)
    await this.save()
    await this.audit({ actor: 'local-panel', action: 'rule.deleted', target: rule.tool, result: 'ok', detail: { ruleId: rule.id } })
    return true
  }

  matchRule(toolName) {
    const name = String(toolName ?? '')
    if (name.length === 0) return undefined
    return this.state.rules.find((rule) => rule.enabled !== false && toolMatches(rule.tool, name))
  }

  async audit({ actor = 'gateway', deviceId = '', deviceName = '', action, target = '', result = 'ok', detail } = {}) {
    const entry = {
      at: now(),
      actor,
      deviceId: deviceId ? fingerprint(deviceId) : '',
      deviceName,
      action: String(action ?? 'unknown'),
      target: String(target ?? ''),
      result: String(result ?? 'ok'),
      ...(detail === undefined ? {} : { detail })
    }
    this.auditRing.push(entry)
    if (this.auditRing.length > 500) this.auditRing.shift()
    const line = `${JSON.stringify(entry)}\n`
    this.auditChain = this.auditChain
      .then(() => fsp.appendFile(this.auditFile, line, { mode: 0o600 }))
      .catch((error) => this.log('error', `audit append failed: ${String(error?.message ?? error)}`))
    return this.auditChain
  }

  tailAudit(limit = 50) {
    const count = Math.max(1, Math.min(200, Number(limit) || 50))
    return this.auditRing.slice(-count)
  }

  /** Filtered audit tail, newest last. `q` matches device name, action or target. */
  queryAudit({ limit = 50, action = '', result = '', q = '', since = 0 } = {}) {
    const count = Math.max(1, Math.min(500, Number(limit) || 50))
    const actionText = String(action ?? '')
    const resultText = String(result ?? '')
    const needle = String(q ?? '').trim().toLowerCase()
    const after = Number(since) || 0
    const matched = this.auditRing.filter((entry) => {
      if (actionText.length > 0 && entry.action !== actionText) return false
      if (resultText.length > 0 && entry.result !== resultText) return false
      if (after > 0 && entry.at < after) return false
      if (needle.length === 0) return true
      return `${entry.deviceName ?? ''}\n${entry.action ?? ''}\n${entry.target ?? ''}`.toLowerCase().includes(needle)
    })
    return matched.slice(-count)
  }

  auditActions() {
    return [...new Set(this.auditRing.map((entry) => entry.action).filter((value) => typeof value === 'string'))].sort()
  }

  log(level, message, data) {
    const entry = { at: now(), level, message: String(message ?? ''), ...(data === undefined ? {} : { data }) }
    this.logRing.push(entry)
    if (this.logRing.length > 500) this.logRing.shift()
    try {
      const logger = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
      logger(`[harness-bridge] ${entry.message}`)
    } catch {
      // Never let logging break the gateway.
    }
    return entry
  }

  tailLogs(limit = 100) {
    const count = Math.max(1, Math.min(500, Number(limit) || 100))
    return this.logRing.slice(-count)
  }

  uptimeMs() {
    return now() - this.startedAt
  }
}

export function addressesFor(port) {
  const lan = []
  const seen = new Set()
  const add = (value) => {
    if (typeof value !== 'string' || value.length === 0 || seen.has(value)) return
    seen.add(value)
    lan.push(value)
  }
  // LAN addresses first: the pairing payload's `publicUrl` is the first
  // candidate, and a phone cannot reach the computer's loopback address.
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      add(`ws://${entry.address}:${port}/ws/mobile`)
    }
  }
  const loopback = `ws://127.0.0.1:${port}/ws/mobile`
  if (!seen.has(loopback)) lan.push(loopback)
  return lan
}

export { hashToken, randomToken }
