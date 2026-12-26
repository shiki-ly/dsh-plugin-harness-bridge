import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  UploadManager,
  WatchManager,
  deleteEntry,
  editTextFile,
  gitCommit,
  gitDiff,
  gitLog,
  gitRevert,
  gitStatus,
  isInside,
  listDirectory,
  readFile,
  renameEntry,
  resolveInside,
  searchFiles,
  writeFileText,
  WorkspaceError
} from '../lib/workspace.mjs'

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

async function tempRoot(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-ws-'))
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }) })
  return dir
}

test('resolveInside rejects traversal and absolute paths', async (t) => {
  const root = await tempRoot(t)
  await fsp.writeFile(path.join(root, 'a.txt'), 'x')
  assert.equal((await resolveInside(root, 'a.txt')).relative, 'a.txt')
  await assert.rejects(() => resolveInside(root, '../outside.txt'), (error) => error.code === 'files/outside-workspace')
  await assert.rejects(() => resolveInside(root, '/etc/passwd'), (error) => error.code === 'files/outside-workspace')
  assert.equal(isInside(root, path.join(root, 'x')), true)
  assert.equal(isInside(root, `${root}-evil`), false)
})

test('symlinks may not escape the workspace', async (t) => {
  const root = await tempRoot(t)
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-outside-'))
  t.after(async () => { await fsp.rm(outside, { recursive: true, force: true }) })
  await fsp.writeFile(path.join(outside, 'secret.txt'), 'secret')
  await fsp.symlink(outside, path.join(root, 'link'))
  await assert.rejects(
    () => readFile(root, 'link/secret.txt'),
    (error) => error instanceof WorkspaceError && error.code === 'files/outside-workspace'
  )
})

test('listDirectory sorts directories first and readFile pages data', async (t) => {
  const root = await tempRoot(t)
  await fsp.mkdir(path.join(root, 'sub'))
  await fsp.writeFile(path.join(root, 'b.txt'), '0123456789')
  await fsp.writeFile(path.join(root, 'a.txt'), 'abc')
  const listing = await listDirectory(root, '')
  assert.deepEqual(listing.entries.map((entry) => entry.name), ['sub', 'a.txt', 'b.txt'])
  assert.equal(listing.entries[0].type, 'directory')

  const window = await readFile(root, 'b.txt', { offset: 2, length: 4 })
  assert.equal(window.data, '2345')
  assert.equal(window.size, 10)
  assert.equal(window.truncated, true)
  assert.equal(window.nextOffset, 6)

  const binary = await readFile(root, 'b.txt', { encoding: 'base64', offset: 0, length: 3 })
  assert.equal(binary.data, Buffer.from('012').toString('base64'))
})

test('searchFiles reports line numbers and skips vendored trees', async (t) => {
  const root = await tempRoot(t)
  await fsp.mkdir(path.join(root, 'node_modules'))
  await fsp.mkdir(path.join(root, 'src'))
  await fsp.writeFile(path.join(root, 'src', 'main.ts'), 'alpha\nconst needle = 1\nneedle again\n')
  await fsp.writeFile(path.join(root, 'node_modules', 'vendored.js'), 'needle\n')
  await fsp.writeFile(path.join(root, 'blob.bin'), Buffer.from([0, 1, 2, 3]))
  const found = await searchFiles(root, 'needle')
  assert.equal(found.results.length, 2)
  assert.equal(found.results[0].path, 'src/main.ts')
  assert.equal(found.results[0].line, 2)
  assert.ok(found.results.every((entry) => !entry.path.includes('node_modules')))
})

test('git status, diff and log read a real repository', async (t) => {
  const root = await tempRoot(t)
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root })
    await fsp.writeFile(path.join(root, 'a.txt'), 'one\n')
    execFileSync('git', ['add', '.'], { cwd: root })
    execFileSync('git', ['commit', '--quiet', '-m', 'initial'], { cwd: root })
  } catch (error) {
    t.skip(`git unavailable: ${String(error?.message ?? error)}`)
    return
  }
  const clean = await gitStatus(root)
  assert.equal(clean.clean, true)
  assert.equal(clean.branch.head.length > 0, true)

  await fsp.appendFile(path.join(root, 'a.txt'), 'two\n')
  const dirty = await gitStatus(root)
  assert.equal(dirty.entries.length, 1)
  assert.equal(dirty.entries[0].path, 'a.txt')
  assert.equal(dirty.entries[0].kind, 'changed')

  const diff = await gitDiff(root, {})
  assert.match(diff.patch, /\+two/)

  const log = await gitLog(root, { limit: 5 })
  assert.equal(log.entries.length, 1)
  assert.equal(log.entries[0].subject, 'initial')
})

