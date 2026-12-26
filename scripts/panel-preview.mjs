/*
 * Offline preview of the panel, for looking at the design without a running
 * bridge. Serves the real lib/panel.html and answers the API the panel reads
 * with stable demo data, so a layout change can be checked in a browser:
 *
 *   node scripts/panel-preview.mjs [port]
 *   open http://127.0.0.1:4599/?theme=light
 *
 * scripts/panel-probe.mjs boots a real gateway instead; use that when the
 * behaviour matters, and this one when only the look does.
 */

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const PANEL = path.join(here, '..', 'lib', 'panel.html')
const port = Number(process.argv[2] ?? 4599)
const now = Date.now()

const status = {
  mode: 'persistent',
  gatewayId: 'gw_preview',
  gatewayName: 'Harness Bridge',
  host: '0.0.0.0',
  port: 3085,
  panelUrl: 'http://127.0.0.1:3085/',
  version: '0.14.0',
  uptimeMs: 3 * 3600 * 1000 + 42 * 60 * 1000 + 17 * 1000,
  startedAt: now - (3 * 3600 * 1000 + 42 * 60 * 1000 + 17 * 1000),
  addresses: ['192.168.5.3:3085', '10.0.0.17:3085'],
  clients: [
    {
      id: 'c1', deviceId: 'd1', deviceName: '我的 iPhone', scopes: ['talk'],
      ip: '192.168.5.44', route: 'lan', peer: '192.168.5.44',
      endpoint: '192.168.5.44', connectedAt: now - 420000
    },
    {
      id: 'c2', deviceId: 'd2', deviceName: '工作机 Pixel', scopes: ['talk'],
      ip: '10.0.0.9', route: 'tunnel', peer: '',
      endpoint: 'bridge.trycloudflare.com', connectedAt: now - 96000
    }
  ],
  deviceCount: 3,
  pendingHitl: 1,
  approvals: [
    {
      approvalId: 'ap_preview', command: 'git status --porcelain=v2',
      deviceName: '工作机 Pixel', workdir: '/Users/you/Develop/Harness',
      expiresAt: now + 180000
    }
  ],
  commandApproval: 'desktop',
  mdns: { configured: true, listening: true, serviceName: 'Harness Bridge', serviceType: '_harness-bridge._tcp' },
  discovery: { listening: false, url: '' },
  watches: 2,
  uploads: 0,
  downloads: 1,
  notifications: { unread: 2, total: 14 },
  settingsWritable: ['llm.defaultModel'],
  runs: 3,
  terminals: 1,
  temporaryRemainingMs: 0,
  counters: { framesIn: 128430, framesOut: 91204, connections: 37, scopeDenied: 2, errors: 0, streamDropped: 0 },
  rules: [],
  hbMethods: [
    { method: 'files.read', scope: 'files.read', mutating: false },
    { method: 'files.write', scope: 'files.write', mutating: true },
    { method: 'run.command', scope: 'run.command', mutating: true },
    { method: 'control.write', scope: 'control.write', mutating: true }
  ],
  versions: { dsh: '0.2.1', bridge: '0.14.0', protocol: '1.4.0', sessionFormat: 'v4' },
  services: {
    fs: true, shell: true, terminalController: true, pluginManager: true,
    settings: true, llm: true, agentDefaultModel: true, hitl: false
  },
  devices: [
    {
      id: 'd1', name: '我的 iPhone', platform: 'iOS 18.2',
      scopes: ['talk', 'files.read', 'notify'], createdAt: now - 86400000,
      lastSeenAt: now - 300000, lastIp: '192.168.5.44', lastRoute: 'lan', lastEndpoint: ''
    },
    {
      id: 'd2', name: '工作机 Pixel', platform: 'Android 15',
      scopes: ['talk', 'files.read', 'notify', 'run.command'], createdAt: now - 172800000,
      lastSeenAt: now - 60000, lastIp: '10.0.0.9', lastRoute: 'tunnel',
      lastEndpoint: 'bridge.trycloudflare.com'
    },
    {
      id: 'd3', name: 'iPad', platform: 'iPadOS 18.1', scopes: ['talk'],
      createdAt: now - 259200000, lastSeenAt: now - 7200000, lastIp: '192.168.5.21',
      lastRoute: 'lan', lastEndpoint: ''
    }
  ],
  audit: [
    { at: now - 30000, deviceName: '工作机 Pixel', actor: 'device', action: 'files.read', target: '/Users/you/Develop/Harness/package.json', result: 'ok' },
    { at: now - 96000, deviceName: '工作机 Pixel', actor: 'device', action: 'run.command', target: 'git status --porcelain=v2', result: 'ok' },
    { at: now - 300000, deviceName: '我的 iPhone', actor: 'device', action: 'talk.message', target: 'session/8a1c', result: 'ok' },
    { at: now - 620000, deviceName: '我的 iPhone', actor: 'device', action: 'files.read', target: '/etc/hosts', result: 'denied' },
    { at: now - 1200000, deviceName: '我的 iPhone', actor: 'device', action: 'notify.push', target: 'agent-done', result: 'ok' },
    { at: now - 3600000, deviceName: '本地面板', actor: 'local-panel', action: 'gateway.mode', target: 'persistent', result: 'ok' }
  ],
  scopeInfo: [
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
  ],
  network: {
    lanEnabled: true,
    lanHost: '0.0.0.0',
    host: '0.0.0.0',
    panelUrl: 'http://127.0.0.1:3085/',
    port: 3085,
    publicUrl: '',
    effectivePublicUrl: 'https://bridge.trycloudflare.com',
    tunnel: {
      state: 'running', mode: 'quick', publicUrl: 'https://bridge.trycloudflare.com',
      enabled: true, installed: true, uptimeMs: 3600000
    },
    addresses: ['192.168.5.3:3085', '10.0.0.17:3085'],
    mdns: { configured: true, listening: true, serviceName: 'Harness Bridge', serviceType: '_harness-bridge._tcp' },
    discovery: { listening: false, url: '' }
  }
}

