import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

const INBOX_VERSION = 1
const MAX_ITEMS = 200
const MAX_TITLE = 120
const MAX_BODY = 4000
const LEVELS = new Set(['info', 'success', 'warn', 'error'])
const KINDS = new Set(['message', 'file'])

export class NotifyError extends Error {
  constructor(code, message, data) {
    super(message)
    this.name = 'NotifyError'
    this.code = code
    if (data !== undefined) this.data = data
  }
}

function truncate(value, limit) {
  const text = String(value ?? '').trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/**
 * The bridge-owned notification inbox (P6). Notifications are local to this
 * machine: HarmonyOS cannot be relied on for background push, so an item is
 * delivered only while a paired client is connected, and it stays here until
 * acknowledged or evicted. Nothing leaves the device.
 */
export class NotifyInbox {
  constructor({ stateDir, maxItems = MAX_ITEMS, onRaise = () => 0 } = {}) {
    this.file = path.join(stateDir, 'notify.json')
    this.maxItems = Math.max(1, Number(maxItems) || MAX_ITEMS)
    this.onRaise = typeof onRaise === 'function' ? onRaise : () => 0
    this.items = []
    this.loaded = false
    this.saveChain = Promise.resolve()
  }

  async load() {
    if (this.loaded === true) return this.items
    try {
      const parsed = JSON.parse(await fsp.readFile(this.file, 'utf8'))
      const items = Array.isArray(parsed?.items) ? parsed.items : []
      this.items = items
        .filter((item) => item !== null && typeof item === 'object' && typeof item.id === 'string')
        .slice(-this.maxItems)
      await fsp.chmod(this.file, 0o600).catch(() => {})
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // A corrupt inbox is not worth failing startup over; start clean.
        await fsp.rename(this.file, `${this.file}.corrupt-${Date.now()}`).catch(() => {})
      }
      this.items = []
    }
    this.loaded = true
    return this.items
  }

  async save() {
    const run = this.saveChain.then(async () => {
      const temp = `${this.file}.${process.pid}.${crypto.randomUUID()}.tmp`
      const body = `${JSON.stringify({ version: INBOX_VERSION, items: this.items }, undefined, 2)}\n`
      await fsp.writeFile(temp, body, { mode: 0o600 })
      await fsp.rename(temp, this.file)
      await fsp.chmod(this.file, 0o600).catch(() => {})
    })
    this.saveChain = run.catch(() => {})
    return run
  }

  async raise({ level = 'info', title, body = '', sessionId = '', kind = 'message', file } = {}) {
    const safeLevel = LEVELS.has(level) ? level : 'info'
    const safeTitle = truncate(title, MAX_TITLE)
    const safeBody = truncate(body, MAX_BODY)
    if (safeTitle.length === 0) throw new NotifyError('notify/invalid-title', 'title is required')
    const safeKind = KINDS.has(kind) ? kind : 'message'
    const item = {
      id: crypto.randomUUID(),
      at: Date.now(),
      level: safeLevel,
      kind: safeKind,
      title: safeTitle,
      body: safeBody,
      sessionId: String(sessionId ?? '').slice(0, 120),
      read: false,
      ...(file === undefined ? {} : { file })
    }
    this.items.push(item)
    if (this.items.length > this.maxItems) this.items.splice(0, this.items.length - this.maxItems)
    await this.save()
    let delivered = 0
    try {
      delivered = Number(await this.onRaise(item)) || 0
    } catch {
      delivered = 0
    }
    return { item, delivered }
  }

  list({ unreadOnly = false, limit = 50 } = {}) {
    const count = Math.max(1, Math.min(this.maxItems, Number(limit) || 50))
    const items = unreadOnly === true ? this.items.filter((item) => item.read !== true) : this.items
    return {
      items: items.slice(-count).map((item) => ({ ...item })),
      unread: this.items.filter((item) => item.read !== true).length
    }
  }

  async ack(id) {
    const item = this.items.find((entry) => entry.id === String(id ?? ''))
    if (item === undefined) return { acked: false, reason: 'not-found', id: String(id ?? '') }
    if (item.read !== true) {
      item.read = true
      item.readAt = Date.now()
      await this.save()
    }
    return { acked: true, id: item.id, unread: this.items.filter((entry) => entry.read !== true).length }
  }

  async ackAll() {
    let changed = 0
    for (const item of this.items) {
      if (item.read === true) continue
      item.read = true
      item.readAt = Date.now()
      changed += 1
    }
    if (changed > 0) await this.save()
    return { acked: changed, unread: 0 }
  }

  unreadCount() {
    return this.items.filter((item) => item.read !== true).length
  }
}

/**
 * Tool definitions for agents. They borrow the bridge's own inbox, not a
 * transport-specific notification API, so the same item appears in the panel,
 * the client inbox, and the audit trail.
 */
