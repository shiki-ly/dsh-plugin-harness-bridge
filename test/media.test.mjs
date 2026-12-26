import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { readSessionFile, sessionFileRoots, SESSION_FILE_CHUNK_BYTES } from '../lib/media.mjs'

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

async function tempDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }) })
  return dir
}

test('sessionFileRoots keeps workspaces and a real cwd, refusing the root', () => {
  assert.deepEqual(
    sessionFileRoots(['/Users/me/project'], '/Users/me/project/sub'),
    ['/Users/me/project', '/Users/me/project/sub']
  )
  assert.deepEqual(sessionFileRoots([], '/'), [])
  assert.deepEqual(sessionFileRoots([], ''), [])
  assert.deepEqual(sessionFileRoots([''], 'relative/path'), [])
  // Duplicates collapse: a session cwd that is also its workspace.
  assert.deepEqual(sessionFileRoots(['/a'], '/a'), ['/a'])
})

test('readSessionFile pages an absolute path inside a root', async (t) => {
  const root = await tempDir(t, 'hb-media-')
  const file = path.join(root, 'shot.svg')
  const body = 'x'.repeat(SESSION_FILE_CHUNK_BYTES + 10)
  await fsp.writeFile(file, body)

  const first = await readSessionFile({ roots: [root], target: file })
  // The reported path is the resolved object's, not the caller's spelling.
  assert.equal(first.path, await fsp.realpath(file))
  assert.equal(first.name, 'shot.svg')
  assert.equal(first.encoding, 'base64')
  assert.equal(first.size, body.length)
  assert.equal(first.bytes, SESSION_FILE_CHUNK_BYTES)
  assert.equal(first.nextOffset, SESSION_FILE_CHUNK_BYTES)
  assert.equal(sha256(Buffer.from(first.data, 'base64')), sha256(body.slice(0, SESSION_FILE_CHUNK_BYTES)))

  const second = await readSessionFile({ roots: [root], target: file, offset: first.nextOffset })
  assert.equal(second.bytes, 10)
  assert.equal(second.nextOffset, null)
  assert.equal(Buffer.from(first.data, 'base64').toString() + Buffer.from(second.data, 'base64').toString(), body)
})

test('a short file finishes in one chunk even when the size is a multiple', async (t) => {
  const root = await tempDir(t, 'hb-media-')
  const file = path.join(root, 'a.png')
  await fsp.writeFile(file, 'abcdef')
  const value = await readSessionFile({ roots: [root], target: file })
  assert.equal(value.nextOffset, null)
  assert.equal(Buffer.from(value.data, 'base64').toString(), 'abcdef')
})

test('readSessionFile refuses paths outside every root', async (t) => {
  const root = await tempDir(t, 'hb-media-')
  const outside = await tempDir(t, 'hb-outside-')
  const secret = path.join(outside, 'secret.txt')
  await fsp.writeFile(secret, 'secret')

  await assert.rejects(
    () => readSessionFile({ roots: [root], target: secret }),
    (error) => error.code === 'files/outside-workspace'
  )
  await assert.rejects(
    () => readSessionFile({ roots: [], target: secret }),
    (error) => error.code === 'files/outside-workspace'
  )
  // A relative path is never resolved against the process cwd.
  await assert.rejects(
    () => readSessionFile({ roots: [root], target: 'secret.txt' }),
    (error) => error.code === 'files/invalid-path'
  )
  await assert.rejects(
    () => readSessionFile({ roots: [root], target: '' }),
    (error) => error.code === 'files/invalid-path'
  )
})

test('a path alias (/tmp vs /private/tmp) still resolves', async (t) => {
  const root = await tempDir(t, 'hb-media-')
  const file = path.join(root, 'a.png')
  await fsp.writeFile(file, 'abc')
  const realRoot = await fsp.realpath(root)
  if (realRoot === root) {
    // Nothing to alias on this platform; the containment test is the same one
    // the two cases below already cover.
    return
  }
  // The host records the resolved spelling (`/private/tmp/…`) while the
  // session's cwd is the symlinked one — the desktop's own presenter does
  // exactly this, and the read must not be fenced out by it.
  const value = await readSessionFile({ roots: [root], target: path.join(realRoot, 'a.png') })
  assert.equal(Buffer.from(value.data, 'base64').toString(), 'abc')
  const other = await readSessionFile({ roots: [realRoot], target: file })
  assert.equal(Buffer.from(other.data, 'base64').toString(), 'abc')
})

test('a symlink inside a root cannot walk out of it', async (t) => {
  const root = await tempDir(t, 'hb-media-')
  const outside = await tempDir(t, 'hb-outside-')
  await fsp.writeFile(path.join(outside, 'secret.txt'), 'secret')
  await fsp.symlink(outside, path.join(root, 'link'))

  await assert.rejects(
    () => readSessionFile({ roots: [root], target: path.join(root, 'link', 'secret.txt') }),
    (error) => error.code === 'files/outside-workspace'
  )
})
