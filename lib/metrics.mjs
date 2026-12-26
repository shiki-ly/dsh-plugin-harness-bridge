/*
 * System metrics for 电脑 › 系统监控 (`control.metrics`).
 *
 * Every figure here is read from the machine the bridge runs on, not from dsh:
 * CPU ticks and memory come from `os`/`vm_stat`, GPU load and the disk counters
 * from IOKit, network counters from `netstat`, the battery from `pmset` plus
 * `AppleSmartBattery`, and the process tables from `ps`/`top`. macOS is the
 * platform this bridge was built for and the one with the complete read; the
 * other platforms degrade to what their OS exposes.
 *
 * Two rules shaped the design:
 *
 *  · **Sampling is cheap and lazy.** The tick only runs while somebody is
 *    asking (a phone with the page open), and stops after `IDLE_MS` of silence,
 *    so an idle desktop pays nothing. Everything spawned per tick is a small
 *    read (`vm_stat`, `netstat`, `ioreg`, ~40 ms together); the expensive
 *    `top -l 2` only runs while the page is open and at most once a minute.
 *  · **The parsers are pure.** They take command output as text, so the wire
 *    shapes and the arithmetic (rates from cumulative counters, the 1 m–1 h
 *    windows, the downsampling) are pinned by `test/metrics.test.mjs` without
 *    a Mac in the loop.
 */

import os from 'node:os'
import fsp from 'node:fs/promises'
import { execFile } from 'node:child_process'

/** Selectable history windows. Keys are the wire values. */
export const METRIC_RANGE_MS = {
  '1m': 60 * 1000,
  '5m': 5 * 60 * 1000,
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000
}

/** One sample every two seconds while the page is open. */
const TICK_MS = 2000
/** ~66 minutes of history at `TICK_MS`. */
const RING = 2000
/** Points handed back per series; the card draws ~40 dots. */
const RETURN_POINTS = 60
/** Stop sampling this long after the last request. */
const IDLE_MS = 10 * 60 * 1000
/** The battery moves slowly; read it every sixth tick. */
const BATTERY_EVERY = 6
/**
 * The memory leaderboard comes from `top`'s MEM column (macOS prints the
 * process footprint there, the number Activity Monitor calls "Memory").
 * `top -l 1 -n 600 -o mem` costs ~0.8 CPU-seconds, so it runs every 15 s while
 * the process CPU table keeps its 2 s beat from `ps`.
 */
const MEMORY_EVERY_MS = 15000
const CMD_TIMEOUT_MS = 4000
const MAX_BUFFER = 4 * 1024 * 1024

const SERIES_KEYS = [
  'cpu', 'memory', 'gpu', 'diskRead', 'diskWrite', 'netDown', 'netUp', 'battery'
]

function run(file, args, timeoutMs = CMD_TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: MAX_BUFFER, windowsHide: true },
      (error, stdout) => {
        resolve(error === null ? String(stdout ?? '') : '')
      })
  })
}

function num(value, fallback = 0) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return 0
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

// ------------------------------------------------------------------ parsers

/**
 * `vm_stat` → page counts. macOS reports a page count, not bytes; the caller
 * multiplies by the header's page size.
 */
export function parseVmStat(text) {
  const out = { pageSize: 0 }
  const header = /page size of (\d+) bytes/.exec(String(text ?? ''))
  if (header !== null) out.pageSize = num(header[1])
  const keys = {
    'Pages free': 'free',
    'Pages active': 'active',
    'Pages inactive': 'inactive',
    'Pages speculative': 'speculative',
    'Pages wired down': 'wired',
    'Pages purgeable': 'purgeable',
    'File-backed pages': 'fileBacked',
    'Anonymous pages': 'anonymous',
    'Pages occupied by compressor': 'compressed'
  }
  for (const line of String(text ?? '').split('\n')) {
    const match = /^(?:"([^"]+)"|([A-Za-z][^:]*)):\s+(\d+)\.?\s*$/.exec(line.trim())
    if (match === null) continue
    const name = (match[1] ?? match[2] ?? '').trim()
    const slot = keys[name]
    if (slot !== undefined) out[slot] = num(match[3])
  }
  return out
}

/**
 * `netstat -ib` → one entry per interface carrying `<Link#N>` (the row with the
 * counters; the address rows repeat them). The last seven columns are always
 * Ipkts, Ierrs, Ibytes, Opkts, Oerrs, Obytes, Coll, which makes the parse safe
 * against the optional MAC column in between.
 */
