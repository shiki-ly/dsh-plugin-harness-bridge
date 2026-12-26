import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { probeListenerPorts } from './ports.mjs'

/** Errors that carry a wire code, mirroring WorkspaceError. */
export class RunError extends Error {
  constructor(code, message, data) {
    super(message)
    this.name = 'RunError'
    this.code = code
    if (data !== undefined) this.data = data
  }
}

const MAX_COMMAND_CHARS = 8192
const MAX_LABEL_CHARS = 120
const MAX_ENV_ENTRIES = 32
const DEFAULT_DENY_COMMANDS = ['sudo', 'shutdown', 'reboot', 'halt', 'poweroff', 'mkfs']

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** A token-level deny match, so `echo sudo` stays legal but `sudo ls` does not. */
function deniedByPattern(command, pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) return false
  return new RegExp(`(^|[\\s;&|()])${escapeRegExp(pattern)}($|[\\s;&|()])`).test(command)
}

export function assertCommandAllowed(command, patterns = DEFAULT_DENY_COMMANDS) {
  const text = String(command ?? '')
  // `rm -rf /` (or -fr) has flags between the command and the root target.
  if (/(^|[\s;&|])rm\s+-(?=[A-Za-z]*r)(?=[A-Za-z]*f)[A-Za-z]+\s+\/(?:\s|$)/.test(text)) {
    throw new RunError('run/command-denied', 'this command is on the bridge deny list', { pattern: 'rm -rf /' })
  }
  for (const pattern of Array.isArray(patterns) ? patterns : DEFAULT_DENY_COMMANDS) {
    if (deniedByPattern(text, pattern)) {
      throw new RunError('run/command-denied', `「${pattern}」is on the bridge deny list`, { pattern })
    }
  }
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(number)))
}

function sanitizeEnv(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new RunError('run/invalid-env', 'env must be an object of string values')
  }
  const out = {}
  let count = 0
  for (const [key, raw] of Object.entries(value)) {
    if (count >= MAX_ENV_ENTRIES) break
    if (typeof key !== 'string' || key.length === 0 || key.includes('\u0000') || key.includes('=')) {
      throw new RunError('run/invalid-env', 'env keys must be non-empty and must not contain = or NUL')
    }
    const text = String(raw ?? '')
    if (text.includes('\u0000')) throw new RunError('run/invalid-env', `env ${key} contains a NUL byte`)
    out[key] = text
    count += 1
  }
  return out
}

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8')
}

/** Single-quoted shell word; a literal quote becomes `'\''`. */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/**
 * The host shell returns no pid, so the bash that runs the command writes its
 * own `$$` to a bridge-owned file first. Port probing walks that pid's
 * descendants; the user-visible command text never changes.
 */
export function wrapWithPidCapture(command, pidFile) {
  if (typeof pidFile !== 'string' || pidFile.length === 0) return command
  return `printf '%s' "$$" > ${shellQuote(pidFile)} 2>/dev/null; ${command}`
}

/**
 * Bridge-owned command registry over `ctx.shell`. Output is read through the
 * non-consuming offset readers, retained in a bounded ring for late callers,
 * and broadcast as `run.output` / `run.state` frames.
 */
export class RunManager {
  constructor({
    getShell,
    onEvent = () => {},
    maxRuns = 20,
    maxBufferedBytes = 512 * 1024,
    pollMs = 120,
    defaultTimeoutMs = 10 * 60 * 1000,
    maxTimeoutMs = 30 * 60 * 1000,
    denyPatterns = DEFAULT_DENY_COMMANDS,
    pidDir = '',
    capturePid = true,
    probePorts = probeListenerPorts
  } = {}) {
    this.getShell = typeof getShell === 'function' ? getShell : () => undefined
    this.onEvent = typeof onEvent === 'function' ? onEvent : () => {}
    this.maxRuns = Math.max(1, Number(maxRuns) || 20)
    this.maxBufferedBytes = Math.max(4096, Number(maxBufferedBytes) || 512 * 1024)
    this.pollMs = Math.max(30, Number(pollMs) || 120)
    this.defaultTimeoutMs = Math.max(1000, Number(defaultTimeoutMs) || 10 * 60 * 1000)
    this.maxTimeoutMs = Math.max(this.defaultTimeoutMs, Number(maxTimeoutMs) || 30 * 60 * 1000)
    this.denyPatterns = Array.isArray(denyPatterns) && denyPatterns.length > 0 ? denyPatterns : DEFAULT_DENY_COMMANDS
    this.pidDir = capturePid === true && typeof pidDir === 'string' && pidDir.length > 0 ? pidDir : ''
    this.probePorts = typeof probePorts === 'function' ? probePorts : probeListenerPorts
    this.runs = new Map()
    this.closed = false
  }