export function notifyToolDefinitions({ inbox, shareFile }) {
  return [
    {
      name: 'notify_phone',
      description: 'Send a short notification to the paired Harness phone. Use it to report completion, a blocker, or something the user must notice while away from the computer. The notification stays in the phone inbox until the user reads it.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string', description: 'One short line; the phone shows it in the notification list.' },
          body: { type: 'string', description: 'Details, up to 4000 characters. Plain text.' },
          level: { type: 'string', enum: ['info', 'success', 'warn', 'error'], description: 'Visual severity; defaults to info.' },
          sessionId: { type: 'string', description: 'Session the notification links back to; defaults to the calling session.' }
        },
        required: ['title']
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            delivered: { type: 'boolean' },
            id: { type: 'string' },
            at: { type: 'integer' },
            recipients: { type: 'integer' }
          },
          required: ['delivered', 'id', 'at', 'recipients']
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.recipients > 0
            ? `Notified ${value.recipients} paired client${value.recipients === 1 ? '' : 's'} (inbox id ${value.id}).`
            : `Saved to the phone inbox (id ${value.id}); no client is connected right now.`
        }]
      },
      async execute(args, exec) {
        if (exec?.signal?.aborted === true) throw new Error('notification cancelled')
        const title = typeof args?.title === 'string' ? args.title.trim() : ''
        if (title.length === 0) throw new Error('title is required')
        const sessionId = typeof args?.sessionId === 'string' && args.sessionId.trim().length > 0
          ? args.sessionId.trim()
          : String(exec?.agent?.sessionId ?? '')
        const { item, delivered } = await inbox.raise({
          level: args?.level,
          title,
          body: typeof args?.body === 'string' ? args.body : '',
          sessionId,
          kind: 'message'
        })
        return { delivered: delivered > 0, id: item.id, at: item.at, recipients: delivered }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: 'Notify phone',
        kind: 'other',
        rawInput: { title: args?.title ?? '' }
      })
    },
    {
      name: 'send_file_to_phone',
      description: 'Offer one workspace file to the paired Harness phone as a downloadable attachment in its notification inbox. Use it when the user should receive a report, image, or build artifact. The file must be inside a dsh workspace; give either workspaceId plus a relative path, or an absolute path inside a workspace.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Workspace-relative path when workspaceId is given, otherwise an absolute path inside a workspace.' },
          workspaceId: { type: 'string', description: 'Workspace id from the workspace list; optional when path is absolute.' },
          title: { type: 'string', description: 'Notification title; defaults to the file name.' },
          body: { type: 'string', description: 'Optional note shown above the file.' },
          sessionId: { type: 'string', description: 'Session the notification links back to; defaults to the calling session.' }
        },
        required: ['path']
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            delivered: { type: 'boolean' },
            id: { type: 'string' },
            at: { type: 'integer' },
            recipients: { type: 'integer' },
            file: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string' },
                path: { type: 'string' },
                workspaceId: { type: 'string' },
                size: { type: 'integer' },
                sha256: { type: 'string' },
                transferId: { type: 'string' },
                expiresAt: { type: 'integer' }
              },
              required: ['name', 'path', 'workspaceId', 'size', 'sha256', 'transferId', 'expiresAt']
            }
          },
          required: ['delivered', 'id', 'at', 'recipients', 'file']
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.recipients > 0
            ? `Offered ${value.file.name} (${value.file.size} bytes) to ${value.recipients} paired client${value.recipients === 1 ? '' : 's'}.`
            : `Queued ${value.file.name} in the phone inbox; no client is connected right now.`
        }]
      },
      async execute(args, exec) {
        if (exec?.signal?.aborted === true) throw new Error('file transfer cancelled')
        const requested = typeof args?.path === 'string' ? args.path.trim() : ''
        if (requested.length === 0) throw new Error('path is required')
        const shared = await shareFile({
          path: requested,
          workspaceId: typeof args?.workspaceId === 'string' ? args.workspaceId.trim() : ''
        })
        const sessionId = typeof args?.sessionId === 'string' && args.sessionId.trim().length > 0
          ? args.sessionId.trim()
          : String(exec?.agent?.sessionId ?? '')
        const title = typeof args?.title === 'string' && args.title.trim().length > 0
          ? args.title.trim()
          : shared.name
        const { item, delivered } = await inbox.raise({
          level: 'info',
          title,
          body: typeof args?.body === 'string' ? args.body : '',
          sessionId,
          kind: 'file',
          file: shared
        })
        return {
          delivered: delivered > 0,
          id: item.id,
          at: item.at,
          recipients: delivered,
          file: shared
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: 'Send file to phone',
        kind: 'other',
        rawInput: { path: args?.path ?? '' }
      })
    }
  ]
}