export function parseNetstat(text) {
  const rows = []
  for (const line of String(text ?? '').split('\n')) {
    const tokens = line.trim().split(/\s+/)
    if (tokens.length < 9) continue
    if (!/^<Link#\d+>$/.test(tokens[2] ?? '')) continue
    const tail = tokens.slice(-7)
    rows.push({
      name: tokens[0],
      receiveBytes: num(tail[2]),
      sendBytes: num(tail[5])
    })
  }
  return rows
}

/**
 * The interface the rates belong to: `en0` when the Mac has one (Wi-Fi or
 * Ethernet), else the busiest non-loopback link. Summing every interface would
 * count `lo0` against itself twice on every local connection.
 */
export function pickInterface(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return undefined
  const en0 = rows.find((row) => row.name === 'en0')
  if (en0 !== undefined) return en0
  let best
  for (const row of rows) {
    if (String(row.name).startsWith('lo') || String(row.name).startsWith('utun')) continue
    if (best === undefined || row.receiveBytes + row.sendBytes > best.receiveBytes + best.sendBytes) {
      best = row
    }
  }
  return best
}

/** `ioreg -c IOAccelerator` → GPU name, utilisation and allocated memory. */
export function parseGpu(text) {
  const source = String(text ?? '')
  const take = (pattern) => {
    const match = pattern.exec(source)
    return match === null ? 0 : num(match[1])
  }
  const model = /"model"\s*=\s*"([^"]+)"/.exec(source)
  return {
    name: model === null ? '' : model[1],
    usagePct: take(/"Device Utilization %"=(\d+)/),
    rendererPct: take(/"Renderer Utilization %"=(\d+)/),
    vramBytes: take(/"In use system memory"=(\d+)/)
  }
}

/**
 * `ioreg -c IOBlockStorageDriver -k Statistics` → cumulative read/write bytes.
 * Several drivers answer (the boot volume, disk images, external media); the
 * busiest cumulative pair is the boot volume, and mixing them would multiply
 * every byte by the number of mounted images.
 */
export function parseDiskCounters(text) {
  let best
  for (const line of String(text ?? '').split('\n')) {
    if (!line.includes('"Statistics"')) continue
    const read = /"Bytes \(Read\)"=(\d+)/.exec(line)
    const write = /"Bytes \(Write\)"=(\d+)/.exec(line)
    if (read === null && write === null) continue
    const candidate = {
      readBytes: read === null ? 0 : num(read[1]),
      writeBytes: write === null ? 0 : num(write[1])
    }
    if (best === undefined || candidate.readBytes + candidate.writeBytes > best.readBytes + best.writeBytes) {
      best = candidate
    }
  }
  return best
}

/** `pmset -g batt` → charge, the power source and the remaining estimate. */
export function parsePmset(text) {
  const source = String(text ?? '')
  const percent = /(\d+)%/.exec(source)
  const remaining = /(\d+:\d+)\s+remaining/.exec(source)
  return {
    present: source.includes('InternalBattery'),
    percent: percent === null ? 0 : num(percent[1]),
    onAC: source.includes("'AC Power'") || source.includes('AC attached'),
    charging: /;\s*charging;/.test(source) && !/not charging/.test(source),
    remaining: remaining === null ? '' : remaining[1]
  }
}

/**
 * `ioreg -rn AppleSmartBattery` → the battery's health, cycles and the two
 * power readings System Power In (what the machine draws) and Battery Power
 * (positive while discharging). Both are milliwatts.
 */
export function parseSmartBattery(text) {
  const source = String(text ?? '')
  const take = (name) => {
    const match = new RegExp(`"${name}"\\s*=\\s*(-?\\d+)`).exec(source)
    return match === null ? 0 : num(match[1])
  }
  const yes = (name) => new RegExp(`"${name}"\\s*=\\s*Yes`).test(source)
  const design = take('DesignCapacity')
  const nominal = take('NominalChargeCapacity')
  const telemetry = /"PowerTelemetryData"\s*=\s*\{([^}]*)\}/.exec(source)
  const powerIn = telemetry === null ? 0 : num(/"SystemPowerIn"=(\d+)/.exec(telemetry[1])?.[1])
  const batteryPower = telemetry === null ? 0 : num(/"BatteryPower"=(-?\d+)/.exec(telemetry[1])?.[1])
  const adapter = /"Watts"=(\d+)/.exec(source)
  return {
    cycles: take('CycleCount'),
    healthPct: design > 0 && nominal > 0 ? round(nominal * 100 / design, 1) : 0,
    capacityPct: take('MaxCapacity'),
    powerInMw: powerIn,
    batteryPowerMw: batteryPower,
    adapterWatts: adapter === null ? 0 : num(adapter[1]),
    externalConnected: yes('ExternalConnected'),
    charging: yes('IsCharging')
  }
}