  async start({ command, workdir, label, env, timeoutMs } = {}) {
    if (this.closed) throw new RunError('run/unavailable', 'the run manager is closed')
    const shell = this.getShell()
    if (shell === undefined || typeof shell.resolve !== 'function' || typeof shell.execute !== 'function') {
      throw new RunError('run/unavailable', 'the host does not expose a shell executor')
    }
    const text = String(command ?? '').trim()
    if (text.length === 0) throw new RunError('run/invalid-command', 'command must not be empty')
    if (text.length > MAX_COMMAND_CHARS) throw new RunError('run/invalid-command', 'command is too long')
    assertCommandAllowed(text, this.denyPatterns)
    const timeout = clampNumber(timeoutMs, this.defaultTimeoutMs, 1000, this.maxTimeoutMs)
    const safeEnv = sanitizeEnv(env)
    const id = `run-${crypto.randomUUID().slice(0, 8)}`
    const pidPath = this.pidDir.length > 0 ? path.join(this.pidDir, `${id}.pid`) : ''
    if (pidPath.length > 0) {
      await fsp.mkdir(this.pidDir, { recursive: true, mode: 0o700 }).catch(() => {})
    }
    let execution
    try {
      const spec = shell.resolve({
        command: wrapWithPidCapture(text, pidPath),
        workdir,
        timeoutMs: timeout,
        onExpiry: 'kill',
        ...(safeEnv === undefined ? {} : { env: safeEnv })
      })
      execution = await shell.execute(spec)
    } catch (error) {
      if (error instanceof RunError) throw error
      throw new RunError('run/spawn-failed', String(error?.message ?? error))
    }
    const record = {
      id,
      command: text,
      label: String(label ?? '').trim().slice(0, MAX_LABEL_CHARS) || text.slice(0, MAX_LABEL_CHARS),
      workdir: String(workdir ?? ''),
      timeoutMs: timeout,
      execution,
      pid: null,
      pidPath,
      status: 'running',
      exitCode: null,
      signal: null,
      startedAt: Date.now(),
      finishedAt: 0,
      offsets: { stdout: 0, stderr: 0 },
      chunks: [],
      total: 0,
      earliest: 0,
      retainedBytes: 0,
      lossy: false,
      spills: {},
      settled: false,
      timer: undefined
    }
    this.runs.set(id, record)
    const timer = setInterval(() => this.pump(record, true), this.pollMs)
    timer.unref?.()
    record.timer = timer
    Promise.resolve(execution.done).then(() => this.settle(record), () => this.settle(record))
    this.pump(record, true)
    if (pidPath.length > 0) {
      // The wrapper writes the pid before the user command starts; two quick
      // reads cover a slow interpreter without holding the run open.
      for (const delay of [60, 400]) {
        const pidTimer = setTimeout(() => { this.readPid(record).catch(() => {}) }, delay)
        pidTimer.unref?.()
      }
    }
    return this.view(record)
  }

  /** Read the pid file once; `record.pid` caches the first positive value. */
  async readPid(record) {
    if (record.pid !== null) return record.pid
    if (typeof record.pidPath !== 'string' || record.pidPath.length === 0) return null
    try {
      const text = await fsp.readFile(record.pidPath, 'utf8')
      const pid = Number(text.trim())
      if (Number.isInteger(pid) && pid > 0) {
        record.pid = pid
        return pid
      }
    } catch {
      // The command may already have exited; a later read (or settle) retries.
    }
    return null
  }