test('write requires create for a new file and expectedVersion for an existing one', async (t) => {
  const root = await tempRoot(t)
  await assert.rejects(
    () => writeFileText(root, 'notes.md', 'hello'),
    (error) => error.code === 'files/not-found'
  )
  const created = await writeFileText(root, 'notes.md', 'hello\n', { create: true })
  assert.equal(created.created, true)
  assert.equal(created.bytes, 6)
  assert.match(created.version, /^\d+:\d+$/)
  assert.equal(await fsp.readFile(path.join(root, 'notes.md'), 'utf8'), 'hello\n')

  await assert.rejects(
    () => writeFileText(root, 'notes.md', 'no version'),
    (error) => error.code === 'files/version-required'
  )
  await assert.rejects(
    () => writeFileText(root, 'notes.md', 'stale', { expectedVersion: '1:1' }),
    (error) => error.code === 'files/version-conflict' && error.data.currentVersion === created.version
  )
  const updated = await writeFileText(root, 'notes.md', 'world\n', { expectedVersion: created.version })
  assert.equal(updated.created, false)
  assert.equal(await fsp.readFile(path.join(root, 'notes.md'), 'utf8'), 'world\n')
  await writeFileText(root, 'notes.md', 'forced\n', { force: true })
  assert.equal(await fsp.readFile(path.join(root, 'notes.md'), 'utf8'), 'forced\n')

  await assert.rejects(
    () => writeFileText(root, '../escape.txt', 'x', { create: true }),
    (error) => error.code === 'files/outside-workspace'
  )
  const nested = await writeFileText(root, 'deep/dir/file.txt', 'nested', { create: true })
  assert.equal(nested.created, true)
})

test('edit replaces literally and refuses ambiguous or missing matches', async (t) => {
  const root = await tempRoot(t)
  await fsp.writeFile(path.join(root, 'a.txt'), 'alpha beta alpha\n')
  const before = await resolveInside(root, 'a.txt')
  const version = `${Math.trunc((await fsp.stat(before.absolute)).mtimeMs)}:${(await fsp.stat(before.absolute)).size}`

  await assert.rejects(
    () => editTextFile(root, 'a.txt', { oldString: 'alpha', newString: 'x', expectedVersion: version }),
    (error) => error.code === 'files/ambiguous-match' && error.data.occurrences === 2
  )
  await assert.rejects(
    () => editTextFile(root, 'a.txt', { oldString: 'missing', newString: 'x', expectedVersion: version }),
    (error) => error.code === 'files/no-match'
  )
  const edited = await editTextFile(root, 'a.txt', { oldString: 'alpha', newString: 'omega', replaceAll: true, expectedVersion: version })
  assert.equal(edited.replacements, 2)
  assert.equal(await fsp.readFile(path.join(root, 'a.txt'), 'utf8'), 'omega beta omega\n')
})

