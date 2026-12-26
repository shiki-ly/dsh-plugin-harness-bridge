/*
 * Managed Cloudflare Tunnel for the bridge listener.
 *
 * Two modes, both driven by the panel:
 *  - `quick` needs no account: cloudflared asks trycloudflare.com for a
 *    throwaway hostname. The URL changes on every start, so it is a convenience
 *    for "works today", not a stable address.
 *  - `named` runs a tunnel the user created in the Cloudflare dashboard and
 *    hands us its token. The public hostname (and therefore the wss URL) is
 *    stable; the ingress rule lives in the dashboard, not in this process.
 *
 * The LAN listener stays the primary path: this module only adds an outbound
 * connection, so a phone on the same subnet still reaches the bridge directly
 * and a phone anywhere else reaches it through the tunnel.
 */

import { spawn } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** `https://three-random-words.trycloudflare.com`, optionally padded by the banner. */
const QUICK_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i

/** cloudflared prints this once the edge accepted the tunnel. */
const READY = /Registered tunnel connection|Connection registered/i

const READY_TIMEOUT_MS = 30000
const LOG_LINES = 40
const RESTART_BASE_MS = 5000
const RESTART_MAX_MS = 60000
/**
 * How many automatic restarts a tunnel gets before it stops trying.
 *
 * The backoff was capped but the *count* never was: a wrong token, a wrong
 * hostname or a cloudflared that crashes on start respawned forever, one
 * process every 60 s, with the log filling up (AUDIT 2026-11-04 P2-24). A
 * successful ready (`markRunning`) resets the count; the panel's own 「启动」
 * is a manual start and resets it too.
 */
const MAX_RESTART_ATTEMPTS = 5

/**
 * Where a `cloudflared` binary usually lives. Homebrew first because that is
 * the documented install, then the per-user copy the panel suggests when brew
 * is unavailable (Xcode licence, no admin rights).
 */
const BINARY_CANDIDATES = [
  '/opt/homebrew/bin/cloudflared',
  '/usr/local/bin/cloudflared',
  '/usr/bin/cloudflared',
  path.join(os.homedir(), '.local', 'bin', 'cloudflared')
]

function executable(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0) return false
  try {
    accessSync(candidate, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Signal the whole process group when we started the child in its own group;
 * fall back to the single process where groups are unavailable.
 */
function signalTree(child, signal) {
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {}
  }
  try { child.kill(signal) } catch {}
}

/** `PATH` first, then the well-known locations (injectable for tests). */
export function resolveBinary(configured = '', fallback = BINARY_CANDIDATES) {
  if (executable(configured)) return configured
  const fromPath = String(process.env.PATH ?? '')
    .split(path.delimiter)
    .filter((entry) => entry.length > 0)
    .map((entry) => path.join(entry, 'cloudflared'))
  for (const candidate of [...fromPath, ...fallback]) {
    if (executable(candidate)) return candidate
  }
  return ''
}

/** `https://host` → `wss://host/ws/mobile`, the one path the client dials. */
export function toWebSocketUrl(base) {
  const text = String(base ?? '').trim()
  if (text.length === 0) return ''
  const scheme = /^https:/i.test(text) ? 'wss:' : /^http:/i.test(text) ? 'ws:' : ''
  const rest = text.replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '')
  if (scheme.length === 0 || rest.length === 0) return ''
  if (rest.toLowerCase().endsWith('/ws/mobile')) return `${scheme}//${rest}`
  return `${scheme}//${rest}/ws/mobile`
}