/** A readable app name out of an executable path or a full command line. */
export function processName(path) {
  const value = String(path ?? '')
  const app = /([^/]+)\.app\//.exec(value)
  if (app !== null) return app[1]
  const first = value.trim().split(/\s+/)[0] ?? ''
  const parts = first.split('/')
  return parts[parts.length - 1] || first
}

/**
 * `ps` TIME (`0:03.42`, `12:34`, `1-02:03:04`) → cumulative seconds. Two reads
 * of the same pid turn this into an instantaneous CPU share, which is the
 * cheap way to get per-process CPU without paying for `top`'s second sample.
 */
export function parseCpuTime(text) {
  const value = String(text ?? '').trim()
  if (value.length === 0) return 0
  let days = 0
  let rest = value
  const dash = value.indexOf('-')
  if (dash >= 0) {
    days = num(value.slice(0, dash))
    rest = value.slice(dash + 1)
  }
  const parts = rest.split(':')
  if (parts.length === 3) {
    return days * 86400 + num(parts[0]) * 3600 + num(parts[1]) * 60 + num(parts[2])
  }
  if (parts.length === 2) {
    return days * 86400 + num(parts[0]) * 60 + num(parts[1])
  }
  return days * 86400 + num(rest)
}

/**
 * `ps -axo pid=,rss=,time=,command=` (macOS) or the `-eo … ,args=` spelling on
 * Linux → pid, resident bytes, cumulative CPU seconds and a display name.
 * macOS truncates `comm` to 16 columns whatever `-ww` says, so the table is
 * read through the full command line and the name is recovered from its path.
 */
export function parseProcessTable(text) {
  const out = []
  for (const line of String(text ?? '').split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line)
    if (match === null) continue
    const pid = num(match[1])
    if (pid <= 0) continue
    out.push({
      pid,
      bytes: num(match[2]) * 1024,
      cpuSeconds: parseCpuTime(match[3]),
      name: processName(match[4])
    })
  }
  return out
}

/**
 * `top -l 1 -o mem -stats pid,command,mem` → pid + footprint bytes. The
 * command column is truncated to 15 columns, so the display name is looked up
 * from the `ps` table by pid; only the numbers and the pid are trusted here.
 */
export function parseTopMem(text) {
  const out = []
  for (const line of String(text ?? '').split('\n')) {
    const match = /^\s*(\d+)\s+(.+?)\s+(\d+(?:\.\d+)?)([KMG])([+-]?)\s*$/.exec(line)
    if (match === null) continue
    const unit = match[4] === 'G' ? 1024 ** 3 : match[4] === 'M' ? 1024 ** 2 : 1024
    out.push({ pid: num(match[1]), name: match[2].trim(), bytes: num(match[3]) * unit })
  }
  return out
}

/**
 * Combine one app's helper processes into a single row. `ps` and `top` list
 * every executable, so a browser shows up as its main process plus WebContent
 * and GPU helpers; a leaderboard that prints the same name three times is
 * noise. `by` picks the column the list is ranked on ('bytes' or 'power'), and
 * every numeric column is summed so the row still adds up.
 */
export function mergeProcesses(rows, by = 'bytes') {
  const merged = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    const name = String(row?.name ?? '').trim()
    if (name.length === 0) continue
    const current = merged.get(name)
    if (current === undefined) {
      merged.set(name, {
        name,
        bytes: num(row.bytes),
        cpuPct: num(row.cpuPct),
        power: num(row.power),
        count: 1
      })
    } else {
      current.bytes += num(row.bytes)
      current.cpuPct += num(row.cpuPct)
      current.power += num(row.power)
      current.count += 1
    }
  }
  const out = [...merged.values()]
  out.sort((a, b) => (num(b[by]) - num(a[by])) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return out
}

/**
 * The sum of all CPU ticks, plus idle, the way `os.cpus()` reports them. Two
 * consecutive reads are what turn cumulative ticks into a percentage.
 */
export function cpuTicks() {
  return os.cpus().map((cpu) => {
    const t = cpu.times
    return {
      total: t.user + t.nice + t.sys + t.idle + t.irq,
      idle: t.idle,
      user: t.user + t.nice,
      system: t.sys + t.irq
    }
  })
}

