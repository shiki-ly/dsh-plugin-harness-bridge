/*
 * Per-message token usage, folded out of a session's durable log.
 *
 * The host already computes two exact, cheap figures per session — the
 * `tokenUsage` projection (uncached input / output / cache read / cache write,
 * accumulated over the whole log) and `sessionStats` (turns, steps, wall
 * times). Neither can answer the stats page's questions: it charts per day,
 * per model and per period, so it needs one row per message with a timestamp.
 * That is what the log carries:
 *
 *   user/message      → one row, timestamp only
 *   assistant/message → one row with `data.usage` when the adapter reported any
 *   request/context   → the route (`provider`, `model`) in force from then on
 *   request/header    → the same route when it changed through a header rewrite
 *
 * This module keeps the fold pure and puts the (expensive) log reading behind a
 * cache: a session is rescanned only when `session.list` says its `updatedAt`
 * moved. Nothing here knows about sockets, scopes or the wire.
 */

import fsp from 'node:fs/promises'
import path from 'node:path'

export const DEFAULT_BUDGET_MS = 12000
export const DEFAULT_MAX_ENTRIES = 50000
/** Bump when the fold changes shape: an older file must be rebuilt, not reused. */
export const INDEX_VERSION = 2
/** A session the host refused is retried after this long, not on every call. */
export const RETRY_FAILED_AFTER_MS = 10 * 60 * 1000
const MAX_PAGE_MESSAGES = 200

function safeInt(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
}

function text(value) {
  return typeof value === 'string' ? value : ''
}

function routeOf(event) {
  const data = event?.data
  if (data === null || typeof data !== 'object') return undefined
  if (event.type === 'request/context') {
    const provider = text(data.provider)
    const model = text(data.model)
    return provider.length > 0 || model.length > 0 ? { provider, model } : undefined
  }
  if (event.type === 'request/header') {
    const config = data.header?.config
    if (config === null || typeof config !== 'object') return undefined
    const provider = text(config.provider)
    const model = text(config.model)
    return provider.length > 0 || model.length > 0 ? { provider, model } : undefined
  }
  return undefined
}

/**
 * One usage row per message in the log. Rows are chronological (`at`, then the
 * log's own seq for ties) and carry the route that was in force when the
 * assistant message settled; a row whose route is still unknown at that point
 * rides with empty provider/model rather than borrowing a later one.
 */
export function foldSessionUsage(sessionId, events) {
  const sorted = (Array.isArray(events) ? events : [])
    .filter((event) => event !== null && typeof event === 'object' && typeof event.type === 'string')
    .sort((a, b) => safeInt(a.seq) - safeInt(b.seq))
  const rows = []
  let provider = ''
  let model = ''
  for (const event of sorted) {
    const route = routeOf(event)
    if (route !== undefined) {
      provider = route.provider
      model = route.model
      continue
    }
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
    const at = safeInt(event.time)
    if (event.type === 'user/message') {
      rows.push({ sessionId, at, role: 'user' })
      continue
    }
    const row = { sessionId, at, role: 'assistant' }
    if (provider.length > 0) row.provider = provider
    if (model.length > 0) row.model = model
    const usage = event.data?.usage
    if (usage !== null && typeof usage === 'object') {
      const input = safeInt(usage.inputTokens ?? usage.promptTokens)
      const output = safeInt(usage.outputTokens ?? usage.completionTokens)
      const cacheRead = safeInt(usage.cacheReadTokens ?? usage.cachedTokens)
      const cacheWrite = safeInt(usage.cacheWriteTokens)
      if (input > 0) row.inputTokens = input
      if (output > 0) row.outputTokens = output
      if (cacheRead > 0) row.cacheReadTokens = cacheRead
      if (cacheWrite > 0) row.cacheWriteTokens = cacheWrite
      // The four buckets are disjoint (the host's own `tokenUsage` projection
      // sums exactly these), and many adapters send no `totalTokens` at all —
      // falling back to input + output there silently drops every cache read,
      // which on a long conversation is the bulk of the bill (measured: one
      // session read 1.27M against a projection of 155M).
      const total = input + output + cacheRead + cacheWrite
      if (total > 0) row.totalTokens = total
      else if (safeInt(usage.totalTokens) > 0) row.totalTokens = safeInt(usage.totalTokens)
    }
    rows.push(row)
  }
  return rows
}

/** Chronological compare for rows from several sessions. */
export function compareRows(a, b) {
  if (a.at !== b.at) return a.at - b.at
  const left = `${a.sessionId}\u0000${a.role}`
  const right = `${b.sessionId}\u0000${b.role}`
  return left < right ? -1 : (left > right ? 1 : 0)
}

/**
 * Session-log scan cache. The first call on a large host walks every session
 * (and stops at `budgetMs`, reporting what is left); later calls only rescan
 * sessions whose `updatedAt` moved, so a refresh is normally a handful of
 * sessions wide.
 */
export class UsageIndex {
  constructor({ listSessions, scanSession, budgetMs = DEFAULT_BUDGET_MS, maxEntries = DEFAULT_MAX_ENTRIES,
    statePath = '' }) {
    if (typeof listSessions !== 'function') throw new Error('listSessions is required')
    if (typeof scanSession !== 'function') throw new Error('scanSession is required')
    this.listSessions = listSessions
    this.scanSession = scanSession
    this.budgetMs = budgetMs
    this.maxEntries = maxEntries
    this.statePath = statePath
    /** sessionId → { updatedAt, rows, complete } */
    this.cache = new Map()
    this.loadPromise = undefined
    this.dirty = false
    /** Two phones asking at once share one write; the loser leaves dirty set. */
    this.saving = false
  }

