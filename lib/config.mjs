import os from 'node:os'
import path from 'node:path'
import Schema from '@deepseek-ai/schemastery'

/**
 * Runtime configuration. The panel persists the user's mode choice in
 * `state.json`; this config is the fallback for a fresh install.
 */
export const Config = Schema.object({
  mode: Schema.union(['disabled', 'temporary', 'persistent']).default('persistent'),
  gatewayName: Schema.string().default(''),
  lanEnabled: Schema.boolean().default(true),
  lanHost: Schema.string().default('0.0.0.0'),
  lanPort: Schema.number().default(3085),
  pairingTtlMs: Schema.number().default(5 * 60 * 1000),
  temporaryWaitMs: Schema.number().default(5 * 60 * 1000),
  maxClients: Schema.number().default(8),
  maxUploadBytes: Schema.number().default(32 * 1024 * 1024),
  maxDownloadBytes: Schema.number().default(256 * 1024 * 1024),
  watchDebounceMs: Schema.number().default(200),
  runTimeoutMs: Schema.number().default(10 * 60 * 1000),
  maxRunTimeoutMs: Schema.number().default(30 * 60 * 1000),
  denyCommands: Schema.array(Schema.string()).default(['sudo', 'shutdown', 'reboot', 'halt', 'poweroff', 'mkfs']),
  terminalMaxInputBytes: Schema.number().default(65536),
  stateDir: Schema.string().default(''),
  publicUrl: Schema.string().default(''),
  /**
   * Managed Cloudflare Tunnel. `quick` needs no account and gets a throwaway
   * trycloudflare.com hostname; `named` runs a dashboard-created tunnel with
   * the token the user pastes into the panel. Off by default: the LAN listener
   * stays the primary path.
   */
  tunnelEnabled: Schema.boolean().default(false),
  tunnelMode: Schema.union(['quick', 'named']).default('quick'),
  tunnelHostname: Schema.string().default(''),
  /** Explicit cloudflared path; empty means "find it in PATH". */
  cloudflaredPath: Schema.string().default(''),
  /**
   * A phone that switches networks leaves a half-open socket behind. The client
   * pings every 25 s; three silent beats means the peer is gone. Kept in config
   * so the sweep can be exercised with short values in tests.
   */
  clientIdleMs: Schema.number().default(45000),
  /**
   * Compress WS frames larger than 1 KB (permessage-deflate). Text-heavy
   * stream frames shrink 3-5x; clients that skip the extension are unaffected.
   */
  perMessageDeflate: Schema.boolean().default(true),
  /** Merge window when a phone subscribes with `coalesce: true`. */
  streamCoalesceMs: Schema.number().default(50),
  /** bufferedAmount past this drops a `lossy` subscriber's live stream until it drains. */
  streamBacklogBytes: Schema.number().default(256 * 1024),
  /**
   * `confirm` keeps the P4 contract (scope + confirm:true + deny list).
   * `desktop` additionally parks every bridge-launched command in the local
   * panel and waits for a human click before the shell sees it.
   */
  commandApproval: Schema.union(['confirm', 'desktop']).default('confirm'),
  commandApprovalTtlMs: Schema.number().default(120 * 1000),
  /** Advertise the gateway over mDNS (`_harness-bridge._tcp`). */
  mdnsEnabled: Schema.boolean().default(false),
  /** Keep 127.0.0.1:3085 answering /__bridge after a port change. */
  panelDiscoveryEnabled: Schema.boolean().default(true),
  defaultScopes: Schema.array(Schema.string()).default(['talk', 'decide', 'files.read', 'notify']),
  /** Settings keys the bridge may write through `control.settings.update`. */
  settingsWritable: Schema.array(Schema.string()).default([]),
  /** Per-call time budget while `control.usage` warms its per-session cache. */
  usageBudgetMs: Schema.number().default(12000),
  /** Hard cap on the rows one `control.usage` reply may carry. */
  usageMaxEntries: Schema.number().default(50000),
  /** Register notify_phone / send_file_to_phone on the host tool registry. */
  agentTools: Schema.boolean().default(true),
  notifyMaxItems: Schema.number().default(200),
  allowedWorkspaceRoots: Schema.array(Schema.string()).default([]),
  denyPaths: Schema.array(Schema.string()).default([
    '.env', '.env.*', '*.pem', '*.key', 'id_rsa', 'id_ed25519',
    '.ssh', '.dsh/credentials', '.dsh/credentials.yaml'
  ]),
})

