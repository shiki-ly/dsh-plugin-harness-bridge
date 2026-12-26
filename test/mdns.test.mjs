import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MdnsAdvertiser,
  buildPacket,
  buildRecords,
  encodeName,
  parseQuestions
} from '../lib/mdns.mjs'

function queryPacket(name, type = 255) {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(0x1234, 0)
  header.writeUInt16BE(0, 2)
  header.writeUInt16BE(1, 4)
  const tail = Buffer.alloc(4)
  tail.writeUInt16BE(type, 0)
  tail.writeUInt16BE(1, 2)
  return Buffer.concat([header, encodeName(name), tail])
}

/** Minimal answer walker for the uncompressed packets we emit. */
function readRecords(packet) {
  const counts = {
    questions: packet.readUInt16BE(4),
    answers: packet.readUInt16BE(6),
    additionals: packet.readUInt16BE(10)
  }
  let offset = 12
  for (let index = 0; index < counts.questions; index += 1) {
    const name = readNameAt(packet, offset)
    offset = name.end + 4
  }
  const records = []
  const read = (count) => {
    for (let index = 0; index < count; index += 1) {
      const name = readNameAt(packet, offset)
      const type = packet.readUInt16BE(name.end)
      const ttl = packet.readUInt32BE(name.end + 4)
      const length = packet.readUInt16BE(name.end + 8)
      const start = name.end + 10
      records.push({ name: name.value, type, ttl, rdata: packet.subarray(start, start + length) })
      offset = start + length
    }
  }
  read(counts.answers)
  read(counts.additionals)
  return records
}

function readNameAt(buffer, offset) {
  const labels = []
  let position = offset
  while (true) {
    const length = buffer[position]
    position += 1
    if (length === 0) break
    labels.push(buffer.subarray(position, position + length).toString('utf8'))
    position += length
  }
  return { value: labels.join('.'), end: position }
}

test('DNS names round-trip and queries expose their question', () => {
  const encoded = encodeName('_harness-bridge._tcp.local')
  assert.ok(encoded.length > 10)
  const parsed = parseQuestions(queryPacket('_harness-bridge._tcp.local', 12))
  assert.equal(parsed.id, 0x1234)
  assert.deepEqual(parsed.questions, [{
    name: '_harness-bridge._tcp.local',
    type: 12,
    unicast: false
  }])
})

test('DNS-SD records carry PTR, SRV, TXT and A answers', () => {
  const records = buildRecords({
    serviceType: '_harness-bridge._tcp.local',
    instance: 'Harness Bridge._harness-bridge._tcp.local',
    host: 'test-host.local',
    port: 3999,
    addresses: ['192.168.5.3'],
    txt: { version: '0.8.0', id: 'gw-1', path: '/ws/mobile' }
  })
  const packet = buildPacket({
    answers: [records.ptr],
    additionals: [records.srv, records.txt, ...records.a]
  })
  const parsed = readRecords(packet)
  assert.equal(packet.readUInt16BE(6), 1)
  assert.equal(packet.readUInt16BE(10), 3)
  assert.equal(parsed[0].type, 12)
  assert.match(parsed[0].rdata.toString('utf8'), /Harness Bridge/)
  assert.equal(parsed[1].type, 33)
  assert.equal(parsed[1].rdata.readUInt16BE(4), 3999)
  assert.equal(parsed[2].type, 16)
  assert.match(parsed[2].rdata.toString('utf8'), /version=0\.8\.0/)
  assert.equal(parsed[3].type, 1)
  assert.deepEqual([...parsed[3].rdata], [192, 168, 5, 3])
})

test('advertiser answers a matching query and ignores other services', () => {
  const advertiser = new MdnsAdvertiser({ serviceName: 'Test Bridge', port: 3999, gatewayId: 'gw-1' })
  const sent = []
  advertiser.socket = {
    send(packet, offset, length, port, address, callback) {
      sent.push({ packet: Buffer.from(packet.subarray(offset, offset + length)), port, address })
      callback?.()
    }
  }
  advertiser.listening = true
  advertiser.onMessage(queryPacket('_harness-bridge._tcp.local', 12), { address: '192.168.5.3', port: 5353 })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].address, '224.0.0.251')
  const records = readRecords(sent[0].packet)
  assert.equal(records[0].type, 12)

  sent.length = 0
  advertiser.onMessage(queryPacket('_something-else._tcp.local', 12), { address: '192.168.5.3', port: 5353 })
  assert.equal(sent.length, 0)

  // A unicast query (source port 5353 but QU bit set) answers the sender.
  const query = queryPacket('_harness-bridge._tcp.local', 12)
  query.writeUInt16BE(0x8001, query.length - 2)
  advertiser.onMessage(query, { address: '192.168.5.3', port: 5353 })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].address, '192.168.5.3')

  advertiser.listening = false
  advertiser.socket = undefined
  advertiser.stop()
})
