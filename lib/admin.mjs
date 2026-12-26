import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import QRCode from 'qrcode'
import { WebSocket } from 'ws'
import { BRIDGE_VERSION } from './host.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PANEL_FILE = path.join(HERE, 'panel.html')
const PROBE_TIMEOUT_MS = 2500
const PROBE_TARGETS = new Set(['local', 'lan', 'public'])

const SCOPE_INFO = [
  { id: 'talk', label: '对话与决定', note: '会话、消息、审批、回答', risk: '基础', default: true },
  { id: 'files.read', label: '查看文件', note: '浏览、预览、下载、搜索', risk: '只读', default: true },
  { id: 'notify', label: '通知', note: 'Agent 通知、文件推送', risk: '只读', default: true },
  { id: 'decide', label: '审批与问答', note: '批准、拒绝、回答问题', risk: '基础', default: true },
  { id: 'files.write', label: '写入文件', note: '编辑、保存、上传；版本冲突检测', risk: '写入', default: false },
  { id: 'git.read', label: 'Git 读', note: 'status / diff / log', risk: '只读', default: false },
  { id: 'git.write', label: 'Git 写', note: 'revert / commit；尊重 hooks', risk: '写入', default: false },
  { id: 'run.command', label: '执行命令', note: '命令运行器 / 任务 / 定时', risk: '执行', default: false },
  { id: 'run.terminal', label: '交互终端', note: '完整 PTY；默认关闭', risk: '执行', default: false },
  { id: 'control.read', label: '主机只读', note: '状态 / 资源 / 模型 / 插件 / 日志', risk: '只读', default: false },
  { id: 'control.write', label: '主机管理', note: '插件启停、设置写、设备吊销', risk: '管理', default: false }
]

function isLoopback(address) {
  const value = String(address ?? '')
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1'
}

function json(response, status, value) {
  const body = `${JSON.stringify(value)}\n`
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  })
  response.end(body)
}

function text(response, status, value) {
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
  response.end(value)
}

function download(response, type, filename, body) {
  response.writeHead(200, {
    'content-type': type,
    'content-length': Buffer.byteLength(body),
    'content-disposition': `attachment; filename="${filename}"`,
    'cache-control': 'no-store'
  })
  response.end(body)
}

function stamp() {
  const date = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** Level and free-text filtering shared by the log view and its export. */
function filterLogs(items, { level = '', q = '' } = {}) {
  const wanted = String(level ?? '').trim()
  const needle = String(q ?? '').trim().toLowerCase()
  return items.filter((entry) => {
    if (wanted.length > 0 && entry.level !== wanted) return false
    if (needle.length === 0) return true
    const haystack = `${entry.message ?? ''}\n${entry.data === undefined ? '' : JSON.stringify(entry.data)}`
    return haystack.toLowerCase().includes(needle)
  })
}

/**
 * One unauthenticated WebSocket handshake. 401/403 means the listener is up
 * and enforcing auth; 101 would only happen on a broken gateway. No device
 * token is sent, so this never creates a session or a device.
 */
function probeSocket(url) {
  return new Promise((resolve) => {
    const started = Date.now()
    let settled = false
    let socket
    const finish = (value) => {
      if (settled) return
      settled = true
      try { socket?.terminate() } catch {}
      resolve({ url, latencyMs: Date.now() - started, ...value })
    }
    try {
      socket = new WebSocket(url, { handshakeTimeout: PROBE_TIMEOUT_MS, perMessageDeflate: false })
    } catch (error) {
      resolve({ url, ok: false, latencyMs: 0, error: String(error?.message ?? error) })
      return
    }
    socket.on('unexpected-response', (request, response) => {
      response.resume()
      const status = response.statusCode
      const reachable = status === 401 || status === 403
      finish({ ok: reachable, status, error: reachable ? '' : `HTTP ${status}` })
    })
    socket.on('open', () => finish({ ok: true, status: 101 }))
    socket.on('error', (error) => finish({ ok: false, error: String(error?.message ?? error) }))
    socket.on('close', (code) => finish({ ok: false, status: code, error: `连接已关闭 (${code})` }))
  })
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 1024 * 1024) throw new Error('request body is too large')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.trim().length === 0) return {}
  const value = JSON.parse(raw)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('body must be a JSON object')
  return value
}

