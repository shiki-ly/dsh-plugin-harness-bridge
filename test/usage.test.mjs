import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { foldSessionUsage, compareRows, UsageIndex } from '../lib/usage.mjs'
import { sessionAddress } from '../lib/host.mjs'

function event(type, seq, time, data) {
  return { type, seq, time, data }
}

test('foldSessionUsage keeps every message and attributes the route in force', () => {
  const rows = foldSessionUsage('s1', [
    event('user/message', 1, 1000, { text: 'hi' }),
    event('request/context', 2, 1100, { provider: 'p1', model: 'm1' }),
    event('assistant/message', 3, 2000, {
      // The provider's own total (120) excludes the cache read; the fold uses
      // the four disjoint buckets, matching the host projection (160).
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, totalTokens: 120 }
    }),
    event('user/message', 4, 3000, { text: 'again' }),
    event('request/header', 5, 3100, { header: { config: { provider: 'p2', model: 'm2' } } }),
    event('assistant/message', 6, 4000, {
      usage: { inputTokens: 5, outputTokens: 1, cacheWriteTokens: 7 }
    })
  ])
  assert.equal(rows.length, 4)
  assert.deepEqual(rows[0], { sessionId: 's1', at: 1000, role: 'user' })
  assert.deepEqual(rows[1], {
    sessionId: 's1', at: 2000, role: 'assistant', provider: 'p1', model: 'm1',
    inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, totalTokens: 160
  })
  assert.equal(rows[3].provider, 'p2')
  assert.equal(rows[3].model, 'm2')
  // No provider total: the four buckets are the total, cache write included.
  assert.equal(rows[3].totalTokens, 13)
  assert.equal(rows[3].cacheWriteTokens, 7)
})

test('foldSessionUsage tolerates missing usage, unknown routes and out-of-order events', () => {
  const rows = foldSessionUsage('s2', [
    event('assistant/message', 3, 30, { text: 'no accounting' }),
    event('user/message', 1, 10, { text: 'hi' }),
    event('tool/call', 2, 20, { name: 'x' }),
    event('assistant/message', 4, 40, { usage: { inputTokens: 0, outputTokens: 0 } })
  ])
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0], { sessionId: 's2', at: 10, role: 'user' })
  assert.deepEqual(rows[1], { sessionId: 's2', at: 30, role: 'assistant' })
  // A zero-usage settlement is still a message, but contributes no token fields.
  assert.deepEqual(rows[2], { sessionId: 's2', at: 40, role: 'assistant' })
})

test('foldSessionUsage ignores malformed events', () => {
  const rows = foldSessionUsage('s3', [null, { seq: 1 }, { type: 42 }, event('user/message', 2, 5, {})])
  assert.equal(rows.length, 1)
})

test('compareRows is chronological with a stable tiebreak', () => {
  const rows = [
    { sessionId: 'b', at: 5, role: 'user' },
    { sessionId: 'a', at: 5, role: 'user' },
    { sessionId: 'a', at: 1, role: 'user' }
  ]
  rows.sort(compareRows)
  assert.deepEqual(rows.map((row) => `${row.sessionId}:${row.at}`), ['a:1', 'a:5', 'b:5'])
})

function makeIndex({ sessions, scans, scan } = {}) {
  const state = { listCalls: 0, scans: scans ?? new Map() }
  const list = sessions ?? (() => [
    { sessionId: 's1', updatedAt: 10 },
    { sessionId: 's2', updatedAt: 20 }
  ])
  const index = new UsageIndex({
    listSessions: async () => {
      state.listCalls++
      return list()
    },
    scanSession: async (sessionId) => {
      state.scans.scanned = (state.scans.scanned ?? 0) + 1
      state.scans.bySession = { ...(state.scans.bySession ?? {}), [sessionId]: (state.scans.bySession?.[sessionId] ?? 0) + 1 }
      if (scan !== undefined) return scan(sessionId)
      return {
        complete: true,
        events: [
          event('user/message', 1, 100, {}),
          event('request/context', 2, 110, { provider: 'p', model: 'm' }),
          event('assistant/message', 3, 200, { usage: { inputTokens: 10, outputTokens: 2 } })
        ]
      }
    }
  })
  return { index, state }
}

