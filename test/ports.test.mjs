import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  collectDescendants,
  mergePorts,
  parseListeningName,
  parseLsof,
  parseProcNetTcp,
  parseProcessTable,
  parseSs,
  probeListenerPorts
} from '../lib/ports.mjs'
import { wrapWithPidCapture } from '../lib/run.mjs'

test('process table finds every descendant of the shell pid', () => {
  const table = parseProcessTable(`
    100   1
    101 100
    102 101
    200 100
    300   1
  `)
  assert.deepEqual(collectDescendants(100, table).sort((a, b) => a - b), [100, 101, 102, 200])
  assert.deepEqual(collectDescendants(999, table), [999])
})

test('listening names parse wildcard, IPv4 and IPv6 forms', () => {
  assert.deepEqual(parseListeningName('*:3000'), { address: '0.0.0.0', port: 3000 })
  assert.deepEqual(parseListeningName('127.0.0.1:5173'), { address: '127.0.0.1', port: 5173 })
  assert.deepEqual(parseListeningName('[::1]:8080'), { address: '::1', port: 8080 })
  assert.equal(parseListeningName('127.0.0.1:70000'), undefined)
  assert.equal(parseListeningName('not-a-port'), undefined)
})

test('lsof -Fpn output maps pids to listening ports', () => {
  const entries = parseLsof(`
p1234
f9
n*:3000
f10
n127.0.0.1:5173
p5678
f3
n[::1]:8080
`)
  assert.deepEqual(entries, [
    { pid: 1234, address: '0.0.0.0', port: 3000 },
    { pid: 1234, address: '127.0.0.1', port: 5173 },
    { pid: 5678, address: '::1', port: 8080 }
  ])
})

test('ss and /proc listeners are parsed without lsof', () => {
  const ss = parseSs(`
State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
LISTEN 0      511    127.0.0.1:3000   0.0.0.0:*    users:(("node",pid=42,fd=20))
LISTEN 0      511    [::]:8080        [::]:*       users:(("go",pid=43,fd=3))
`)
  assert.deepEqual(ss, [
    { pid: 42, address: '127.0.0.1', port: 3000 },
    { pid: 43, address: '::', port: 8080 }
  ])
  const proc = parseProcNetTcp(`
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1
   1: 00000000:0016 00000000:0000 01 00000000:00000000 00:00000000 00000000     0        0 99999 1
`)
  assert.deepEqual([...proc.entries()], [[12345, { address: '127.0.0.1', port: 3000 }]])
})

test('merged ports are de-duplicated and sorted', () => {
  assert.deepEqual(mergePorts([
    { pid: 1, address: '0.0.0.0', port: 3000 },
    { pid: 2, address: '0.0.0.0', port: 3000 },
    { pid: 3, address: '127.0.0.1', port: 80 }
  ]), [
    { address: '127.0.0.1', port: 80, pids: [3] },
    { address: '0.0.0.0', port: 3000, pids: [1, 2] }
  ])
})

test('a live process tree reports its listening port', async () => {
  const server = http.createServer((_request, response) => response.end('ok'))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const result = await probeListenerPorts(process.pid)
    if (result.supported !== true) return
    assert.ok(result.ports.some((entry) => entry.port === port), `missing ${port} in ${JSON.stringify(result.ports)}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('the pid wrapper keeps the user command and quotes the path', () => {
  const wrapped = wrapWithPidCapture('echo "hi"', "/tmp/it's here/run-1.pid")
  assert.ok(wrapped.startsWith('printf'))
  assert.ok(wrapped.endsWith('; echo "hi"'))
  assert.ok(wrapped.includes(`'/tmp/it'\\''s here/run-1.pid'`))
  assert.equal(wrapWithPidCapture('echo hi', ''), 'echo hi')
})
