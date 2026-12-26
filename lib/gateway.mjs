import http from 'node:http'
import path from 'node:path'
import fsp from 'node:fs/promises'
import crypto from 'node:crypto'
import { WebSocketServer } from 'ws'
import { addressesFor as storeAddresses } from './store.mjs'
import {
  DownloadManager,
  UploadManager,
  WatchManager,
  WorkspaceError,
  deleteEntry,
  editTextFile,
  gitCommit,
  gitDiff,
  gitLog,
  gitRevert,
  gitStatus,
  isInside,
  listDirectory,
  readFile,
  renameEntry,
  searchFiles,
  statPath,
  writeFileText
} from './workspace.mjs'
import { readSessionFile, sessionFileRoots } from './media.mjs'
import { RunError, RunManager, TerminalSession, UplinkQueue } from './run.mjs'
import { ControlManager } from './control.mjs'
import { MetricsSampler } from './metrics.mjs'
import { NotifyInbox } from './notify.mjs'
import { CommandApprovalQueue } from './approval.mjs'
import { MdnsAdvertiser } from './mdns.mjs'
import { createDiscoveryServer, DISCOVERY_PORT } from './discovery.mjs'
import {
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_VERSION,
  DSH_VERSION,
  PROTOCOL_VERSION,
  SESSION_FORMAT_VERSION
} from './host.mjs'

const CAPABILITIES = [
  'images',
  'session-create',
  'session-cancel',
  'assistant-stream',
  'hitl',
  'scopes-v1',
  'bridge-v1',
  'bridge-panel-v1',
  'hb1',
  'models-catalog-v1',
  'usage-stats-v1',
  'metrics-v1',
  'files-read-v1',
  'session-media-v1',
  'files-write-v1',
  'files-watch-v1',
  'files-download-v1',
  'git-read-v1',
  'git-write-v1',
  'notify-v1'
]

/** Optional host capabilities, advertised only when the service is present. */
const CAPABILITY_FEATURES = [
  { flag: 'shell', capability: 'run-command-v1' },
  { flag: 'shell', capability: 'run-ports-v1' },
  { flag: 'jobController', capability: 'run-jobs-v1' },
  { flag: 'terminalController', capability: 'run-terminal-v1' },
  { flag: 'schedule', capability: 'run-schedule-v1' }
]

/** Control is one capability over several optional host services. */
const CONTROL_FLAGS = ['pluginManager', 'pluginInventory', 'settings', 'llm', 'agentDefaultModel']

/** Core frame → scope. `ping` and `hb` authenticate only. */
const FRAME_SCOPES = {
  sessions: 'talk',
  'session-create': 'talk',
  subscribe: 'talk',
  unsubscribe: 'talk',
  message: 'talk',
  history: 'talk',
  'session-cancel': 'talk',
  'approval-response': 'decide',
  'question-answer': 'decide',
  'question-cancel': 'decide'
}

/**
 * `hb1` methods implemented in P1–P3. `bridge.info` is available to any paired
 * device (it only describes the connection); everything else needs a scope so
 * an old client cannot widen its own reach.
 */
const HB_METHODS = [
  { method: 'bridge.info', scope: '', mutating: false },
  { method: 'bridge.audit', scope: 'control.read', mutating: false },
  { method: 'bridge.devices', scope: 'control.read', mutating: false },
  { method: 'bridge.devices.revoke', scope: 'control.write', mutating: true },
  { method: 'session.command', scope: 'talk', mutating: true },
  { method: 'models.catalog', scope: 'talk', mutating: false },
  { method: 'session.selectModel', scope: 'talk', mutating: true },
  { method: 'control.host', scope: 'control.read', mutating: false },
  { method: 'control.metrics', scope: 'control.read', mutating: false },
  { method: 'control.logs.tail', scope: 'control.read', mutating: false },
  { method: 'control.plugins.list', scope: 'control.read', mutating: false, requires: 'pluginInventory' },
  { method: 'control.plugins.inspect', scope: 'control.read', mutating: false, requires: 'pluginManager' },
  { method: 'control.plugins.install', scope: 'control.write', mutating: true, requires: 'pluginManager' },
  { method: 'control.plugins.setEnabled', scope: 'control.write', mutating: true, requires: 'pluginManager' },
  { method: 'control.plugins.setBundleEnabled', scope: 'control.write', mutating: true, requires: 'pluginManager' },
  { method: 'control.plugins.remove', scope: 'control.write', mutating: true, requires: 'pluginManager' },
  { method: 'control.models.list', scope: 'control.read', mutating: false },
  { method: 'control.models.setDefault', scope: 'control.write', mutating: true, requires: 'agentDefaultModel' },
  { method: 'control.usage', scope: 'control.read', mutating: false },
  { method: 'control.providers.list', scope: 'control.read', mutating: false, requires: 'llm' },
  { method: 'control.skills.list', scope: 'control.read', mutating: false, requires: 'skills' },
  { method: 'control.settings.describe', scope: 'control.read', mutating: false, requires: 'settings' },
  { method: 'control.settings.update', scope: 'control.write', mutating: true, requires: 'settings' },
  { method: 'control.devices.list', scope: 'control.read', mutating: false },
  { method: 'control.audit.tail', scope: 'control.read', mutating: false },
  { method: 'notify.list', scope: 'notify', mutating: false },
  { method: 'notify.ack', scope: 'notify', mutating: true },
  { method: 'notify.ackAll', scope: 'notify', mutating: true },
  { method: 'notify.raise', scope: 'notify', mutating: true },
  { method: 'workspace.list', scope: 'files.read', mutating: false },
  // Transcript media (2026-10-30): the phone mirrors a desktop session's
  // attachments and presented files, and both live outside the workspace file
  // tree the methods below reach. Both are read-only and scoped to a session.
  { method: 'session.attachment', scope: 'files.read', mutating: false },
  { method: 'session.files.read', scope: 'files.read', mutating: false },
  { method: 'files.stat', scope: 'files.read', mutating: false },
  { method: 'files.list', scope: 'files.read', mutating: false },
  { method: 'files.read', scope: 'files.read', mutating: false },
  { method: 'files.search', scope: 'files.read', mutating: false },
  { method: 'files.watch', scope: 'files.read', mutating: false },
  { method: 'files.unwatch', scope: 'files.read', mutating: false },
  { method: 'files.write', scope: 'files.write', mutating: true },
  { method: 'files.edit', scope: 'files.write', mutating: true },
  { method: 'files.delete', scope: 'files.write', mutating: true },
  { method: 'files.rename', scope: 'files.write', mutating: true },
  { method: 'files.upload.begin', scope: 'files.write', mutating: true },
  { method: 'files.upload.chunk', scope: 'files.write', mutating: true },
  { method: 'files.upload.finish', scope: 'files.write', mutating: true },
  { method: 'files.upload.cancel', scope: 'files.write', mutating: true },
  { method: 'files.download.begin', scope: 'files.read', mutating: false },
  { method: 'files.download.chunk', scope: 'files.read', mutating: false },
  { method: 'files.download.finish', scope: 'files.read', mutating: false },
  { method: 'files.download.cancel', scope: 'files.read', mutating: false },
  { method: 'git.status', scope: 'git.read', mutating: false },
  { method: 'git.diff', scope: 'git.read', mutating: false },
  { method: 'git.log', scope: 'git.read', mutating: false },
  { method: 'git.revert', scope: 'git.write', mutating: true },
  { method: 'git.commit', scope: 'git.write', mutating: true },
  { method: 'run.commands.start', scope: 'run.command', mutating: true, requires: 'shell' },
  { method: 'run.commands.list', scope: 'run.command', mutating: false, requires: 'shell' },
  { method: 'run.commands.logs', scope: 'run.command', mutating: false, requires: 'shell' },
  { method: 'run.commands.ports', scope: 'run.command', mutating: false, requires: 'shell' },
  { method: 'run.commands.kill', scope: 'run.command', mutating: true, requires: 'shell' },
  { method: 'run.jobs.list', scope: 'run.command', mutating: false, requires: 'jobController' },
  { method: 'run.jobs.logs', scope: 'run.command', mutating: false, requires: 'jobController' },
  { method: 'run.jobs.kill', scope: 'run.command', mutating: true, requires: 'jobController' },
  { method: 'run.terminal.list', scope: 'run.terminal', mutating: false, requires: 'terminalController' },
  { method: 'run.terminal.shells', scope: 'run.terminal', mutating: false, requires: 'terminalController' },
  { method: 'run.terminal.create', scope: 'run.terminal', mutating: true, requires: 'terminalController' },
  { method: 'run.terminal.rename', scope: 'run.terminal', mutating: true, requires: 'terminalController' },
  { method: 'run.terminal.close', scope: 'run.terminal', mutating: true, requires: 'terminalController' },
  { method: 'run.terminal.attach', scope: 'run.terminal', mutating: false, requires: 'terminalController' },
  { method: 'run.terminal.detach', scope: 'run.terminal', mutating: false, requires: 'terminalController' },
  { method: 'run.terminal.input', scope: 'run.terminal', mutating: true, requires: 'terminalController' },
  { method: 'run.terminal.resize', scope: 'run.terminal', mutating: true, requires: 'terminalController' },
  { method: 'run.schedule.list', scope: 'run.command', mutating: false, requires: 'schedule' },
  { method: 'run.schedule.delete', scope: 'run.command', mutating: true, requires: 'schedule' },
  { method: 'run.schedule.update', scope: 'run.command', mutating: true, requires: 'schedule' }
]
const HB_BY_METHOD = new Map(HB_METHODS.map((entry) => [entry.method, entry]))
const HB_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000
const MAX_WATCHES_PER_CLIENT = 8
/**
 * A phone that switches networks leaves a half-open socket behind: the server
 * never gets a close event, so without a sweep it stays "online" forever. The
 * The sweep pings every client, so this is two missed server pings plus slack —
 * independent of how often the app sends its own heartbeat.
 * `config.clientIdleMs` exists so the sweep can be exercised quickly in tests.
 */
const DEFAULT_CLIENT_IDLE_MS = 45000
const CLIENT_SWEEP_MS = 15000
/** Upper bound on frames merged into one assistant-stream.batch. */
const STREAM_BATCH_MAX_FRAMES = 64
/** How often a degraded subscription re-checks the socket backlog. */
const STREAM_DRAIN_POLL_MS = 100
/** Write methods whose outcome goes to audit.jsonl (upload chunks stay quiet). */
const AUDITED_WRITE_METHODS = new Set([
  'files.write',
  'files.edit',
  'files.delete',
  'files.rename',
  'files.upload.finish',
  'files.upload.cancel',
  'git.revert',
  'git.commit',
  'session.selectModel',
  'run.commands.start',
  'run.commands.kill',
  'run.jobs.kill',
  'run.terminal.create',
  'run.terminal.close',
  'run.schedule.delete',
  'run.schedule.update',
  'control.plugins.install',
  'control.plugins.setEnabled',
  'control.plugins.setBundleEnabled',
  'control.plugins.remove',
  'control.models.setDefault',
  'control.settings.update',
  'notify.raise'
])

