import dgram from 'node:dgram'
import os from 'node:os'
import { BRIDGE_VERSION } from './host.mjs'

const GROUP = '224.0.0.251'
const MDNS_PORT = 5353
const DEFAULT_TTL = 120
const TYPE_A = 1
const TYPE_PTR = 12
const TYPE_TXT = 16
const TYPE_SRV = 33
const TYPE_ANY = 255
const CLASS_IN = 1
const FLAG_RESPONSE = 0x8400

function normalizeLabel(value, fallback) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\./g, '-')
    .trim()
    .slice(0, 63)
  return text.length > 0 ? text : fallback
}

function hostLabel() {
  return normalizeLabel(String(os.hostname() || 'harness-host').split('.')[0], 'harness-host')
}

/** DNS name → wire labels, no compression (responses stay well under 1500 bytes). */
export function encodeName(name) {
  const labels = String(name ?? '').split('.').filter((label) => label.length > 0)
  const parts = []
  for (const label of labels) {
    const bytes = Buffer.from(label, 'utf8')
    if (bytes.length === 0 || bytes.length > 63) throw new Error(`invalid DNS label: ${label}`)
    parts.push(Buffer.from([bytes.length]), bytes)
  }
  parts.push(Buffer.from([0]))
  return Buffer.concat(parts)
}

/** Read one possibly-compressed name; returns the name and the offset after it. */
export function readName(buffer, offset) {
  const labels = []
  let position = offset
  let end = -1
  let jumps = 0
  while (true) {
    const length = buffer[position]
    if (length === undefined) throw new Error('truncated DNS name')
    if ((length & 0xc0) === 0xc0) {
      if (end < 0) end = position + 2
      const pointer = ((length & 0x3f) << 8) | buffer[position + 1]
      if (++jumps > 16) throw new Error('DNS compression loop')
      position = pointer
      continue
    }
    position += 1
    if (length === 0) {
      if (end < 0) end = position
      break
    }
    labels.push(buffer.subarray(position, position + length).toString('utf8'))
    position += length
  }
  return { name: labels.join('.'), end }
}

/** Questions from a query packet; ignores answers/authority sections. */
export function parseQuestions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return { id: 0, flags: 0, questions: [] }
  const id = buffer.readUInt16BE(0)
  const flags = buffer.readUInt16BE(2)
  if ((flags & 0x8000) !== 0) return { id, flags, questions: [] }
  const count = buffer.readUInt16BE(4)
  const questions = []
  let offset = 12
  for (let index = 0; index < count; index += 1) {
    try {
      const { name, end } = readName(buffer, offset)
      if (end + 4 > buffer.length) break
      questions.push({
        name,
        type: buffer.readUInt16BE(end),
        unicast: (buffer.readUInt16BE(end + 2) & 0x8000) !== 0
      })
      offset = end + 4
    } catch {
      break
    }
  }
  return { id, flags, questions }
}

function rr(name, type, rdata, ttl) {
  const head = Buffer.alloc(10)
  head.writeUInt16BE(type, 0)
  head.writeUInt16BE(CLASS_IN, 2)
  head.writeUInt32BE(Math.max(0, ttl), 4)
  head.writeUInt16BE(rdata.length, 8)
  return Buffer.concat([encodeName(name), head, rdata])
}

function txtRdata(txt) {
  const chunks = []
  for (const [key, value] of Object.entries(txt ?? {})) {
    if (value === undefined || value === null) continue
    const text = Buffer.from(`${key}=${value}`, 'utf8')
    chunks.push(Buffer.from([Math.min(text.length, 255)]), text.subarray(0, 255))
  }
  if (chunks.length === 0) chunks.push(Buffer.from([0]))
  return Buffer.concat(chunks)
}

function srvRdata(port, target) {
  const head = Buffer.alloc(6)
  head.writeUInt16BE(0, 0)
  head.writeUInt16BE(0, 2)
  head.writeUInt16BE(port, 4)
  return Buffer.concat([head, encodeName(target)])
}

function ipv4Rdata(address) {
  const parts = String(address ?? '').split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined
  return Buffer.from(parts)
}

/**
 * One DNS-SD record set for this gateway. `includeA` is false for goodbye
 * packets, where the address records add nothing.
 */