test('delete and rename stay inside the workspace and never follow the final symlink', async (t) => {
  const root = await tempRoot(t)
  await fsp.mkdir(path.join(root, 'dir'))
  await fsp.writeFile(path.join(root, 'dir', 'a.txt'), 'a')
  await fsp.writeFile(path.join(root, 'b.txt'), 'b')

  await assert.rejects(
    () => deleteEntry(root, 'dir'),
    (error) => error.code === 'files/recursive-required'
  )
  await assert.rejects(
    () => deleteEntry(root, ''),
    (error) => error.code === 'files/invalid-path'
  )
  const removed = await deleteEntry(root, 'dir', { recursive: true })
  assert.equal(removed.deleted, true)
  await assert.rejects(() => fsp.stat(path.join(root, 'dir')), (error) => error.code === 'ENOENT')

  await assert.rejects(
    () => renameEntry(root, 'b.txt', '../moved.txt'),
    (error) => error.code === 'files/outside-workspace'
  )
  const renamed = await renameEntry(root, 'b.txt', 'c.txt')
  assert.equal(renamed.from, 'b.txt')
  assert.equal(renamed.to, 'c.txt')
  assert.equal(await fsp.readFile(path.join(root, 'c.txt'), 'utf8'), 'b')
  await fsp.writeFile(path.join(root, 'b.txt'), 'second')
  await assert.rejects(
    () => renameEntry(root, 'c.txt', 'b.txt'),
    (error) => error.code === 'files/already-exists'
  )
  const overwritten = await renameEntry(root, 'c.txt', 'b.txt', { overwrite: true })
  assert.equal(overwritten.overwritten, true)
  assert.equal(await fsp.readFile(path.join(root, 'b.txt'), 'utf8'), 'b')

  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-outside-entry-'))
  t.after(async () => { await fsp.rm(outside, { recursive: true, force: true }) })
  await fsp.writeFile(path.join(outside, 'secret.txt'), 'secret')
  await fsp.symlink(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'))
  await deleteEntry(root, 'link.txt')
  assert.equal(await fsp.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'secret')
})

test('upload stages chunks, verifies sha256 and moves atomically', async (t) => {
  const root = await tempRoot(t)
  const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-uploads-'))
  t.after(async () => { await fsp.rm(stateDir, { recursive: true, force: true }) })
  const uploads = new UploadManager({ stateDir, maxBytes: 1024 * 1024, chunkBytes: 4 })
  t.after(() => uploads.close())

  const body = 'hello upload'
  const session = await uploads.begin({ root, relative: 'up.txt', size: body.length, sha256: sha256(body) })
  assert.equal(session.chunkBytes, 4)
  const first = await uploads.chunk({ uploadId: session.uploadId, offset: 0, data: Buffer.from(body.slice(0, 4)).toString('base64') })
  assert.equal(first.received, 4)
  await assert.rejects(
    () => uploads.chunk({ uploadId: session.uploadId, offset: 3, data: Buffer.from('x').toString('base64') }),
    (error) => error.code === 'files/offset-mismatch'
  )
  await uploads.chunk({ uploadId: session.uploadId, offset: 4, data: Buffer.from(body.slice(4)).toString('base64') })
  await assert.rejects(
    () => uploads.finish({ uploadId: session.uploadId, sha256: sha256('other') }),
    (error) => error.code === 'files/checksum-mismatch'
  )
  const finished = await uploads.finish({ uploadId: session.uploadId, sha256: sha256(body) })
  assert.equal(finished.path, 'up.txt')
  assert.equal(await fsp.readFile(path.join(root, 'up.txt'), 'utf8'), body)

  await assert.rejects(
    () => uploads.begin({ root, relative: 'up.txt', size: 1 }),
    (error) => error.code === 'files/already-exists'
  )
  const replace = await uploads.begin({ root, relative: 'up.txt', size: 2, overwrite: true })
  await uploads.chunk({ uploadId: replace.uploadId, offset: 0, data: Buffer.from('ok').toString('base64') })
  await uploads.finish({ uploadId: replace.uploadId })
  assert.equal(await fsp.readFile(path.join(root, 'up.txt'), 'utf8'), 'ok')

  const cancelled = await uploads.begin({ root, relative: 'cancel.txt', size: 3 })
  const cancelResult = await uploads.cancel({ uploadId: cancelled.uploadId })
  assert.equal(cancelResult.cancelled, true)
  await assert.rejects(() => fsp.stat(path.join(root, 'cancel.txt')), (error) => error.code === 'ENOENT')
})

test('watch emits debounced workspace-relative changes', async (t) => {
  const root = await tempRoot(t)
  const manager = new WatchManager({ debounceMs: 30 })
  t.after(() => manager.closeAll())
  const events = []
  const watch = await manager.create({
    root,
    workspaceId: 'w1',
    paths: [''],
    onEvent: (event) => events.push(event)
  })
  assert.equal(watch.watching, 1)
  // Give the platform watcher a tick to arm before the first write, then
  // retry the write once: a busy test runner can delay FSEvents delivery.
  await new Promise((resolve) => setTimeout(resolve, 50))
  const blocker = await fsp.open(path.join(root, 'watched.txt'), 'w')
  await blocker.close()
  let event
  for (let round = 0; round < 3 && event === undefined; round += 1) {
    for (let index = 0; index < 100 && event === undefined; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 30))
      event = events.find((entry) => entry.path === 'watched.txt')
    }
    if (event === undefined) {
      await fsp.appendFile(path.join(root, 'watched.txt'), 'retry\n')
    }
  }
  assert.ok(event !== undefined, 'expected a files.changed event')
  assert.equal(event.workspaceId, 'w1')
  assert.equal(event.watchId, watch.watchId)
  assert.equal(event.exists, true)
  assert.equal(manager.close(watch.watchId), true)
})

test('git revert restores tracked files and commit stages paths', async (t) => {
  const root = await tempRoot(t)
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root })
    await fsp.writeFile(path.join(root, 'a.txt'), 'one\n')
    execFileSync('git', ['add', '.'], { cwd: root })
    execFileSync('git', ['commit', '--quiet', '-m', 'initial'], { cwd: root })
  } catch (error) {
    t.skip(`git unavailable: ${String(error?.message ?? error)}`)
    return
  }
  await fsp.writeFile(path.join(root, 'a.txt'), 'changed\n')
  const reverted = await gitRevert(root, ['a.txt'])
  assert.equal(reverted.reverted, 1)
  assert.equal(await fsp.readFile(path.join(root, 'a.txt'), 'utf8'), 'one\n')

  await fsp.writeFile(path.join(root, 'b.txt'), 'new\n')
  const untracked = await gitRevert(root, ['b.txt'])
  assert.equal(untracked.items[0].reverted, false)
  assert.equal(untracked.items[0].reason, 'untracked')

  const commit = await gitCommit(root, { message: 'add b', paths: ['b.txt'] })
  assert.equal(commit.committed, true)
  assert.match(commit.commit, /^[a-f0-9]{40}$/)
  assert.equal(commit.subject, 'add b')
  const log = await gitLog(root, { limit: 5 })
  assert.equal(log.entries.length, 2)
  const nothing = await gitCommit(root, { message: 'again' })
  assert.equal(nothing.committed, false)
  assert.equal(nothing.reason, 'nothing-to-commit')
})
