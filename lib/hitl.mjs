import crypto from 'node:crypto'

const DELEGATE = Symbol('delegate-answer')

/**
 * How long a mobile approval/question may hold the waterfall before it is
 * handed back to the desktop.
 *
 * A phone that asks and then never answers (killed, offline, the reader walked
 * away) used to keep its `pending` entry forever: `pendingCount()` never
 * receded and `replay()` pushed the stale request to every later connection,
 * as long as some other decide device stayed online so `delegateAll()` never
 * fired (AUDIT 2026-11-04 P3-17). Ten minutes is longer than any tool-call
 * budget and short enough that the tally recovers on its own.
 */
const MOBILE_DECISION_TTL_MS = 10 * 60 * 1000

function sessionIdOf(request, scope) {
  const agent = request?.agent ?? scope?.agent
  const id = agent?.id ?? agent?.session?.id
  return typeof id === 'string' ? id : ''
}

function displayReasonOf(request) {
  const value = request?.displayReason
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object') {
    if (typeof value.zh === 'string') return value.zh
    if (typeof value.en === 'string') return value.en
  }
  return typeof request?.reason === 'string' ? request.reason : ''
}

/**
 * Human-in-the-loop bridge.
 *
 * Both Host seams are waterfalls: the desktop UI is another listener. We race
 * our mobile answer against the rest of the chain, so whichever human answers
 * first wins and the other presentation is resolved by `*-resolved`.
 */