export function buildRecords({ serviceType, instance, host, port, addresses, txt, ttl = DEFAULT_TTL }) {
  const records = {
    ptr: rr(serviceType, TYPE_PTR, encodeName(instance), ttl),
    srv: rr(instance, TYPE_SRV, srvRdata(port, host), ttl),
    txt: rr(instance, TYPE_TXT, txtRdata({ ...txt, path: txt?.path ?? '/ws/mobile' }), ttl),
    a: []
  }
  for (const address of addresses ?? []) {
    const rdata = ipv4Rdata(address)
    if (rdata !== undefined) records.a.push(rr(host, TYPE_A, rdata, ttl))
  }
  return records
}

export function buildPacket({ id = 0, answers = [], additionals = [] }) {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(id & 0xffff, 0)
  header.writeUInt16BE(FLAG_RESPONSE, 2)
  header.writeUInt16BE(0, 4)
  header.writeUInt16BE(answers.length, 6)
  header.writeUInt16BE(0, 8)
  header.writeUInt16BE(additionals.length, 10)
  return Buffer.concat([header, ...answers, ...additionals])
}

function matchesQuestion(question, names) {
  const wanted = String(question.name ?? '').toLowerCase().replace(/\.$/, '')
  if (question.type === TYPE_ANY) return names.some((name) => wanted === name.toLowerCase())
  return names.some((name) => wanted === name.toLowerCase())
}

function localAddresses() {
  const addresses = []
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      // Loopback and link-local are useless in an A record; RFC 2544
      // benchmarking ranges (e.g. 198.18.0.0/15 proxy TUNs) are not real LANs.
      if (entry.address.startsWith('127.') || entry.address.startsWith('169.254.')) continue
      if (/^198\.(18|19)\./.test(entry.address)) continue
      if (!addresses.includes(entry.address)) addresses.push(entry.address)
    }
  }
  return addresses
}

/**
 * A tiny DNS-SD responder (RFC 6762/6763) for `_harness-bridge._tcp`.
 * Publishing is opt-in; the gateway keeps `publicUrl`/QR as the source of
 * truth and treats discovery as a convenience.
 */
export class MdnsAdvertiser {
  constructor({ serviceName = '', port = 3085, gatewayId = '', mode = 'persistent', logger = () => {} } = {}) {
    this.serviceType = '_harness-bridge._tcp.local'
    this.instance = `${normalizeLabel(serviceName || hostLabel(), 'Harness Bridge')}.${this.serviceType}`
    this.host = `${hostLabel()}.local`
    this.port = port
    this.gatewayId = gatewayId
    this.mode = mode
    this.logger = typeof logger === 'function' ? logger : () => {}
    this.socket = undefined
    this.listening = false
    this.lastAnnounceAt = 0
    this.error = ''
    this.timers = []
    this.interval = undefined
  }

  txt() {
    return {
      version: BRIDGE_VERSION,
      id: this.gatewayId,
      path: '/ws/mobile',
      mode: this.mode
    }
  }

  status() {
    return {
      enabled: this.socket !== undefined,
      listening: this.listening,
      serviceType: this.serviceType.replace(/\.local$/, ''),
      serviceName: this.instance.replace(new RegExp(`\\.${this.serviceType.replace(/\./g, '\\.')}$`), ''),
      host: this.host,
      port: this.port,
      addresses: localAddresses(),
      lastAnnounceAt: this.lastAnnounceAt,
      error: this.error
    }
  }

  async start() {
    if (this.socket !== undefined) return this.status()
    this.error = ''
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    this.socket = socket
    await new Promise((resolve) => {
      const onError = (error) => {
        this.error = String(error?.code ?? error?.message ?? error)
        this.logger('warn', `mDNS listener failed: ${this.error}`)
        this.socket = undefined
        this.listening = false
        try { socket.close() } catch {}
        resolve()
      }
      socket.once('error', onError)
      socket.bind(MDNS_PORT, '0.0.0.0', () => {
        if (this.socket !== socket) {
          // stop() landed while the bind was in flight.
          try { socket.close() } catch {}
          resolve()
          return
        }
        socket.off('error', onError)
        socket.on('error', (error) => {
          this.error = String(error?.code ?? error?.message ?? error)
          this.logger('warn', `mDNS socket error: ${this.error}`)
        })
        socket.on('message', (message, remote) => this.onMessage(message, remote))
        try { socket.addMembership(GROUP) } catch {}
        for (const address of localAddresses()) {
          try { socket.addMembership(GROUP, address) } catch {}
        }
        try { socket.setMulticastTTL(255) } catch {}
        try { socket.setMulticastLoopback(false) } catch {}
        this.listening = true
        resolve()
      })
    })
    if (!this.listening) return this.status()
    // RFC 6762 asks for a small announcement burst so a lost packet does not
    // delay discovery by a full TTL.
    this.announce()
    for (const delay of [1000, 3000]) {
      const timer = setTimeout(() => this.announce(), delay)
      timer.unref?.()
      this.timers.push(timer)
    }
    this.interval = setInterval(() => this.announce(), 60 * 1000)
    this.interval.unref?.()
    return this.status()
  }