test('UsageIndex scans once and reuses the cache until updatedAt moves', async () => {
  const sessions = [
    { sessionId: 's1', updatedAt: 10 },
    { sessionId: 's2', updatedAt: 20 }
  ]
  const { index, state } = makeIndex({ sessions: () => sessions })
  const first = await index.snapshot()
  assert.equal(first.complete, true)
  assert.equal(first.sessionsTotal, 2)
  assert.equal(first.scannedSessions, 2)
  assert.equal(first.entries.length, 4)
  assert.equal(state.scans.scanned, 2)

  const second = await index.snapshot()
  assert.equal(state.scans.scanned, 2, 'unchanged sessions are not rescanned')
  assert.equal(second.entries.length, 4)

  sessions[0].updatedAt = 30
  await index.snapshot()
  assert.equal(state.scans.scanned, 3, 'only the dirty session is rescanned')

  await index.snapshot({ refresh: true })
  assert.equal(state.scans.scanned, 5, 'refresh rescans every session')
})

test('UsageIndex drops sessions the host no longer lists', async () => {
  const sessions = [{ sessionId: 's1', updatedAt: 10 }, { sessionId: 's2', updatedAt: 20 }]
  const { index } = makeIndex({ sessions: () => sessions })
  await index.snapshot()
  sessions.pop()
  const next = await index.snapshot()
  assert.equal(next.sessionsTotal, 1)
  assert.equal(next.entries.length, 2)
  assert.equal(index.cache.has('s2'), false)
})

test('UsageIndex honours the time budget and resumes on the next call', async () => {
  const sessions = [
    { sessionId: 's1', updatedAt: 30 },
    { sessionId: 's2', updatedAt: 20 },
    { sessionId: 's3', updatedAt: 10 }
  ]
  let scanned = 0
  const index = new UsageIndex({
    listSessions: async () => sessions,
    scanSession: async (session) => {
      scanned++
      await new Promise((resolve) => setTimeout(resolve, 30))
      return { complete: true, events: [event('user/message', 1, Number(session.sessionId.slice(1)) * 1000, {})] }
    }
  })
  const first = await index.snapshot({ budgetMs: 50 })
  assert.equal(first.complete, false)
  assert.ok(first.pendingSessions >= 1, `expected a pending session, got ${first.pendingSessions}`)
  assert.ok(first.scannedSessions < 3)

  // The cache makes progress monotone: a second call picks up what is left.
  const second = await index.snapshot({ budgetMs: 60000 })
  assert.equal(second.complete, true)
  assert.equal(second.scannedSessions, 3)
  assert.ok(scanned >= 3)
})

test('UsageIndex reports incomplete scans and keeps stale rows on failure', async () => {
  const sessions = [{ sessionId: 's1', updatedAt: 10 }, { sessionId: 's2', updatedAt: 20 }]
  let fail = false
  const { index } = makeIndex({
    sessions: () => sessions,
    scan: async (session) => {
      if (fail && session.sessionId === 's1') throw new Error('boom')
      return { complete: session.sessionId !== 's2', events: [event('user/message', 1, 5, {})] }
    }
  })
  const first = await index.snapshot()
  assert.equal(first.pendingSessions, 1)
  assert.equal(first.complete, false, 'a session that could not finish stays pending')

  fail = true
  sessions[0].updatedAt = 11
  const second = await index.snapshot()
  assert.equal(second.failures.length, 1)
  assert.equal(second.failures[0].sessionId, 's1')
  assert.equal(second.entries.length, 2, 'the failed session keeps its previous rows')
})

test('UsageIndex applies since and the entry cap', async () => {
  const sessions = [{ sessionId: 's1', updatedAt: 10 }]
  const { index } = makeIndex({
    sessions: () => sessions,
    scan: async () => ({
      complete: true,
      events: [
        event('user/message', 1, 100, {}),
        event('user/message', 2, 200, {}),
        event('user/message', 3, 300, {})
      ]
    })
  })
  const windowed = await index.snapshot({ since: 200 })
  assert.deepEqual(windowed.entries.map((row) => row.at), [200, 300])
  assert.equal(windowed.complete, true)

  const capped = new UsageIndex({
    listSessions: async () => sessions,
    scanSession: async () => ({
      complete: true,
      events: [100, 200, 300].map((at, i) => event('user/message', i + 1, at, {}))
    }),
    maxEntries: 2
  })
  const result = await capped.snapshot()
  assert.deepEqual(result.entries.map((row) => row.at), [200, 300])
  assert.equal(result.complete, false)
})