const capabilities = {
  scopes: status.scopeInfo,
  defaultScopes: status.scopeInfo.filter((scope) => scope.default).map((scope) => scope.id),
  services: status.services
}
const audit = {
  items: status.audit,
  actions: ['files.read', 'run.command', 'talk.message', 'notify.push', 'gateway.mode']
}
const rules = { rules: [{ id: 'r1', name: '只读工具自动批准', tool: 'read_file' }] }
const workspaces = { items: [{ path: '/Users/you/Develop/Harness', title: 'Harness', sessions: 12 }] }
const devices = { devices: status.devices }
const diagnostics = {
  versions: status.versions,
  describe: { node: 'v22.14.0', platform: 'darwin', arch: 'arm64' },
  services: status.services,
  clients: status.clients,
  counters: status.counters,
  notifications: status.notifications,
  downloads: 1,
  logs: Array.from({ length: 40 }, (_, index) => ({
    at: now - index * 30000,
    level: index % 11 === 0 ? 'warn' : 'info',
    message: index % 3 === 0
      ? 'client handshake accepted route=lan'
      : 'frame flushed to session buffer'
  }))
}

/* Metrics mirror the real sampler's shape exactly — percentages, not ratios,
   and the field names `assemble()` actually emits — so a panel bug shows up
   here instead of only against a live gateway. */
let metricTick = 0
const GB = 1024 ** 3
const MB = 1024 ** 2
const metrics = () => {
  metricTick += 1
  const wave = (base, amp, phase) => base + amp * Math.sin(metricTick / 4 + phase)
  const usagePct = Math.max(2, Math.min(98, wave(18, 12, 0)))
  const usedBytes = 6.4 * GB
  const totalBytes = 16 * GB
  const appBytes = 4.1 * GB
  const cachedBytes = 1.2 * GB
  const processes = [
    { name: 'DeepSeek Harness', bytes: 1.82 * GB },
    { name: 'node', bytes: 612 * MB },
    { name: 'cloudflared', bytes: 58 * MB },
    { name: 'WindowServer', bytes: 41 * MB }
  ]
  const memoryTotal = processes.reduce((sum, row) => sum + row.bytes, 0)
  return {
    at: Date.now(),
    range: '1m',
    windowMs: 60000,
    system: {
      hostname: 'harness-studio', platform: 'darwin', arch: 'arm64',
      cpuModel: 'Apple M3 Pro', cores: 8, uptimeSeconds: 98765
    },
    cpu: {
      usagePct, userPct: usagePct * 0.72, systemPct: usagePct * 0.28,
      perCore: Array.from({ length: 8 }, (_, i) => Math.max(1, wave(20, 15, i))),
      coreCount: 8, load1: 1.82, load5: 2.14, load15: 2.31
    },
    memory: {
      totalBytes,
      usedBytes,
      usedPct: (usedBytes / totalBytes) * 100,
      appBytes, wiredBytes: 900 * MB, compressedBytes: 200 * MB,
      cachedBytes, freeBytes: totalBytes - usedBytes - cachedBytes
    },
    gpu: { name: 'Apple M3 Pro', usagePct: 11, rendererPct: 4, vramBytes: 512 * MB },
    disk: {
      path: '/Users/you', totalBytes: 994 * GB, freeBytes: 210 * GB, usedPct: 78.9,
      readBytesPerSec: wave(2.4 * MB, 1.8 * MB, 3), writeBytesPerSec: wave(900 * 1024, 700 * 1024, 4),
      readBytes: 812 * GB, writtenBytes: 340 * GB
    },
    network: {
      iface: 'en0',
      downBytesPerSec: wave(1.2 * MB, 0.6 * MB, 1),
      upBytesPerSec: wave(180 * 1024, 90 * 1024, 2),
      receivedBytes: 42.1 * GB,
      sentBytes: 3.8 * GB
    },
    battery: {
      present: true, percent: 87, charging: false,
      cycles: 214, healthPct: 96, externalConnected: true
    },
    processes: { memory: processes, memoryTotal, memoryAt: Date.now() },
    series: {
      cpu: Array.from({ length: 40 }, (_, i) => Math.max(2, Math.min(98, 18 + 12 * Math.sin(i / 4)))),
      memory: Array.from({ length: 40 }, (_, i) => 40 + 2 * Math.sin(i / 9)),
      netDown: Array.from({ length: 40 }, (_, i) => 1.2 + 0.6 * Math.cos(i / 5))
    }
  }
}