  /**
   * Restore the last fold from disk. Scanning 400+ sessions costs seconds; the
   * cache file is what makes a restart free for everything that did not move.
   * A corrupt or foreign file is simply ignored — the next snapshot rebuilds.
   */
  async load() {
    if (this.statePath.length === 0) return false
    if (this.loadPromise !== undefined) return this.loadPromise
    this.loadPromise = (async () => {
      try {
        const raw = await fsp.readFile(this.statePath, 'utf8')
        const value = JSON.parse(raw)
        if (value?.version !== INDEX_VERSION || value?.sessions === null || typeof value?.sessions !== 'object') return false
        for (const [sessionId, entry] of Object.entries(value.sessions)) {
          if (entry === null || typeof entry !== 'object' || !Array.isArray(entry.rows)) continue
          this.cache.set(sessionId, {
            updatedAt: safeInt(entry.updatedAt),
            rows: entry.rows.filter((row) => row !== null && typeof row === 'object'),
            complete: entry.complete === true,
            ...(Number.isSafeInteger(entry.retryAt) ? { retryAt: entry.retryAt } : {})
          })
        }
        return true
      } catch {
        return false
      }
    })()
    return this.loadPromise
  }

  async save() {
    if (this.statePath.length === 0 || !this.dirty || this.saving) return false
    this.saving = true
    const sessions = {}
    for (const [sessionId, entry] of this.cache) {
      sessions[sessionId] = {
        updatedAt: entry.updatedAt,
        complete: entry.complete,
        ...(entry.retryAt === undefined ? {} : { retryAt: entry.retryAt }),
        rows: entry.rows
      }
    }
    const body = `${JSON.stringify({ version: INDEX_VERSION, savedAt: Date.now(), sessions })}\n`
    const temp = `${this.statePath}.tmp`
    try {
      await fsp.mkdir(path.dirname(this.statePath), { recursive: true })
      await fsp.writeFile(temp, body, { mode: 0o600 })
      await fsp.rename(temp, this.statePath)
      this.dirty = false
      return true
    } catch {
      try { await fsp.unlink(temp) } catch { /* nothing to clean */ }
      return false
    } finally {
      this.saving = false
    }
  }


  /** Drop cached sessions the host no longer lists. */
  prune(alive) {
    for (const sessionId of [...this.cache.keys()]) {
      if (!alive.has(sessionId)) {
        this.cache.delete(sessionId)
        this.dirty = true
      }
    }
  }

  async snapshot({ since = 0, refresh = false, budgetMs } = {}) {
    await this.load()
    const started = Date.now()
    // Floor is small on purpose: callers may probe with a tight budget, and the
    // loop checks the clock before every session, so a tiny budget simply
    // means "scan what fits and report the rest as pending".
    const budget = Math.max(50, Math.min(60000, safeInt(budgetMs, this.budgetMs) || this.budgetMs))
    const sessions = await this.listSessions()
    const items = (Array.isArray(sessions) ? sessions : [])
      .filter((item) => item !== null && typeof item === 'object' && text(item.sessionId).length > 0)
      // Most recently touched first: the sessions a reader cares about warm up
      // in the first pass, and a budget-limited answer is still useful.
      .sort((a, b) => safeInt(b.updatedAt) - safeInt(a.updatedAt))
    this.prune(new Set(items.map((item) => item.sessionId)))

    const failures = []
    let pending = 0
    for (const item of items) {
      const sessionId = item.sessionId
      const updatedAt = safeInt(item.updatedAt)
      const cached = this.cache.get(sessionId)
      // A complete fold is reused until the session moves. A failed one is
      // reused only during its cooldown: without that, 47 unreadable v0 logs
      // made every page open pay their retry cost (measured 7.4 s warm).
      const coolingDown = cached !== undefined && cached.retryAt !== undefined
        && Date.now() < cached.retryAt
      const fresh = cached !== undefined && !refresh && cached.updatedAt === updatedAt
        && (cached.complete || coolingDown)
      if (fresh) continue
      if (Date.now() - started > budget) {
        pending++
        continue
      }
      try {
        const scan = await this.scanSession(item, { maxMessages: MAX_PAGE_MESSAGES })
        const rows = foldSessionUsage(sessionId, scan?.events ?? [])
        this.cache.set(sessionId, { updatedAt, rows, complete: scan?.complete !== false })
        this.dirty = true
        if (scan?.complete === false) pending++
      } catch (error) {
        failures.push({ sessionId, message: String(error?.message ?? error) })
        // A session that cannot be read keeps its previous rows; either way it
        // is parked for a cooldown instead of being retried on every call.
        this.cache.set(sessionId, {
          updatedAt,
          rows: cached !== undefined ? cached.rows : [],
          complete: false,
          retryAt: Date.now() + RETRY_FAILED_AFTER_MS
        })
        this.dirty = true
      }
    }

    let rows = []
    let scanned = 0
    let unreadable = 0
    for (const item of items) {
      const cached = this.cache.get(item.sessionId)
      if (cached === undefined) continue
      scanned++
      if (!cached.complete) unreadable++
      rows.push(...cached.rows)
    }
    rows.sort(compareRows)
    if (since > 0) rows = rows.filter((row) => row.at >= since)
    let truncated = false
    if (rows.length > this.maxEntries) {
      rows = rows.slice(rows.length - this.maxEntries)
      truncated = true
    }
    await this.save()
    return {
      generatedAt: Date.now(),
      elapsedMs: Date.now() - started,
      complete: pending === 0 && !truncated,
      sessionsTotal: items.length,
      scannedSessions: scanned,
      pendingSessions: pending,
      // Sessions whose log this host cannot read at all (old v0 descriptors).
      // Stable across calls, unlike `failures` (this call's attempts).
      unreadableSessions: unreadable,
      entries: rows,
      failures
    }
  }
}