test('UsageIndex persists its fold and skips the rescan after a reload', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-usage-'))
  const statePath = path.join(dir, 'usage-index.json')
  let scans = 0
  const make = () => new UsageIndex({
    listSessions: async () => [{ sessionId: 's1', updatedAt: 10 }],
    scanSession: async () => {
      scans++
      return { complete: true, events: [event('user/message', 1, 100, {})] }
    },
    statePath
  })
  const first = make()
  const a = await first.snapshot()
  assert.equal(a.entries.length, 1)
  assert.equal(scans, 1)
  const saved = JSON.parse(await fsp.readFile(statePath, 'utf8'))
  assert.equal(saved.version, 2)
  assert.equal(saved.sessions.s1.updatedAt, 10)

  const second = make()
  const b = await second.snapshot()
  assert.equal(scans, 1, 'a persisted session is not rescanned')
  assert.equal(b.entries.length, 1)

  await fsp.writeFile(statePath, '{not json')
  const third = make()
  const c = await third.snapshot()
  assert.equal(scans, 2, 'a corrupt index is ignored and rebuilt')
  assert.equal(c.entries.length, 1)
})

test('a scan receives the whole summary, so subagent lineage is available', async () => {
  const seen = []
  const index = new UsageIndex({
    listSessions: async () => [
      { sessionId: 'child', updatedAt: 5, parentSessionId: 'parent',
        projections: { values: { subagent: { mode: 'one-shot' } } } }
    ],
    scanSession: async (summary) => {
      seen.push(summary)
      return { complete: true, events: [] }
    }
  })
  await index.snapshot()
  assert.equal(seen.length, 1)
  assert.equal(seen[0].parentSessionId, 'parent')
})

test('sessionAddress keeps subagent lineage reachable', () => {
  assert.deepEqual(sessionAddress({ sessionId: 's1' }), { kind: 'session', sessionId: 's1' })
  assert.deepEqual(
    sessionAddress({
      sessionId: 'child',
      parentSessionId: 'parent',
      origin: 'subagent',
      projections: { values: { subagent: { mode: 'continuable' } } }
    }),
    { kind: 'subagent', parentSessionId: 'parent', childSessionId: 'child', mode: 'continuable' }
  )
  // A fork carries `parentSessionId` but is an ordinary session — treating it
  // as a subagent made the host reject every old fork log.
  assert.deepEqual(
    sessionAddress({ sessionId: 'fork', parentSessionId: 'parent' }),
    { kind: 'session', sessionId: 'fork' }
  )
  // A descriptor-backed child whose projection could not fold still needs the
  // parent address; the mode is then genuinely unknown.
  assert.deepEqual(
    sessionAddress({ sessionId: 'child', parentSessionId: 'parent', origin: 'subagent' }),
    { kind: 'subagent', parentSessionId: 'parent', childSessionId: 'child', mode: 'unknown' }
  )
})

test('a usage sample without totalTokens still counts cache reads', () => {
  const rows = foldSessionUsage('s4', [
    event('assistant/message', 1, 10, {
      usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 154000, cacheWriteTokens: 300 }
    })
  ])
  assert.equal(rows.length, 1)
  // The host's `tokenUsage` projection sums these four buckets; a fold that
  // stopped at input + output would report 1,200 here and 155,500 is the bill.
  assert.equal(rows[0].totalTokens, 155500)
})

test('a failed session is parked for a cooldown instead of retried every call', async () => {
  let attempts = 0
  const index = new UsageIndex({
    listSessions: async () => [{ sessionId: 'broken', updatedAt: 1 }],
    scanSession: async () => {
      attempts++
      throw new Error('unsupported descriptor version 2')
    }
  })
  const first = await index.snapshot()
  assert.equal(first.failures.length, 1)
  assert.equal(attempts, 1)

  const second = await index.snapshot()
  assert.equal(second.failures.length, 0, 'the parked session is not retried yet')
  assert.equal(attempts, 1)

  await index.snapshot({ refresh: true })
  assert.equal(attempts, 2, 'an explicit refresh retries it')
})
