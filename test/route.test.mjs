import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { endpointOf, peerOf, routeOf } from '../lib/gateway.mjs'
import { Store } from '../lib/store.mjs'

function request(remoteAddress, headers = {}) {
  return { headers, socket: { remoteAddress } }
}

test('a forwarded client header means the tunnel, even from loopback', () => {
  const viaCloudflare = request('127.0.0.1', {
    'cf-connecting-ip': '1.2.3.4',
    host: 'feeling-stars.trycloudflare.com',
    'x-forwarded-proto': 'https'
  })
  assert.equal(routeOf(viaCloudflare), 'tunnel')
  assert.equal(peerOf(viaCloudflare), '1.2.3.4')
  assert.equal(endpointOf(viaCloudflare, 'tunnel'), 'wss://feeling-stars.trycloudflare.com/ws/mobile')

  const viaProxy = request('127.0.0.1', { 'x-forwarded-for': '8.8.8.8, 10.0.0.1', host: 'bridge.example.com' })
  assert.equal(routeOf(viaProxy), 'tunnel')
  assert.equal(peerOf(viaProxy), '8.8.8.8')
})

test('a proxy that forwards only its own loopback is not a tunnel', () => {
  const forwardedSelf = request('127.0.0.1', { 'x-forwarded-for': '127.0.0.1', host: '127.0.0.1:3085' })
  assert.equal(routeOf(forwardedSelf), 'local')
  assert.equal(peerOf(forwardedSelf), '127.0.0.1')
})

test('a LAN client is reported as lan, with its own address', () => {
  const phone = request('192.168.5.4', { host: '192.168.5.3:3085' })
  assert.equal(routeOf(phone), 'lan')
  assert.equal(peerOf(phone), '192.168.5.4')
  assert.equal(endpointOf(phone, 'lan'), 'ws://192.168.5.3:3085/ws/mobile')

  const mapped = request('::ffff:192.168.5.4', { host: '192.168.5.3:3085' })
  assert.equal(peerOf(mapped), '192.168.5.4')
  assert.equal(routeOf(mapped), 'lan')
})

test('loopback without a forward is this machine', () => {
  const local = request('::1', { host: '[::1]:3085' })
  assert.equal(routeOf(local), 'local')
  assert.equal(peerOf(local), '::1')
  assert.equal(endpointOf(local, 'local'), 'ws://[::1]:3085/ws/mobile')
})

test('https forwarded proto forces wss even without the tunnel route', () => {
  const proxied = request('10.0.0.9', { host: 'bridge.example.com', 'x-forwarded-proto': 'https' })
  assert.equal(routeOf(proxied), 'lan')
  assert.equal(endpointOf(proxied, 'lan'), 'wss://bridge.example.com/ws/mobile')
})

test('a missing host header yields no endpoint instead of a broken URL', () => {
  assert.equal(endpointOf(request('192.168.5.4', {}), 'lan'), '')
})

test('the device keeps the road it last used', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-route-'))
  const config = {
    stateDir: dir,
    gatewayName: 'Test Mac',
    mode: 'persistent',
    pairingTtlMs: 60000,
    defaultScopes: ['talk', 'decide']
  }
  const store = new Store(config)
  await store.load()
  const created = await store.createDevice({ deviceId: 'dev-route', name: 'Phone', platform: 'harmonyos', scopes: ['talk'] })

  await store.touchDevice('dev-route', '192.168.5.4', {
    route: 'lan',
    endpoint: 'ws://192.168.5.3:3085/ws/mobile'
  })
  let device = store.publicDevices().find((entry) => entry.id === created.device.id)
  assert.equal(device.lastRoute, 'lan')
  assert.equal(device.lastEndpoint, 'ws://192.168.5.3:3085/ws/mobile')

  await store.touchDevice('dev-route', '203.0.113.9', {
    route: 'tunnel',
    endpoint: 'wss://rotated.example.com/ws/mobile'
  })
  const reloaded = new Store(config)
  await reloaded.load()
  device = reloaded.publicDevices().find((entry) => entry.id === created.device.id)
  assert.equal(device.lastRoute, 'tunnel')
  assert.equal(device.lastEndpoint, 'wss://rotated.example.com/ws/mobile')
  assert.equal(device.lastIp, '203.0.113.9')
})