const usage = {
  generatedAt: Date.now(),
  elapsedMs: 4200,
  complete: false,
  sessionsTotal: 128,
  scannedSessions: 96,
  pendingSessions: 32,
  unreadableSessions: 1,
  failures: [],
  sessions: [
    { sessionId: '8a1c4f2b90e3', title: 'Harness 远端桥验收', updatedAt: now - 60000 },
    { sessionId: 'c77de510aa42', title: '青石皮肤真机复核', updatedAt: now - 5400000 },
    { sessionId: 'e2109f6b774a', title: 'PDF 能力方案对账', updatedAt: now - 86400000 },
    { sessionId: '5b88c0d31e92', title: '未命名会话', updatedAt: now - 172800000 }
  ],
  entries: [
    { sessionId: '8a1c4f2b90e3', at: now - 120000, role: 'user' },
    { sessionId: '8a1c4f2b90e3', at: now - 90000, role: 'assistant', model: 'deepseek-chat', inputTokens: 284000, outputTokens: 26000, cacheReadTokens: 1280000 },
    { sessionId: '8a1c4f2b90e3', at: now - 60000, role: 'user' },
    { sessionId: '8a1c4f2b90e3', at: now - 45000, role: 'assistant', model: 'deepseek-chat', inputTokens: 128000, outputTokens: 12000, cacheReadTokens: 980000 },
    { sessionId: 'c77de510aa42', at: now - 5400000, role: 'user' },
    { sessionId: 'c77de510aa42', at: now - 5300000, role: 'assistant', model: 'deepseek-reasoner', inputTokens: 288000, outputTokens: 22000, cacheReadTokens: 640000 },
    { sessionId: 'e2109f6b774a', at: now - 86400000, role: 'user' },
    { sessionId: 'e2109f6b774a', at: now - 86300000, role: 'assistant', model: 'deepseek-chat', inputTokens: 96000, outputTokens: 11000, cacheReadTokens: 410000 }
  ]
}

let tick = 0

function json(response, body) {
  const text = JSON.stringify(body)
  response.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  })
  response.end(text)
}

const server = http.createServer((request, response) => {
  const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
  if (pathname === '/' || pathname === '/panel' || pathname === '/panel.html') {
    const html = fs.readFileSync(PANEL)
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': html.length
    })
    response.end(html)
    return
  }
  if (pathname === '/api/status') {
    // The counters move, so the traffic cards show a rate and a chart.
    tick += 1
    status.counters.framesIn += Math.round(120 + 90 * Math.sin(tick / 3))
    status.counters.framesOut += Math.round(70 + 60 * Math.cos(tick / 2.4))
    status.uptimeMs += 4000
    json(response, status)
    return
  }
  if (pathname === '/api/capabilities') return json(response, capabilities)
  if (pathname === '/api/devices') return json(response, devices)
  if (pathname === '/api/audit') return json(response, audit)
  if (pathname === '/api/rules') return json(response, rules)
  if (pathname === '/api/workspaces') return json(response, workspaces)
  if (pathname === '/api/network') return json(response, status.network)
  if (pathname === '/api/diagnostics') return json(response, diagnostics)
  if (pathname === '/api/metrics') return json(response, metrics())
  if (pathname === '/api/usage') return json(response, usage)
  if (pathname.startsWith('/api/')) {
    json(response, { ok: true })
    return
  }
  response.writeHead(404)
  response.end('not found')
})

server.listen(port, '127.0.0.1', () => {
  console.log(`panel preview on http://127.0.0.1:${port}/  (?theme=light|dark)`)
})