/** Resolve defaults that depend on the machine, not on Schema. */
export function resolveConfig(raw) {
  const config = { ...raw }
  config.mode = ['disabled', 'temporary', 'persistent'].includes(config.mode) ? config.mode : 'persistent'
  config.lanEnabled = config.lanEnabled !== false
  config.gatewayName = String(config.gatewayName || os.hostname())
  config.stateDir = String(config.stateDir || path.join(os.homedir(), '.dsh', 'harness-bridge'))
  config.lanPort = Number(config.lanPort) || 3085
  config.maxClients = Math.max(1, Number(config.maxClients) || 8)
  config.maxUploadBytes = Math.max(1, Number(config.maxUploadBytes) || 32 * 1024 * 1024)
  config.watchDebounceMs = Math.max(10, Number(config.watchDebounceMs) || 200)
  config.runTimeoutMs = Math.max(1000, Number(config.runTimeoutMs) || 10 * 60 * 1000)
  config.maxRunTimeoutMs = Math.max(config.runTimeoutMs, Number(config.maxRunTimeoutMs) || 30 * 60 * 1000)
  config.terminalMaxInputBytes = Math.max(256, Number(config.terminalMaxInputBytes) || 65536)
  config.denyCommands = uniqueStrings(config.denyCommands)
  if (config.denyCommands.length === 0) {
    config.denyCommands = ['sudo', 'shutdown', 'reboot', 'halt', 'poweroff', 'mkfs']
  }
  config.defaultScopes = uniqueStrings(config.defaultScopes)
  config.settingsWritable = uniqueStrings(config.settingsWritable)
  config.usageBudgetMs = Math.max(1000, Math.min(60000, Number(config.usageBudgetMs) || 12000))
  config.usageMaxEntries = Math.max(100, Math.min(200000, Number(config.usageMaxEntries) || 50000))
  config.maxDownloadBytes = Math.max(1, Number(config.maxDownloadBytes) || 256 * 1024 * 1024)
  config.notifyMaxItems = Math.max(1, Math.min(2000, Number(config.notifyMaxItems) || 200))
  config.agentTools = config.agentTools !== false
  config.commandApproval = config.commandApproval === 'desktop' ? 'desktop' : 'confirm'
  config.commandApprovalTtlMs = Math.max(5000, Math.min(15 * 60 * 1000, Number(config.commandApprovalTtlMs) || 120 * 1000))
  config.mdnsEnabled = config.mdnsEnabled === true
  config.panelDiscoveryEnabled = config.panelDiscoveryEnabled !== false
  config.lanHost = String(config.lanHost || '0.0.0.0')
  config.publicUrl = String(config.publicUrl || '')
  config.cloudflaredPath = String(config.cloudflaredPath || '')
  config.clientIdleMs = Math.max(1000, Math.min(10 * 60 * 1000, Number(config.clientIdleMs) || 45000))
  config.perMessageDeflate = config.perMessageDeflate !== false
  config.streamCoalesceMs = Math.max(10, Math.min(1000, Number(config.streamCoalesceMs) || 50))
  config.streamBacklogBytes = Math.max(16 * 1024, Math.min(8 * 1024 * 1024, Number(config.streamBacklogBytes) || 256 * 1024))
  return config
}

export function uniqueStrings(value) {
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
