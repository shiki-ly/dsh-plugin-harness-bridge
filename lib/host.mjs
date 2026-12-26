import os from 'node:os'
import crypto from 'node:crypto'

export const PROTOCOL_VERSION = 3
export const BRIDGE_PROTOCOL_VERSION = 1
export const SESSION_FORMAT_VERSION = 4
export const BRIDGE_VERSION = '0.15.0'
export const DSH_VERSION = '0.2.1-rc.2'

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function safeGet(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

function jsonObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function uniqueStrings(value) {
  return Array.isArray(value) ? [...new Set(value.filter((item) => typeof item === 'string' && item.length > 0))] : []
}

export function snapshotFromFrame(frame) {
  if (frame?.type !== 'snapshot') throw new Error('session follow returned no snapshot')
  const records = Array.isArray(frame.records) ? frame.records : []
  const events = records
    .map((record) => (record?.type === 'event' ? record.event : record))
    .filter((event) => event !== undefined && event !== null)
  const cursor = Number.isSafeInteger(frame.cursor) ? frame.cursor : -1
  const assistantStream = jsonObject(frame.assistantStream)
  return {
    type: 'snapshot',
    header: frame.header,
    cursor,
    events,
    hasMore: frame.hasMore === true,
    nextBeforeSeq: frame.hasMore === true && events.length > 0 && Number.isSafeInteger(events[0]?.seq)
      ? Number(events[0].seq) - 1
      : -1,
    bytes: events.reduce((total, event) => total + String(event?.data === undefined ? '' : JSON.stringify(event.data)).length, 0),
    projections: frame.projections,
    ...(assistantStream === undefined ? {} : {
      assistantStream: {
        revision: Number(assistantStream.revision) || 0,
        ...(jsonObject(assistantStream.activeAttempt) === undefined ? {} : { activeAttempt: assistantStream.activeAttempt })
      }
    })
  }
}


export function mapSessionSummary(summary) {
  const values = jsonObject(summary?.projections?.values) ?? {}
  const cwd = typeof summary?.cwd === 'string' ? summary.cwd : ''
  const fallbackTitle = cwd.length > 0 ? cwd.split(/[\\/]/).filter(Boolean).pop() ?? '' : ''
  const title = typeof values.title === 'string' && values.title.length > 0
    ? values.title
    : (fallbackTitle || `会话 ${String(summary?.sessionId ?? '').slice(0, 6)}`)
  const agentPreset = typeof values.agentPreset === 'string' ? values.agentPreset : ''
  const sessionStats = jsonObject(values.sessionStats) ?? { turns: 0 }
  return {
    sessionId: String(summary?.sessionId ?? ''),
    updatedAt: Number(summary?.updatedAt) || 0,
    running: summary?.running === true,
    blank: summary?.blank === true,
    cwd,
    agentPreset,
    // A subagent log can only be addressed through its durable parent; the
    // usage fold needs this to read those sessions at all (their usage is a
    // large share of a busy host's total).
    ...(typeof summary?.parentSessionId === 'string' && summary.parentSessionId.length > 0
      ? { parentSessionId: summary.parentSessionId }
      : {}),
    ...(summary?.origin === 'subagent' ? { origin: 'subagent' } : {}),
    projections: {
      asOfSeq: Number(summary?.projections?.asOfSeq) || 0,
      values: { ...values, title, agentPreset, sessionStats }
    }
  }
}


/**
 * Host adapter: every call goes through the same Remote Gateway Host API the
 * desktop UI uses, with a plugin-owned owner Peer. Sessions stay authoritative
 * in dsh; this module only maps their wire shapes.
 */
/**
 * The address `session.follow` / `session.page` accept for one summary. A
 * subagent log is not reachable as `{kind:'session'}` — the host answers
 * "subagent Sessions require their durable parent address" — so its lineage
 * (parent + the mode the `subagent` projection folded) is carried instead.
 */
export function sessionAddress(summary) {
  const sessionId = String(summary?.sessionId ?? '')
  const parentSessionId = typeof summary?.parentSessionId === 'string' ? summary.parentSessionId : ''
  const subagent = summary?.projections?.values?.subagent
  // `parentSessionId` alone is not enough: a FORK carries the same field and is
  // still an ordinary session (v0 profiles write it with no origin). Only a
  // descriptor-backed child needs the parent address — and getting this
  // backwards makes the host answer "subagent does not belong to the supplied
  // parent" for every fork.
  const isSubagent = summary?.origin === 'subagent' || (subagent !== undefined && subagent !== null)
  if (!isSubagent || parentSessionId.length === 0) {
    return { kind: 'session', sessionId }
  }
  const mode = subagent?.mode
  return {
    kind: 'subagent',
    parentSessionId,
    childSessionId: sessionId,
    mode: mode === 'one-shot' || mode === 'continuable' ? mode : 'unknown'
  }
}

export function createHost(ctx) {
  const typert = safeGet(ctx, 'typertGateway')
  const connection = safeGet(ctx, 'connection')
  if (!typert || typeof typert.invoke !== 'function' || typeof typert.stream !== 'function') {
    throw new Error('harness-bridge requires the dsh Remote Gateway (typertGateway)')
  }
  if (!connection || typeof connection.createPeer !== 'function') {
    throw new Error('harness-bridge requires the dsh Connection Peer service')
  }
  const peer = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' })
  const invoke = (namespace, method, args = {}, signal) => typert.invoke({
    namespace,
    method,
    args,
    peer,
    ...(signal === undefined ? {} : { signal })
  })
  const stream = (namespace, method, args = {}, signal, uplink) => typert.stream({
    namespace,
    method,
    args,
    peer,
    signal,
    ...(uplink === undefined ? {} : { uplink })
  })

  async function firstFrame(iterable) {
    for await (const frame of iterable) return frame
    throw new Error('remote stream ended before its opening frame')
  }

  async function listSessions() {
    const value = await invoke('session', 'list', { _request: {} })
    const items = Array.isArray(value?.items) ? value.items : []
    return items.map(mapSessionSummary)
  }

  async function createSession({ workspaceId, cwd } = {}) {
    const args = {}
    if (typeof workspaceId === 'string' && workspaceId.length > 0) args.workspaceId = workspaceId
    else if (typeof cwd === 'string' && cwd.length > 0) args.cwd = cwd
    const value = await invoke('session', 'create', { request: args })
    return {
      sessionId: String(value?.sessionId ?? ''),
      agentPreset: typeof value?.agentPreset === 'string' ? value.agentPreset : ''
    }
  }

  async function prompt({ sessionId, text, images, mode, clientTimeZone, workspaceId, cwd }) {
    let target = typeof sessionId === 'string' ? sessionId : ''
    let created = undefined
    if (target.length === 0) {
      created = await createSession({ workspaceId, cwd })
      target = created.sessionId
      if (target.length === 0) throw new Error('session creation returned no session id')
    }
    const content = []
    if (typeof text === 'string' && text.length > 0) content.push({ type: 'text', text })
    for (const image of Array.isArray(images) ? images : []) {
      if (image === null || typeof image !== 'object') continue
      if (typeof image.data !== 'string' || image.data.length === 0) continue
      content.push({
        type: 'image',
        mediaType: String(image.mediaType ?? 'image/png'),
        data: image.data,
        ...(typeof image.name === 'string' && image.name.length > 0 ? { name: image.name } : {})
      })
    }
    if (content.length === 0) throw new Error('message has no text or image content')
    await invoke('session', 'prompt', { request: {
      sessionId: target,
      requestId: crypto.randomUUID(),
      mode: mode === 'steer' ? 'steer' : 'queue',
      content,
      ...(typeof clientTimeZone === 'string' && clientTimeZone.length > 0 ? { clientTimeZone } : {})
    } })
    return { sessionId: target, mode: mode === 'steer' ? 'steer' : 'queue', created }
  }

  async function cancel(sessionId) {
    return invoke('session', 'cancel', { request: { sessionId } })
  }

  /**
   * Run one slash command against a live session. The host's command service
   * resolves the exact agent, so the session must have been materialized by a
   * turn first; an unknown command resolves to `undefined`.
   */
  async function runCommand(sessionId, line) {
    const value = await invoke('commands', 'execute', {
      agentId: sessionId,
      line,
      submittedAttachments: []
    })
    if (value === undefined) return { matched: false }
    return {
      matched: true,
      commandId: typeof value?.commandId === 'string' ? value.commandId : '',
      result: value?.result ?? null
    }
  }

  /**
   * The desktop's routable model catalog — the same provider-grouped shape its
   * own model picker renders. Read-only and cheap: the host builds it from its
   * live LLM registry on every call.
   */
  async function modelCatalog() {
    return invoke('session', 'modelCatalog', {})
  }

  /**
   * Install one Session-local model selection. This is the call the desktop
   * picker makes too: `model/selection` is appended to the Session and the
   * deployment default is saved in the background.
   */
  async function selectModel({ sessionId, provider, model, reasoningEffort }) {
    return invoke('session', 'selectModel', { request: {
      sessionId,
      provider,
      model,
      ...(typeof reasoningEffort === 'string' && reasoningEffort.length > 0 ? { reasoningEffort } : {})
    } })
  }

  /**
   * One durable image the addressed Session's log references, as base64.
   *
   * This is the desktop WebUI's own read (`session.attachment`): the host
   * proves the reference is in the session's folded log before touching the
   * attachment store, so the call needs no path and grants no reach beyond
   * "images this conversation actually carries".
   */
  async function readAttachment({ sessionId, attachmentId }) {
    return invoke('session', 'attachment', { request: { sessionId, attachmentId } })
  }

  /**
   * The durable model-selection projection for one Session, or null when the
   * Session is absent. `next` is what the next request will use; it falls back
   * to `lastUsed` so a cold session still reports the model its last turn ran.
   */
  async function modelSelection(sessionId) {
    const value = await invoke('session', 'projections', { request: { sessionId } })
    const selection = value?.values?.modelSelection
    return selection?.next ?? selection?.lastUsed ?? null
  }

  let workspaceCache = { at: 0, items: [] }

  /**
   * Read the Workspace baseline. `workspace.list` is not a unary method in
   * 0.2.1-rc.2; the feed's opening frame is the authoritative snapshot. The
   * result is cached briefly because every file call needs the root path.
   */
  async function listWorkspaces() {
    if (Date.now() - workspaceCache.at < 5000) return workspaceCache.items
    const feed = await stream('workspace', 'follow', {})
    const opening = await firstFrame(feed)
    try {
      await feed.return?.()
    } catch {
      // The feed may already be closed.
    }
    const items = Array.isArray(opening?.value?.items) ? opening.value.items : []
    const mapped = items.map((item) => ({
      workspaceId: String(item?.workspaceId ?? ''),
      title: String(item?.title ?? ''),
      path: String(item?.path ?? ''),
      sessionIds: Array.isArray(item?.sessionIds) ? item.sessionIds.map(String) : []
    })).filter((item) => item.workspaceId.length > 0 && item.path.length > 0)
    workspaceCache = { at: Date.now(), items: mapped }
    return mapped
  }

  async function follow(sessionId, signal) {
    return stream('session', 'follow', { request: {
      address: { kind: 'session', sessionId },
      maxMessages: 12,
      assistantStream: true
    } }, signal)
  }

  async function history(sessionId, beforeSeq, maxMessages) {    const followStream = await follow(sessionId)
    const opening = snapshotFromFrame(await firstFrame(followStream))
    // We only need the opening cut; close the stream immediately.
    try {
      await followStream.return?.()
    } catch {
      // The underlying generator may already be closed.
    }
    if (beforeSeq === undefined || beforeSeq === null || beforeSeq < 0) {
      return {
        type: 'history',
        sessionId,
        historyFormatVersion: SESSION_FORMAT_VERSION,
        cursor: opening.cursor,
        events: opening.events,
        hasMore: opening.hasMore,
        nextBeforeSeq: opening.nextBeforeSeq,
        bytes: opening.bytes,
        view: 'conversation'
      }
    }
    const page = await invoke('session', 'page', { request: {
      address: { kind: 'session', sessionId },
      throughSeq: opening.cursor,
      beforeSeq,
      ...(Number.isSafeInteger(maxMessages) ? { maxMessages } : {})
    } })
    const records = Array.isArray(page?.records) ? page.records : []
    const events = records.map((record) => (record?.type === 'event' ? record.event : record)).filter(Boolean)
    return {
      type: 'history',
      sessionId,
      historyFormatVersion: SESSION_FORMAT_VERSION,
      cursor: opening.cursor,
      events,
      hasMore: page?.hasMore === true,
      nextBeforeSeq: page?.hasMore === true && events.length > 0 && Number.isSafeInteger(events[0]?.seq)
        ? Number(events[0].seq) - 1
        : -1,
      bytes: events.reduce((total, event) => total + String(event?.data === undefined ? '' : JSON.stringify(event.data)).length, 0),
      view: 'conversation'
    }
  }

  /**
   * Read one session's durable log. `follow` is the only way to obtain the
   * `throughSeq` the page API requires, so every scan opens a stream, takes the
   * opening cut, and closes it before paging backwards.
   */
  async function sessionEvents(summary, { maxMessages = 200, maxEvents = 200000 } = {}) {
    const address = sessionAddress(summary)
    const feed = await stream('session', 'follow', { request: {
      address,
      maxMessages: 12,
      assistantStream: true
    } })
    const opening = snapshotFromFrame(await firstFrame(feed))
    try {
      await feed.return?.()
    } catch {
      // The feed may already be closed.
    }
    const events = [...opening.events]
    let hasMore = opening.hasMore
    let before = opening.nextBeforeSeq
    // `beforeSeq` is exclusive; `-1` means "nothing precedes this page", and
    // asking again without it would return the same latest page forever.
    while (hasMore && Number.isSafeInteger(before) && before >= 0 && events.length < maxEvents) {
      const page = await invoke('session', 'page', { request: {
        address,
        throughSeq: opening.cursor,
        beforeSeq: before,
        maxMessages
      } })
      const records = Array.isArray(page?.records) ? page.records : []
      const batch = records
        .map((record) => (record?.type === 'event' ? record.event : record))
        .filter((event) => event !== undefined && event !== null)
      if (batch.length === 0) {
        hasMore = false
        break
      }
      events.push(...batch)
      hasMore = page?.hasMore === true
      const next = Number(batch[0].seq) - 1
      before = Number.isSafeInteger(next) ? next : -1
    }
    // Exhausted means either the host said so, or the last batch started at
    // seq 0 (nothing precedes it).
    return { events, complete: (!hasMore || before < 0) && events.length < maxEvents }
  }

  function services() {
    const names = [
      'typertGateway', 'connection', 'fs', 'shell', 'jobs', 'jobController',
      'terminalController', 'schedule', 'subprocess', 'tools',
      'pluginManager', 'pluginInventory', 'settings', 'llm', 'agentDefaultModel',
      'skills', 'agents', 'sessionProjections'
    ]
    const out = {}
    for (const name of names) out[name] = safeGet(ctx, name) !== undefined
    return out
  }

  /** Capability probes used to hide methods the host cannot serve. */
  function features() {
    const probe = services()
    return {
      shell: probe.shell,
      jobController: probe.jobController,
      terminalController: probe.terminalController,
      schedule: probe.schedule,
      pluginManager: probe.pluginManager,
      pluginInventory: probe.pluginInventory,
      settings: probe.settings,
      llm: probe.llm,
      agentDefaultModel: probe.agentDefaultModel,
      skills: probe.skills,
      tools: probe.tools
    }
  }

  return {
    peer,
    invoke,
    stream,
    listSessions,
    listWorkspaces,
    createSession,
    prompt,
    cancel,
    runCommand,
    readAttachment,
    modelCatalog,
    selectModel,
    modelSelection,
    follow,
    history,
    sessionEvents,
    snapshotFromFrame,
    services,
    features,
    /** Read one host service directly for capabilities without a Remote face. */
    service(name) {
      return safeGet(ctx, String(name ?? ''))
    },
    get shell() {
      return safeGet(ctx, 'shell')
    },
    describe() {
      return {
        dshVersion: DSH_VERSION,
        bridgeVersion: BRIDGE_VERSION,
        sessionFormatVersion: SESSION_FORMAT_VERSION,
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        hostname: os.hostname(),
        services: services()
      }
    }
  }
}

export { sleep }
