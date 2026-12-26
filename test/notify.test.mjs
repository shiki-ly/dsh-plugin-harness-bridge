import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { NotifyInbox, notifyToolDefinitions } from '../lib/notify.mjs'

async function makeInbox() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-notify-'))
  const inbox = new NotifyInbox({ stateDir: dir, maxItems: 3 })
  await inbox.load()
  return { dir, inbox }
}

test('notify inbox persists, caps and acknowledges items', async () => {
  const { dir, inbox } = await makeInbox()
  try {
    const first = await inbox.raise({ title: 'one', body: 'hello' })
    assert.equal(first.item.read, false)
    assert.equal(first.delivered, 0)
    await inbox.raise({ title: 'two', level: 'warn' })
    await inbox.raise({ title: 'three' })
    await inbox.raise({ title: 'four' })
    const listed = inbox.list()
    assert.equal(listed.items.length, 3)
    assert.deepEqual(listed.items.map((item) => item.title), ['two', 'three', 'four'])
    assert.equal(listed.unread, 3)

    const acked = await inbox.ack(first.item.id)
    assert.deepEqual(acked, { acked: false, reason: 'not-found', id: first.item.id })
    const live = await inbox.ack(listed.items[0].id)
    assert.equal(live.acked, true)
    assert.equal(live.unread, 2)

    const reloaded = new NotifyInbox({ stateDir: dir, maxItems: 3 })
    await reloaded.load()
    assert.equal(reloaded.unreadCount(), 2)
    assert.equal(reloaded.items[0].title, 'two')
    assert.equal(reloaded.items[0].read, true)

    const all = await reloaded.ackAll()
    assert.deepEqual(all, { acked: 2, unread: 0 })
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('notify inbox validates and reports delivery', async () => {
  const { dir, inbox } = await makeInbox()
  try {
    inbox.onRaise = () => 2
    await assert.rejects(() => inbox.raise({ title: '   ' }), /title is required/)
    const raised = await inbox.raise({ title: 'x'.repeat(200), body: 'y'.repeat(5000), level: 'loud' })
    assert.equal(raised.delivered, 2)
    assert.equal(raised.item.level, 'info')
    assert.ok(raised.item.title.length <= 120)
    assert.ok(raised.item.body.length <= 4000)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('notify tools raise inbox items and share files', async () => {
  const { dir, inbox } = await makeInbox()
  try {
    const shared = {
      name: 'report.pdf',
      path: 'out/report.pdf',
      workspaceId: 'w1',
      size: 1200,
      sha256: 'a'.repeat(64),
      transferId: 't-1',
      expiresAt: Date.now() + 60000
    }
    const definitions = notifyToolDefinitions({
      inbox,
      shareFile: async (request) => {
        assert.equal(request.workspaceId, 'w1')
        return shared
      }
    })
    assert.deepEqual(definitions.map((item) => item.name), ['notify_phone', 'send_file_to_phone'])
    for (const definition of definitions) {
      assert.equal(definition.parameters.type, 'object')
      assert.ok(Array.isArray(definition.parameters.required))
      assert.equal(typeof definition.output.render, 'function')
      assert.equal(typeof definition.execute, 'function')
    }

    const notify = definitions[0]
    const result = await notify.execute({ title: 'Build done', body: 'green' }, { agent: { sessionId: 's1' } })
    assert.equal(result.recipients, 0)
    assert.equal(result.delivered, false)
    const item = inbox.items.at(-1)
    assert.equal(item.sessionId, 's1')
    assert.equal(item.kind, 'message')
    const rendered = notify.output.render({}, result)
    assert.match(rendered[0].text, /no client is connected/)

    const sender = definitions[1]
    const sent = await sender.execute(
      { path: 'out/report.pdf', workspaceId: 'w1', body: 'here you go' },
      { agent: { sessionId: 's2' } }
    )
    assert.equal(sent.file.transferId, 't-1')
    assert.equal(sent.file.name, 'report.pdf')
    const fileItem = inbox.items.at(-1)
    assert.equal(fileItem.kind, 'file')
    assert.equal(fileItem.title, 'report.pdf')
    assert.equal(fileItem.sessionId, 's2')
    assert.equal(fileItem.file.sha256, shared.sha256)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('notify tools honor cancellation and missing arguments', async () => {
  const { dir, inbox } = await makeInbox()
  try {
    const [notify, sender] = notifyToolDefinitions({ inbox, shareFile: async () => ({}) })
    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(() => notify.execute({ title: 'x' }, { signal: aborted.signal }), /cancelled/)
    await assert.rejects(() => notify.execute({}, { agent: { sessionId: 's1' } }), /title is required/)
    await assert.rejects(() => sender.execute({}, { agent: { sessionId: 's1' } }), /path is required/)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})