/** Usage between two tick arrays: overall, by kind, and per core. */
export function cpuUsage(previous, next) {
  if (!Array.isArray(previous) || !Array.isArray(next) || previous.length !== next.length || next.length === 0) {
    return undefined
  }
  const perCore = []
  let total = 0
  let idle = 0
  let user = 0
  let system = 0
  for (let i = 0; i < next.length; i++) {
    const delta = next[i].total - previous[i].total
    if (!(delta > 0)) {
      perCore.push(0)
      continue
    }
    const dIdle = Math.max(0, next[i].idle - previous[i].idle)
    perCore.push(round((delta - dIdle) * 100 / delta, 1))
    total += delta
    idle += dIdle
    user += Math.max(0, next[i].user - previous[i].user)
    system += Math.max(0, next[i].system - previous[i].system)
  }
  return {
    usagePct: total > 0 ? round((total - idle) * 100 / total, 1) : 0,
    userPct: total > 0 ? round(user * 100 / total, 1) : 0,
    systemPct: total > 0 ? round(system * 100 / total, 1) : 0,
    perCore
  }
}

/** Average `values` into at most `maxPoints` buckets, two decimals kept. */
export function downsample(values, maxPoints = RETURN_POINTS) {
  const source = Array.isArray(values) ? values : []
  if (source.length <= maxPoints) return source.map((value) => round(value))
  const out = []
  const bucket = source.length / maxPoints
  for (let i = 0; i < maxPoints; i++) {
    const start = Math.floor(i * bucket)
    const end = Math.max(start + 1, Math.floor((i + 1) * bucket))
    let sum = 0
    let count = 0
    for (let j = start; j < end && j < source.length; j++) {
      sum += source[j]
      count += 1
    }
    out.push(count > 0 ? round(sum / count) : 0)
  }
  return out
}

// ------------------------------------------------------------- collection

async function readText(path) {
  try {
    return await fsp.readFile(path, 'utf8')
  } catch {
    return ''
  }
}

async function diskSpace(path) {
  try {
    const stat = await fsp.statfs(path)
    return {
      totalBytes: Number(stat.blocks) * Number(stat.bsize),
      freeBytes: Number(stat.bavail) * Number(stat.bsize)
    }
  } catch {
    return undefined
  }
}

/**
 * The machine's memory the way this bridge reports it everywhere (`control.host`
 * and `control.metrics`): App + Wired + Compressed on macOS, so the settings
 * row and the monitor page print the same number. `total - free` is what
 * `os.freemem()` suggests and it reads as "97% used" on a healthy Mac, because
 * macOS spends idle memory on file cache.
 */
export async function systemMemory() {
  const total = os.totalmem()
  if (process.platform === 'darwin') {
    const vm = parseVmStat(await run('vm_stat', []))
    if (vm.pageSize > 0 && num(vm.anonymous) > 0) {
      const memory = memoryFromPages(vm, total)
      return { totalBytes: total, freeBytes: memory.freeBytes, usedBytes: memory.usedBytes }
    }
  }
  if (process.platform === 'linux') {
    const memory = memoryFromMeminfo(await readText('/proc/meminfo'), total)
    return { totalBytes: total, freeBytes: memory.freeBytes, usedBytes: memory.usedBytes }
  }
  const free = os.freemem()
  return { totalBytes: total, freeBytes: free, usedBytes: Math.max(0, total - free) }
}

/** macOS: the full read, one small process per fact. */
async function collectDarwin(state) {
  const [vmText, netText, gpuText, diskText, batteryText, smartText] = await Promise.all([
    run('vm_stat', []),
    run('netstat', ['-ibn']),
    run('ioreg', ['-r', '-d', '1', '-c', 'IOAccelerator']),
    run('ioreg', ['-r', '-c', 'IOBlockStorageDriver', '-k', 'Statistics', '-d', '1']),
    state.readBattery ? run('pmset', ['-g', 'batt']) : Promise.resolve(''),
    state.readBattery ? run('ioreg', ['-rn', 'AppleSmartBattery']) : Promise.resolve('')
  ])
  const space = await diskSpace(os.homedir())
  const vm = parseVmStat(vmText)
  const memory = memoryFromPages(vm, os.totalmem())
  const gpu = parseGpu(gpuText)
  const disk = parseDiskCounters(diskText)
  const net = pickInterface(parseNetstat(netText))
  const battery = state.readBattery
    ? batteryFrom(parsePmset(batteryText), parseSmartBattery(smartText))
    : undefined
  return {
    memory,
    gpu,
    diskCounters: disk,
    diskSpace: space,
    network: net === undefined ? undefined : {
      iface: net.name,
      receivedBytes: net.receiveBytes,
      sentBytes: net.sendBytes
    },
    battery
  }
}