function hostAllowed(request) {
  const host = String(request.headers.host ?? '').toLowerCase()
  return host.startsWith('127.0.0.1:') || host === '127.0.0.1'
    || host.startsWith('localhost:') || host === 'localhost'
    || host.startsWith('[::1]:') || host === '[::1]'
}

function originAllowed(request) {
  const origin = request.headers.origin
  // A request without an Origin is not a browser: browsers attach one to every
  // cross-origin fetch/XHR and to form POSTs, so allowing these keeps curl and
  // the test harness working without opening a CSRF path.
  if (typeof origin !== 'string' || origin.length === 0) return true
  const host = String(request.headers.host ?? '').toLowerCase()
  return origin === `http://${host}` || origin === `https://${host}`
}

/** `http(s)://localhost:…` / `http(s)://127.0.0.1:…` — the desktop page's own origins. */
function loopbackOrigin(value) {
  try {
    const url = new URL(String(value))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    return url.hostname === 'localhost' || url.hostname === '127.0.0.1'
      || url.hostname === '[::1]' || url.hostname === '::1'
  } catch {
    return false
  }
}

function scopeInfo(defaults) {
  return SCOPE_INFO.map((scope) => ({ ...scope, default: defaults.includes(scope.id) }))
}

const KNOWN_SCOPES = new Set(SCOPE_INFO.map((scope) => scope.id))

/** Unknown scopes are dropped, never silently granted. */
function sanitizeScopes(value) {
  return (Array.isArray(value) ? value : [])
    .map((scope) => String(scope ?? '').trim())
    .filter((scope) => KNOWN_SCOPES.has(scope))
}

/**
 * The panel may move the gateway between "all interfaces" and "loopback
 * only". Arbitrary interface addresses would make the loopback panel
 * unreachable, so they stay out of the UI.
 */
const SAFE_BIND_HOSTS = new Set(['0.0.0.0', '127.0.0.1', '::', '::1'])

function validateBind(body = {}) {
  const lanEnabled = body.lanEnabled !== false
  const requested = String(body.lanHost ?? (lanEnabled ? '0.0.0.0' : '127.0.0.1')).trim()
  const lanHost = lanEnabled ? requested : '127.0.0.1'
  if (!SAFE_BIND_HOSTS.has(lanHost)) {
    throw new Error('绑定地址只支持 0.0.0.0（所有网卡）或 127.0.0.1（仅本机）')
  }
  const lanPort = Number(body.lanPort)
  if (!Number.isInteger(lanPort) || lanPort < 1 || lanPort > 65535) {
    throw new Error('监听端口必须是 1–65535 的整数')
  }
  return { lanEnabled, lanHost, lanPort }
}

function isPrivateHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.local')) return true
  if (host === '::1' || host === '0.0.0.0') return true
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true
  const match = /^172\.(\d{1,2})\./.exec(host)
  return match !== null && Number(match[1]) >= 16 && Number(match[1]) <= 31
}

function validatePublicUrl(value) {
  const text = String(value ?? '').trim()
  if (text.length === 0) return ''
  let url
  try {
    url = new URL(text)
  } catch {
    throw new Error('公网入口必须是完整的 ws:// 或 wss:// 地址')
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error('公网入口必须是 ws:// 或 wss:// 地址')
  }
  if (url.protocol === 'ws:' && !isPrivateHost(url.hostname)) {
    throw new Error('公网入口必须使用 wss://（局域网地址才允许 ws://）')
  }
  return text
}

/**
 * The address a phone should reach from the outside. A live tunnel wins over a
 * hand-written URL: the tunnel URL is the one that just proved itself, and a
 * stale manual value would otherwise shadow it silently.
 */