function featureFlags(host) {
  try {
    const value = typeof host?.features === 'function' ? host.features() : undefined
    return value !== null && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

function capabilitiesFor(host) {
  const flags = featureFlags(host)
  const extra = CAPABILITY_FEATURES
    .filter((entry) => flags[entry.flag] === true)
    .map((entry) => entry.capability)
  if (CONTROL_FLAGS.some((flag) => flags[flag] === true)) extra.push('control-v1')
  return [...new Set([...CAPABILITIES, ...extra])]
}

/** Only advertise methods whose host service is actually present. */
function methodsFor(host) {
  const flags = featureFlags(host)
  return HB_METHODS
    .filter((entry) => entry.requires === undefined || flags[entry.requires] === true)
    .map((entry) => ({ method: entry.method, scope: entry.scope, mutating: entry.mutating }))
}

function isLoopback(address) {
  const value = String(address ?? '')
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1'
}

function rejectUpgrade(socket, status, message) {
  const phrase = status === 503 ? 'Service Unavailable' : status === 401 ? 'Unauthorized' : 'Forbidden'
  socket.write(`HTTP/1.1 ${status} ${phrase}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`)
  socket.destroy()
}

function protocolsOf(request) {
  const header = request.headers['sec-websocket-protocol']
  if (typeof header !== 'string') return []
  return header.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
}

function bearerOf(request) {
  const header = request.headers.authorization
  if (typeof header !== 'string') return ''
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match === null ? '' : match[1].trim()
}

function remoteIp(request) {
  const socketAddress = request.socket?.remoteAddress ?? ''
  return socketAddress.startsWith('::ffff:') ? socketAddress.slice(7) : socketAddress
}

function isLoopbackAddress(ip) {
  const value = String(ip ?? '')
  return value === '::1' || value === 'localhost' || value.startsWith('127.')
}

/**
 * Which road the client came in on. A tunnel connection also arrives from
 * loopback (`cloudflared` dials 127.0.0.1), so the forwarded header has to win;
 * otherwise every phone outside the house would be reported as "本机".
 *
 * Both headers are forwarded by Cloudflare. Any other reverse proxy that sets
 * one gets the same treatment; a proxy that sets neither reads as `lan`, which
 * is the safest wrong answer (it never claims a public path that isn't there).
 */
export function routeOf(request) {
  const headers = request?.headers ?? {}
  const cf = String(headers['cf-connecting-ip'] ?? '').trim()
  if (cf.length > 0) return 'tunnel'
  const forwarded = String(headers['x-forwarded-for'] ?? '').split(',')[0].trim()
  if (forwarded.length > 0 && !isLoopbackAddress(forwarded)) return 'tunnel'
  return isLoopbackAddress(remoteIp(request)) ? 'local' : 'lan'
}

/** The phone's own address as the listener sees it (tunnel: the real client). */
export function peerOf(request) {
  const headers = request?.headers ?? {}
  const cf = String(headers['cf-connecting-ip'] ?? '').trim()
  if (cf.length > 0) return cf
  const forwarded = String(headers['x-forwarded-for'] ?? '').split(',')[0].trim()
  if (forwarded.length > 0 && !isLoopbackAddress(forwarded)) return forwarded
  return remoteIp(request)
}

/** The URL this client dialled, which is what the user can compare against. */
export function endpointOf(request, route) {
  const host = String(request?.headers?.host ?? '').trim()
  if (host.length === 0) return ''
  const proto = String(request?.headers?.['x-forwarded-proto'] ?? '').toLowerCase()
  const secure = route === 'tunnel' || proto === 'https'
  return `${secure ? 'wss' : 'ws'}://${host}/ws/mobile`
}

function errorText(error) {
  return String(error?.message ?? error ?? 'unknown error')
}

/**
 * The LAN WebSocket gateway. One connection multiplexes sessions, durable
 * events, transient assistant frames and HITL decisions.
 */
export function createGateway({ config, store, host, control, inbox }) {
  let hitl = undefined
  let adminHandler = () => false
  let server = undefined
  let wss = undefined
  let listeningPort = config.lanPort
  /** Set by the panel: the addresses a phone may dial, tunnel included. */
  let endpointsProvider = () => []
  let lastAnnouncedEndpoints = ''
  let idleSweep = undefined
  const clientIdleMs = Math.max(200, Number(config.clientIdleMs) || DEFAULT_CLIENT_IDLE_MS)
  const idleSweepMs = Math.max(100, Math.min(CLIENT_SWEEP_MS, Math.floor(clientIdleMs / 3)))
  let listeningHost = config.lanEnabled ? config.lanHost : '127.0.0.1'
  let temporaryTimer = undefined
  let temporaryDeadline = 0
  let temporaryConnected = false
  let closing = false
  const clients = new Set()
  const counters = { framesIn: 0, framesOut: 0, connections: 0, errors: 0, scopeDenied: 0, streamDropped: 0 }
  const hbResults = new Map()
  const uploads = new UploadManager({
    stateDir: config.stateDir,
    maxBytes: config.maxUploadBytes
  })
  const downloads = new DownloadManager({ maxBytes: config.maxDownloadBytes })
  const controlManager = control ?? new ControlManager({ host, store, config })
  // Process-local observer of the machine the bridge runs on. It samples only
  // while a phone asks for `control.metrics` and stops itself after ten idle
  // minutes, so a desktop nobody is watching pays nothing.
  const metrics = new MetricsSampler()
  const notifyInbox = inbox ?? new NotifyInbox({ stateDir: config.stateDir, maxItems: config.notifyMaxItems })
  const inboxReady = notifyInbox.load()
  notifyInbox.onRaise = (item) => {
    broadcast({ kind: 'notify.raised', notification: item, at: item.at }, 'notify')
    return [...clients].filter((client) => client.scopes.includes('notify')).length
  }
  const watches = new WatchManager({ debounceMs: config.watchDebounceMs })
  const runManager = new RunManager({
    getShell: () => host.shell,
    onEvent: (frame) => broadcast(frame, 'run.command'),
    defaultTimeoutMs: config.runTimeoutMs,
    maxTimeoutMs: config.maxRunTimeoutMs,
    denyPatterns: config.denyCommands,
    pidDir: path.join(config.stateDir, 'run-pids')
  })
  const approvals = new CommandApprovalQueue({
    ttlMs: config.commandApprovalTtlMs,
    logger: (level, message) => store.log(level, message),
    onChange: (event, entry) => {
      if (event === 'requested') {
        broadcast({
          kind: 'run.approval-requested',
          approvalId: entry.approvalId,
          command: entry.command,
          label: entry.label,
          workdir: entry.workdir,
          deviceName: entry.deviceName,
          requestedAt: entry.createdAt,
          expiresAt: entry.expiresAt
        }, 'run.command')
        return
      }
      broadcast({
        kind: 'run.approval-resolved',
        approvalId: entry.approvalId,
        approved: entry.approved === true,
        actor: entry.actor,
        ...(entry.reason === undefined ? {} : { reason: entry.reason }),
        at: entry.at
      }, 'run.command')
    }
  })
  const mdns = new MdnsAdvertiser({
    serviceName: store.gatewayName,
    port: config.lanPort,
    gatewayId: store.gatewayId,
    mode: store.mode,
    logger: (level, message) => store.log(level, message)
  })
  const discovery = createDiscoveryServer({
    getPanelUrl: () => `http://127.0.0.1:${listeningPort}/`,
    getGatewayId: () => store.gatewayId,
    version: BRIDGE_VERSION,
    logger: (level, message) => store.log(level, message)
  })

  function setHitl(value) {
    hitl = value
  }

  function setAdminHandler(value) {
    adminHandler = typeof value === 'function' ? value : () => false
  }

  function sendRaw(ws, data) {
    try {
      ws.send(data)
      counters.framesOut += 1
      return true
    } catch (error) {
      store.log('warn', `send failed: ${errorText(error)}`)
      return false
    }
  }

  function send(clientOrSocket, frame) {
    const client = clientOrSocket?.ws !== undefined ? clientOrSocket : undefined
    const ws = clientOrSocket?.ws ?? clientOrSocket
    if (!ws || ws.readyState !== 1) return false
    // A queued stream batch is older than whatever is being sent now; flush it
    // first so a turn-end can never overtake the chunks it ends.
    if (client !== undefined) flushStreamBatch(client)
    return sendRaw(ws, JSON.stringify(frame))
  }

  function broadcast(frame, scope) {
    for (const client of clients) {
      if (scope !== undefined && !client.scopes.includes(scope)) continue
      send(client, frame)
    }
  }

  function hasScope(scope) {
    for (const client of clients) {
      if (client.scopes.includes(scope)) return true
    }
    return false
  }

  function closeAll(code, reason) {
    for (const client of [...clients]) {
      try {
        client.ws.close(code, reason)
      } catch {
        // The socket may already be gone.
      }
    }
  }

  function abortSubscriptions(client) {
    clearStreamBatch(client)
    for (const subscription of client.subscriptions.values()) {
      if (subscription.drainTimer !== undefined) {
        clearInterval(subscription.drainTimer)
        subscription.drainTimer = undefined
      }
      try {
        subscription.controller.abort()
      } catch {
        // Ignore a stream that already settled.
      }
    }
    client.subscriptions.clear()
  }

  /**
   * Live assistant-stream frames are decoration: the committed words land in
   * the session event log, so a slow link may drop them without losing the
   * turn. Both batching (`coalesceMs`) and dropping (`lossy`) are opt-in per
   * subscription; clients that never ask keep the frame-per-push behavior.
   */
  function enqueueStreamFrame(client, subscription, innerFrame) {
    if (subscription.lossy === true && client.ws.readyState === 1
      && client.ws.bufferedAmount > config.streamBacklogBytes) {
      enterStreamBacklog(client, subscription)
      return
    }
    if (typeof subscription.coalesceMs !== 'number') {
      send(client, {
        kind: 'assistant-stream',
        sessionId: subscription.sessionId,
        subscriptionId: subscription.id,
        streamId: subscription.streamId,
        frame: innerFrame
      })
      return
    }
    let batch = client.streamBatch
    if (batch === null || batch.subscription !== subscription) {
      clearStreamBatch(client)
      batch = { subscription, frames: [], timer: undefined }
      client.streamBatch = batch
    }
    batch.frames.push(innerFrame)
    if (batch.frames.length >= STREAM_BATCH_MAX_FRAMES) {
      flushStreamBatch(client)
      return
    }
    if (batch.timer === undefined) {
      batch.timer = setTimeout(() => {
        batch.timer = undefined
        flushStreamBatch(client)
      }, subscription.coalesceMs)
      batch.timer.unref?.()
    }
  }

  /** Empty the pending batch onto the wire; a lone frame keeps its legacy shape. */
  function flushStreamBatch(client) {
    const batch = client.streamBatch
    if (batch === null || batch.frames.length === 0) return
    if (batch.timer !== undefined) {
      clearTimeout(batch.timer)
      batch.timer = undefined
    }
    client.streamBatch = null
    const { subscription, frames } = batch
    const ws = client.ws
    if (!ws || ws.readyState !== 1) return
    const head = {
      sessionId: subscription.sessionId,
      subscriptionId: subscription.id,
      streamId: subscription.streamId
    }
    if (frames.length === 1) {
      sendRaw(ws, JSON.stringify({ kind: 'assistant-stream', ...head, frame: frames[0] }))
    } else {
      sendRaw(ws, JSON.stringify({ kind: 'assistant-stream.batch', ...head, frames, at: Date.now() }))
    }
  }

  function clearStreamBatch(client) {
    const batch = client.streamBatch
    if (batch === null) return
    if (batch.timer !== undefined) clearTimeout(batch.timer)
    client.streamBatch = null
  }

  function enterStreamBacklog(client, subscription) {
    if (subscription.degraded === true) {
      subscription.dropped += 1
      return
    }
    subscription.degraded = true
    subscription.dropped = 1
    counters.streamDropped += 1
    clearStreamBatch(client)
    send(client, {
      kind: 'stream-backlog',
      sessionId: subscription.sessionId,
      subscriptionId: subscription.id,
      streamId: subscription.streamId,
      at: Date.now()
    })
    armStreamDrain(client, subscription)
  }

  function armStreamDrain(client, subscription) {
    if (subscription.drainTimer !== undefined) return
    const lowWater = Math.max(4096, Math.floor(config.streamBacklogBytes / 4))
    subscription.drainTimer = setInterval(() => {
      const ws = client.ws
      if (!ws || ws.readyState !== 1) {
        clearInterval(subscription.drainTimer)
        subscription.drainTimer = undefined
        return
      }
      if (ws.bufferedAmount > lowWater) return
      clearInterval(subscription.drainTimer)
      subscription.drainTimer = undefined
      subscription.degraded = false
      // The client re-subscribes (sending its `afterSeq`) for a fresh baseline:
      // a baseline pulled from a second follow could disagree with this
      // follow's stream revisions.
      send(client, {
        kind: 'stream-resync',
        sessionId: subscription.sessionId,
        subscriptionId: subscription.id,
        streamId: subscription.streamId,
        dropped: subscription.dropped,
        at: Date.now()
      })
      subscription.dropped = 0
    }, STREAM_DRAIN_POLL_MS)
    subscription.drainTimer.unref?.()
  }

  function closeClientWatches(client) {
    for (const watchId of client.watches.keys()) watches.close(watchId)
    client.watches.clear()
  }

  function helloFor(client) {
    return {
      kind: 'hello',
      protocol: PROTOCOL_VERSION,
      authenticated: true,
      dshVersion: DSH_VERSION,
      historyFormatVersion: SESSION_FORMAT_VERSION,
      gatewayId: store.gatewayId,
      gatewayName: store.gatewayName,
      capabilities: capabilitiesFor(host),
      bridgeProtocol: BRIDGE_PROTOCOL_VERSION,
      hbMethods: methodsFor(host),
      scopes: [...client.scopes],
      port: listeningPort,
      clients: clients.size,
      // v0.11.0: what this phone reached us through, and every address it may
      // use later. Old clients ignore both fields.
      route: client.route,
      endpoints: currentEndpoints()
    }
  }

  /**
   * The panel (tunnel + listener) owns the address list; the gateway only fans
   * it out. Keeping the source outside means a tunnel URL rotation reaches the
   * phone without the gateway learning about Cloudflare.
   */
  function currentEndpoints() {
    const list = endpointsProvider()
    return Array.isArray(list)
      ? list.filter((entry) => typeof entry === 'string' && entry.length > 0)
      : []
  }

  function setEndpointsProvider(provider) {
    endpointsProvider = typeof provider === 'function' ? provider : () => []
  }

  /**
   * Push the current list to every connected client. Repeating the same list is
   * a no-op: a tunnel restart that lands on the same URL must not spam phones.
   */
  function announceEndpoints(endpoints) {
    const list = Array.isArray(endpoints) ? endpoints : currentEndpoints()
    const signature = list.join(' ')
    if (signature.length === 0 || signature === lastAnnouncedEndpoints) return 0
    lastAnnouncedEndpoints = signature
    const frame = JSON.stringify({ kind: 'gateway-endpoints', endpoints: list, at: Date.now() })
    let sent = 0
    for (const client of [...clients]) {
      try {
        client.ws.send(frame)
        sent += 1
      } catch {}
    }
    if (sent > 0) {
      store.log('info', `endpoint list pushed to ${sent} client(s)`)
      store.audit({
        actor: 'bridge',
        action: 'endpoints.pushed',
        target: `${list.length} addresses`,
        result: 'ok',
        detail: { endpoints: list }
      }).catch(() => {})
    }
    return sent
  }

  function denyScope(client, frame, type, scope) {
    counters.scopeDenied += 1
    send(client, {
      kind: 'error',
      code: 'forbidden',
      message: `设备未授予「${scope}」权限，可在电脑面板的设备页调整`,
      requestType: type,
      requiredScope: scope,
      ...(typeof frame.sessionId === 'string' && frame.sessionId.length > 0 ? { sessionId: frame.sessionId } : {})
    })
    store.audit({
      actor: 'gateway',
      deviceId: client.device.id,
      deviceName: client.device.name,
      action: 'scope.denied',
      target: scope,
      result: 'denied',
      detail: { requestType: type }
    }).catch(() => {})
  }

  function hbSendError(client, id, code, message, retryable = false, data) {
    send(client, {
      kind: 'hb.error',
      id,
      error: { code, message, retryable, ...(data === undefined ? {} : { data }) },
      serverTime: Date.now()
    })
  }

  function pruneHbResults() {
    const cutoff = Date.now() - HB_IDEMPOTENCY_TTL_MS
    for (const [key, entry] of hbResults) {
      if (entry.at < cutoff) hbResults.delete(key)
    }
    while (hbResults.size > 500) {
      const oldest = hbResults.keys().next().value
      hbResults.delete(oldest)
    }
  }

  function auditWrite(client, method, params, result, error) {
    if (!AUDITED_WRITE_METHODS.has(method)) return
    const detail = {}
    let target = result?.path ?? params?.path ?? ''
    if (method === 'files.rename') target = `${params?.from ?? ''} → ${params?.to ?? ''}`
    if (method === 'git.revert') target = Array.isArray(params?.paths) ? params.paths.join(', ') : ''
    if (method === 'git.commit') target = result?.commit ?? ''
    if (method === 'files.upload.finish') target = result?.path ?? String(params?.uploadId ?? '')
    if (method === 'files.upload.cancel') target = String(params?.uploadId ?? '')
    if (method === 'run.commands.start') {
      target = String(params?.command ?? '').slice(0, 240)
      detail.runId = String(result?.runId ?? '')
      detail.workdir = String(result?.workdir ?? '')
    }
    if (method === 'run.commands.kill') target = String(params?.runId ?? '')
    if (method === 'session.selectModel') {
      target = `${String(params?.sessionId ?? '')}/${String(params?.provider ?? '')}/${String(params?.model ?? '')}`
      if (typeof result?.selected?.reasoningEffort === 'string') {
        detail.reasoningEffort = result.selected.reasoningEffort
      }
    }
    if (method === 'run.jobs.kill') target = `${String(params?.sessionId ?? '')}/${String(params?.jobId ?? '')}`
    if (method === 'run.terminal.create' || method === 'run.terminal.close') {
      target = `${String(params?.sessionId ?? '')}/${String(result?.id ?? params?.terminalId ?? params?.id ?? '')}`
    }
    if (method === 'run.schedule.delete' || method === 'run.schedule.update') {
      target = `${String(params?.sessionId ?? '')}/${String(params?.id ?? '')}`
    }
    if (method === 'control.plugins.install') target = String(params?.spec ?? '')
    if (method === 'control.plugins.setEnabled') {
      target = `${String(params?.id ?? '')} → ${params?.enabled === true ? 'on' : 'off'}`
    }
    if (method === 'control.plugins.setBundleEnabled') {
      target = `${String(params?.name ?? '')} → ${params?.enabled === true ? 'on' : 'off'}`
    }
    if (method === 'control.plugins.remove') target = String(params?.name ?? '')
    if (method === 'control.models.setDefault') {
      target = `${String(params?.provider ?? '')}/${String(params?.model ?? '')}`
    }
    if (method === 'control.settings.update') {
      target = `${String(params?.ns ?? '')}:${Object.keys(params?.patch ?? {}).join(',')}`
    }
    if (method === 'notify.raise') target = String(params?.title ?? '')
    if (typeof result?.bytes === 'number') detail.bytes = result.bytes
    if (typeof result?.size === 'number') detail.size = result.size
    if (typeof result?.sha256 === 'string') detail.sha256 = result.sha256
    if (method === 'git.commit') {
      detail.subject = result?.subject ?? ''
      detail.committed = result?.committed === true
    }
    if (method === 'git.revert') detail.reverted = result?.reverted ?? 0
    if (error !== undefined) detail.code = String(error?.code ?? 'internal')
    store.audit({
      actor: 'gateway',
      deviceId: client.device.id,
      deviceName: client.device.name,
      action: method,
      target: String(target ?? ''),
      result: error === undefined ? 'ok' : 'error',
      detail
    }).catch(() => {})
  }

  async function workspaceOf(params) {
    const workspaceId = String(params?.workspaceId ?? '').trim()
    if (workspaceId.length === 0) {
      throw Object.assign(new Error('workspaceId is required'), { code: 'bad-request' })
    }
    let items
    try {
      items = await host.listWorkspaces()
    } catch (error) {
      throw Object.assign(new Error(`workspace list unavailable: ${errorText(error)}`), { code: 'workspace/unavailable' })
    }
    const found = items.find((item) => item.workspaceId === workspaceId)
    if (found === undefined) {
      throw Object.assign(new Error(`workspace "${workspaceId}" not found`), { code: 'workspace/not-found' })
    }
    return found
  }

  /**
   * The directories one session's presented files may be read from.
   *
   * `deliverables/presented` records absolute paths, and the session that
   * declared them is the authorization: the roots are the desktop's registered
   * workspaces plus this session's own working directory. A path outside all of
   * them is refused by `readSessionFile` — the phone never names a file the
   * desktop's own session could not have produced.
   */
  async function sessionRoots(sessionId) {
    let workspacePaths = []
    try {
      workspacePaths = (await host.listWorkspaces()).map((item) => item.path)
    } catch {
      // A host without a workspace feed still serves its session cwd.
    }
    let cwd = ''
    try {
      const summary = (await host.listSessions()).find((item) => item.sessionId === sessionId)
      if (summary !== undefined) cwd = String(summary.cwd ?? '')
    } catch {
      // Same: the path simply will not resolve.
    }
    return sessionFileRoots(workspacePaths, cwd)
  }

  /** Resolve a command working directory: a workspace id, or an absolute path inside one. */
  async function workdirOf(params) {
    let items
    try {
      items = await host.listWorkspaces()
    } catch (error) {
      throw new RunError('run/workspace-unavailable', `workspace list unavailable: ${errorText(error)}`)
    }
    if (!Array.isArray(items) || items.length === 0) {
      throw new RunError('run/no-workspace', 'no dsh workspace is available')
    }
    const workspaceId = String(params?.workspaceId ?? '').trim()
    if (workspaceId.length > 0) {
      const found = items.find((item) => item.workspaceId === workspaceId)
      if (found === undefined) throw new RunError('workspace/not-found', `workspace "${workspaceId}" not found`)
      return found.path
    }
    const cwd = String(params?.cwd ?? '').trim()
    if (cwd.length === 0) throw new RunError('run/cwd-required', 'workspaceId or cwd is required')
    const real = await fsp.realpath(cwd).catch(() => {
      throw new RunError('run/cwd-invalid', `"${cwd}" is not a readable directory`)
    })
    const inside = items.some((item) => isInside(path.resolve(item.path), real))
    if (!inside) throw new RunError('run/outside-workspace', `"${cwd}" is outside every dsh workspace`)
    return real
  }

  /**
   * Resolve a file for `send_file_to_phone` and open a download transfer. The
   * agent may name a workspace plus a relative path, or an absolute path that
   * must still prove it lives inside one of the workspaces.
   */
  async function shareFile({ path: requested, workspaceId = '' } = {}) {
    const text = String(requested ?? '').trim()
    if (text.length === 0) throw new WorkspaceError('files/invalid-path', 'path is required')
    let workspace
    let relative
    if (String(workspaceId ?? '').trim().length > 0) {
      workspace = await workspaceOf({ workspaceId })
      relative = text
    } else {
      let items
      try {
        items = await host.listWorkspaces()
      } catch (error) {
        throw new WorkspaceError('workspace/unavailable', `workspace list unavailable: ${errorText(error)}`)
      }
      const absolute = await fsp.realpath(text).catch(() => {
        throw new WorkspaceError('files/not-found', `"${text}" does not exist`)
      })
      let rootReal
      const found = await (async () => {
        for (const item of items) {
          const candidate = await fsp.realpath(item.path).catch(() => path.resolve(item.path))
          if (isInside(candidate, absolute)) {
            rootReal = candidate
            return item
          }
        }
        return undefined
      })()
      if (found === undefined) {
        throw new WorkspaceError('files/outside-workspace', `"${text}" is outside every dsh workspace`)
      }
      workspace = found
      relative = path.relative(rootReal, absolute)
    }
    const begun = await downloads.begin({
      root: workspace.path,
      relative,
      workspaceId: workspace.workspaceId
    })
    return {
      name: begun.name,
      path: begun.path,
      workspaceId: begun.workspaceId,
      size: begun.size,
      sha256: begun.sha256,
      transferId: begun.transferId,
      expiresAt: begun.expiresAt
    }
  }

  /**
   * Advance a host stream with a bound. A timeout aborts the shared controller
   * so the iterator does not stay parked on a job that has no new output.
   */
  async function nextWithTimeout(iterator, timeoutMs, controller) {
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        try { controller?.abort() } catch {}
        resolve(undefined)
      }, timeoutMs)
      timer.unref?.()
    })
    const next = iterator.next()
    // A timeout aborts the stream; the parked read may reject afterwards and
    // must not surface as an unhandled rejection.
    next.catch(() => {})
    try {
      const value = await Promise.race([next, timeout])
      if (value === undefined || value?.done === true) return undefined
      return value.value
    } finally {
      clearTimeout(timer)
    }
  }

  function closeClientTerminals(client) {
    for (const session of client.terminals.values()) session.close()
    client.terminals.clear()
  }

  async function attachTerminal(client, sessionId, terminalId) {
    // One attachment per terminal per connection; the host may allow several
    // readers, but two of ours would compete for the same input stream.
    for (const [existingId, existing] of client.terminals) {
      if (existing.sessionId === sessionId && existing.terminalId === terminalId) {
        client.terminals.delete(existingId)
        existing.close()
      }
    }
    const queue = new UplinkQueue()
    const controller = new AbortController()
    let stream
    try {
      stream = await host.stream(
        'terminal',
        'attach',
        { agentId: sessionId, id: terminalId },
        controller.signal,
        queue
      )
    } catch (error) {
      throw new RunError('run/terminal-attach', String(error?.message ?? error))
    }
    const attachmentId = crypto.randomUUID()
    const session = new TerminalSession({
      sessionId,
      terminalId,
      stream,
      controller,
      queue,
      maxInputBytes: config.terminalMaxInputBytes,
      onFrame: (frame) => send(client, {
        kind: 'run.terminal.frame',
        attachmentId,
        sessionId,
        terminalId,
        frame
      }),
      onEnd: () => {
        client.terminals.delete(attachmentId)
        send(client, { kind: 'run.terminal.ended', attachmentId, sessionId, terminalId })
      }
    })
    client.terminals.set(attachmentId, session)
    session.start()
    return { attachmentId, sessionId, terminalId }
  }

  function attachmentOf(client, attachmentId) {
    const id = String(attachmentId ?? '')
    const session = client.terminals.get(id)
    if (session === undefined) throw new RunError('run/terminal-not-attached', 'terminal attachment not found on this connection')
    return session
  }

  async function hbMethodResult(client, method, params) {
    if (method === 'bridge.info') {
      return {
        gatewayId: store.gatewayId,
        gatewayName: store.gatewayName,
        bridgeVersion: BRIDGE_VERSION,
        protocol: PROTOCOL_VERSION,
        dshVersion: DSH_VERSION,
        historyFormatVersion: SESSION_FORMAT_VERSION,
        capabilities: capabilitiesFor(host),
        methods: methodsFor(host),
        scopes: [...client.scopes],
        device: { id: client.device.id, name: client.device.name, platform: client.device.platform },
        mode: store.mode
      }
    }
    if (method === 'bridge.audit') {
      return {
        items: store.queryAudit({
          limit: params?.limit,
          action: params?.action,
          result: params?.result,
          q: params?.q,
          since: params?.since
        })
      }
    }
    if (method === 'bridge.devices') {
      return { devices: store.publicDevices() }
    }
    if (method === 'bridge.devices.revoke') {
      const deviceId = String(params?.deviceId ?? '').trim()
      if (deviceId.length === 0) throw Object.assign(new Error('deviceId is required'), { code: 'bad-request' })
      if (store.findById(deviceId) === undefined) {
        return { revoked: false, reason: 'not-found', deviceId }
      }
      const revoked = await revokeDevice(deviceId)
      return { revoked, deviceId }
    }
    if (method === 'session.command') {
      const sessionId = String(params?.sessionId ?? '').trim()
      const line = String(params?.line ?? '').trim()
      if (sessionId.length === 0 || line.length === 0) {
        throw Object.assign(new Error('sessionId and line are required'), { code: 'bad-request' })
      }
      if (!line.startsWith('/')) {
        throw Object.assign(new Error('line must be a slash command'), { code: 'bad-request' })
      }
      const result = await host.runCommand(sessionId, line)
      const name = line.split(/\s+/)[0].slice(0, 40)
      store.audit({
        actor: 'gateway',
        deviceId: client.device.id,
        deviceName: client.device.name,
        action: 'command.run',
        target: name,
        result: result.matched ? 'ok' : 'unknown',
        detail: { sessionId, matched: result.matched }
      }).catch(() => {})
      return result
    }
    if (method === 'session.attachment') {
      const sessionId = String(params?.sessionId ?? '').trim()
      const attachmentId = String(params?.attachmentId ?? '').trim()
      if (sessionId.length === 0 || attachmentId.length === 0) {
        throw Object.assign(new Error('sessionId and attachmentId are required'), { code: 'bad-request' })
      }
      // The host authorizes this read against the session's own log (the
      // attachment must be referenced there); the bridge adds no reach of its
      // own, which is why the call carries the session id at all.
      const value = await host.readAttachment({ sessionId, attachmentId })
      return {
        attachment: value?.attachment ?? null,
        data: typeof value?.data === 'string' ? value.data : ''
      }
    }
    if (method === 'session.files.read') {
      const sessionId = String(params?.sessionId ?? '').trim()
      if (sessionId.length === 0) throw Object.assign(new Error('sessionId is required'), { code: 'bad-request' })
      const target = typeof params?.path === 'string' ? params.path : ''
      return readSessionFile({
        roots: await sessionRoots(sessionId),
        target,
        offset: params?.offset,
        maxBytes: params?.maxBytes
      })
    }
    if (method === 'models.catalog') {
      const catalog = await host.modelCatalog()
      const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
      const failures = Array.isArray(catalog?.failures) ? catalog.failures : []
      const sessionId = String(params?.sessionId ?? '').trim()
      let selection = null
      if (sessionId.length > 0) {
        try {
          selection = await host.modelSelection(sessionId)
        } catch {
          // A session that cannot be read simply reports no selection; the
          // catalog itself is still useful to the picker.
          selection = null
        }
      }
      return {
        default: catalog?.default ?? null,
        selection,
        providers: groups.map((group) => ({
          id: String(group?.id ?? ''),
          name: String(group?.name ?? group?.id ?? ''),
          models: (Array.isArray(group?.models) ? group.models : []).map((model) => ({
            id: String(model?.id ?? ''),
            name: String(model?.name ?? model?.id ?? ''),
            ...(typeof model?.description === 'string' ? { description: model.description } : {}),
            ...(model?.reasoning === undefined ? {} : {
              reasoning: {
                efforts: (Array.isArray(model.reasoning.efforts) ? model.reasoning.efforts : [])
                  .map((effort) => ({
                    id: String(effort?.id ?? ''),
                    name: String(effort?.name ?? effort?.id ?? ''),
                    ...(typeof effort?.description === 'string' ? { description: effort.description } : {})
                  }))
                  .filter((effort) => effort.id.length > 0),
                ...(typeof model.reasoning.defaultEffort === 'string'
                  ? { defaultEffort: model.reasoning.defaultEffort } : {})
              }
            })
          })).filter((model) => model.id.length > 0)
        })).filter((group) => group.id.length > 0 && group.models.length > 0),
        failures: failures.map((failure) => ({
          id: String(failure?.id ?? ''),
          name: String(failure?.name ?? failure?.id ?? ''),
          message: String(failure?.message ?? '')
        }))
      }
    }
    if (method === 'session.selectModel') {
      const sessionId = String(params?.sessionId ?? '').trim()
      const provider = String(params?.provider ?? '').trim()
      const model = String(params?.model ?? '').trim()
      const reasoningEffort = String(params?.reasoningEffort ?? '').trim()
      if (sessionId.length === 0 || provider.length === 0 || model.length === 0) {
        throw Object.assign(new Error('sessionId, provider and model are required'), { code: 'bad-request' })
      }
      const result = await host.selectModel({
        sessionId,
        provider,
        model,
        ...(reasoningEffort.length > 0 ? { reasoningEffort } : {})
      })
      return {
        selected: result?.selected ?? {
          provider,
          model,
          ...(reasoningEffort.length > 0 ? { reasoningEffort } : {})
        }
      }
    }
    if (method === 'control.host') return controlManager.hostStatus()
    if (method === 'control.metrics') return metrics.snapshot(params)
    if (method === 'control.logs.tail') return controlManager.logs(params)
    if (method === 'control.plugins.list') return controlManager.plugins(params)
    if (method === 'control.plugins.inspect') return controlManager.inspect(params)
    if (method === 'control.plugins.install') return controlManager.install(params)
    if (method === 'control.plugins.setEnabled') return controlManager.setPluginEnabled(params)
    if (method === 'control.plugins.setBundleEnabled') return controlManager.setBundleEnabled(params)
    if (method === 'control.plugins.remove') return controlManager.remove(params)
    if (method === 'control.models.list') return controlManager.models()
    if (method === 'control.models.setDefault') return controlManager.setDefaultModel(params)
    if (method === 'control.usage') return controlManager.usage(params)
    if (method === 'control.providers.list') return controlManager.providers()
    if (method === 'control.skills.list') return controlManager.skills()
    if (method === 'control.settings.describe') return controlManager.describeSettings()
    if (method === 'control.settings.update') return controlManager.updateSettings(params)
    if (method === 'control.devices.list') return controlManager.devices()
    if (method === 'control.audit.tail') return controlManager.audit(params)
    if (method === 'notify.list') {
      await inboxReady
      return notifyInbox.list({ unreadOnly: params?.unreadOnly === true, limit: params?.limit })
    }
    if (method === 'notify.ack') {
      await inboxReady
      return notifyInbox.ack(params?.id)
    }
    if (method === 'notify.ackAll') {
      await inboxReady
      return notifyInbox.ackAll()
    }
    if (method === 'notify.raise') {
      await inboxReady
      const title = String(params?.title ?? '').trim()
      if (title.length === 0) throw Object.assign(new Error('title is required'), { code: 'bad-request' })
      const { item, delivered } = await notifyInbox.raise({
        level: params?.level,
        title,
        body: typeof params?.body === 'string' ? params.body : '',
        sessionId: typeof params?.sessionId === 'string' ? params.sessionId : '',
        kind: 'message'
      })
      return { ...item, delivered }
    }
    if (method === 'workspace.list') {
      const items = await host.listWorkspaces()
      return {
        items: items.map((item) => ({
          workspaceId: item.workspaceId,
          title: item.title,
          path: item.path,
          // Authoritative membership, so a client groups sessions exactly like
          // the desktop's own workspace browser. `sessions` stays for clients
          // that only read the count.
          sessions: item.sessionIds.length,
          sessionIds: [...item.sessionIds]
        }))
      }
    }
    if (method === 'files.stat') {
      const workspace = await workspaceOf(params)
      return statPath(workspace.path, params?.path)
    }
    if (method === 'files.list') {
      const workspace = await workspaceOf(params)
      return listDirectory(workspace.path, params?.path ?? '')
    }
    if (method === 'files.read') {
      const workspace = await workspaceOf(params)
      const relative = String(params?.path ?? '')
      if (relative.length === 0) throw new WorkspaceError('files/invalid-path', 'path is required')
      return readFile(workspace.path, relative, {
        offset: params?.offset,
        length: params?.length,
        encoding: params?.encoding === 'base64' ? 'base64' : 'utf8'
      })
    }
    if (method === 'files.search') {
      const workspace = await workspaceOf(params)
      return searchFiles(workspace.path, params?.query, {
        path: params?.path ?? '',
        maxResults: params?.maxResults,
        caseSensitive: params?.caseSensitive === true
      })
    }
    if (method === 'files.write') {
      const workspace = await workspaceOf(params)
      return writeFileText(workspace.path, params?.path, params?.text ?? '', {
        expectedVersion: typeof params?.expectedVersion === 'string' ? params.expectedVersion : undefined,
        create: params?.create === true,
        force: params?.force === true
      })
    }
    if (method === 'files.edit') {
      const workspace = await workspaceOf(params)
      return editTextFile(workspace.path, params?.path, {
        oldString: params?.oldString,
        newString: params?.newString,
        replaceAll: params?.replaceAll === true,
        expectedVersion: typeof params?.expectedVersion === 'string' ? params.expectedVersion : undefined
      })
    }
    if (method === 'files.delete') {
      const workspace = await workspaceOf(params)
      return deleteEntry(workspace.path, params?.path, { recursive: params?.recursive === true })
    }
    if (method === 'files.rename') {
      const workspace = await workspaceOf(params)
      return renameEntry(workspace.path, params?.from, params?.to, { overwrite: params?.overwrite === true })
    }
    if (method === 'files.watch') {
      const workspace = await workspaceOf(params)
      if (client.watches.size >= MAX_WATCHES_PER_CLIENT) {
        throw new WorkspaceError('watch/limit', `at most ${MAX_WATCHES_PER_CLIENT} watches per connection`, { limit: MAX_WATCHES_PER_CLIENT })
      }
      const requested = Array.isArray(params?.paths) ? params.paths : []
      const holder = { watchId: '' }
      const created = await watches.create({
        root: workspace.path,
        workspaceId: workspace.workspaceId,
        paths: requested,
        onEvent: (event) => {
          if (holder.watchId !== event.watchId || client.watches.get(event.watchId) === undefined) return
          send(client, { kind: 'files.changed', ...event })
        }
      })
      holder.watchId = created.watchId
      client.watches.set(created.watchId, created)
      return created
    }
    if (method === 'files.unwatch') {
      const watchId = String(params?.watchId ?? '')
      if (watchId.length === 0) throw Object.assign(new Error('watchId is required'), { code: 'bad-request' })
      const removed = client.watches.delete(watchId)
      if (removed) watches.close(watchId)
      return { watchId, removed }
    }
    if (method === 'files.upload.begin') {
      const workspace = await workspaceOf(params)
      return uploads.begin({
        root: workspace.path,
        relative: params?.path,
        size: params?.size,
        sha256: params?.sha256,
        overwrite: params?.overwrite === true
      })
    }
    if (method === 'files.upload.chunk') {
      return uploads.chunk({ uploadId: params?.uploadId, offset: params?.offset, data: params?.data })
    }
    if (method === 'files.upload.finish') {
      return uploads.finish({ uploadId: params?.uploadId, sha256: params?.sha256 })
    }
    if (method === 'files.upload.cancel') {
      return uploads.cancel({ uploadId: params?.uploadId })
    }
    if (method === 'files.download.begin') {
      const workspace = await workspaceOf(params)
      return downloads.begin({
        root: workspace.path,
        relative: params?.path,
        workspaceId: workspace.workspaceId
      })
    }
    if (method === 'files.download.chunk') {
      return downloads.chunk({
        transferId: params?.transferId,
        offset: params?.offset,
        maxBytes: params?.maxBytes
      })
    }
    if (method === 'files.download.finish') {
      return downloads.finish({ transferId: params?.transferId })
    }
    if (method === 'files.download.cancel') {
      return downloads.cancel({ transferId: params?.transferId })
    }
    if (method === 'git.status') {
      const workspace = await workspaceOf(params)
      return gitStatus(workspace.path)
    }
    if (method === 'git.diff') {
      const workspace = await workspaceOf(params)
      return gitDiff(workspace.path, { path: params?.path ?? '', staged: params?.staged === true })
    }
    if (method === 'git.log') {
      const workspace = await workspaceOf(params)
      return gitLog(workspace.path, { limit: params?.limit })
    }
    if (method === 'git.revert') {
      const workspace = await workspaceOf(params)
      return gitRevert(workspace.path, params?.paths)
    }
    if (method === 'git.commit') {
      const workspace = await workspaceOf(params)
      return gitCommit(workspace.path, { message: params?.message, paths: params?.paths })
    }
    if (method === 'run.commands.start') {
      if (params?.confirm !== true) {
        throw new RunError('run/confirmation-required', 'pass confirm:true after the user confirms the command text', {
          command: String(params?.command ?? '').slice(0, 240)
        })
      }
      const workdir = await workdirOf(params)
      if (config.commandApproval === 'desktop') {
        const requested = approvals.request({
          command: String(params?.command ?? ''),
          workdir,
          label: String(params?.label ?? ''),
          deviceId: client.device.id,
          deviceName: client.device.name,
          clientId: client.id
        })
        store.audit({
          actor: 'gateway',
          deviceId: client.device.id,
          deviceName: client.device.name,
          action: 'run.approval.requested',
          target: String(params?.command ?? '').slice(0, 240),
          result: 'ok',
          detail: { approvalId: requested.id, workdir }
        }).catch(() => {})
        const decision = await requested.promise
        store.audit({
          actor: 'gateway',
          deviceId: client.device.id,
          deviceName: client.device.name,
          action: 'run.approval.resolved',
          target: requested.id,
          result: decision.approved ? 'ok' : 'denied',
          detail: { actor: decision.actor, ...(decision.reason === undefined ? {} : { reason: decision.reason }) }
        }).catch(() => {})
        if (!decision.approved) {
          const code = decision.reason === 'timeout' ? 'run/approval-timeout' : 'run/approval-rejected'
          const message = decision.reason === 'timeout'
            ? '桌面审批超时，命令未执行'
            : decision.reason === 'device-disconnected'
              ? '申请命令的设备已断开，命令未执行'
              : decision.reason === 'listener-rebound'
                ? '网关监听已重建，命令未执行'
                : decision.reason === 'server-stopping'
                  ? '网关已停止，命令未执行'
                  : decision.reason === 'approval-mode-changed'
                    ? '审批模式已切换，命令未执行'
                    : '桌面拒绝了这条命令'
          throw new RunError(code, message, {
            approvalId: requested.id,
            actor: decision.actor,
            ...(decision.reason === undefined ? {} : { reason: decision.reason })
          })
        }
      }
      return runManager.start({
        command: params?.command,
        workdir,
        label: params?.label,
        env: params?.env,
        timeoutMs: params?.timeoutMs
      })
    }
    if (method === 'run.commands.list') {
      return { items: runManager.list() }
    }
    if (method === 'run.commands.logs') {
      return runManager.logs(params?.runId, params?.from, params?.maxBytes)
    }
    if (method === 'run.commands.ports') {
      return runManager.ports(params?.runId, {
        waitMs: Number.isSafeInteger(params?.waitMs) ? Math.max(0, Math.min(5000, params.waitMs)) : undefined
      })
    }
    if (method === 'run.commands.kill') {
      return runManager.kill(params?.runId)
    }
    if (method === 'run.jobs.list') {
      const sessionId = String(params?.sessionId ?? '').trim()
      if (sessionId.length === 0) {
        throw new RunError('run/session-required', 'sessionId is required to list host jobs')
      }
      const controller = new AbortController()
      const stream = await host.stream('job', 'list', { request: { sessionId } }, controller.signal)
      const iterator = stream[Symbol.asyncIterator]()
      try {
        const frame = await nextWithTimeout(iterator, 5000, controller)
        if (frame === undefined) throw new RunError('run/jobs-timeout', 'host job list did not open')
        return { type: String(frame.type ?? 'rows'), jobs: Array.isArray(frame.jobs) ? frame.jobs : [] }
      } finally {
        controller.abort()
        try { await iterator.return?.() } catch {}
      }
    }
    if (method === 'run.jobs.logs') {
      const jobId = String(params?.jobId ?? '').trim()
      if (jobId.length === 0) throw new RunError('run/invalid-input', 'jobId is required')
      const sessionId = String(params?.sessionId ?? '').trim()
      const from = Number.isSafeInteger(params?.from) && params.from >= 0 ? params.from : undefined
      const controller = new AbortController()
      const request = {
        jobId,
        ...(sessionId.length > 0 ? { sessionId } : {}),
        ...(from === undefined ? {} : { from })
      }
      const stream = await host.stream('job', 'follow', { request }, controller.signal)
      const iterator = stream[Symbol.asyncIterator]()
      try {
        const opened = await nextWithTimeout(iterator, 5000, controller)
        if (opened === undefined) throw new RunError('run/jobs-timeout', 'host job stream did not open')
        let output
        let status
        for (let index = 0; index < 4; index += 1) {
          const frame = await nextWithTimeout(iterator, 1500, controller)
          if (frame === undefined) break
          if (frame.type === 'output') { output = frame; break }
          if (frame.type === 'status') { status = frame.job; break }
        }
        return {
          job: opened.job ?? undefined,
          from: Number.isSafeInteger(opened.from) ? opened.from : 0,
          chunks: Array.isArray(output?.chunks) ? output.chunks : [],
          next: Number.isSafeInteger(output?.next) ? output.next : (Number.isSafeInteger(opened.from) ? opened.from : 0),
          lossy: output?.lossy === true,
          waiting: output === undefined && status === undefined,
          ...(status === undefined ? {} : {
            status: status.status,
            exitCode: status.exitCode ?? null,
            detail: status.detail ?? ''
          })
        }
      } finally {
        controller.abort()
        try { await iterator.return?.() } catch {}
      }
    }
    if (method === 'run.jobs.kill') {
      const sessionId = String(params?.sessionId ?? '').trim()
      const jobId = String(params?.jobId ?? '').trim()
      if (sessionId.length === 0 || jobId.length === 0) {
        throw new RunError('run/invalid-input', 'sessionId and jobId are required')
      }
      return host.invoke('job', 'kill', { request: { sessionId, jobId } })
    }
    if (method === 'run.terminal.list') {
      const sessionId = String(params?.sessionId ?? '').trim()
      if (sessionId.length === 0) throw new RunError('run/session-required', 'sessionId is required')
      const items = await host.invoke('terminal', 'list', { sessionId })
      return { items: Array.isArray(items) ? items : [] }
    }
    if (method === 'run.terminal.shells') {
      const sessionId = String(params?.sessionId ?? '').trim()
      if (sessionId.length === 0) throw new RunError('run/session-required', 'sessionId is required')
      const items = await host.invoke('terminal', 'shells', { agentId: sessionId })
      return { items: Array.isArray(items) ? items : [] }
    }
    if (method === 'run.terminal.create') {
      const sessionId = String(params?.sessionId ?? '').trim()
      if (sessionId.length === 0) throw new RunError('run/session-required', 'sessionId is required')
      const cols = Math.max(20, Math.min(400, Number(params?.cols) || 80))
      const rows = Math.max(5, Math.min(200, Number(params?.rows) || 24))
      const terminalId = typeof params?.terminalId === 'string' && params.terminalId.length > 0
        ? params.terminalId
        : `hb-${crypto.randomUUID().slice(0, 8)}`
      const request = {
        id: terminalId,
        cols,
        rows,
        ...(typeof params?.shellPath === 'string' && params.shellPath.length > 0 ? { shellPath: params.shellPath } : {})
      }
      const info = await host.invoke('terminal', 'create', { agentId: sessionId, request })
      if (typeof params?.title === 'string' && params.title.trim().length > 0) {
        const title = params.title.trim().slice(0, 120)
        try {
          await host.invoke('terminal', 'rename', { agentId: sessionId, id: terminalId, title })
          return { ...info, title }
        } catch {
          // The terminal exists; report the title the host actually kept.
          return info
        }
      }
      return info
    }
    if (method === 'run.terminal.rename') {
      const sessionId = String(params?.sessionId ?? '').trim()
      const terminalId = String(params?.terminalId ?? '').trim()
      const title = String(params?.title ?? '').trim()
      if (sessionId.length === 0 || terminalId.length === 0) {
        throw new RunError('run/invalid-input', 'sessionId and terminalId are required')
      }
      if (title.length === 0) throw new RunError('run/invalid-input', 'title must not be empty')
      await host.invoke('terminal', 'rename', { agentId: sessionId, id: terminalId, title: title.slice(0, 120) })
      return { terminalId, title: title.slice(0, 120) }
    }
    if (method === 'run.terminal.close') {
      const sessionId = String(params?.sessionId ?? '').trim()
      const terminalId = String(params?.terminalId ?? '').trim()
      if (sessionId.length === 0 || terminalId.length === 0) {
        throw new RunError('run/invalid-input', 'sessionId and terminalId are required')
      }
      for (const [attachmentId, session] of client.terminals) {
        if (session.terminalId === terminalId && session.sessionId === sessionId) {
          client.terminals.delete(attachmentId)
          session.close()
        }
      }
      await host.invoke('terminal', 'close', { agentId: sessionId, id: terminalId })
      return { terminalId, closed: true }
    }
    if (method === 'run.terminal.attach') {
      const sessionId = String(params?.sessionId ?? '').trim()
      const terminalId = String(params?.terminalId ?? '').trim()
      if (sessionId.length === 0 || terminalId.length === 0) {
        throw new RunError('run/invalid-input', 'sessionId and terminalId are required')
      }
      return attachTerminal(client, sessionId, terminalId)
    }
    if (method === 'run.terminal.detach') {
      const attachmentId = String(params?.attachmentId ?? '')
      const session = attachmentOf(client, attachmentId)
      client.terminals.delete(attachmentId)
      session.close()
      return { attachmentId, detached: true }
    }
    if (method === 'run.terminal.input') {
      const session = attachmentOf(client, params?.attachmentId)
      const sequence = session.write(params?.data)
      return { accepted: true, sequence }
    }
    if (method === 'run.terminal.resize') {
      const session = attachmentOf(client, params?.attachmentId)
      const sequence = session.resize(params?.cols, params?.rows)
      return { accepted: true, sequence }
    }
    if (method === 'run.schedule.list') {
      const sessionId = String(params?.sessionId ?? '').trim()
      if (sessionId.length > 0) {
        const items = await host.invoke('schedule', 'list', { request: { sessionId } })
        return { items: Array.isArray(items) ? items : [] }
      }
      const items = await host.invoke('schedule', 'catalog', {})
      return { items: Array.isArray(items) ? items : [] }
    }
    if (method === 'run.schedule.delete') {
      const sessionId = String(params?.sessionId ?? '').trim()
      const id = String(params?.id ?? '').trim()
      if (sessionId.length === 0 || id.length === 0) {
        throw new RunError('run/invalid-input', 'sessionId and id are required')
      }
      return host.invoke('schedule', 'delete', { request: { sessionId, id } })
    }
    if (method === 'run.schedule.update') {
      const sessionId = String(params?.sessionId ?? '').trim()
      const id = String(params?.id ?? '').trim()
      if (sessionId.length === 0 || id.length === 0) {
        throw new RunError('run/invalid-input', 'sessionId and id are required')
      }
      if (params?.expected === undefined || typeof params.expected !== 'object' || params.expected === null) {
        throw new RunError('run/invalid-input', 'expected (the record observed from run.schedule.list) is required')
      }
      const request = {
        sessionId,
        id,
        expected: params.expected,
        ...(typeof params?.title === 'string' ? { title: params.title } : {}),
        ...(typeof params?.prompt === 'string' ? { prompt: params.prompt } : {}),
        ...(params?.change === undefined ? {} : { change: params.change })
      }
      return host.invoke('schedule', 'update', { request })
    }
    throw Object.assign(new Error(`unsupported hb method: ${method}`), { code: 'unsupported' })
  }

  /**
   * `hb1` envelope: one request id, per-device idempotency for mutations, a
   * `serverTime` on every result. Unknown methods fail soft so a newer client
   * can probe an older bridge without losing the connection.
   */
  async function handleHb(client, frame) {
    const id = typeof frame.id === 'string' ? frame.id.trim() : ''
    if (id.length === 0) {
      hbSendError(client, '', 'bad-request', 'hb frames require a non-empty id')
      return
    }
    const method = typeof frame.method === 'string' ? frame.method.trim() : ''
    const spec = HB_BY_METHOD.get(method)
    if (spec === undefined) {
      hbSendError(client, id, 'unsupported', `unsupported hb method: ${method || '(empty)'}`)
      return
    }
    if (spec.scope.length > 0 && !client.scopes.includes(spec.scope)) {
      counters.scopeDenied += 1
      store.audit({
        actor: 'gateway',
        deviceId: client.device.id,
        deviceName: client.device.name,
        action: 'scope.denied',
        target: spec.scope,
        result: 'denied',
        detail: { method }
      }).catch(() => {})
      hbSendError(client, id, 'forbidden', `设备未授予「${spec.scope}」权限`)
      return
    }
    if (spec.requires !== undefined && featureFlags(host)[spec.requires] !== true) {
      hbSendError(client, id, 'unsupported', `${method} is unavailable on this host (no ${spec.requires} service)`)
      return
    }
    const key = typeof frame.idempotencyKey === 'string' ? frame.idempotencyKey.trim() : ''
    if (spec.mutating && key.length === 0) {
      hbSendError(client, id, 'bad-request', 'mutating hb methods require idempotencyKey')
      return
    }
    pruneHbResults()
    const cacheKey = key.length === 0 ? '' : `${client.device.id}|${method}|${key}`
    if (cacheKey.length > 0) {
      const cached = hbResults.get(cacheKey)
      if (cached !== undefined) {
        send(client, { kind: 'hb.result', id, result: cached.result, serverTime: Date.now(), replayed: true })
        return
      }
    }
    try {
      const result = await hbMethodResult(client, method, frame.params)
      auditWrite(client, method, frame.params, result, undefined)
      if (cacheKey.length > 0) hbResults.set(cacheKey, { at: Date.now(), result })
      send(client, { kind: 'hb.result', id, result, serverTime: Date.now() })
    } catch (error) {
      auditWrite(client, method, frame.params, undefined, error)
      hbSendError(client, id, String(error?.code ?? 'internal'), errorText(error), error?.retryable === true, error?.data)
    }
  }

  function onConnection(ws, request, auth) {
    if (closing) {
      try { ws.close(1012, 'gateway restarting') } catch {}
      return
    }
    if (clients.size >= config.maxClients) {
      try { ws.close(1013, 'too many clients') } catch {}
      return
    }
    const route = routeOf(request)
    const client = {
      id: crypto.randomUUID(),
      ws,
      device: auth.device,
      scopes: Array.isArray(auth.device?.scopes) ? [...auth.device.scopes] : [],
      subscriptions: new Map(),
      watches: new Map(),
      terminals: new Map(),
      /** Pending coalesced stream frames; null when the client has none. */
      streamBatch: null,
      connectedAt: Date.now(),
      /** Stamped on every inbound frame; the idle sweep reads it. */
      lastSeenAt: Date.now(),
      ip: remoteIp(request),
      /** `lan` | `tunnel` | `local` — what the panel and the phone both show. */
      route,
      peer: peerOf(request),
      endpoint: endpointOf(request, route)
    }
    // A phone that moved networks reconnects before the old socket is known to
    // be dead. The new connection is the authority: drop the stale twin so the
    // panel and presence flip immediately instead of waiting for the sweep.
    for (const existing of [...clients]) {
      if (existing.device?.id !== client.device?.id) continue
      store.log('warn', `replacing stale connection for ${client.device?.name ?? 'device'} (was ${existing.route})`)
      try { existing.ws.terminate() } catch {}
    }
    clients.add(client)
    counters.connections += 1
    temporaryConnected = true
    if (temporaryTimer !== undefined) {
      clearTimeout(temporaryTimer)
      temporaryTimer = undefined
      temporaryDeadline = 0
    }
    store.touchDevice(client.device.id, client.ip, {
      route: client.route,
      endpoint: client.endpoint
    }).catch(() => {})
    if (auth.justPaired) {
      send(client, {
        kind: 'paired',
        token: auth.token,
        device: { id: client.device.id, name: client.device.name },
        gatewayId: store.gatewayId,
        gatewayName: store.gatewayName,
        scopes: client.scopes
      })
      store.audit({
        actor: 'gateway',
        deviceId: client.device.id,
        deviceName: client.device.name,
        action: 'device.paired',
        target: client.scopes.join(','),
        result: 'ok',
        detail: { ip: client.ip }
      }).catch(() => {})
    }
    send(client, helloFor(client))
    hitl?.replay?.(client)
    broadcast({
      kind: 'device.presence',
      deviceId: client.device.id,
      deviceName: client.device.name,
      online: true,
      at: Date.now()
    }, 'control.read')
    if (client.scopes.includes('notify')) {
      inboxReady.then(() => {
        const { unread } = notifyInbox.list({ limit: 1 })
        if (unread > 0) send(client, { kind: 'notify.unread', unread })
      }).catch(() => {})
    }

    ws.on('pong', () => {
      client.lastSeenAt = Date.now()
    })
    ws.on('message', (data) => {
      counters.framesIn += 1
      client.lastSeenAt = Date.now()
      let frame
      try {
        frame = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'))
      } catch {
        send(client, { kind: 'error', code: 'bad-json', message: 'frame is not valid JSON' })
        return
      }
      if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
        send(client, { kind: 'error', code: 'bad-frame', message: 'frame must be an object' })
        return
      }
      handleFrame(client, frame).catch((error) => {
        counters.errors += 1
        store.log('warn', `request failed: ${errorText(error)}`, { type: frame.type })
        send(client, {
          kind: 'error',
          code: String(error?.code ?? 'internal'),
          message: errorText(error),
          requestType: typeof frame.type === 'string' ? frame.type : '',
          ...(typeof frame.sessionId === 'string' && frame.sessionId.length > 0 ? { sessionId: frame.sessionId } : {})
        })
      })
    })
    ws.on('close', () => {
      clients.delete(client)
      abortSubscriptions(client)
      closeClientWatches(client)
      closeClientTerminals(client)
      approvals.closeForClient(client.id, 'device-disconnected')
      broadcast({
        kind: 'device.presence',
        deviceId: client.device.id,
        deviceName: client.device.name,
        online: false,
        at: Date.now()
      }, 'control.read')
      if (!hasScope('decide')) hitl?.delegateAll?.()
      // A temporary gateway is open only until its window runs out. The first
      // client connecting used to clear that window for good, so a device that
      // connected once and left kept the mode — and its pairing token and
      // listener — permanently open. When the last client goes, the window
      // arms again (AUDIT 2026-11-04 P2-23).
      if (clients.size === 0 && store.mode === 'temporary') {
        temporaryConnected = false
        armTemporary()
      }
    })
    ws.on('error', (error) => {
      counters.errors += 1
      store.log('warn', `socket error: ${errorText(error)}`)
    })
  }

  async function handleFrame(client, frame) {
    const type = typeof frame.type === 'string' ? frame.type : ''
    const requiredScope = FRAME_SCOPES[type]
    if (requiredScope !== undefined && !client.scopes.includes(requiredScope)) {
      denyScope(client, frame, type, requiredScope)
      return
    }
    switch (type) {
      case 'ping':
        send(client, { kind: 'pong', at: Date.now() })
        return
      case 'hb':
        await handleHb(client, frame)
        return
      case 'sessions': {
        const items = await host.listSessions()
        send(client, { kind: 'sessions', items })
        return
      }
      case 'session-create': {
        const created = await host.createSession({
          ...(typeof frame.workspaceId === 'string' ? { workspaceId: frame.workspaceId } : {}),
          ...(typeof frame.cwd === 'string' ? { cwd: frame.cwd } : {})
        })
        send(client, {
          kind: 'session-created',
          sessionId: created.sessionId,
          requestId: typeof frame.requestId === 'string' ? frame.requestId : crypto.randomUUID(),
          agentPreset: created.agentPreset
        })
        return
      }
      case 'subscribe':
        await subscribe(client, String(frame.sessionId ?? ''), frame.assistantStream === true, {
          coalesceMs: frame.coalesce === true ? true : frame.coalesceMs,
          lossy: frame.lossy === true,
          afterSeq: frame.afterSeq
        })
        return
      case 'unsubscribe':
        unsubscribe(client, String(frame.sessionId ?? ''))
        return
      case 'message': {
        const result = await host.prompt({
          sessionId: typeof frame.sessionId === 'string' ? frame.sessionId : '',
          text: typeof frame.text === 'string' ? frame.text : '',
          images: Array.isArray(frame.images) ? frame.images : [],
          mode: typeof frame.mode === 'string' ? frame.mode : 'queue',
          clientTimeZone: typeof frame.clientTimeZone === 'string' ? frame.clientTimeZone : '',
          workspaceId: typeof frame.workspaceId === 'string' ? frame.workspaceId : '',
          cwd: typeof frame.cwd === 'string' ? frame.cwd : ''
        })
        if (result.created !== undefined) {
          send(client, {
            kind: 'session-created',
            sessionId: result.created.sessionId,
            requestId: crypto.randomUUID(),
            agentPreset: result.created.agentPreset
          })
        }
        send(client, { kind: 'sent', sessionId: result.sessionId, mode: result.mode })
        return
      }
      case 'history': {
        const page = await host.history(
          String(frame.sessionId ?? ''),
          Number.isSafeInteger(frame.beforeSeq) ? frame.beforeSeq : undefined,
          Number.isSafeInteger(frame.maxMessages) ? frame.maxMessages : undefined
        )
        send(client, { kind: 'history', ...page })
        return
      }
      case 'session-cancel': {
        const sessionId = String(frame.sessionId ?? '')
        const value = await host.cancel(sessionId)
        send(client, {
          kind: 'session-cancelled',
          sessionId,
          accepted: value?.accepted !== false
        })
        return
      }
      case 'approval-response': {
        const result = hitl?.approve?.(String(frame.rpcId ?? ''), String(frame.outcome ?? ''))
          ?? { accepted: false, reason: 'not-pending' }
        send(client, {
          kind: 'approval-response',
          rpcId: String(frame.rpcId ?? ''),
          sessionId: String(frame.sessionId ?? ''),
          approvalId: String(frame.approvalId ?? ''),
          outcome: String(frame.outcome ?? ''),
          ...result
        })
        return
      }
      case 'question-answer': {
        const result = hitl?.answer?.(String(frame.rpcId ?? ''), Array.isArray(frame.answers) ? frame.answers : [])
          ?? { accepted: false, reason: 'not-pending' }
        send(client, {
          kind: 'question-response',
          rpcId: String(frame.rpcId ?? ''),
          sessionId: String(frame.sessionId ?? ''),
          action: 'answer',
          ...result
        })
        return
      }
      case 'question-cancel': {
        const result = hitl?.cancelQuestion?.(String(frame.rpcId ?? ''))
          ?? { accepted: false, reason: 'not-pending' }
        send(client, {
          kind: 'question-response',
          rpcId: String(frame.rpcId ?? ''),
          sessionId: String(frame.sessionId ?? ''),
          action: 'cancel',
          ...result
        })
        return
      }
      default:
        send(client, {
          kind: 'error',
          code: 'unsupported',
          message: `unsupported request type: ${type || '(empty)'}`,
          requestType: type
        })
    }
  }

  function normalizeCoalesceMs(value) {
    if (value === undefined || value === null || value === false) return undefined
    if (value === true) return Math.max(10, Math.min(1000, config.streamCoalesceMs))
    const ms = Number(value)
    if (!Number.isFinite(ms) || ms <= 0) {
      throw Object.assign(new Error('coalesceMs must be a positive number of milliseconds'), { code: 'bad-request' })
    }
    return Math.max(10, Math.min(1000, Math.round(ms)))
  }

  function normalizeAfterSeq(value) {
    if (value === undefined || value === null) return undefined
    if (!Number.isSafeInteger(value) || value < 0) {
      throw Object.assign(new Error('afterSeq must be a non-negative integer'), { code: 'bad-request' })
    }
    return value
  }

  /**
   * `afterSeq` lets a reconnecting phone skip history it already holds. The
   * gap is servable only while the client's cut sits inside the snapshot
   * window; anything older (or a cursor that disagrees) falls back to the
   * full snapshot, which every client already understands.
   */
  function sliceDelta(snapshot, afterSeq) {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) return { mode: 'full', events: snapshot.events }
    if (snapshot.cursor < afterSeq) return { mode: 'full', events: snapshot.events }
    if (snapshot.events.length === 0) return { mode: 'delta', fromSeq: afterSeq, events: [] }
    const oldest = Number(snapshot.events[0]?.seq)
    if (!Number.isSafeInteger(oldest) || oldest > afterSeq) return { mode: 'full', events: snapshot.events }
    return { mode: 'delta', fromSeq: afterSeq, events: snapshot.events.filter((event) => Number(event?.seq) > afterSeq) }
  }

  async function subscribe(client, sessionId, assistantStream, options = {}) {
    if (sessionId.length === 0) throw Object.assign(new Error('sessionId is required'), { code: 'bad-request' })
    const coalesceMs = normalizeCoalesceMs(options.coalesceMs)
    const afterSeq = normalizeAfterSeq(options.afterSeq)
    unsubscribe(client, sessionId)
    const subscriptionId = crypto.randomUUID()
    const streamId = subscriptionId
    const controller = new AbortController()
    client.subscriptions.set(sessionId, {
      id: subscriptionId,
      controller,
      streamId,
      sessionId,
      coalesceMs,
      lossy: options.lossy === true,
      afterSeq,
      degraded: false,
      dropped: 0,
      drainTimer: undefined
    })
    send(client, {
      kind: 'subscribed',
      sessionId,
      subscriptionId,
      assistantStream: assistantStream === true
    })
    consume(client, sessionId, subscriptionId, streamId, controller).catch((error) => {
      if (controller.signal.aborted) return
      store.log('warn', `follow failed: ${errorText(error)}`, { sessionId })
      send(client, {
        kind: 'session-stream-reset',
        sessionId,
        subscriptionId,
        streamId,
        code: String(error?.code ?? 'session/follow'),
        message: errorText(error),
        retrying: false
      })
    })
  }

  async function consume(client, sessionId, subscriptionId, streamId, controller) {
    try {
      const stream = await host.follow(sessionId, controller.signal)
      for await (const frame of stream) {
      if (controller.signal.aborted) break
      if (frame?.type === 'snapshot') {
        const snapshot = host.snapshotFromFrame(frame)
        const record = client.subscriptions.get(sessionId)
        const afterSeq = record !== undefined && record.id === subscriptionId ? record.afterSeq : undefined
        const delta = sliceDelta(snapshot, afterSeq)
        send(client, {
          kind: 'session-snapshot',
          sessionId,
          subscriptionId,
          streamId,
          historyFormatVersion: SESSION_FORMAT_VERSION,
          cursor: snapshot.cursor,
          mode: delta.mode,
          ...(delta.fromSeq === undefined ? {} : { fromSeq: delta.fromSeq }),
          events: delta.events,
          hasMore: snapshot.hasMore,
          nextBeforeSeq: snapshot.nextBeforeSeq,
          bytes: delta.events.reduce((total, event) => total + String(event?.data === undefined ? '' : JSON.stringify(event.data)).length, 0),
          view: 'conversation',
          ...(snapshot.assistantStream === undefined ? {} : { assistantStream: snapshot.assistantStream })
        })
      } else if (frame?.type === 'event') {
        const event = frame.event
        if (event === undefined || event === null) continue
        send(client, {
          kind: 'event',
          sessionId,
          subscriptionId,
          streamId,
          seq: event.seq,
          time: event.time,
          event
        })
      } else if (frame?.type === 'assistant-stream') {
        const record = client.subscriptions.get(sessionId)
        if (record === undefined || record.id !== subscriptionId) continue
        enqueueStreamFrame(client, record, frame.frame)
      }
    }
    if (!controller.signal.aborted) {
      send(client, {
        kind: 'session-stream-reset',
        sessionId,
        subscriptionId,
        streamId,
        code: 'session/follow-ended',
        message: 'session follow ended',
        retrying: false
      })
    }
    } finally {
      // The record used to be removed only on the normal path: a `follow` that
      // threw, or a stream iterator that died mid-loop, left a zombie
      // subscription behind (with its drain timer) that nothing ever cleaned
      // and `status()` did not even list (AUDIT 2026-11-04 P3-16). Only this
      // subscription's own record is removed — a newer subscribe() may already
      // own the session.
      if (client.subscriptions.get(sessionId)?.id === subscriptionId) {
        const record = client.subscriptions.get(sessionId)
        if (record.drainTimer !== undefined) {
          clearInterval(record.drainTimer)
          record.drainTimer = undefined
        }
        if (client.streamBatch !== null && client.streamBatch.subscription === record) {
          clearStreamBatch(client)
        }
        client.subscriptions.delete(sessionId)
      }
    }
  }

  function unsubscribe(client, sessionId) {
    const subscription = client.subscriptions.get(sessionId)
    if (subscription === undefined) return
    try { subscription.controller.abort() } catch {}
    if (subscription.drainTimer !== undefined) {
      clearInterval(subscription.drainTimer)
      subscription.drainTimer = undefined
    }
    if (client.streamBatch !== null && client.streamBatch.subscription === subscription) {
      clearStreamBatch(client)
    }
    client.subscriptions.delete(sessionId)
  }

  function armTemporary() {
    if (temporaryTimer !== undefined) clearTimeout(temporaryTimer)
    if (store.mode !== 'temporary') return
    temporaryConnected = false
    temporaryDeadline = Date.now() + config.temporaryWaitMs
    temporaryTimer = setTimeout(() => {
      temporaryTimer = undefined
      temporaryDeadline = 0
      if (store.mode !== 'temporary' || temporaryConnected) return
      setMode('disabled').catch(() => {})
      closeAll(4004, 'temporary gateway expired')
      store.log('info', 'temporary gateway expired without a client')
    }, config.temporaryWaitMs)
    temporaryTimer.unref?.()
  }

  async function setMode(mode) {
    await store.setMode(mode)
    if (mode === 'disabled') {
      if (temporaryTimer !== undefined) clearTimeout(temporaryTimer)
      temporaryTimer = undefined
      temporaryDeadline = 0
      closeAll(4004, 'gateway disabled')
    } else if (mode === 'temporary') {
      armTemporary()
    } else {
      if (temporaryTimer !== undefined) clearTimeout(temporaryTimer)
      temporaryTimer = undefined
      temporaryDeadline = 0
    }
    await syncMdns()
    return mode
  }

  async function revokeDevice(deviceId) {
    for (const client of [...clients]) {
      if (client.device.id === deviceId) {
        try { client.ws.close(4003, 'device revoked') } catch {}
        clients.delete(client)
      }
    }
    return store.revokeDevice(deviceId)
  }

  async function revokeAllDevices() {
    for (const client of [...clients]) {
      try { client.ws.close(4003, 'devices revoked') } catch {}
      clients.delete(client)
    }
    return store.revokeAllDevices()
  }

  async function resetIdentity() {
    for (const client of [...clients]) {
      try { client.ws.close(4003, 'gateway identity reset') } catch {}
      clients.delete(client)
    }
    const gatewayId = await store.resetIdentity()
    mdns.gatewayId = gatewayId
    mdns.announce?.()
    return gatewayId
  }

  /**
   * Apply a panel edit to a paired device. Live connections see the new scope
   * set immediately; removal takes effect on their next request, so a revoked
   * capability never waits for a reconnect.
   */
  async function updateDevice(deviceId, patch) {
    const device = await store.updateDevice(deviceId, patch)
    for (const client of clients) {
      if (client.device.id !== device.id) continue
      client.scopes = [...device.scopes]
      client.device.name = device.name
      send(client, { kind: 'scopes-updated', scopes: [...client.scopes] })
    }
    return device
  }

  async function handleUpgrade(request, socket, head) {
    // Failures are the interesting case: a phone that dials a stale tunnel URL
    // shows up here, an unreachable one does not show up at all.
    const reject = (status, message) => {
      store.log('warn', `upgrade rejected ${status}: ${message} · via ${routeOf(request)} from ${peerOf(request)}`)
      rejectUpgrade(socket, status, message)
    }
    if (store.mode === 'disabled') {
      reject(503, 'harness bridge is disabled')
      return
    }
    const protocols = protocolsOf(request)
    const pairProtocol = protocols.find((item) => item.startsWith('dsh-pair.'))
    const authProtocol = protocols.find((item) => item.startsWith('dsh-auth.'))
    const bearer = bearerOf(request)
    const pairCode = pairProtocol?.slice('dsh-pair.'.length) ?? ''
    const token = bearer || authProtocol?.slice('dsh-auth.'.length) || ''
    if (pairCode.length === 0 && token.length === 0) {
      reject(401, 'pairing code or device token is required')
      return
    }
    let auth
    try {
      if (pairCode.length > 0) {
        const pairing = store.consumePairing(pairCode)
        if (pairing === undefined) {
          reject(401, 'pairing code is invalid or expired')
          return
        }
        const deviceId = String(request.headers['x-dsh-device-id'] ?? '').trim() || crypto.randomUUID()
        const platform = String(request.headers['x-dsh-device-platform'] ?? '').trim() || 'unknown'
        const created = await store.createDevice({
          deviceId,
          name: pairing.deviceName,
          platform,
          scopes: pairing.scopes
        })
        auth = { ...created, justPaired: true }
      } else {
        const device = store.findByToken(token)
        if (device === undefined) {
          reject(401, 'device token is invalid or revoked')
          return
        }
        auth = { device, token: undefined, justPaired: false }
      }
    } catch (error) {
      reject(500, `pairing failed: ${errorText(error)}`)
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request, auth)
    })
  }

  function currentHostAddress() {
    return config.lanEnabled ? config.lanHost : '127.0.0.1'
  }

  /**
   * Build one listener without touching the live one. A rebind can therefore
   * prove the new port is free before the old panel connection is dropped.
   */
  function createListener(hostAddress, port) {
    return new Promise((resolve, reject) => {
      const httpServer = http.createServer((request, response) => {
        Promise.resolve(adminHandler(request, response)).then((handled) => {
          if (handled || response.headersSent) return
          response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
          response.end('not found')
        }).catch((error) => {
          if (response.headersSent) return
          response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
          response.end(String(error?.message ?? error))
        })
      })
      const wsServer = new WebSocketServer({
        noServer: true,
        // Frames under 1 KB cost more CPU to compress than the bytes they
        // save. Clients that do not offer the extension (iOS URLSession) are
        // unaffected: the server only compresses what the handshake agreed on.
        ...(config.perMessageDeflate === false ? {} : {
          perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { chunkSize: 16 * 1024 } }
        }),
        handleProtocols(protocols) {
          if (protocols.has('dsh-mobile-v1')) return 'dsh-mobile-v1'
          return [...protocols][0] ?? false
        }
      })
      wsServer.on('connection', (ws, request, auth) => onConnection(ws, request, auth))
      httpServer.on('upgrade', (request, socket, head) => {
        handleUpgrade(request, socket, head).catch((error) => {
          rejectUpgrade(socket, 500, `upgrade failed: ${errorText(error)}`)
        })
      })
      const onStartError = (error) => {
        httpServer.off('error', onStartError)
        try { wsServer.close() } catch {}
        try { httpServer.close() } catch {}
        reject(error)
      }
      httpServer.once('error', onStartError)
      httpServer.listen(port, hostAddress, () => {
        httpServer.off('error', onStartError)
        httpServer.on('error', (error) => {
          store.log('error', `listener error: ${errorText(error)}`)
        })
        const address = httpServer.address()
        resolve({
          server: httpServer,
          wss: wsServer,
          port: typeof address === 'object' && address !== null ? address.port : port
        })
      })
    })
  }

  async function syncMdns() {
    if (config.mdnsEnabled === true && server !== undefined && store.mode !== 'disabled') {
      mdns.update({ port: listeningPort, serviceName: store.gatewayName, mode: store.mode })
      try {
        await mdns.start()
      } catch (error) {
        store.log('warn', `mDNS start failed: ${errorText(error)}`)
      }
    } else {
      mdns.stop()
    }
  }

  function loopbackReachable(hostAddress) {
    return hostAddress === '0.0.0.0' || hostAddress === '127.0.0.1'
      || hostAddress === '::' || hostAddress === '::1'
  }

  /**
   * The dsh sidebar always tries 127.0.0.1:3085. When the gateway moves, a
   * tiny loopback responder on that port reports the live panel URL.
   */
  function syncDiscovery() {
    if (config.panelDiscoveryEnabled === false) {
      discovery.stop().catch(() => {})
      return
    }
    if (listeningPort !== DISCOVERY_PORT || !loopbackReachable(listeningHost)) discovery.start()
    else discovery.stop().catch(() => {})
  }

  /**
   * Terminate clients that stopped sending anything. `ws.terminate()` fires the
   * normal close handler, so presence, watches and approvals are cleaned up by
   * the same path a real disconnect takes.
   */
  function sweepIdleClients() {
    if (clients.size === 0) return
    const now = Date.now()
    for (const client of [...clients]) {
      const seen = Number(client.lastSeenAt ?? client.connectedAt) || client.connectedAt
      if (now - seen <= clientIdleMs) {
        // Proof of life that does not depend on the app-level heartbeat: a live
        // socket answers a WS ping even if the phone is idle.
        try { client.ws.ping() } catch {}
        continue
      }
      store.log('warn',
        `client ${client.device?.name ?? client.id} silent for ${Math.round((now - seen) / 1000)}s; dropping`)
      try { client.ws.terminate() } catch {}
    }
  }

  function startIdleSweep() {
    if (idleSweep !== undefined) return
    idleSweep = setInterval(sweepIdleClients, idleSweepMs)
    idleSweep.unref?.()
  }

  function stopIdleSweep() {
    if (idleSweep === undefined) return
    clearInterval(idleSweep)
    idleSweep = undefined
  }

  async function start() {
    const hostAddress = currentHostAddress()
    const next = await createListener(hostAddress, config.lanPort)
    server = next.server
    wss = next.wss
    listeningPort = next.port
    listeningHost = hostAddress
    store.log('info', `listening on ${hostAddress}:${listeningPort}`)
    if (store.mode === 'temporary') armTemporary()
    await syncMdns()
    syncDiscovery()
    startIdleSweep()
  }

  /** Tear the listener down without disposing the host peer or the state. */
  async function closeListener() {
    stopIdleSweep()
    approvals.close('listener-rebound')
    for (const client of [...clients]) {
      abortSubscriptions(client)
      closeClientWatches(client)
      closeClientTerminals(client)
      try { client.ws.terminate() } catch {}
    }
    clients.clear()
    mdns.stop()
    await discovery.stop().catch(() => {})
    const currentWss = wss
    wss = undefined
    if (currentWss !== undefined) {
      try { currentWss.close() } catch {}
      for (const socket of currentWss.clients) {
        try { socket.terminate() } catch {}
      }
    }
    const currentServer = server
    server = undefined
    if (currentServer !== undefined) {
      await new Promise((resolve) => {
        currentServer.close(() => resolve())
        currentServer.closeAllConnections?.()
      })
    }
  }

  /** Apply a saved bind/port change; the admin route calls this after replying. */
  async function restartListener() {
    await closeListener()
    await start()
  }

  async function setMdnsEnabled(enabled) {
    await store.setMdnsEnabled(enabled)
    await syncMdns()
    return config.mdnsEnabled
  }

  async function setApprovalMode(mode) {
    const next = await store.setApprovalMode(mode)
    if (next !== 'desktop') approvals.close('approval-mode-changed')
    return next
  }

  function listApprovals() {
    return approvals.list()
  }

  function decideApproval(id, approved, actor = 'local-panel') {
    const result = approvals.decide(id, approved, actor)
    if (result.ok) {
      store.audit({
        actor,
        action: approved === true ? 'run.approval.approved' : 'run.approval.denied',
        target: String(id ?? ''),
        result: 'ok'
      }).catch(() => {})
    }
    return result
  }

  async function stop() {
    closing = true
    if (temporaryTimer !== undefined) clearTimeout(temporaryTimer)
    temporaryTimer = undefined
    approvals.close('server-stopping')
    metrics.stop()
    watches.closeAll()
    uploads.close()
    downloads.close()
    runManager.close()
    await closeListener()
    try { await host.peer?.dispose?.() } catch {}
  }

  function listeningAddresses() {
    const loopback = `ws://127.0.0.1:${listeningPort}/ws/mobile`
    if (listeningHost === '127.0.0.1' || listeningHost === '::1') return [loopback]
    if (listeningHost === '0.0.0.0' || listeningHost === '::') return storeAddresses(listeningPort)
    // A specific interface address is the only thing bound here; loopback is
    // not listening unless the host is wildcard or loopback.
    return [`ws://${listeningHost}:${listeningPort}/ws/mobile`]
  }

  function status() {
    return {
      mode: store.mode,
      gatewayId: store.gatewayId,
      gatewayName: store.gatewayName,
      host: listeningHost,
      port: listeningPort,
      panelUrl: `http://127.0.0.1:${listeningPort}/`,
      streamDropped: counters.streamDropped,
      addresses: listeningAddresses(),
      clients: [...clients].map((client) => ({
        id: client.id,
        deviceId: client.device.id,
        deviceName: client.device.name,
        scopes: [...client.scopes],
        ip: client.ip,
        route: client.route,
        peer: client.peer,
        endpoint: client.endpoint,
        connectedAt: client.connectedAt
      })),
      deviceCount: store.publicDevices().length,
      pendingHitl: hitl?.pendingCount?.() ?? 0,
      approvals: approvals.list(),
      commandApproval: config.commandApproval,
      mdns: { ...mdns.status(), configured: config.mdnsEnabled === true },
      discovery: discovery.status(),
      watches: watches.size,
      uploads: uploads.size,
      downloads: downloads.size,
      notifications: { unread: notifyInbox.unreadCount(), total: notifyInbox.items.length },
      settingsWritable: [...(config.settingsWritable ?? [])],
      runs: runManager.runs.size,
      terminals: [...clients].reduce((total, client) => total + client.terminals.size, 0),
      uptimeMs: store.uptimeMs(),
      startedAt: store.startedAt,
      counters: { ...counters },
      rules: store.listRules(),
      hbMethods: methodsFor(host),
      temporaryRemainingMs: store.mode === 'temporary' && temporaryDeadline > 0
        ? Math.max(0, temporaryDeadline - Date.now())
        : 0,
      versions: {
        dsh: DSH_VERSION,
        bridge: BRIDGE_VERSION,
        protocol: PROTOCOL_VERSION,
        sessionFormat: SESSION_FORMAT_VERSION
      },
      services: host.services()
    }
  }

  return {
    start,
    stop,
    restartListener,
    setMdnsEnabled,
    setApprovalMode,
    refreshMdns: syncMdns,
    listApprovals,
    decideApproval,
    setHitl,
    setAdminHandler,
    setEndpointsProvider,
    announceEndpoints,
    send,
    broadcast,
    hasScope,
    setMode,
    revokeDevice,
    revokeAllDevices,
    resetIdentity,
    updateDevice,
    status,
    shareFile,
    inbox: notifyInbox,
    control: controlManager,
    /* The panel reads the same sampler the phone does, so the desktop never
       shows a second, divergent view of this machine. Read-only. */
    metrics: (params) => metrics.snapshot(params),
    get downloads() { return downloads },
    get server() { return server },
    get wss() { return wss },
    isLoopback,
    closeAll
  }
}