/** Linux: /proc gives everything but the GPU. */
async function collectLinux(state) {
  const [memText, netText, diskText] = await Promise.all([
    readText('/proc/meminfo'),
    readText('/proc/net/dev'),
    readText('/proc/diskstats')
  ])
  const space = await diskSpace(os.homedir())
  const memory = memoryFromMeminfo(memText, os.totalmem())
  const network = networkFromProc(netText)
  return {
    memory,
    diskCounters: diskCountersFromProc(diskText),
    diskSpace: space,
    network,
    battery: undefined
  }
}

async function collectWindows() {
  const total = os.totalmem()
  const free = os.freemem()
  return {
    memory: {
      totalBytes: total,
      usedBytes: Math.max(0, total - free),
      appBytes: Math.max(0, total - free),
      wiredBytes: 0,
      compressedBytes: 0,
      cachedBytes: 0,
      freeBytes: free
    },
    diskCounters: undefined,
    diskSpace: await diskSpace(os.homedir()),
    network: undefined,
    battery: undefined
  }
}

async function collectRaw(platform, state) {
  const base = {
    at: Date.now(),
    ticks: cpuTicks(),
    memory: undefined,
    gpu: undefined,
    diskCounters: undefined,
    diskSpace: undefined,
    network: undefined,
    battery: undefined
  }
  const extra = platform === 'darwin'
    ? await collectDarwin(state)
    : platform === 'linux'
      ? await collectLinux(state)
      : await collectWindows()
  return { ...base, ...extra }
}

function batteryFrom(pmset, smart) {
  const onAC = pmset.onAC || smart.externalConnected
  const watts = onAC ? smart.powerInMw / 1000 : Math.abs(smart.batteryPowerMw) / 1000
  return {
    present: pmset.present,
    percent: pmset.percent || smart.capacityPct,
    onAC,
    charging: pmset.charging || smart.charging,
    remaining: pmset.remaining,
    watts: round(watts, 1),
    adapterWatts: smart.adapterWatts,
    healthPct: smart.healthPct,
    cycles: smart.cycles
  }
}

/**
 * Activity Monitor's split: App (anonymous), Wired, Compressed. Cached files
 * and free pages are reported separately because the composition ring draws
 * them; `usedBytes` counts the first three, which is what the menu bar means by
 * "memory used".
 */
function memoryFromPages(vm, totalBytes) {
  const page = vm.pageSize > 0 ? vm.pageSize : 4096
  const appBytes = Math.max(0, num(vm.anonymous) * page)
  const wiredBytes = Math.max(0, num(vm.wired) * page)
  const compressedBytes = Math.max(0, num(vm.compressed) * page)
  const cachedBytes = Math.max(0, num(vm.fileBacked) * page)
  const usedBytes = Math.min(totalBytes, appBytes + wiredBytes + compressedBytes)
  return {
    totalBytes,
    usedBytes,
    appBytes,
    wiredBytes,
    compressedBytes,
    cachedBytes,
    // Cached files are "not used" but are not free either. The composition ring
    // draws used + cached + free, so free must exclude the cache or the wedges
    // sum past the machine's total (observed on device: 43 GB of 36 GB).
    freeBytes: Math.max(0, totalBytes - usedBytes - cachedBytes)
  }
}

function memoryFromMeminfo(text, totalBytes) {
  const take = (name) => {
    const match = new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(String(text ?? ''))
    return match === null ? 0 : num(match[1]) * 1024
  }
  const available = take('MemAvailable')
  const cached = take('Cached') + take('Buffers') + take('SReclaimable')
  const usedBytes = Math.max(0, totalBytes - available)
  return {
    totalBytes,
    usedBytes,
    appBytes: Math.max(0, usedBytes - cached),
    wiredBytes: 0,
    compressedBytes: take('SwapCached'),
    cachedBytes: cached,
    freeBytes: Math.max(0, available - cached)
  }
}

function networkFromProc(text) {
  let best
  for (const line of String(text ?? '').split('\n')) {
    const match = /^\s*([a-z0-9._-]+):\s*(.*)$/i.exec(line)
    if (match === null) continue
    const name = match[1]
    if (name === 'lo') continue
    const fields = match[2].trim().split(/\s+/)
    const received = num(fields[0])
    const sent = num(fields[8])
    if (best === undefined || received + sent > best.receivedBytes + best.sentBytes) {
      best = { iface: name, receivedBytes: received, sentBytes: sent }
    }
  }
  return best
}

function diskCountersFromProc(text) {
  let readBytes = 0
  let writeBytes = 0
  let found = false
  for (const line of String(text ?? '').split('\n')) {
    const fields = line.trim().split(/\s+/)
    if (fields.length < 14) continue
    const name = fields[2]
    if (/^(loop|ram|dm-)/.test(name)) continue
    readBytes += num(fields[5]) * 512
    writeBytes += num(fields[9]) * 512
    found = true
  }
  return found ? { readBytes, writeBytes } : undefined
}