  /** Poll briefly for the pid file, so a caller can ask right after start. */
  async resolvePid(record, waitMs = 1200) {
    const deadline = Date.now() + Math.max(0, waitMs)
    let pid = await this.readPid(record)
    while (pid === null && Date.now() < deadline) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 50)
        timer.unref?.()
      })
      pid = await this.readPid(record)
    }
    return pid
  }

  /**
   * Listening TCP ports owned by this run's process tree. Returns
   * `supported:false` when the host has no port probe; a run that never
   * produced a pid (for example a host-reported job) is not queryable here.
   */
  async ports(runId, { waitMs = 1200 } = {}) {
    const record = this.get(runId)
    const pid = await this.resolvePid(record, waitMs)
    if (pid === null) {
      return {
        runId: record.id,
        pid: null,
        status: record.status,
        ports: [],
        supported: false,
        alive: record.status === 'running',
        method: '',
        error: 'pid was not captured for this run'
      }
    }
    let probed
    try {
      probed = await this.probePorts(pid)
    } catch (error) {
      probed = { pid, alive: false, ports: [], supported: false, method: '', error: String(error?.message ?? error) }
    }
    return { runId: record.id, status: record.status, ...probed }
  }

  append(record, channel, text, lossy, spillPath) {
    if (text.length === 0) return undefined
    const chunk = {
      at: record.total,
      channel,
      text,
      ...(lossy === true ? { gapBefore: true } : {})
    }
    record.chunks.push(chunk)
    const bytes = byteLength(text)
    record.total += bytes
    record.retainedBytes += bytes
    if (typeof spillPath === 'string' && spillPath.length > 0) record.spills[channel] = spillPath
    return chunk
  }

  pump(record, emit) {
    if (record.execution === undefined) return
    const chunks = []
    const readers = record.execution.observed
    for (const channel of ['stdout', 'stderr']) {
      const reader = readers?.[channel]
      if (reader === undefined || typeof reader.readFrom !== 'function') continue
      let read
      try {
        read = reader.readFrom(record.offsets[channel] ?? 0)
      } catch {
        continue
      }
      if (read === undefined || typeof read.text !== 'string') continue
      record.offsets[channel] = Number.isSafeInteger(read.nextOffset) ? read.nextOffset : record.offsets[channel]
      const chunk = this.append(record, channel, read.text, read.lossy, read.spillPath)
      if (chunk !== undefined) chunks.push(chunk)
    }
    this.trim(record)
    if (emit === true && chunks.length > 0) {
      this.onEvent({
        kind: 'run.output',
        runId: record.id,
        chunks,
        next: record.total,
        lossy: record.lossy
      })
    }
  }

  trim(record) {
    while (record.retainedBytes > this.maxBufferedBytes && record.chunks.length > 0) {
      const removed = record.chunks.shift()
      record.retainedBytes -= byteLength(removed.text)
      record.earliest = record.chunks.length > 0 ? record.chunks[0].at : record.total
      record.lossy = true
    }
  }

  settle(record) {
    if (record.settled) return
    record.settled = true
    if (record.timer !== undefined) clearInterval(record.timer)
    record.timer = undefined
    this.pump(record, true)
    const execution = record.execution
    record.exitCode = Number.isInteger(execution?.exitCode) ? execution.exitCode : null
    record.signal = typeof execution?.signal === 'string' ? execution.signal : null
    record.status = execution?.status === 'killed' || record.signal !== null
      ? 'killed'
      : (record.exitCode === 0 ? 'completed' : 'failed')
    record.finishedAt = Date.now()
    if (record.pid === null && typeof record.pidPath === 'string' && record.pidPath.length > 0) {
      try {
        const pid = Number(fs.readFileSync(record.pidPath, 'utf8').trim())
        if (Number.isInteger(pid) && pid > 0) record.pid = pid
      } catch {
        // No pid file means the wrapper never ran; leave `pid` null.
      }
    }
    if (typeof record.pidPath === 'string' && record.pidPath.length > 0) {
      fsp.unlink(record.pidPath).catch(() => {})
    }
    this.onEvent({
      kind: 'run.state',
      runId: record.id,
      status: record.status,
      exitCode: record.exitCode,
      signal: record.signal,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      durationMs: record.finishedAt - record.startedAt
    })
    this.evict()
  }

  evict() {
    if (this.runs.size <= this.maxRuns) return
    for (const [id, record] of this.runs) {
      if (this.runs.size <= this.maxRuns) break
      if (record.settled) this.runs.delete(id)
    }
  }

  view(record) {
    return {
      runId: record.id,
      command: record.command,
      label: record.label,
      workdir: record.workdir,
      status: record.status,
      exitCode: record.exitCode,
      signal: record.signal,
      pid: record.pid,
      startedAt: record.startedAt,
      ...(record.finishedAt > 0 ? { finishedAt: record.finishedAt, durationMs: record.finishedAt - record.startedAt } : {}),
      timeoutMs: record.timeoutMs,
      output: { total: record.total, earliest: record.earliest },
      spillPaths: Object.values(record.spills)
    }
  }

  list() {
    return [...this.runs.values()].sort((left, right) => right.startedAt - left.startedAt).map((record) => this.view(record))
  }

  get(runId) {
    const id = String(runId ?? '')
    const record = this.runs.get(id)
    if (record === undefined) throw new RunError('run/not-found', 'run not found or already evicted', { runId: id })
    return record
  }

  logs(runId, from = 0, maxBytes = 256 * 1024) {
    const record = this.get(runId)
    const start = Number.isSafeInteger(from) && from >= 0 ? from : 0
    const limit = clampNumber(maxBytes, 256 * 1024, 1024, 1024 * 1024)
    const chunks = []
    let bytes = 0
    let truncated = false
    for (const chunk of record.chunks) {
      const length = byteLength(chunk.text)
      if (chunk.at + length <= start) continue
      if (bytes + length > limit) { truncated = true; break }
      chunks.push(chunk)
      bytes += length
    }
    return {
      runId: record.id,
      chunks,
      next: record.total,
      earliest: record.earliest,
      lossy: start < record.earliest,
      truncated,
      status: record.status,
      exitCode: record.exitCode,
      signal: record.signal,
      pid: record.pid,
      startedAt: record.startedAt,
      ...(record.finishedAt > 0 ? { finishedAt: record.finishedAt, durationMs: record.finishedAt - record.startedAt } : {}),
      spillPaths: Object.values(record.spills)
    }
  }

  kill(runId) {
    const record = this.get(runId)
    if (record.settled) return { runId: record.id, requested: false, status: record.status }
    const requested = record.execution?.kill?.() === true
    return { runId: record.id, requested, status: record.status }
  }

  close() {
    this.closed = true
    for (const record of this.runs.values()) {
      if (record.timer !== undefined) clearInterval(record.timer)
      record.timer = undefined
      if (!record.settled) {
        try { record.execution?.kill?.() } catch {}
      }
      if (typeof record.pidPath === 'string' && record.pidPath.length > 0) {
        fsp.unlink(record.pidPath).catch(() => {})
      }
    }
    this.runs.clear()
  }
}