function effectivePublicUrl({ config, tunnel }) {
  const tunnelUrl = typeof tunnel?.status === 'function' ? tunnel.status().publicUrl : ''
  return tunnelUrl || config.publicUrl || ''
}

/**
 * Whether a phone could ever dial this address. The listener is bound to every
 * interface, so the raw list also holds loopback and the fake-ip range a TUN
 * (Clash enhanced mode) puts on utun — neither survives a trip over Wi-Fi. They
 * cost QR modules and a doomed connect attempt each, so they are dropped.
 */
const UNREACHABLE_HOST = /^(?:127\.|localhost$|\[?::1\]?$|198\.1[89]\.)/

function dialable(address) {
  const host = address
    .replace(/^wss?:\/\//, '')
    .replace(/^\[([^\]]+)\]/, '$1')
    .replace(/:\d+(?:\/.*)?$/, '')
  return !UNREACHABLE_HOST.test(host)
}

function bridgePayload({ config, store, pairing, addresses, tunnel }) {
  const dialableAddresses = addresses.filter(dialable)
  const lanAddress = dialableAddresses[0]
  // A loopback-only listener has no address a phone can dial; report no
  // publicUrl instead of advertising 127.0.0.1 as if it were reachable.
  const publicUrl = effectivePublicUrl({ config, tunnel }) || lanAddress || ''
  return {
    version: 2,
    publicUrl,
    pairingCode: pairing.code,
    expiresAt: pairing.expiresAt,
    gatewayId: store.gatewayId,
    gatewayName: store.gatewayName,
    endpoints: [...new Set([publicUrl, ...dialableAddresses].filter(Boolean))],
    scopesOffered: pairing.scopes,
    bridgeVersion: BRIDGE_VERSION
  }
}