  update({ port, serviceName, mode } = {}) {
    if (Number.isInteger(port) && port > 0) this.port = port
    if (typeof serviceName === 'string' && serviceName.trim().length > 0) {
      this.instance = `${normalizeLabel(serviceName, 'Harness Bridge')}.${this.serviceType}`
    }
    if (typeof mode === 'string' && mode.length > 0) this.mode = mode
    if (this.listening) this.announce()
  }

  stop() {
    for (const timer of this.timers.splice(0)) clearTimeout(timer)
    if (this.interval !== undefined) clearInterval(this.interval)
    this.interval = undefined
    if (this.socket !== undefined && this.listening) this.send(buildPacket({
      answers: Object.values(this.buildRecords(0)).flat()
    }), GROUP)
    if (this.socket !== undefined) {
      try { this.socket.close() } catch {}
    }
    this.socket = undefined
    this.listening = false
  }

  buildRecords(ttl = DEFAULT_TTL) {
    return buildRecords({
      serviceType: this.serviceType,
      instance: this.instance,
      host: this.host,
      port: this.port,
      addresses: localAddresses(),
      txt: this.txt(),
      ttl
    })
  }

  announce() {
    if (!this.listening) return
    const records = this.buildRecords(DEFAULT_TTL)
    this.send(buildPacket({
      answers: [records.ptr],
      additionals: [records.srv, records.txt, ...records.a]
    }), GROUP)
    this.lastAnnounceAt = Date.now()
  }

  onMessage(message, remote) {
    const query = parseQuestions(message)
    if (query.questions.length === 0) return
    const answers = []
    const additionals = []
    const names = [this.serviceType, this.instance, this.host]
    const wantsService = query.questions.some((question) => {
      const name = String(question.name ?? '').toLowerCase().replace(/\.$/, '')
      return name === '_services._dns-sd._udp.local'
    })
    if (!wantsService && !query.questions.some((question) => matchesQuestion(question, names))) return

    const records = this.buildRecords(DEFAULT_TTL)
    for (const question of query.questions) {
      const name = String(question.name ?? '').toLowerCase().replace(/\.$/, '')
      if (name === '_services._dns-sd._udp.local') {
        answers.push(rr(name, TYPE_PTR, encodeName(this.serviceType), DEFAULT_TTL))
        continue
      }
      if (name === this.serviceType.toLowerCase() && (question.type === TYPE_PTR || question.type === TYPE_ANY)) {
        answers.push(records.ptr)
      } else if (name === this.instance.toLowerCase() && question.type === TYPE_SRV) {
        answers.push(records.srv)
      } else if (name === this.instance.toLowerCase() && question.type === TYPE_TXT) {
        answers.push(records.txt)
      } else if (name === this.host.toLowerCase() && (question.type === TYPE_A || question.type === TYPE_ANY)) {
        answers.push(...records.a)
      } else if (question.type === TYPE_ANY) {
        if (name === this.instance.toLowerCase()) answers.push(records.srv, records.txt)
        if (name === this.host.toLowerCase()) answers.push(...records.a)
      }
    }
    if (answers.length === 0) return
    if (records.a.length > 0) additionals.push(...records.a.slice(0, 4))
    const unicast = remote.port !== MDNS_PORT || query.questions.some((question) => question.unicast)
    const packet = buildPacket({
      id: unicast ? query.id : 0,
      answers,
      additionals: unicast ? additionals : []
    })
    if (unicast) this.send(packet, remote.address, remote.port)
    else this.send(packet, GROUP)
  }

  send(packet, address, port = MDNS_PORT) {
    if (this.socket === undefined) return
    try {
      this.socket.send(packet, 0, packet.length, port, address, () => {})
    } catch (error) {
      this.logger('warn', `mDNS send failed: ${String(error?.message ?? error)}`)
    }
  }
}

export { GROUP as MDNS_GROUP, MDNS_PORT }