// --------------------------------------------------------------- sampler

/**
 * The ring of samples plus the snapshot the wire returns.
 *
 * The sampler owns no host service: it is a process-local observer, which is
 * why it lives in the bridge rather than behind `ctx`. It starts its interval
 * on the first request, samples every `TICK_MS`, stops after `IDLE_MS` of no
 * requests, and hands back both the latest reading and a downsampled history
 * for the requested window.
 */
export class MetricsSampler {
  constructor({ platform = process.platform, tickMs = TICK_MS, now = Date.now,
    collect = collectRaw } = {}) {
    this.platform = platform
    this.tickMs = tickMs
    this.now = now
    this.collect = collect
    this.timer = undefined
    this.busy = false
    this.stopped = false
    this.lastRequestAt = 0
    this.lastTickAt = 0
    this.tickCount = 0
    this.previousCounters = undefined
    this.history = []
    this.latest = undefined
    this.processes = {
      memory: [], memoryTotal: 0, memoryAt: 0,
      cpu: [], energy: [], energyUnit: 'cpu', at: 0
    }
    this.processesBusy = false
    this.memoryBusy = false
    /** pid → cumulative CPU seconds from the previous `ps` read. */
    this.processCpu = new Map()
    /** pid → app name from the latest `ps` read, for `top`'s truncated rows. */
    this.processNames = new Map()
    this.processesAt = 0
    /** The last footprint-ranked table (`top`), refreshed on its own, slower beat. */
    this.memoryTable = { items: [], totalBytes: 0, at: 0 }
  }

  start() {
    this.stopped = false
    if (this.timer !== undefined) return
    this.timer = setInterval(() => {
      this.tick().catch(() => {})
    }, this.tickMs)
    this.timer.unref?.()
  }