/** A push-backed async iterable used as a typert stream uplink. */
export class UplinkQueue {
  constructor() {
    this.items = []
    this.waiters = []
    this.ended = false
  }

  push(value) {
    if (this.ended) return false
    const waiter = this.waiters.shift()
    if (waiter !== undefined) {
      waiter.resolve({ value, done: false })
      return true
    }
    this.items.push(value)
    return true
  }

  end() {
    if (this.ended) return
    this.ended = true
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ value: undefined, done: true })
  }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length > 0) return Promise.resolve({ value: this.items.shift(), done: false })
        if (this.ended) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => { this.waiters.push({ resolve }) })
      },
      return: async () => {
        this.end()
        return { value: undefined, done: true }
      }
    }
  }
}

/**
 * One logical terminal attachment: consumes host frames, forwards them to the
 * bridge client, and folds input/resize onto the host's uplink with a
 * server-owned monotonic sequence.
 */
export class TerminalSession {
  constructor({ sessionId, terminalId, stream, controller, queue, onFrame = () => {}, onEnd = () => {}, maxInputBytes = 65536 } = {}) {
    this.sessionId = sessionId
    this.terminalId = terminalId
    this.stream = stream
    this.controller = controller
    this.queue = queue
    this.onFrame = onFrame
    this.onEnd = onEnd
    this.maxInputBytes = Math.max(256, Number(maxInputBytes) || 65536)
    this.sequence = 0
    this.writable = true
    this.closed = false
    this.ended = false
  }

  start() {
    this.consume().catch(() => {})
  }

  async consume() {
    try {
      for await (const frame of this.stream) {
        if (frame?.type === 'snapshot' || frame?.type === 'state') this.writable = frame.writable !== false
        this.onFrame(frame)
      }
    } catch (error) {
      if (!this.closed) {
        this.onFrame({
          type: 'error',
          code: String(error?.code ?? 'run/terminal-stream'),
          message: String(error?.message ?? error)
        })
      }
    } finally {
      this.finish()
    }
  }

  finish() {
    if (this.ended) return
    this.ended = true
    this.queue.end()
    this.onEnd()
  }

  write(data) {
    if (this.closed) throw new RunError('run/terminal-detached', 'this terminal attachment is closed')
    const text = String(data ?? '')
    if (text.length === 0) throw new RunError('run/terminal-input', 'data must not be empty')
    const bytes = byteLength(text)
    if (bytes > this.maxInputBytes) {
      throw new RunError('run/terminal-input', `input is larger than ${this.maxInputBytes} bytes`, { bytes, limit: this.maxInputBytes })
    }
    if (this.writable !== true) throw new RunError('run/terminal-read-only', 'the terminal is not writable')
    this.sequence += 1
    this.queue.push({ type: 'write', sequence: this.sequence, data: text })
    return this.sequence
  }

  resize(cols, rows) {
    if (this.closed) throw new RunError('run/terminal-detached', 'this terminal attachment is closed')
    const width = clampNumber(cols, 0, 2, 1000)
    const height = clampNumber(rows, 0, 2, 1000)
    if (width === 0 || height === 0) throw new RunError('run/terminal-input', 'cols and rows must be positive')
    this.sequence += 1
    this.queue.push({ type: 'resize', sequence: this.sequence, cols: width, rows: height })
    return this.sequence
  }

  close() {
    if (this.closed) return
    this.closed = true
    try { this.controller?.abort?.() } catch {}
    this.finish()
  }
}

export { DEFAULT_DENY_COMMANDS, MAX_COMMAND_CHARS }