/** A hostname is user input; never let it smuggle a path or a scheme. */
export function normalizeHostname(value) {
  const text = String(value ?? '').trim().toLowerCase()
  if (text.length === 0) return ''
  const bare = text.replace(/^[a-z]+:\/\//i, '').split('/')[0].split(':')[0]
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(bare) ? bare : ''
}

export class CloudflaredTunnel {
  constructor({ config, store, target, binaryFallback, onChange }) {
    this.config = config
    this.store = store
    this.target = typeof target === 'function' ? target : () => ({ host: '127.0.0.1', port: config.lanPort })
    /** Test seam: production leaves it undefined and uses the usual locations. */
    this.binaryFallback = binaryFallback
    /** Called whenever the public URL or the state changes (panel fan-out). */
    this.onChange = typeof onChange === 'function' ? onChange : () => {}
    this.child = undefined
    this.publicUrl = ''
    this.startedAt = 0
    this.lastError = ''
    this.attempts = 0
    this.stopping = false
    this.readyTimer = undefined
    this.restartTimer = undefined
    this.log = []
    this.state = 'stopped'
    this.binary = ''
    this.settings = { enabled: false, mode: 'quick', hostname: '' }
    this.token = ''
  }

  async load() {
    this.settings = await this.store.tunnelSettings()
    this.token = await this.store.readTunnelToken()
    this.binary = resolveBinary(this.config.cloudflaredPath, this.binaryFallback)
    return this.status()
  }

  status() {
    return {
      enabled: this.settings.enabled === true,
      mode: this.settings.mode === 'named' ? 'named' : 'quick',
      hostname: this.settings.hostname,
      hasToken: this.token.length > 0,
      state: this.state,
      publicUrl: this.publicUrl,
      pid: this.child?.pid ?? 0,
      startedAt: this.startedAt,
      uptimeMs: this.startedAt > 0 ? Date.now() - this.startedAt : 0,
      attempts: this.attempts,
      lastError: this.lastError,
      binary: this.binary,
      installed: this.binary.length > 0,
      log: this.log.slice(-LOG_LINES)
    }
  }

  /** Where the tunnel should forward: loopback unless the listener left it. */
  origin() {
    const target = this.target() ?? {}
    const host = String(target.host ?? '')
    const port = Number(target.port ?? this.config.lanPort)
    const dial = host === '0.0.0.0' || host === '::' || host.length === 0 ? '127.0.0.1' : host
    return `http://${dial}:${port}`
  }

  args() {
    if (this.settings.mode === 'named') {
      return ['tunnel', '--no-autoupdate', 'run', '--token', this.token]
    }
    return ['tunnel', '--no-autoupdate', '--url', this.origin()]
  }

  pushLog(line) {
    const text = this.token.length > 0 ? line.split(this.token).join('<token>') : line
    this.log.push(text)
    if (this.log.length > LOG_LINES * 2) this.log = this.log.slice(-LOG_LINES)
  }

  /** Notify the owner (panel) so it can re-publish the address list. */
  emit() {
    try {
      this.onChange(this.status())
    } catch {}
  }

  handleLine(line) {
    if (line.length === 0) return
    this.pushLog(line)
    const quick = QUICK_URL.exec(line)
    if (quick !== null && this.settings.mode === 'quick') {
      this.publicUrl = toWebSocketUrl(quick[0])
    }
    if (READY.test(line)) {
      this.markRunning()
      return
    }
    if (/\bERR\b/.test(line) && /failed|error|cannot|denied|invalid/i.test(line)) {
      this.lastError = line.replace(/^\S+\s+\w+\s+/, '').slice(0, 240)
    }
  }

  markRunning() {
    if (this.readyTimer !== undefined) {
      clearTimeout(this.readyTimer)
      this.readyTimer = undefined
    }
    if (this.settings.mode === 'named' && this.publicUrl.length === 0) {
      this.publicUrl = this.wsUrlForHostname()
    }
    if (this.publicUrl.length === 0) return
    this.state = 'running'
    this.startedAt = Date.now()
    this.lastError = ''
    this.attempts = 0
    this.emit()
    this.store.log('info', `tunnel ready · ${this.publicUrl}`)
    this.store.audit({
      actor: 'local-panel',
      action: 'tunnel.ready',
      target: this.settings.mode,
      result: 'ok',
      detail: { publicUrl: this.publicUrl }
    }).catch(() => {})
  }

  wsUrlForHostname() {
    const hostname = normalizeHostname(this.settings.hostname)
    return hostname.length > 0 ? `wss://${hostname}/ws/mobile` : ''
  }

  async start(reason = 'manual') {
    if (this.child !== undefined) return this.status()
    this.stopping = false
    // A manual start is the reader saying "try again": it gets a fresh restart
    // budget. An automatic one keeps counting toward the ceiling.
    if (reason === 'manual') this.attempts = 0
    this.lastError = ''
    this.publicUrl = this.settings.mode === 'named' ? this.wsUrlForHostname() : ''
    this.binary = resolveBinary(this.config.cloudflaredPath, this.binaryFallback)
    if (this.binary.length === 0) {
      this.state = 'missing'
      this.lastError = '未找到 cloudflared，请先安装（面板里有命令）'
      return this.status()
    }
    if (this.settings.mode === 'named' && this.token.length === 0) {
      this.state = 'error'
      this.lastError = '命名隧道需要 Cloudflare 面板里的 tunnel token'
      return this.status()
    }
    if (this.settings.mode === 'named' && this.publicUrl.length === 0) {
      this.state = 'error'
      this.lastError = '命名隧道需要填写公网域名（例如 bridge.example.com）'
      return this.status()
    }

    this.state = 'starting'
    this.store.log('info', `tunnel starting (${this.settings.mode}, ${reason})`)
    const child = spawn(this.binary, this.args(), {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Own process group, so stopping also reaps anything cloudflared spawned
      // (a wrapper script, for instance) instead of leaking it.
      detached: process.platform !== 'win32',
      env: { ...process.env, NO_COLOR: '1' }
    })
    this.child = child

    let buffered = ''
    const consume = (chunk) => {
      buffered += chunk.toString('utf8')
      const lines = buffered.split(/\r?\n/)
      buffered = lines.pop() ?? ''
      for (const line of lines) this.handleLine(line.trim())
    }
    child.stdout.on('data', consume)
    child.stderr.on('data', consume)

    child.on('error', (error) => {
      this.lastError = String(error?.message ?? error)
      this.state = error?.code === 'ENOENT' ? 'missing' : 'error'
      this.store.log('error', `tunnel spawn failed: ${this.lastError}`)
    })

    child.on('exit', (code, signal) => {
      // A restart stops the old process and starts a new one; the old exit can
      // land after the new child exists, and must not clobber it.
      const expected = child.expectedExit === true
      const stillCurrent = this.child === child
      if (stillCurrent) this.child = undefined
      if (this.readyTimer !== undefined) {
        clearTimeout(this.readyTimer)
        this.readyTimer = undefined
      }
      const wasRunning = this.state === 'running'
      if (expected) {
        if (this.child === undefined) {
          this.state = 'stopped'
          this.publicUrl = ''
          this.startedAt = 0
          this.emit()
        }
        return
      }
      if (!stillCurrent) {
        // Already replaced by a newer attempt; its own handlers own the state.
        return
      }
      this.state = 'error'
      this.publicUrl = ''
      this.startedAt = 0
      if (this.lastError.length === 0) {
        this.lastError = `cloudflared 已退出（code ${code ?? '?'}${signal ? ` · ${signal}` : ''}）`
      }
      this.emit()
      this.store.log('warn', `tunnel exited: ${this.lastError}`)
      if (wasRunning) {
        this.store.audit({
          actor: 'local-panel',
          action: 'tunnel.dropped',
          target: this.settings.mode,
          result: 'failed',
          detail: { reason: this.lastError }
        }).catch(() => {})
      }
      this.scheduleRestart()
    })

    this.readyTimer = setTimeout(() => {
      this.readyTimer = undefined
      if (this.state !== 'starting') return
      this.state = 'error'
      this.lastError = this.lastError.length > 0
        ? this.lastError
        : '隧道建立超时（30 秒）：检查网络、域名或 token'
      this.store.log('warn', `tunnel not ready after 30s: ${this.lastError}`)
      this.emit()
      // The process is never going to become ready: kill it. Left alive it
      // both leaks and blocks every later `start()` (which refuses while
      // `child !== undefined`), so the tunnel could not be restarted at all
      // (AUDIT 2026-11-04 P3-15). The exit handler below schedules the
      // (bounded) restart.
      if (this.child !== undefined) signalTree(this.child, 'SIGKILL')
    }, READY_TIMEOUT_MS)

    return this.status()
  }

  scheduleRestart() {
    if (!this.settings.enabled || this.stopping || this.restartTimer !== undefined) return
    if (this.attempts >= MAX_RESTART_ATTEMPTS) {
      // Give up loudly instead of respawning forever: the panel shows the
      // error, and a manual start resets the budget.
      this.state = 'error'
      if (this.lastError.length === 0) {
        this.lastError = `隧道反复失败，已停止自动重启（${MAX_RESTART_ATTEMPTS} 次）`
      }
      this.publicUrl = ''
      this.startedAt = 0
      this.emit()
      this.store.log('warn', `tunnel gave up after ${this.attempts} restart attempt(s)`)
      return
    }
    this.attempts += 1
    const delay = Math.min(RESTART_BASE_MS * Math.pow(2, Math.min(this.attempts - 1, 4)), RESTART_MAX_MS)
    this.store.log('info', `tunnel restart in ${delay} ms (attempt ${this.attempts})`)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined
      if (!this.settings.enabled || this.stopping) return
      this.start('auto-restart').catch((error) => {
        this.store.log('warn', `tunnel restart failed: ${String(error?.message ?? error)}`)
      })
    }, delay)
  }

  async stop(reason = 'manual') {
    this.stopping = true
    if (this.restartTimer !== undefined) {
      clearTimeout(this.restartTimer)
      this.restartTimer = undefined
    }
    if (this.readyTimer !== undefined) {
      clearTimeout(this.readyTimer)
      this.readyTimer = undefined
    }
    const child = this.child
    this.child = undefined
    if (child !== undefined) child.expectedExit = true
    this.publicUrl = ''
    this.startedAt = 0
    this.state = 'stopped'
    this.emit()
    if (child === undefined) return this.status()
    this.store.log('info', `tunnel stopping (${reason})`)
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        signalTree(child, 'SIGKILL')
        resolve()
      }, 3000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      signalTree(child, 'SIGTERM')
    })
    return this.status()
  }

  async restart(reason = 'manual') {
    await this.stop(reason)
    this.stopping = false
    if (!this.settings.enabled) return this.status()
    return this.start(reason)
  }

  /**
   * Panel write path. Changing the mode/token/hostname restarts the process;
   * toggling `enabled` starts or stops it. Everything is persisted first so a
   * crash cannot leave the panel showing a setting the process never used.
   */
  async apply(patch = {}) {
    const previous = { ...this.settings }
    const next = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : this.settings.enabled,
      mode: patch.mode === 'named' ? 'named' : patch.mode === 'quick' ? 'quick' : this.settings.mode,
      hostname: typeof patch.hostname === 'string'
        ? normalizeHostname(patch.hostname)
        : this.settings.hostname
    }
    if (typeof patch.token === 'string' && patch.token.trim().length > 0) {
      await this.store.saveTunnelToken(patch.token.trim())
      this.token = patch.token.trim()
    }
    if (patch.clearToken === true) {
      await this.store.clearTunnelToken()
      this.token = ''
    }
    this.settings = await this.store.saveTunnelSettings(next)

    const changed = previous.mode !== this.settings.mode
      || previous.hostname !== this.settings.hostname
      || previous.enabled !== this.settings.enabled

    if (!this.settings.enabled) {
      await this.stop('disabled')
      return this.status()
    }
    if (this.child !== undefined && !changed) return this.status()
    await this.stop('config-changed')
    this.stopping = false
    return this.start('panel')
  }

  /** The listener moved; rebuild the outbound connection against the new port. */
  async retarget() {
    if (!this.settings.enabled) return this.status()
    return this.restart('retarget')
  }

  /** Boot path: only start what the user already enabled. */
  async autostart() {
    if (!this.settings.enabled) return this.status()
    return this.start('autostart')
  }

  async dispose() {
    this.settings = { ...this.settings, enabled: false }
    await this.stop('dispose')
  }
}