export function createHitl({ ctx, gateway, store }) {
  const pending = new Map()

  function hasDecide() {
    return gateway.hasScope('decide')
  }

  function broadcast(frame) {
    gateway.broadcast(frame, 'decide')
  }

  /**
   * Replace the request's signal with the original lifetime joined to a
   * bridge-owned controller. Aborting the bridge side withdraws the desktop
   * card once the phone has answered, without touching the turn's lifetime.
   */
  function takeDownstreamSignal(request) {
    const original = request?.signal
    const controller = new AbortController()
    request.signal = original === undefined
      ? controller.signal
      : AbortSignal.any([original, controller.signal])
    return { original, controller }
  }

  async function handleApproval(request, next, scope) {
    const sessionId = sessionIdOf(request, scope)
    store.log('info', 'approval/request', {
      sessionId,
      toolName: String(request?.toolName ?? ''),
      decideOnline: hasDecide()
    })
    if (sessionId.length === 0) return next()
    const rule = store.matchRule(request?.toolName)
    if (rule !== undefined) {
      await store.audit({
        actor: 'bridge',
        action: 'approval.auto',
        target: String(request?.toolName ?? ''),
        result: 'ok',
        detail: { ruleId: rule.id, rule: rule.tool, callId: String(request?.callId ?? ''), sessionId }
      })
      store.log('info', `auto-approved ${String(request?.toolName ?? '')} by rule ${rule.name}`)
      return 'allowed-once'
    }
    if (!hasDecide()) return next()
    const rpcId = crypto.randomUUID()
    const entry = {
      kind: 'approval',
      rpcId,
      approvalId: rpcId,
      sessionId,
      toolName: String(request?.toolName ?? ''),
      callId: String(request?.callId ?? ''),
      reason: String(request?.reason ?? ''),
      displayReason: displayReasonOf(request),
      resolve: undefined
    }
    const mobile = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject })
    pending.set(rpcId, entry)
    // A phone that never answers must not pin the waterfall forever; on expiry
    // the desktop chain gets the request back (AUDIT 2026-11-04 P3-17).
    const expiry = setTimeout(() => {
      if (pending.delete(rpcId)) {
        entry.resolve(DELEGATE)
        broadcast({ kind: 'approval-resolved', rpcId, sessionId, approvalId: rpcId, outcome: 'expired' })
      }
    }, MOBILE_DECISION_TTL_MS)
    expiry.unref?.()
    const { original, controller: downstream } = takeDownstreamSignal(request)
    const onAbort = () => {
      if (pending.delete(rpcId)) {
        entry.resolve(DELEGATE)
        broadcast({ kind: 'approval-resolved', rpcId, sessionId, approvalId: rpcId, outcome: 'cancelled' })
      }
    }
    original?.addEventListener?.('abort', onAbort, { once: true })
    broadcast({
      kind: 'approval-requested',
      rpcId,
      sessionId,
      approvalId: rpcId,
      toolName: entry.toolName,
      callId: entry.callId,
      reason: entry.reason,
      displayReason: entry.displayReason,
      replay: false
    })
    const desktop = Promise.resolve().then(() => next())
    let winner
    try {
      winner = await Promise.race([mobile, desktop])
    } catch (error) {
      pending.delete(rpcId)
      downstream.abort()
      store.log('warn', 'approval waterfall failed', { error: String(error?.message ?? error) })
      return original?.aborted ? 'cancelled' : 'unavailable'
    } finally {
      original?.removeEventListener?.('abort', onAbort)
      clearTimeout(expiry)
    }
    if (winner === DELEGATE) {
      pending.delete(rpcId)
      return desktop
    }
    if (pending.delete(rpcId)) {
      broadcast({ kind: 'approval-resolved', rpcId, sessionId, approvalId: rpcId, outcome: winner })
    }
    // Whichever side won, the other presentation is now stale: settle the
    // mobile promise and withdraw the downstream card.
    entry.resolve(DELEGATE)
    downstream.abort()
    return winner
  }

  async function handleQuestion(request, next, scope) {
    const sessionId = sessionIdOf(request, scope)
    store.log('info', 'user-questions/request', {
      sessionId,
      questions: Array.isArray(request?.questions) ? request.questions.length : 0,
      decideOnline: hasDecide()
    })
    if (sessionId.length === 0 || !hasDecide()) return next()
    const questions = Array.isArray(request?.questions) ? request.questions : []
    if (questions.length === 0) return next()
    const rpcId = crypto.randomUUID()
    const entry = {
      kind: 'question',
      rpcId,
      sessionId,
      questions,
      resolve: undefined
    }
    const mobile = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject })
    pending.set(rpcId, entry)
    // Same TTL as approvals: a question nobody answers must not stay queued
    // forever (AUDIT 2026-11-04 P3-17).
    const expiry = setTimeout(() => {
      if (pending.delete(rpcId)) {
        entry.resolve(DELEGATE)
        broadcast({ kind: 'question-resolved', rpcId, sessionId, outcome: 'expired' })
      }
    }, MOBILE_DECISION_TTL_MS)
    expiry.unref?.()
    const { original, controller: downstream } = takeDownstreamSignal(request)
    const onAbort = () => {
      if (pending.delete(rpcId)) {
        entry.resolve(DELEGATE)
        broadcast({ kind: 'question-resolved', rpcId, sessionId, outcome: 'cancelled' })
      }
    }
    original?.addEventListener?.('abort', onAbort, { once: true })
    broadcast({ kind: 'question-requested', rpcId, sessionId, questions, replay: false })
    const desktop = Promise.resolve().then(() => next())
    let winner
    try {
      winner = await Promise.race([mobile, desktop])
    } catch (error) {
      pending.delete(rpcId)
      downstream.abort()
      store.log('warn', 'question waterfall failed', { error: String(error?.message ?? error) })
      throw error
    } finally {
      original?.removeEventListener?.('abort', onAbort)
      clearTimeout(expiry)
    }
    if (winner === DELEGATE) {
      pending.delete(rpcId)
      return desktop
    }
    if (pending.delete(rpcId)) {
      broadcast({ kind: 'question-resolved', rpcId, sessionId, outcome: 'answered' })
    }
    entry.resolve(DELEGATE)
    downstream.abort()
    return winner
  }

  // `prepend` is load-bearing. The desktop UI's answerer is a waterfall
  // listener that forwards the request to its own clients and never calls
  // `next()`, so a listener registered after it is never reached. Prepending
  // puts this bridge first; it races the mobile answer against `next()` (the
  // desktop chain), and either side may win.
  ctx.on('approval/request', async function (request, next) {
    return handleApproval(request, next, this)
  }, { global: true, prepend: true })

  ctx.on('user-questions/request', async function (request, next) {
    return handleQuestion(request, next, this)
  }, { global: true, prepend: true })

  return {
    hasDecide,
    pendingCount() {
      return pending.size
    },
    replay(client) {
      if (!client.scopes?.includes('decide')) return
      for (const entry of pending.values()) {
        if (entry.kind === 'approval') {
          gateway.send(client, {
            kind: 'approval-requested',
            rpcId: entry.rpcId,
            sessionId: entry.sessionId,
            approvalId: entry.approvalId,
            toolName: entry.toolName,
            callId: entry.callId,
            reason: entry.reason,
            displayReason: entry.displayReason,
            replay: true
          })
        } else {
          gateway.send(client, {
            kind: 'question-requested',
            rpcId: entry.rpcId,
            sessionId: entry.sessionId,
            questions: entry.questions,
            replay: true
          })
        }
      }
    },
    approve(rpcId, outcome) {
      const entry = pending.get(String(rpcId ?? ''))
      if (entry === undefined || entry.kind !== 'approval') {
        return { accepted: false, reason: 'not-pending' }
      }
      if (outcome !== 'allowed-once' && outcome !== 'rejected') {
        return { accepted: false, reason: 'invalid-outcome' }
      }
      pending.delete(entry.rpcId)
      entry.resolve(outcome)
      broadcast({
        kind: 'approval-resolved',
        rpcId: entry.rpcId,
        sessionId: entry.sessionId,
        approvalId: entry.approvalId,
        outcome
      })
      return { accepted: true, sessionId: entry.sessionId, approvalId: entry.approvalId, outcome }
    },
    answer(rpcId, answers) {
      const entry = pending.get(String(rpcId ?? ''))
      if (entry === undefined || entry.kind !== 'question') {
        return { accepted: false, reason: 'not-pending' }
      }
      if (!Array.isArray(answers) || answers.length !== entry.questions.length) {
        return { accepted: false, reason: 'invalid-answers' }
      }
      for (let index = 0; index < answers.length; index += 1) {
        const answer = answers[index]
        const question = entry.questions[index]
        if (answer === null || typeof answer !== 'object' || answer.id !== question.id || !Array.isArray(answer.selected)) {
          return { accepted: false, reason: 'invalid-answers' }
        }
      }
      pending.delete(entry.rpcId)
      entry.resolve({ answers })
      broadcast({ kind: 'question-resolved', rpcId: entry.rpcId, sessionId: entry.sessionId, outcome: 'answered' })
      return { accepted: true, sessionId: entry.sessionId, outcome: 'answered' }
    },
    cancelQuestion(rpcId) {
      const entry = pending.get(String(rpcId ?? ''))
      if (entry === undefined || entry.kind !== 'question') {
        return { accepted: false, reason: 'not-pending' }
      }
      pending.delete(entry.rpcId)
      entry.reject?.(Object.assign(new Error('ASK_CANCELLED'), { code: 'ASK_CANCELLED' }))
      broadcast({ kind: 'question-resolved', rpcId: entry.rpcId, sessionId: entry.sessionId, outcome: 'cancelled' })
      return { accepted: true, sessionId: entry.sessionId, outcome: 'cancelled' }
    },
    delegateAll() {
      for (const entry of [...pending.values()]) {
        entry.resolve(DELEGATE)
      }
      pending.clear()
    },
    dispose() {
      for (const entry of [...pending.values()]) entry.resolve(DELEGATE)
      pending.clear()
    }
  }
}

export { DELEGATE }