export function createAdmin({ config, store, gateway, host, tunnel }) {
  let panelCache = ''
  let panelMtimeMs = 0

  const tunnelStatus = () => (typeof tunnel?.status === 'function'
    ? tunnel.status()
    : { enabled: false, mode: 'quick', state: 'stopped', publicUrl: '', installed: false, log: [] })

  /**
   * Every address a phone may dial right now, public entry first. This is the
   * one list both the pairing payload and the `gateway-endpoints` push use, so
   * the phone never sees two different answers.
   */
  const endpointList = () => {
    const status = gateway.status()
    return [...new Set([
      effectivePublicUrl({ config, tunnel }),
      ...(status.addresses || []).filter(dialable)
    ].filter((entry) => typeof entry === 'string' && entry.length > 0))]
  }

  /** Fan the current list out to connected phones (no-op when unchanged). */
  const announceEndpoints = () => gateway.announceEndpoints(endpointList())

  // Wiring lives here, not in the entry point: a script that builds the same
  // pieces (the probes under `scripts/`) then behaves identically to the plugin.
  gateway.setEndpointsProvider(endpointList)
  if (tunnel !== undefined && typeof tunnel === 'object') {
    tunnel.onChange = announceEndpoints
  }

  async function panelHtml() {
    // Re-read when the file on disk changed (mtime): panel tweaks land on the
    // next refresh instead of needing a plugin restart. One stat per GET.
    const stat = await fsp.stat(PANEL_FILE).catch(() => null)
    if (panelCache.length > 0 && stat && stat.mtimeMs === panelMtimeMs) return panelCache
    panelCache = await fsp.readFile(PANEL_FILE, 'utf8')
    panelMtimeMs = stat ? stat.mtimeMs : 0
    return panelCache
  }

  async function handle(request, response) {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const method = request.method ?? 'GET'
    if (!isLoopback(request.socket?.remoteAddress) || !hostAllowed(request)) {
      return false
    }
    if (method === 'GET' && (url.pathname === '/' || url.pathname === '/panel' || url.pathname === '/panel.html')) {
      const html = await panelHtml()
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(html),
        'cache-control': 'no-store'
      })
      response.end(html)
      return true
    }
    // Stable discovery endpoint used by the dsh sidebar before port changes.
    // It is cross-origin by design (the dsh page reads it) and carries no
    // credential or device data. The wildcard CORS header is gone: it let any
    // site on the web read panelUrl/gatewayId to probe the gateway
    // (AUDIT 2026-11-04 P3-8). A loopback page gets its own origin echoed, which
    // is what the sidebar actually is.
    if (method === 'GET' && url.pathname === '/__bridge') {
      const body = `${JSON.stringify({
        panelUrl: `http://127.0.0.1:${gateway.status().port}/`,
        gatewayId: store.gatewayId,
        bridgeVersion: BRIDGE_VERSION
      })}\n`
      const headers = {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
        vary: 'Origin'
      }
      const origin = request.headers.origin
      if (typeof origin === 'string' && loopbackOrigin(origin)) {
        headers['access-control-allow-origin'] = origin
      }
      response.writeHead(200, headers)
      response.end(body)
      return true
    }
    if (!url.pathname.startsWith('/api/')) return false
    // Reads are checked too: a foreign Origin must not reach any handler, even
    // one that only reports state (AUDIT 2026-11-04 P3-8).
    if (!originAllowed(request)) {
      json(response, 403, { error: 'origin is not allowed' })
      return true
    }
    try {
      await route(request, response, url, method)
    } catch (error) {
      store.log('warn', `admin request failed: ${String(error?.message ?? error)}`, { path: url.pathname })
      json(response, 400, { error: String(error?.message ?? error) })
    }
    return true
  }

  async function route(request, response, url, method) {
    const parts = url.pathname.split('/').filter(Boolean)
    const status = gateway.status()
    const lanEnabled = status.host !== '127.0.0.1' && status.host !== '::1'
    if (method === 'GET' && url.pathname === '/api/status') {
      json(response, 200, {
        ...status,
        version: BRIDGE_VERSION,
        gatewayName: store.gatewayName,
        defaultScopes: store.defaultScopes,
        devices: store.publicDevices(),
        audit: store.tailAudit(8),
        scopeInfo: scopeInfo(store.defaultScopes),
        network: {
          lanEnabled,
          lanHost: config.lanHost,
          host: status.host,
          panelUrl: status.panelUrl,
          port: status.port,
          publicUrl: config.publicUrl,
          effectivePublicUrl: effectivePublicUrl({ config, tunnel }),
          tunnel: tunnelStatus(),
          addresses: status.addresses,
          mdns: status.mdns,
          discovery: status.discovery
        }
      })
      return
    }
    if (method === 'POST' && url.pathname === '/api/mode') {
      const body = await readBody(request)
      await gateway.setMode(String(body.mode ?? ''))
      json(response, 200, { ok: true, mode: store.mode })
      return
    }
    if (method === 'POST' && url.pathname === '/api/name') {
      const body = await readBody(request)
      await store.setGatewayName(body.name)
      gateway.refreshMdns?.()
      json(response, 200, { ok: true, gatewayName: store.gatewayName })
      return
    }
    if (method === 'POST' && url.pathname === '/api/pairing') {
      const body = await readBody(request)
      const requested = sanitizeScopes(body.scopes)
      const scopes = requested.length > 0 ? requested : store.defaultScopes
      const pairing = store.createPairing({
        scopes,
        deviceName: body.deviceName,
        ttlMs: config.pairingTtlMs
      })
      const payload = bridgePayload({ config, store, pairing, addresses: status.addresses, tunnel })
      const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
      // A pairing payload is ~760 characters, which at the default correction
      // level is a 105-module QR: at 216 px each module landed on ~2 CSS px and
      // phones saw the finder patterns but could not decode the grid. 'L' is
      // plenty for a clean screen, margin 4 is the quiet zone the spec asks for,
      // and an integer module scale keeps the browser from resampling the dots.
      const correction = 'L'
      const margin = 4
      const scale = 6
      const modules = QRCode.create(encoded, { errorCorrectionLevel: correction }).modules.size
      const qrPixels = (modules + margin * 2) * scale
      const qr = await QRCode.toDataURL(encoded, {
        errorCorrectionLevel: correction,
        margin,
        width: qrPixels,
        color: { dark: '#000000', light: '#ffffff' }
      })
      store.audit({
        actor: 'local-panel',
        action: 'pairing.created',
        target: scopes.join(','),
        result: 'ok',
        detail: { deviceName: pairing.deviceName }
      }).catch(() => {})
      json(response, 200, {
        payload,
        encoded,
        qr,
        // Half the bitmap: on a 2x panel the CSS size then maps one image pixel
        // to one device pixel, which is what keeps the modules sharp.
        qrWidth: qrPixels / 2,
        expiresAt: pairing.expiresAt,
        scopes: pairing.scopes,
        deviceName: pairing.deviceName
      })
      return
    }
    if (method === 'GET' && url.pathname === '/api/devices') {
      json(response, 200, { devices: store.publicDevices() })
      return
    }
    if (method === 'GET' && url.pathname === '/api/capabilities') {
      json(response, 200, {
        scopes: scopeInfo(store.defaultScopes),
        defaultScopes: store.defaultScopes,
        services: host.services()
      })
      return
    }
    if (method === 'POST' && url.pathname === '/api/capabilities') {
      const body = await readBody(request)
      const scopes = await store.setDefaultScopes(sanitizeScopes(body.defaultScopes))
      json(response, 200, { ok: true, defaultScopes: scopes })
      return
    }
    if (method === 'GET' && url.pathname === '/api/workspaces') {
      const items = await host.listWorkspaces()
      json(response, 200, {
        items: items.map((item) => ({
          workspaceId: item.workspaceId,
          title: item.title,
          path: item.path,
          sessions: item.sessionIds.length
        }))
      })
      return
    }
    if (method === 'GET' && url.pathname === '/api/rules') {
      json(response, 200, { rules: store.listRules() })
      return
    }
    if (method === 'POST' && url.pathname === '/api/rules') {
      const body = await readBody(request)
      const rule = await store.createRule({ name: body.name, tool: body.tool })
      json(response, 200, { ok: true, rule })
      return
    }
    if (parts[1] === 'rules' && parts.length === 3 && method === 'DELETE') {
      const deleted = await store.deleteRule(decodeURIComponent(parts[2]))
      json(response, 200, { ok: deleted })
      return
    }
    if (method === 'GET' && url.pathname === '/api/audit/export') {
      const items = store.queryAudit({
        limit: 500,
        action: url.searchParams.get('action') ?? '',
        result: url.searchParams.get('result') ?? '',
        q: url.searchParams.get('q') ?? '',
        since: Number(url.searchParams.get('since') ?? 0)
      })
      const body = items.map((entry) => JSON.stringify(entry)).join('\n')
      await store.audit({
        actor: 'local-panel',
        action: 'audit.exported',
        target: `${items.length} 条`,
        result: 'ok'
      })
      download(response, 'application/x-ndjson; charset=utf-8', `harness-bridge-audit-${stamp()}.jsonl`,
        items.length === 0 ? '' : `${body}\n`)
      return
    }
    if (method === 'GET' && url.pathname === '/api/audit') {
      const limit = Number(url.searchParams.get('limit') ?? 50)
      json(response, 200, {
        items: store.queryAudit({
          limit,
          action: url.searchParams.get('action') ?? '',
          result: url.searchParams.get('result') ?? '',
          q: url.searchParams.get('q') ?? '',
          since: Number(url.searchParams.get('since') ?? 0)
        }),
        actions: store.auditActions()
      })
      return
    }
    if (method === 'GET' && url.pathname === '/api/network') {
      json(response, 200, {
        mode: store.mode,
        lanEnabled,
        lanHost: config.lanHost,
        host: status.host,
        panelUrl: status.panelUrl,
        port: status.port,
        publicUrl: config.publicUrl,
        effectivePublicUrl: effectivePublicUrl({ config, tunnel }),
        tunnel: tunnelStatus(),
        addresses: status.addresses,
        mdns: status.mdns,
        discovery: status.discovery,
        commandApproval: status.commandApproval,
        temporaryRemainingMs: status.temporaryRemainingMs
      })
      return
    }
    if (method === 'POST' && url.pathname === '/api/network/tunnel') {
      const body = await readBody(request)
      if (tunnel === undefined) throw new Error('隧道模块未加载')
      const state = await tunnel.apply({
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
        mode: typeof body.mode === 'string' ? body.mode : undefined,
        hostname: typeof body.hostname === 'string' ? body.hostname : undefined,
        token: typeof body.token === 'string' ? body.token : undefined,
        clearToken: body.clearToken === true
      })
      announceEndpoints()
      json(response, 200, { ok: true, tunnel: state, effectivePublicUrl: effectivePublicUrl({ config, tunnel }) })
      return
    }
    if (method === 'POST' && url.pathname === '/api/network/tunnel/restart') {
      if (tunnel === undefined) throw new Error('隧道模块未加载')
      const state = await tunnel.restart('panel')
      announceEndpoints()
      json(response, 200, { ok: true, tunnel: state, effectivePublicUrl: effectivePublicUrl({ config, tunnel }) })
      return
    }
    if (method === 'POST' && url.pathname === '/api/network') {
      const body = await readBody(request)
      if (body.confirm !== true) throw new Error('pass confirm:true after the user confirms the listener change')
      const target = validateBind(body)
      const previous = store.networkSettings()
      const next = await store.saveNetworkSettings(target)
      const panelUrl = `http://127.0.0.1:${next.lanPort}/`
      json(response, 200, {
        ok: true,
        changed: true,
        ...next,
        panelUrl,
        appliesInMs: 1500
      })
      // Reply first: the old listener is about to close, and the panel needs
      // this response (including the new URL) before it can reconnect.
      setTimeout(() => {
        gateway.restartListener().then(() => {
          store.log('info', `listener rebound to ${next.lanHost}:${gateway.status().port}`)
          tunnel?.retarget?.().catch(() => {})
          announceEndpoints()
          store.audit({
            actor: 'local-panel',
            action: 'network.rebound',
            target: `${next.lanHost}:${gateway.status().port}`,
            result: 'ok'
          }).catch(() => {})
        }).catch(async (error) => {
          store.log('error', `listener rebind failed: ${String(error?.message ?? error)}`)
          await store.saveNetworkSettings(previous).catch(() => {})
          await gateway.restartListener().catch(() => {})
          store.audit({
            actor: 'local-panel',
            action: 'network.rebound',
            target: `${next.lanHost}:${next.lanPort}`,
            result: 'failed',
            detail: { error: String(error?.message ?? error) }
          }).catch(() => {})
        })
      }, 150)
      return
    }
    if (method === 'POST' && url.pathname === '/api/network/public-url') {
      const body = await readBody(request)
      const publicUrl = validatePublicUrl(body.publicUrl)
      await store.saveNetworkSettings({ publicUrl })
      json(response, 200, { ok: true, publicUrl })
      return
    }
    if (method === 'POST' && url.pathname === '/api/network/mdns') {
      const body = await readBody(request)
      const enabled = await gateway.setMdnsEnabled(body.enabled === true)
      json(response, 200, { ok: true, enabled, mdns: gateway.status().mdns })
      return
    }
    if (method === 'POST' && url.pathname === '/api/approval-mode') {
      const body = await readBody(request)
      const mode = await gateway.setApprovalMode(String(body.mode ?? ''))
      json(response, 200, { ok: true, mode })
      return
    }
    if (method === 'GET' && url.pathname === '/api/approvals') {
      json(response, 200, { items: gateway.listApprovals(), commandApproval: gateway.status().commandApproval })
      return
    }
    if (parts[1] === 'approvals' && parts.length === 4 && method === 'POST') {
      const id = decodeURIComponent(parts[2])
      if (parts[3] !== 'approve' && parts[3] !== 'deny') {
        json(response, 404, { error: 'not found' })
        return
      }
      const result = gateway.decideApproval(id, parts[3] === 'approve', 'local-panel')
      json(response, result.ok ? 200 : 404, result.ok ? { ok: true, ...result } : { error: '审批已结束或不存在' })
      return
    }
    if (method === 'GET' && url.pathname === '/api/diagnostics') {
      json(response, 200, {
        versions: status.versions,
        services: host.services(),
        describe: host.describe(),
        counters: status.counters,
        clients: status.clients,
        notifications: status.notifications,
        downloads: status.downloads,
        uptimeMs: status.uptimeMs,
        tunnel: tunnelStatus(),
        logs: store.tailLogs(120),
        audit: store.tailAudit(20)
      })
      return
    }
    /* The desktop panel reads the same sampler and usage index the phone does,
       through the same loopback + origin guards as every other route here. Both
       are read-only views of this machine; neither changes remote state, so
       neither needs a device scope. */
    if (method === 'GET' && url.pathname === '/api/metrics') {
      const range = url.searchParams.get('range') ?? '1m'
      json(response, 200, await gateway.metrics({ range }))
      return
    }
    if (method === 'GET' && url.pathname === '/api/usage') {
      const since = Number(url.searchParams.get('since') ?? 0)
      const snapshot = await gateway.control.usage({
        since: Number.isSafeInteger(since) && since > 0 ? since : 0,
        refresh: url.searchParams.get('refresh') === '1'
      })
      /* The fold keys rows by session id alone. Join in the host's own
         session summaries so the table shows conversation titles instead of
         hex — and so subagent usage, which the fold attributes to its parent,
         lands under the session the operator recognises. Best effort: a host
         that cannot list sessions still gets a usable table. */
      let sessions = []
      try {
        sessions = await host.listSessions()
      } catch (error) {
        store.log('warn', `usage session list failed: ${String(error?.message ?? error)}`)
      }
      json(response, 200, { ...snapshot, sessions })
      return
    }
    if (method === 'GET' && url.pathname === '/api/logs/export') {
      const items = filterLogs(store.tailLogs(Number(url.searchParams.get('limit') ?? 500)), {
        level: url.searchParams.get('level') ?? '',
        q: url.searchParams.get('q') ?? ''
      })
      const body = items.map((entry) => {
        const data = entry.data === undefined ? '' : `\t${JSON.stringify(entry.data)}`
        return `${new Date(entry.at).toISOString()}\t${entry.level}\t${entry.message}${data}`
      }).join('\n')
      await store.audit({
        actor: 'local-panel',
        action: 'logs.exported',
        target: `${items.length} 行`,
        result: 'ok'
      })
      download(response, 'text/plain; charset=utf-8', `harness-bridge-logs-${stamp()}.log`,
        items.length === 0 ? '' : `${body}\n`)
      return
    }
    if (method === 'GET' && url.pathname === '/api/logs') {
      const limit = Number(url.searchParams.get('limit') ?? 120)
      const items = filterLogs(store.tailLogs(limit), {
        level: url.searchParams.get('level') ?? '',
        q: url.searchParams.get('q') ?? ''
      })
      json(response, 200, { items })
      return
    }
    if (method === 'GET' && url.pathname === '/api/diagnostics/export') {
      const current = gateway.status()
      const bundle = {
        exportedAt: new Date().toISOString(),
        bridge: BRIDGE_VERSION,
        versions: current.versions,
        services: host.services(),
        describe: host.describe(),
        counters: current.counters,
        uptimeMs: current.uptimeMs,
        clients: current.clients.map((client) => ({
          deviceName: client.deviceName,
          connectedAt: client.connectedAt
        })),
        notifications: current.notifications,
        downloads: current.downloads,
        uploads: current.uploads,
        watches: current.watches,
        runs: current.runs,
        terminals: current.terminals,
        logs: filterLogs(store.tailLogs(200), {}),
        audit: store.tailAudit(100)
      }
      await store.audit({
        actor: 'local-panel',
        action: 'diagnostics.exported',
        target: `${bundle.logs.length} 日志 / ${bundle.audit.length} 审计`,
        result: 'ok'
      })
      download(response, 'application/json; charset=utf-8', `harness-bridge-diagnostics-${stamp()}.json`,
        `${JSON.stringify(bundle, undefined, 2)}\n`)
      return
    }
    if (method === 'POST' && url.pathname === '/api/diagnostics/probe') {
      const body = await readBody(request)
      const target = String(body.target ?? 'local')
      if (!PROBE_TARGETS.has(target)) throw new Error('unknown probe target')
      const current = gateway.status()
      let urls = []
      if (target === 'local') {
        urls = [`ws://127.0.0.1:${current.port}/ws/mobile`]
      } else if (target === 'lan') {
        urls = current.addresses.filter((value) => !value.includes('127.0.0.1') && !value.includes('[::1]'))
      } else if (target === 'public') {
        const effective = effectivePublicUrl({ config, tunnel })
        urls = effective.length > 0 ? [effective] : []
      }
      let error = ''
      if (target === 'public' && urls.length > 0 && !/^wss?:\/\//i.test(urls[0])) {
        urls = []
        error = '公网入口必须是 ws:// 或 wss://'
      } else if (urls.length === 0) {
        error = target === 'lan' ? '没有局域网地址（仅回环）' : '未配置公网入口'
      }
      if (urls.length === 0) {
        json(response, 200, { target, results: [], error })
        return
      }
      const results = []
      for (const value of urls.slice(0, 4)) results.push(await probeSocket(value))
      const reachable = results.some((entry) => entry.ok)
      await store.audit({
        actor: 'local-panel',
        action: 'diagnostics.probe',
        target,
        result: reachable ? 'ok' : 'failed',
        detail: { results: results.map((entry) => ({ url: entry.url, ok: entry.ok, status: entry.status ?? 0 })) }
      })
      json(response, 200, { target, results })
      return
    }
    if (method === 'POST' && url.pathname === '/api/devices/revoke-all') {
      const body = await readBody(request)
      if (String(body.confirm ?? '') !== 'REVOKE') throw new Error('输入 REVOKE 以确认吊销全部设备')
      const revoked = await gateway.revokeAllDevices()
      json(response, 200, { ok: true, revoked })
      return
    }
    if (method === 'POST' && url.pathname === '/api/identity/reset') {
      const body = await readBody(request)
      if (String(body.confirm ?? '') !== 'RESET') throw new Error('输入 RESET 以确认重置网关身份')
      const gatewayId = await gateway.resetIdentity()
      json(response, 200, { ok: true, gatewayId })
      return
    }
    if (parts[1] === 'devices' && parts.length >= 3) {
      const id = decodeURIComponent(parts[2])
      if (method === 'PATCH' && parts.length === 3) {
        const body = await readBody(request)
        const patch = {}
        if (typeof body.name === 'string') patch.name = body.name
        if (Array.isArray(body.scopes)) patch.scopes = sanitizeScopes(body.scopes)
        const device = await gateway.updateDevice(id, patch)
        json(response, 200, { ok: true, device: store.publicDevices().find((entry) => entry.id === device.id) })
        return
      }
      if (method === 'POST' && parts.length === 4 && parts[3] === 'revoke') {
        const revoked = await gateway.revokeDevice(id)
        json(response, 200, { ok: revoked })
        return
      }
    }
    json(response, 404, { error: 'not found' })
  }

  return { handle, endpointList, announceEndpoints }
}
