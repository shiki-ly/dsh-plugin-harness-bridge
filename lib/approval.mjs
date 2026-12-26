import crypto from 'node:crypto'

/**
 * Bridge-owned command approvals. The host approval waterfall is turn-scoped
 * and refuses calls made outside an agent turn, so a bridge-launched command
 * cannot borrow it. This queue keeps the human gate on the desktop panel
 * instead: the phone asks, the local panel clicks, the shell only runs after
 * that click.
 */
export class CommandApprovalQueue {
  constructor({ ttlMs = 120 * 1000, maxPending = 8, onChange = () => {}, logger = () => {} } = {}) {
    this.ttlMs = Math.max(5000, Number(ttlMs) || 120 * 1000)
    this.maxPending = Math.max(1, Number(maxPending) || 8)
    this.onChange = typeof onChange === 'function' ? onChange : () => {}
    this.logger = typeof logger === 'function' ? logger : () => {}
    this.pending = new Map()
  }

  get size() {
    return this.pending.size
  }

  publicEntry(entry) {
    return {
      approvalId: entry.id,
      command: entry.command,
      label: entry.label,
      workdir: entry.workdir,
      deviceId: entry.deviceId,
      deviceName: entry.deviceName,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt
    }
  }

  list() {
    return [...this.pending.values()].map((entry) => this.publicEntry(entry))
  }

  /**
   * Park one command. The returned promise resolves with
   * `{approved, actor, reason?}`; it never rejects so callers can map a denial
   * to their own wire error.
   */
  request({ command, workdir, label, deviceId, deviceName, clientId } = {}) {
    if (this.pending.size >= this.maxPending) {
      const error = new Error('too many commands are waiting for desktop approval')
      error.code = 'run/approval-queue-full'
      throw error
    }
    const now = Date.now()
    const id = `appr-${crypto.randomUUID().slice(0, 8)}`
    let resolve
    const promise = new Promise((done) => { resolve = done })
    const entry = {
      id,
      command: String(command ?? ''),
      label: String(label ?? ''),
      workdir: String(workdir ?? ''),
      deviceId: String(deviceId ?? ''),
      deviceName: String(deviceName ?? ''),
      clientId: String(clientId ?? ''),
      createdAt: now,
      expiresAt: now + this.ttlMs,
      resolve,
      timer: undefined
    }
    entry.timer = setTimeout(() => this.decide(id, false, 'system', 'timeout'), this.ttlMs)
    entry.timer.unref?.()
    this.pending.set(id, entry)
    this.onChange('requested', this.publicEntry(entry))
    return { id, promise, expiresAt: entry.expiresAt }
  }

  decide(id, approved, actor = 'local-panel', reason = '') {
    const entry = this.pending.get(String(id ?? ''))
    if (entry === undefined) return { ok: false, reason: 'not-found' }
    this.pending.delete(entry.id)
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    const decision = {
      approved: approved === true,
      actor,
      at: Date.now(),
      ...(reason.length > 0 ? { reason } : {})
    }
    entry.resolve(decision)
    this.onChange('resolved', { ...this.publicEntry(entry), ...decision })
    return { ok: true, ...decision }
  }

  /** Stop waiting: every parked command resolves as denied. */
  close(reason = 'server-stopping') {
    for (const entry of [...this.pending.values()]) this.decide(entry.id, false, 'system', reason)
  }

  /** A disconnected requester must not leave a command that can fire later. */
  closeForClient(clientId, reason = 'device-disconnected') {
    const id = String(clientId ?? '')
    if (id.length === 0) return
    for (const entry of [...this.pending.values()]) {
      if (entry.clientId === id) this.decide(entry.id, false, 'system', reason)
    }
  }
}