  stop() {
    this.stopped = true
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /** One sample. Skips silently while the previous one is still running. */
  async tick(force = false) {
    if (this.busy) return this.latest
    if (!force && this.lastRequestAt > 0 && this.now() - this.lastRequestAt > IDLE_MS) {
      this.stop()
      return this.latest
    }
    this.busy = true
    try {
      this.tickCount += 1
      const readBattery = this.tickCount % BATTERY_EVERY === 1
      const raw = await this.collect(this.platform, { readBattery, at: this.now() })
      this.latest = this.assemble(raw)
      this.history.push(this.pointOf(this.latest))
      if (this.history.length > RING) this.history.splice(0, this.history.length - RING)
      this.lastTickAt = this.latest.at
      this.refreshProcesses()
      return this.latest
    } finally {
      this.busy = false
    }
  }

  /**
   * `control.metrics`. The first call in a quiet period samples immediately so
   * the page has numbers on its first frame instead of an empty shell.
   */
  async snapshot(params = {}) {
    this.lastRequestAt = this.now()
    // A page that reopens after the sampler idled out must not paint the last
    // reading from ten minutes ago as if it were current.
    if (this.latest === undefined || this.now() - this.latest.at > this.tickMs * 2) {
      await this.tick(true)
    }
    this.start()
    const range = Object.prototype.hasOwnProperty.call(METRIC_RANGE_MS, params?.range)
      ? String(params.range)
      : '1m'
    const from = this.now() - METRIC_RANGE_MS[range]
    return {
      at: this.latest?.at ?? this.now(),
      range,
      windowMs: METRIC_RANGE_MS[range],
      system: this.latest?.system ?? {},
      cpu: this.latest?.cpu ?? {},
      memory: this.latest?.memory ?? {},
      gpu: this.latest?.gpu ?? {},
      disk: this.latest?.disk ?? {},
      network: this.latest?.network ?? {},
      battery: this.latest?.battery ?? {},
      processes: this.processes,
      series: this.series(from)
    }
  }

  /** The latest sample, with rates derived from the previous counters. */
  assemble(raw) {
    const at = num(raw.at, this.now())
    const previous = this.previousCounters
    const seconds = previous === undefined ? 0 : Math.max(0, (at - previous.at) / 1000)
    // A rate is only meaningful across a short interval: after a gap (the
    // sampler idled out, the machine slept) the counters' delta is an average
    // of minutes and would read as a phantom spike or a phantom silence.
    const live = seconds >= 0.2 && seconds <= 30
    const usage = cpuUsage(previous?.ticks, raw.ticks)
    const memory = raw.memory ?? {}
    const totalBytes = num(memory.totalBytes, os.totalmem())
    const usedBytes = num(memory.usedBytes, Math.max(0, totalBytes - os.freemem()))
    const totalDisk = num(raw.diskSpace?.totalBytes)
    const freeDisk = num(raw.diskSpace?.freeBytes)
    const diskCounters = raw.diskCounters ?? previous?.diskCounters
    const diskRead = previous?.diskCounters !== undefined && raw.diskCounters !== undefined && live
      ? Math.max(0, (raw.diskCounters.readBytes - previous.diskCounters.readBytes) / seconds)
      : 0
    const diskWrite = previous?.diskCounters !== undefined && raw.diskCounters !== undefined && live
      ? Math.max(0, (raw.diskCounters.writeBytes - previous.diskCounters.writeBytes) / seconds)
      : 0
    const net = raw.network ?? previous?.network
    const netDown = previous?.network !== undefined && raw.network !== undefined && live
      ? Math.max(0, (raw.network.receivedBytes - previous.network.receivedBytes) / seconds)
      : 0
    const netUp = previous?.network !== undefined && raw.network !== undefined && live
      ? Math.max(0, (raw.network.sentBytes - previous.network.sentBytes) / seconds)
      : 0
    const battery = raw.battery ?? this.latest?.battery ?? { present: false }
    this.previousCounters = {
      at,
      ticks: raw.ticks,
      diskCounters: raw.diskCounters,
      network: raw.network,
      battery
    }
    const loads = os.loadavg()
    return {
      at,
      system: {
        hostname: os.hostname(),
        platform: this.platform,
        arch: process.arch,
        cpuModel: os.cpus()[0]?.model ?? '',
        cores: os.cpus().length,
        uptimeSeconds: Math.trunc(os.uptime())
      },
      cpu: {
        usagePct: usage?.usagePct ?? 0,
        userPct: usage?.userPct ?? 0,
        systemPct: usage?.systemPct ?? 0,
        perCore: usage?.perCore ?? [],
        coreCount: os.cpus().length,
        load1: round(loads[0] ?? 0, 2),
        load5: round(loads[1] ?? 0, 2),
        load15: round(loads[2] ?? 0, 2)
      },
      memory: {
        totalBytes,
        usedBytes,
        usedPct: totalBytes > 0 ? round(usedBytes * 100 / totalBytes, 1) : 0,
        appBytes: num(memory.appBytes),
        wiredBytes: num(memory.wiredBytes),
        compressedBytes: num(memory.compressedBytes),
        cachedBytes: num(memory.cachedBytes),
        freeBytes: num(memory.freeBytes, Math.max(0, totalBytes - usedBytes))
      },
      gpu: {
        name: raw.gpu?.name ?? this.latest?.gpu?.name ?? '',
        usagePct: num(raw.gpu?.usagePct),
        rendererPct: num(raw.gpu?.rendererPct),
        vramBytes: num(raw.gpu?.vramBytes)
      },
      disk: {
        path: os.homedir(),
        totalBytes: totalDisk,
        freeBytes: freeDisk,
        usedPct: totalDisk > 0 ? round((totalDisk - freeDisk) * 100 / totalDisk, 1) : 0,
        readBytesPerSec: round(diskRead, 0),
        writeBytesPerSec: round(diskWrite, 0),
        readBytes: num(diskCounters?.readBytes),
        writtenBytes: num(diskCounters?.writeBytes)
      },
      network: {
        iface: net?.iface ?? '',
        downBytesPerSec: round(netDown, 0),
        upBytesPerSec: round(netUp, 0),
        receivedBytes: num(net?.receivedBytes),
        sentBytes: num(net?.sentBytes)
      },
      battery
    }
  }

  pointOf(sample) {
    return {
      at: sample.at,
      cpu: sample.cpu.usagePct,
      memory: sample.memory.usedPct,
      gpu: sample.gpu.usagePct,
      diskRead: sample.disk.readBytesPerSec,
      diskWrite: sample.disk.writeBytesPerSec,
      netDown: sample.network.downBytesPerSec,
      netUp: sample.network.upBytesPerSec,
      battery: sample.battery.present === true ? sample.battery.percent : 0
    }
  }

  series(from) {
    const out = {}
    for (const key of SERIES_KEYS) {
      const values = []
      for (const point of this.history) {
        if (point.at >= from) values.push(num(point[key]))
      }
      out[key] = downsample(values, RETURN_POINTS)
    }
    return out
  }

  /**
   * The process tables.
   *
   * Energy comes from two `ps` reads of each pid's cumulative CPU time, not
   * from `top`: `top`'s POWER column is just the CPU share on Apple Silicon
   * anyway, and `ps` costs ~40 ms, so the energy leaderboard moves every two
   * seconds. Watts stay an estimate: a process's share of the whole core
   * budget times the machine's own draw.
   *
   * Memory comes from `top`'s MEM column, which is the process footprint —
   * the number Activity Monitor prints, and the one the desktop monitor the
   * user compared against shows (ControlCenter at ~4 GB, not the ~350 MB RSS
   * claims). `top -l 1 -n 600 -o mem` costs ~0.8 CPU-seconds, so it runs on a
   * 15 s beat of its own; `ps` supplies the names (top truncates them).
   */
  refreshProcesses() {
    if (this.processesBusy) return
    this.processesBusy = true
    this.readProcesses().catch(() => {}).finally(() => {
      this.processesBusy = false
    })
  }

  async readProcesses() {
    const args = this.platform === 'darwin'
      ? ['-axo', 'pid=,rss=,time=,command=']
      : ['-eo', 'pid=,rss=,time=,args=']
    const text = await run('ps', args)
    const rows = parseProcessTable(text)
    const at = this.now()
    const elapsed = this.processesAt > 0 ? (at - this.processesAt) / 1000 : 0
    const current = new Map()
    const names = new Map()
    const cpuNow = []
    for (const row of rows) {
      const previous = this.processCpu.get(row.pid)
      const delta = previous === undefined ? 0 : Math.max(0, row.cpuSeconds - previous)
      current.set(row.pid, row.cpuSeconds)
      names.set(row.pid, row.name)
      cpuNow.push({
        name: row.name,
        bytes: row.bytes,
        cpuPct: elapsed >= 0.2 ? delta * 100 / elapsed : 0
      })
    }
    this.processCpu = current
    this.processNames = names
    this.processesAt = at
    const systemWatts = num(this.latest?.battery?.watts)
    const cores = Math.max(1, os.cpus().length)
    const rankedCpu = mergeProcesses(cpuNow, 'cpuPct').filter((row) => row.cpuPct > 0.05)
    // The CPU page shows more rows than the energy card, and the process
    // count is part of the reading ("ZCode 43" in a desktop monitor's list).
    const cpuApps = rankedCpu.slice(0, 12).map((row) => ({
      name: row.name,
      cpuPct: round(row.cpuPct, 1),
      count: row.count
    }))
    const energy = rankedCpu.slice(0, 6).map((row) => ({
      name: row.name,
      cpuPct: round(row.cpuPct, 1),
      power: systemWatts > 0
        ? round(row.cpuPct * systemWatts / (cores * 100), 2)
        : round(row.cpuPct, 1)
    }))
    // Until the first `top` read lands (or on a platform without it), the
    // resident-size table is the honest fallback.
    if (this.memoryTable.items.length === 0) {
      const memory = mergeProcesses(cpuNow, 'bytes')
      let total = 0
      for (const row of memory) total += row.bytes
      // `at: 0` asks for a real `top` read on the next pass instead of
      // parking the RSS fallback for a full MEMORY_EVERY_MS.
      this.memoryTable = { items: memory, totalBytes: total, at: 0 }
    }
    this.processes = {
      memory: this.memoryTable.items.slice(0, 6).map((row) => ({ name: row.name, bytes: row.bytes })),
      memoryTotal: this.memoryTable.totalBytes,
      memoryAt: this.memoryTable.at,
      cpu: cpuApps,
      energy,
      energyUnit: systemWatts > 0 ? 'power' : 'cpu',
      at
    }
    if (this.platform === 'darwin' && at - this.memoryTable.at >= MEMORY_EVERY_MS) {
      this.refreshMemory().catch(() => {})
    }
  }

  /** `top`'s footprint table, merged per app. */
  async refreshMemory() {
    if (this.memoryBusy) return
    this.memoryBusy = true
    try {
      const text = await run('top', ['-l', '1', '-n', '600', '-o', 'mem',
        '-stats', 'pid,command,mem'], 8000)
      const rows = parseTopMem(text)
      if (rows.length === 0) return
      const items = []
      for (const row of rows) {
        items.push({
          name: this.processNames.get(row.pid) ?? processName(row.name),
          bytes: row.bytes
        })
      }
      const merged = mergeProcesses(items, 'bytes')
      let total = 0
      for (const row of merged) total += row.bytes
      this.memoryTable = { items: merged, totalBytes: total, at: this.now() }
      this.processes = {
        ...this.processes,
        memory: merged.slice(0, 6).map((row) => ({ name: row.name, bytes: row.bytes })),
        memoryTotal: total,
        memoryAt: this.memoryTable.at
      }
    } finally {
      this.memoryBusy = false
    }
  }
}
