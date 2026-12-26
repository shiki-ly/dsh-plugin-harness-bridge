import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'

const MAX_TEXT_BYTES = 256 * 1024
const MAX_BINARY_BYTES = 512 * 1024
const MAX_WRITE_BYTES = 1024 * 1024
const MAX_LIST_ENTRIES = 500
const MAX_SEARCH_RESULTS = 100
const MAX_SEARCH_FILES = 5000
const MAX_SEARCH_FILE_BYTES = 1024 * 1024
const MAX_SEARCH_DEPTH = 12
const MAX_DIFF_BYTES = 512 * 1024
const UPLOAD_CHUNK_BYTES = 256 * 1024
const UPLOAD_TTL_MS = 10 * 60 * 1000
const MAX_ACTIVE_UPLOADS = 16
const DOWNLOAD_CHUNK_BYTES = 256 * 1024
const DOWNLOAD_TTL_MS = 10 * 60 * 1000
const MAX_ACTIVE_DOWNLOADS = 16
const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024
const GIT_TIMEOUT_MS = 10000
const GIT_MAX_BUFFER = 4 * 1024 * 1024
const SKIP_DIRS = new Set(['.git', 'node_modules', '.dsh', '.Trash', 'dist', 'build'])

export class WorkspaceError extends Error {
  constructor(code, message, data) {
    super(message)
    this.name = 'WorkspaceError'
    this.code = code
    if (data !== undefined) this.data = data
  }
}

function randomSuffix() {
  return crypto.randomBytes(6).toString('hex')
}

function notFound(relative) {
  return new WorkspaceError('files/not-found', `"${relative}" does not exist in this workspace`)
}

function outside(relative) {
  return new WorkspaceError('files/outside-workspace', `"${relative}" is outside the workspace`)
}

/** Translate raw filesystem errno into the wire error model. */
function mapIoError(error, relative = '') {
  if (error instanceof WorkspaceError) return error
  switch (error?.code) {
    case 'ENOENT': return notFound(relative || '.')
    case 'EACCES':
    case 'EPERM': return new WorkspaceError('files/permission-denied', `permission denied: ${relative || '.'}`, { errno: error.code })
    case 'EEXIST':
    case 'ENOTEMPTY': return new WorkspaceError('files/already-exists', `"${relative}" already exists`, { errno: error.code })
    case 'EISDIR': return new WorkspaceError('files/not-a-file', `"${relative}" is a directory`)
    case 'ENOTDIR': return new WorkspaceError('files/not-directory', `"${relative}" is not a directory`)
    case 'ENOSPC': return new WorkspaceError('files/no-space', 'no space left on the host')
    default: return error
  }
}

function toWirePath(root, absolute) {
  return path.relative(root, absolute).split(path.sep).join('/')
}

export function isInside(root, candidate) {
  if (candidate === root) return true
  return candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`)
}

/** Realpath the deepest existing ancestor, appending the missing tail. */
export async function realpathLoose(target) {
  let current = target
  const tail = []
  for (;;) {
    try {
      const real = await fsp.realpath(current)
      return path.join(real, ...tail.reverse())
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      const parent = path.dirname(current)
      if (parent === current) throw error
      tail.push(path.basename(current))
      current = parent
    }
  }
}

/**
 * Resolve a workspace-relative request path to an absolute path proven to be
 * inside the workspace root. Symlinks anywhere in the existing chain are
 * followed and re-checked, so `../` and link escapes both fail closed.
 */
export async function resolveInside(root, relative = '') {
  if (typeof root !== 'string' || root.length === 0) {
    throw new WorkspaceError('workspace/not-found', 'workspace root is unavailable')
  }
  const text = String(relative ?? '')
  if (text.includes('\u0000')) throw new WorkspaceError('files/invalid-path', 'path contains a NUL byte')
  if (path.isAbsolute(text)) throw outside(text)
  const rootReal = await fsp.realpath(root).catch(() => {
    throw new WorkspaceError('workspace/not-found', 'workspace root is unavailable')
  })
  const candidate = await realpathLoose(path.resolve(rootReal, text))
  if (!isInside(rootReal, candidate)) throw outside(text)
  return { root: rootReal, absolute: candidate, relative: toWirePath(rootReal, candidate) }
}

/**
 * Resolve an entry without following a symlink in the final component. Writes
 * follow links (editing a link edits its target), but delete/rename must act on
 * the link itself; following it would delete the target outside the entry.
 */
export async function resolveEntry(root, relative = '') {
  if (typeof root !== 'string' || root.length === 0) {
    throw new WorkspaceError('workspace/not-found', 'workspace root is unavailable')
  }
  const text = String(relative ?? '')
  if (text.includes('\u0000')) throw new WorkspaceError('files/invalid-path', 'path contains a NUL byte')
  if (path.isAbsolute(text)) throw outside(text)
  const rootReal = await fsp.realpath(root).catch(() => {
    throw new WorkspaceError('workspace/not-found', 'workspace root is unavailable')
  })
  const candidate = path.resolve(rootReal, text)
  if (!isInside(rootReal, candidate)) throw outside(text)
  const parent = await realpathLoose(path.dirname(candidate))
  const absolute = path.join(parent, path.basename(candidate))
  if (!isInside(rootReal, absolute)) throw outside(text)
  return { root: rootReal, absolute, relative: toWirePath(rootReal, absolute) }
}

function typeOf(info) {
  if (info.isDirectory()) return 'directory'
  if (info.isFile()) return 'file'
  if (info.isSymbolicLink()) return 'symlink'
  return 'other'
}

function versionOf(info) {
  return `${Math.trunc(info.mtimeMs)}:${info.size}`
}

export async function statPath(root, relative) {
  const resolved = await resolveInside(root, relative)
  const info = await fsp.stat(resolved.absolute).catch((error) => {
    if (error?.code === 'ENOENT') throw notFound(resolved.relative || '.')
    throw error
  })
  return {
    path: resolved.relative,
    type: typeOf(info),
    size: info.size,
    mtimeMs: Math.trunc(info.mtimeMs),
    version: versionOf(info)
  }
}

/**
 * Write one file atomically (temp file + rename in the same directory) so a
 * dropped connection or a crash never leaves a truncated file behind.
 */
async function atomicWrite(absolute, text, mode) {
  const directory = path.dirname(absolute)
  const temp = path.join(directory, `.${path.basename(absolute)}.hb-${randomSuffix()}.tmp`)
  try {
    await fsp.writeFile(temp, text, mode === undefined ? undefined : { mode })
    await fsp.rename(temp, absolute)
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

function requireVersion(relative, info, expectedVersion, force) {
  const current = versionOf(info)
  if (expectedVersion === undefined || expectedVersion === null) {
    if (force === true) return current
    throw new WorkspaceError(
      'files/version-required',
      `"${relative}" already exists; pass expectedVersion from files.stat/files.read (or force:true)`,
      { currentVersion: current }
    )
  }
  if (String(expectedVersion) !== current) {
    throw new WorkspaceError(
      'files/version-conflict',
      `"${relative}" changed on the computer; reload before writing`,
      { currentVersion: current, expectedVersion: String(expectedVersion) }
    )
  }
  return current
}

/**
 * Create or replace a text file. Existing files require the version from the
 * last read unless the caller explicitly forces the overwrite.
 */
export async function writeFileText(root, relative, text, { expectedVersion, create = false, force = false } = {}) {
  const request = String(relative ?? '')
  if (request.length === 0) throw new WorkspaceError('files/invalid-path', 'path is required')
  const body = String(text ?? '')
  const bytes = Buffer.byteLength(body, 'utf8')
  if (bytes > MAX_WRITE_BYTES) {
    throw new WorkspaceError('files/too-large', `text is larger than ${MAX_WRITE_BYTES} bytes`, { bytes, limit: MAX_WRITE_BYTES })
  }
  const resolved = await resolveInside(root, request)
  if (resolved.relative.length === 0) throw new WorkspaceError('files/invalid-path', 'path must not be the workspace root')
  const info = await fsp.stat(resolved.absolute).catch((error) => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  })
  if (info !== undefined && info.isDirectory()) {
    throw new WorkspaceError('files/not-a-file', `"${resolved.relative}" is a directory`)
  }
  if (info !== undefined) {
    requireVersion(resolved.relative, info, expectedVersion, force)
  } else if (create !== true) {
    throw notFound(resolved.relative)
  } else {
    await fsp.mkdir(path.dirname(resolved.absolute), { recursive: true }).catch((error) => {
      throw mapIoError(error, resolved.relative)
    })
  }
  await atomicWrite(resolved.absolute, body, info?.mode).catch((error) => {
    throw mapIoError(error, resolved.relative)
  })
  const after = await fsp.stat(resolved.absolute)
  return {
    path: resolved.relative,
    created: info === undefined,
    bytes,
    size: after.size,
    version: versionOf(after)
  }
}

/**
 * Literal string replacement. Ambiguous matches are refused rather than
 * silently replacing the first occurrence; `replaceAll` is explicit.
 */
export async function editTextFile(root, relative, { oldString, newString = '', replaceAll = false, expectedVersion } = {}) {
  const request = String(relative ?? '')
  if (request.length === 0) throw new WorkspaceError('files/invalid-path', 'path is required')
  const needle = String(oldString ?? '')
  if (needle.length === 0) throw new WorkspaceError('files/invalid-input', 'oldString must not be empty')
  const resolved = await resolveInside(root, request)
  if (resolved.relative.length === 0) throw new WorkspaceError('files/invalid-path', 'path must not be the workspace root')
  const info = await fsp.stat(resolved.absolute).catch((error) => {
    if (error?.code === 'ENOENT') throw notFound(resolved.relative)
    throw error
  })
  if (info.isDirectory()) throw new WorkspaceError('files/not-a-file', `"${resolved.relative}" is a directory`)
  requireVersion(resolved.relative, info, expectedVersion, false)
  const content = await fsp.readFile(resolved.absolute, 'utf8').catch((error) => {
    throw mapIoError(error, resolved.relative)
  })
  const occurrences = content.split(needle).length - 1
  if (occurrences === 0) {
    throw new WorkspaceError('files/no-match', `oldString was not found in "${resolved.relative}"`, { occurrences: 0 })
  }
  if (occurrences > 1 && replaceAll !== true) {
    throw new WorkspaceError(
      'files/ambiguous-match',
      `oldString occurs ${occurrences} times in "${resolved.relative}"; pass replaceAll:true or a longer string`,
      { occurrences }
    )
  }
  const replacement = String(newString ?? '')
  const next = replaceAll === true ? content.split(needle).join(replacement) : content.replace(needle, replacement)
  const bytes = Buffer.byteLength(next, 'utf8')
  if (bytes > MAX_WRITE_BYTES) {
    throw new WorkspaceError('files/too-large', `result is larger than ${MAX_WRITE_BYTES} bytes`, { bytes, limit: MAX_WRITE_BYTES })
  }
  await atomicWrite(resolved.absolute, next, info.mode).catch((error) => {
    throw mapIoError(error, resolved.relative)
  })
  const after = await fsp.stat(resolved.absolute)
  return {
    path: resolved.relative,
    replacements: replaceAll === true ? occurrences : 1,
    bytes,
    size: after.size,
    version: versionOf(after)
  }
}

/** Delete a file, a symlink, or a directory tree. The workspace root is off-limits. */
export async function deleteEntry(root, relative, { recursive = false } = {}) {
  const request = String(relative ?? '')
  if (request.length === 0) throw new WorkspaceError('files/invalid-path', 'path is required')
  const resolved = await resolveEntry(root, request)
  if (resolved.relative.length === 0) throw new WorkspaceError('files/invalid-path', 'the workspace root cannot be deleted')
  const info = await fsp.lstat(resolved.absolute).catch((error) => {
    if (error?.code === 'ENOENT') throw notFound(resolved.relative)
    throw error
  })
  if (info.isDirectory() && recursive !== true) {
    throw new WorkspaceError('files/recursive-required', `"${resolved.relative}" is a directory; pass recursive:true`, { type: 'directory' })
  }
  await fsp.rm(resolved.absolute, { recursive: recursive === true, force: false }).catch((error) => {
    throw mapIoError(error, resolved.relative)
  })
  return { path: resolved.relative, deleted: true, type: typeOf(info) }
}

/** Rename or move an entry inside the workspace without following the final symlink. */
export async function renameEntry(root, from, to, { overwrite = false } = {}) {
  const source = String(from ?? '')
  const target = String(to ?? '')
  if (source.length === 0 || target.length === 0) throw new WorkspaceError('files/invalid-path', 'from and to are required')
  const resolvedFrom = await resolveEntry(root, source)
  const resolvedTo = await resolveEntry(root, target)
  if (resolvedFrom.relative.length === 0 || resolvedTo.relative.length === 0) {
    throw new WorkspaceError('files/invalid-path', 'the workspace root cannot be moved')
  }
  if (isInside(resolvedFrom.absolute, resolvedTo.absolute)) {
    throw new WorkspaceError('files/invalid-path', 'cannot move a directory into itself')
  }
  const sourceInfo = await fsp.lstat(resolvedFrom.absolute).catch((error) => {
    if (error?.code === 'ENOENT') throw notFound(resolvedFrom.relative)
    throw error
  })
  const targetInfo = await fsp.lstat(resolvedTo.absolute).catch((error) => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  })
  if (targetInfo !== undefined) {
    if (overwrite !== true) {
      throw new WorkspaceError('files/already-exists', `"${resolvedTo.relative}" already exists`, { path: resolvedTo.relative })
    }
    if (targetInfo.isDirectory() || sourceInfo.isDirectory()) {
      throw new WorkspaceError('files/already-exists', 'directories are never replaced by rename; delete the target first', { path: resolvedTo.relative })
    }
  }
  await fsp.rename(resolvedFrom.absolute, resolvedTo.absolute).catch((error) => {
    throw mapIoError(error, resolvedTo.relative)
  })
  const after = await fsp.lstat(resolvedTo.absolute)
  return {
    from: resolvedFrom.relative,
    to: resolvedTo.relative,
    type: typeOf(after),
    size: after.size,
    version: versionOf(after),
    overwritten: targetInfo !== undefined
  }
}

export async function listDirectory(root, relative = '') {
  const resolved = await resolveInside(root, relative)
  const entries = await fsp.readdir(resolved.absolute, { withFileTypes: true }).catch((error) => {
    if (error?.code === 'ENOENT') throw notFound(resolved.relative || '.')
    if (error?.code === 'ENOTDIR') throw new WorkspaceError('files/not-directory', `"${resolved.relative}" is not a directory`)
    throw error
  })
  const out = []
  for (const entry of entries.slice(0, MAX_LIST_ENTRIES)) {
    const absolute = path.join(resolved.absolute, entry.name)
    const info = await fsp.lstat(absolute).catch(() => undefined)
    if (info === undefined) continue
    out.push({
      name: entry.name,
      path: toWirePath(resolved.root, absolute),
      type: typeOf(info),
      size: info.isFile() ? info.size : 0,
      mtimeMs: Math.trunc(info.mtimeMs),
      version: versionOf(info)
    })
  }
  out.sort((left, right) => {
    const leftDir = left.type === 'directory' ? 0 : 1
    const rightDir = right.type === 'directory' ? 0 : 1
    if (leftDir !== rightDir) return leftDir - rightDir
    return left.name.localeCompare(right.name, 'zh-CN')
  })
  return { path: resolved.relative, entries: out, truncated: entries.length > MAX_LIST_ENTRIES }
}

/**
 * Read a byte window. Text reads cap at 256 KB, binary reads at 512 KB per
 * request; callers page with `offset`/`nextOffset`.
 */
export async function readFile(root, relative, { offset = 0, length, encoding = 'utf8' } = {}) {
  const resolved = await resolveInside(root, relative)
  const info = await fsp.stat(resolved.absolute).catch((error) => {
    if (error?.code === 'ENOENT') throw notFound(resolved.relative)
    throw error
  })
  if (info.isDirectory()) throw new WorkspaceError('files/not-a-file', `"${resolved.relative}" is a directory`)
  const start = Math.max(0, Number.isSafeInteger(offset) ? offset : 0)
  const limit = encoding === 'base64' ? MAX_BINARY_BYTES : MAX_TEXT_BYTES
  const wanted = Math.max(1, Math.min(limit, Number.isSafeInteger(length) ? length : limit))
  const available = Math.max(0, info.size - start)
  const take = Math.min(wanted, available)
  const handle = await fsp.open(resolved.absolute, 'r')
  let buffer
  try {
    buffer = Buffer.alloc(take)
    await handle.read(buffer, 0, take, start)
  } finally {
    await handle.close()
  }
  const truncated = start + take < info.size
  return {
    path: resolved.relative,
    encoding,
    data: encoding === 'base64' ? buffer.toString('base64') : buffer.toString('utf8'),
    offset: start,
    bytes: take,
    size: info.size,
    version: versionOf(info),
    truncated,
    nextOffset: truncated ? start + take : null
  }
}

function looksBinary(buffer) {
  for (let index = 0; index < Math.min(buffer.length, 8192); index += 1) {
    if (buffer[index] === 0) return true
  }
  return false
}

/**
 * Plain recursive substring search. Bounded by depth, file count, file size
 * and result count; symlinks are skipped so a link loop cannot stall it.
 */
export async function searchFiles(root, query, { path: relative = '', maxResults = 50, caseSensitive = false } = {}) {
  const text = String(query ?? '')
  if (text.length === 0) throw new WorkspaceError('files/invalid-query', 'query must not be empty')
  const resolved = await resolveInside(root, relative)
  const needle = caseSensitive ? text : text.toLowerCase()
  const limit = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Number.isSafeInteger(maxResults) ? maxResults : 50))
  const results = []
  let scanned = 0
  let truncated = false

  async function visit(directory, depth) {
    if (depth > MAX_SEARCH_DEPTH || truncated) return
    let entries
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (truncated) return
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        await visit(absolute, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      if (scanned >= MAX_SEARCH_FILES) { truncated = true; return }
      scanned += 1
      let info
      try {
        info = await fsp.stat(absolute)
      } catch {
        continue
      }
      if (info.size > MAX_SEARCH_FILE_BYTES) continue
      let buffer
      try {
        buffer = await fsp.readFile(absolute)
      } catch {
        continue
      }
      if (looksBinary(buffer)) continue
      const content = buffer.toString('utf8')
      const haystack = caseSensitive ? content : content.toLowerCase()
      let index = haystack.indexOf(needle)
      if (index < 0) continue
      const wirePath = toWirePath(resolved.root, absolute)
      let matchIndex = 0
      while (index >= 0 && matchIndex < 5) {
        const line = content.slice(0, index).split('\n').length
        const lineStart = content.lastIndexOf('\n', index - 1) + 1
        const lineEnd = content.indexOf('\n', index)
        results.push({
          path: wirePath,
          line,
          text: content.slice(lineStart, lineEnd < 0 ? content.length : lineEnd).trim().slice(0, 240)
        })
        matchIndex += 1
        if (results.length >= limit) { truncated = true; return }
        index = haystack.indexOf(needle, index + needle.length)
      }
    }
  }

  const start = await fsp.stat(resolved.absolute).catch((error) => {
    if (error?.code === 'ENOENT') throw notFound(resolved.relative || '.')
    throw error
  })
  if (start.isFile()) {
    const info = await fsp.stat(resolved.absolute)
    if (info.size <= MAX_SEARCH_FILE_BYTES) {
      const buffer = await fsp.readFile(resolved.absolute)
      if (!looksBinary(buffer)) {
        const content = buffer.toString('utf8')
        const haystack = caseSensitive ? content : content.toLowerCase()
        let index = haystack.indexOf(needle)
        while (index >= 0 && results.length < limit) {
          const line = content.slice(0, index).split('\n').length
          const lineStart = content.lastIndexOf('\n', index - 1) + 1
          const lineEnd = content.indexOf('\n', index)
          results.push({
            path: resolved.relative,
            line,
            text: content.slice(lineStart, lineEnd < 0 ? content.length : lineEnd).trim().slice(0, 240)
          })
          index = haystack.indexOf(needle, index + needle.length)
        }
        truncated = results.length >= limit
      }
    }
    scanned = 1
  } else {
    await visit(resolved.absolute, 0)
  }
  return { query: text, path: resolved.relative, results, scanned, truncated }
}

function runGit(root, args, { maxBuffer = GIT_MAX_BUFFER } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', ['--no-optional-locks', '-c', 'core.quotepath=false', ...args], {
      cwd: root,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer,
      encoding: 'utf8',
      windowsHide: true
    }, (error, stdout, stderr) => {
      if (error === null) {
        resolve(stdout)
        return
      }
      if (error.code === 'ENOENT') {
        reject(new WorkspaceError('git/unavailable', 'git is not installed on the host'))
        return
      }
      if (error.code === 'ETIMEDOUT' || error.killed === true) {
        reject(new WorkspaceError('git/timeout', 'git command timed out'))
        return
      }
      const detail = [stderr, stdout]
        .map((value) => String(value ?? '').trim())
        .filter((value) => value.length > 0)
        .join('\n')
      reject(new WorkspaceError('git/failed', detail || error.message))
    })
  })
}

function parseStatusLine(line) {
  if (line.startsWith('1 ')) {
    const parts = line.split(' ')
    const xy = parts[1] ?? '..'
    const rest = parts.slice(8).join(' ')
    return { path: rest, xy, index: xy[0], worktree: xy[1], kind: 'changed' }
  }
  if (line.startsWith('2 ')) {
    const parts = line.split(' ')
    const xy = parts[1] ?? '..'
    const rest = parts.slice(9).join(' ')
    const [file, original] = rest.split('\t')
    return { path: file, originalPath: original ?? '', xy, index: xy[0], worktree: xy[1], kind: 'renamed' }
  }
  if (line.startsWith('u ')) {
    const parts = line.split(' ')
    return { path: parts.slice(10).join(' '), xy: parts[1] ?? '..', kind: 'unmerged' }
  }
  if (line.startsWith('? ')) return { path: line.slice(2), xy: '??', kind: 'untracked' }
  if (line.startsWith('! ')) return { path: line.slice(2), xy: '!!', kind: 'ignored' }
  return undefined
}

export async function gitStatus(root) {
  const output = await runGit(root, ['status', '--porcelain=v2', '--branch'])
  const branch = { oid: '', head: '' }
  const entries = []
  for (const line of output.split('\n')) {
    if (line.startsWith('# branch.oid ')) { branch.oid = line.slice('# branch.oid '.length).trim(); continue }
    if (line.startsWith('# branch.head ')) { branch.head = line.slice('# branch.head '.length).trim(); continue }
    const entry = parseStatusLine(line)
    if (entry !== undefined) entries.push(entry)
  }
  return { branch, entries, clean: entries.length === 0 }
}

export async function gitDiff(root, { path: relative = '', staged = false } = {}) {
  const args = ['diff', '--no-color', '--no-ext-diff', '--unified=3']
  if (staged === true) args.push('--cached')
  if (typeof relative === 'string' && relative.length > 0) {
    const resolved = await resolveInside(root, relative)
    args.push('--', resolved.relative)
  }
  const output = await runGit(root, args)
  const truncated = Buffer.byteLength(output, 'utf8') > MAX_DIFF_BYTES
  return {
    path: String(relative ?? ''),
    staged: staged === true,
    patch: truncated ? output.slice(0, MAX_DIFF_BYTES) : output,
    truncated
  }
}

export async function gitLog(root, { limit = 20 } = {}) {
  const count = Math.max(1, Math.min(100, Number.isSafeInteger(limit) ? limit : 20))
  let output
  try {
    output = await runGit(root, ['log', `-n${count}`, '--pretty=format:%H%x1f%an%x1f%at%x1f%s'])
  } catch (error) {
    if (error instanceof WorkspaceError && /does not have any commits|unknown revision|bad default revision/i.test(error.message)) {
      return { entries: [] }
    }
    throw error
  }
  const entries = output.split('\n').filter((line) => line.length > 0).map((line) => {
    const [hash, author, at, subject] = line.split('\x1f')
    return { hash: hash ?? '', author: author ?? '', at: Number(at) * 1000 || 0, subject: subject ?? '' }
  })
  return { entries }
}

/** Restore working-tree copies from the index, one path at a time. */
export async function gitRevert(root, paths = []) {
  const requested = Array.isArray(paths) ? paths.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0) : []
  if (requested.length === 0) throw new WorkspaceError('files/invalid-path', 'paths must not be empty')
  const items = []
  for (const item of requested) {
    const resolved = await resolveInside(root, item)
    try {
      await runGit(root, ['checkout', '--', resolved.relative])
      items.push({ path: resolved.relative, reverted: true })
    } catch (error) {
      const message = String(error?.message ?? error)
      const reason = /did not match any file\(s\) known to git|pathspec/i.test(message) ? 'untracked' : 'git-failed'
      items.push({ path: resolved.relative, reverted: false, reason, message })
    }
  }
  return { items, reverted: items.filter((entry) => entry.reverted).length }
}

/**
 * Stage (all or the given paths) and commit. Hooks are respected: no
 * `--no-verify` is ever passed. Nothing-to-commit is a normal result, not an
 * error, so a retried idempotent request stays quiet.
 */
export async function gitCommit(root, { message, paths = [] } = {}) {
  const text = String(message ?? '').trim()
  if (text.length === 0) throw new WorkspaceError('git/invalid-message', 'commit message must not be empty')
  if (text.length > 5000) throw new WorkspaceError('git/invalid-message', 'commit message is too long')
  const requested = Array.isArray(paths)
    ? paths.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0)
    : []
  const relatives = []
  for (const item of requested) {
    relatives.push((await resolveInside(root, item)).relative)
  }
  const scope = relatives.length > 0 ? ['--', ...relatives] : []
  await runGit(root, ['add', '-A', ...scope])
  try {
    await runGit(root, ['commit', '-m', text, ...scope])
  } catch (error) {
    const messageText = String(error?.message ?? error)
    if (/nothing to commit|no changes added to commit|nothing added to commit|working tree clean/i.test(messageText)) {
      return { committed: false, reason: 'nothing-to-commit', message: messageText }
    }
    throw error
  }
  const hash = (await runGit(root, ['rev-parse', 'HEAD'])).trim()
  const subject = (await runGit(root, ['log', '-1', '--pretty=format:%s'])).trim()
  return { committed: true, commit: hash, subject, paths: relatives }
}

export async function isGitRepository(root) {
  try {
    const output = await runGit(root, ['rev-parse', '--is-inside-work-tree'])
    return output.trim() === 'true'
  } catch {
    return false
  }
}

/**
 * Chunked upload staging. Bytes land in a `.part` file under the bridge state
 * directory, are checksummed, and only then moved onto the target atomically.
 * Sessions expire after 10 minutes of inactivity.
 */
export class UploadManager {
  constructor({ stateDir, maxBytes = 32 * 1024 * 1024, ttlMs = UPLOAD_TTL_MS, chunkBytes = UPLOAD_CHUNK_BYTES } = {}) {
    if (typeof stateDir !== 'string' || stateDir.length === 0) throw new Error('stateDir is required')
    this.uploadDir = path.join(stateDir, 'uploads')
    this.maxBytes = Math.max(1, Number(maxBytes) || 32 * 1024 * 1024)
    this.ttlMs = Math.max(1000, Number(ttlMs) || UPLOAD_TTL_MS)
    this.chunkBytes = Math.max(1, Number(chunkBytes) || UPLOAD_CHUNK_BYTES)
    this.uploads = new Map()
    this.timer = setInterval(() => this.sweep(), Math.min(60000, this.ttlMs)).unref?.()
  }

  async ensureDir() {
    await fsp.mkdir(this.uploadDir, { recursive: true, mode: 0o700 })
  }

  get size() {
    return this.uploads.size
  }

  sweep() {
    const cutoff = Date.now() - this.ttlMs
    for (const [id, upload] of this.uploads) {
      if (upload.at >= cutoff) continue
      this.uploads.delete(id)
      fsp.rm(upload.part, { force: true }).catch(() => {})
    }
  }

  take(uploadId) {
    this.sweep()
    const upload = this.uploads.get(String(uploadId ?? ''))
    if (upload === undefined) throw new WorkspaceError('files/upload-not-found', 'upload session not found or expired')
    return upload
  }

  async begin({ root, relative, size, sha256, overwrite = false } = {}) {
    this.sweep()
    if (this.uploads.size >= MAX_ACTIVE_UPLOADS) throw new WorkspaceError('files/upload-limit', 'too many concurrent uploads')
    const request = String(relative ?? '')
    if (request.length === 0) throw new WorkspaceError('files/invalid-path', 'path is required')
    const total = Number(size)
    if (!Number.isSafeInteger(total) || total < 0) throw new WorkspaceError('files/invalid-input', 'size must be a non-negative integer')
    if (total > this.maxBytes) {
      throw new WorkspaceError('files/too-large', `upload is larger than ${this.maxBytes} bytes`, { size: total, limit: this.maxBytes })
    }
    const digest = sha256 === undefined || sha256 === null || sha256 === '' ? undefined : String(sha256).toLowerCase()
    if (digest !== undefined && !/^[a-f0-9]{64}$/.test(digest)) {
      throw new WorkspaceError('files/invalid-input', 'sha256 must be 64 hex characters')
    }
    const resolved = await resolveInside(root, request)
    if (resolved.relative.length === 0) throw new WorkspaceError('files/invalid-path', 'path must not be the workspace root')
    const existing = await fsp.stat(resolved.absolute).catch((error) => {
      if (error?.code === 'ENOENT') return undefined
      throw error
    })
    if (existing !== undefined) {
      if (existing.isDirectory()) throw new WorkspaceError('files/not-a-file', `"${resolved.relative}" is a directory`)
      if (overwrite !== true) {
        throw new WorkspaceError('files/already-exists', `"${resolved.relative}" already exists`, { path: resolved.relative })
      }
    }
    const directory = path.dirname(resolved.absolute)
    const parent = await fsp.stat(directory).catch(() => undefined)
    if (parent === undefined || !parent.isDirectory()) {
      throw new WorkspaceError('files/not-found', `parent directory of "${resolved.relative}" does not exist`)
    }
    await this.ensureDir()
    const id = crypto.randomUUID()
    const part = path.join(this.uploadDir, `${id}.part`)
    const handle = await fsp.open(part, 'wx', 0o600)
    await handle.close()
    const upload = {
      id,
      part,
      root,
      relative: request,
      absolute: resolved.absolute,
      size: total,
      sha256: digest,
      overwrite: overwrite === true,
      mode: existing?.mode,
      received: 0,
      at: Date.now()
    }
    this.uploads.set(id, upload)
    return {
      uploadId: id,
      path: resolved.relative,
      size: total,
      chunkBytes: this.chunkBytes,
      expiresAt: upload.at + this.ttlMs
    }
  }

  async chunk({ uploadId, offset, data } = {}) {
    const upload = this.take(uploadId)
    const at = Number(offset)
    if (!Number.isSafeInteger(at) || at < 0) throw new WorkspaceError('files/invalid-input', 'offset must be a non-negative integer')
    if (at !== upload.received) {
      throw new WorkspaceError('files/offset-mismatch', `expected offset ${upload.received}`, {
        expected: upload.received,
        received: at
      })
    }
    const encoded = String(data ?? '')
    if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
      throw new WorkspaceError('files/invalid-input', 'data must be base64')
    }
    const buffer = Buffer.from(encoded, 'base64')
    if (buffer.length === 0) throw new WorkspaceError('files/invalid-input', 'data must not be empty')
    if (upload.received + buffer.length > upload.size) {
      throw new WorkspaceError('files/too-large', 'chunk exceeds the declared size', {
        size: upload.size,
        received: upload.received,
        chunk: buffer.length
      })
    }
    await fsp.appendFile(upload.part, buffer).catch((error) => {
      throw mapIoError(error, upload.relative)
    })
    upload.received += buffer.length
    upload.at = Date.now()
    return { uploadId: upload.id, offset: upload.received, received: upload.received, size: upload.size }
  }

  async hashFile(file) {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(file)
    for await (const chunk of stream) hash.update(chunk)
    return hash.digest('hex')
  }

  async finish({ uploadId, sha256 } = {}) {
    const upload = this.take(uploadId)
    if (upload.received !== upload.size) {
      throw new WorkspaceError('files/incomplete', `received ${upload.received} of ${upload.size} bytes`, {
        received: upload.received,
        size: upload.size
      })
    }
    const expected = sha256 === undefined || sha256 === null || sha256 === ''
      ? upload.sha256
      : String(sha256).toLowerCase()
    if (expected !== undefined) {
      if (!/^[a-f0-9]{64}$/.test(expected)) throw new WorkspaceError('files/invalid-input', 'sha256 must be 64 hex characters')
      const actual = await this.hashFile(upload.part)
      if (actual !== expected) {
        throw new WorkspaceError('files/checksum-mismatch', 'sha256 does not match the uploaded bytes', { expected, actual })
      }
    }
    const resolved = await resolveInside(upload.root, upload.relative)
    const existing = await fsp.stat(resolved.absolute).catch((error) => {
      if (error?.code === 'ENOENT') return undefined
      throw error
    })
    if (existing !== undefined) {
      if (existing.isDirectory()) throw new WorkspaceError('files/not-a-file', `"${resolved.relative}" is a directory`)
      if (upload.overwrite !== true) {
        throw new WorkspaceError('files/already-exists', `"${resolved.relative}" already exists`, { path: resolved.relative })
      }
    }
    const mode = upload.mode ?? existing?.mode
    if (mode !== undefined) await fsp.chmod(upload.part, mode & 0o777).catch(() => {})
    try {
      await fsp.rename(upload.part, resolved.absolute)
    } catch (error) {
      if (error?.code !== 'EXDEV') throw mapIoError(error, resolved.relative)
      // The state directory and the workspace can live on different volumes.
      const temp = path.join(path.dirname(resolved.absolute), `.${path.basename(resolved.absolute)}.hb-${randomSuffix()}.tmp`)
      try {
        await fsp.copyFile(upload.part, temp)
        if (mode !== undefined) await fsp.chmod(temp, mode & 0o777).catch(() => {})
        await fsp.rename(temp, resolved.absolute)
      } catch (copyError) {
        await fsp.rm(temp, { force: true }).catch(() => {})
        throw mapIoError(copyError, resolved.relative)
      }
      await fsp.rm(upload.part, { force: true }).catch(() => {})
    }
    this.uploads.delete(upload.id)
    const after = await fsp.stat(resolved.absolute)
    return {
      path: resolved.relative,
      size: after.size,
      version: versionOf(after),
      sha256: expected ?? (await this.hashFile(resolved.absolute))
    }
  }

  async cancel({ uploadId } = {}) {
    this.sweep()
    const id = String(uploadId ?? '')
    const upload = this.uploads.get(id)
    if (upload === undefined) return { uploadId: id, cancelled: false }
    this.uploads.delete(id)
    await fsp.rm(upload.part, { force: true }).catch(() => {})
    return { uploadId: id, cancelled: true }
  }

  close() {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    for (const upload of this.uploads.values()) {
      fsp.rm(upload.part, { force: true }).catch(() => {})
    }
    this.uploads.clear()
  }
}

/**
 * Chunked download sessions. A transfer pins one open file descriptor, so the
 * bytes a client resumes from cannot be swapped under it by a rename, and
 * checksummed the whole file once at begin. Sessions expire after 10 minutes
 * of inactivity and hold at most 16 concurrent descriptors.
 */
export class DownloadManager {
  constructor({ maxBytes = MAX_DOWNLOAD_BYTES, ttlMs = DOWNLOAD_TTL_MS, chunkBytes = DOWNLOAD_CHUNK_BYTES } = {}) {
    this.maxBytes = Math.max(1, Number(maxBytes) || MAX_DOWNLOAD_BYTES)
    this.ttlMs = Math.max(1000, Number(ttlMs) || DOWNLOAD_TTL_MS)
    this.chunkBytes = Math.max(1, Number(chunkBytes) || DOWNLOAD_CHUNK_BYTES)
    this.transfers = new Map()
    this.timer = setInterval(() => this.sweep(), Math.min(60000, this.ttlMs)).unref?.()
  }

  get size() {
    return this.transfers.size
  }

  sweep() {
    const cutoff = Date.now() - this.ttlMs
    for (const [id, transfer] of this.transfers) {
      if (transfer.at >= cutoff) continue
      this.transfers.delete(id)
      transfer.handle.close().catch(() => {})
    }
  }

  take(transferId) {
    this.sweep()
    const transfer = this.transfers.get(String(transferId ?? ''))
    if (transfer === undefined) {
      throw new WorkspaceError('files/download-not-found', 'download session not found or expired')
    }
    return transfer
  }

  async hashFile(absolute) {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(absolute)
    for await (const chunk of stream) hash.update(chunk)
    return hash.digest('hex')
  }

  async begin({ root, relative, workspaceId = '' } = {}) {
    this.sweep()
    if (this.transfers.size >= MAX_ACTIVE_DOWNLOADS) {
      throw new WorkspaceError('files/download-limit', 'too many concurrent downloads')
    }
    const request = String(relative ?? '')
    if (request.length === 0) throw new WorkspaceError('files/invalid-path', 'path is required')
    const resolved = await resolveInside(root, request)
    if (resolved.relative.length === 0) throw new WorkspaceError('files/invalid-path', 'path must not be the workspace root')
    const info = await fsp.stat(resolved.absolute).catch((error) => {
      if (error?.code === 'ENOENT') throw notFound(resolved.relative)
      throw error
    })
    if (info.isDirectory()) throw new WorkspaceError('files/not-a-file', `"${resolved.relative}" is a directory`)
    if (info.size > this.maxBytes) {
      throw new WorkspaceError('files/too-large', `file is larger than ${this.maxBytes} bytes`, {
        size: info.size,
        limit: this.maxBytes
      })
    }
    const handle = await fsp.open(resolved.absolute, 'r')
    let sha256
    try {
      sha256 = await this.hashFile(resolved.absolute)
    } catch (error) {
      await handle.close().catch(() => {})
      throw mapIoError(error, resolved.relative)
    }
    const id = crypto.randomUUID()
    const transfer = {
      id,
      root: resolved.root,
      relative: resolved.relative,
      absolute: resolved.absolute,
      workspaceId: String(workspaceId ?? ''),
      size: info.size,
      sha256,
      at: Date.now(),
      handle
    }
    this.transfers.set(id, transfer)
    return {
      transferId: id,
      workspaceId: transfer.workspaceId,
      path: resolved.relative,
      name: path.basename(resolved.absolute),
      size: info.size,
      chunkBytes: this.chunkBytes,
      sha256,
      expiresAt: transfer.at + this.ttlMs
    }
  }

  async chunk({ transferId, offset, maxBytes } = {}) {
    const transfer = this.take(transferId)
    const at = Number(offset)
    if (!Number.isSafeInteger(at) || at < 0) {
      throw new WorkspaceError('files/invalid-input', 'offset must be a non-negative integer')
    }
    if (at > transfer.size) {
      throw new WorkspaceError('files/offset-mismatch', `offset ${at} is past the end of a ${transfer.size}-byte file`, {
        size: transfer.size,
        received: at
      })
    }
    const requested = Number.isSafeInteger(maxBytes) && maxBytes > 0
      ? Math.min(this.chunkBytes, maxBytes)
      : this.chunkBytes
    const length = Math.max(0, Math.min(requested, transfer.size - at))
    const buffer = Buffer.allocUnsafe(length)
    let bytesRead = 0
    if (length > 0) {
      const result = await transfer.handle.read(buffer, 0, length, at).catch((error) => {
        throw mapIoError(error, transfer.relative)
      })
      bytesRead = result.bytesRead
    }
    transfer.at = Date.now()
    const nextOffset = at + bytesRead
    const truncated = bytesRead === 0 && at < transfer.size
    return {
      transferId: transfer.id,
      offset: at,
      nextOffset,
      eof: nextOffset >= transfer.size || truncated,
      ...(truncated ? { truncated: true } : {}),
      data: buffer.subarray(0, bytesRead).toString('base64')
    }
  }

  async cancel({ transferId } = {}) {
    this.sweep()
    const id = String(transferId ?? '')
    const transfer = this.transfers.get(id)
    if (transfer === undefined) return { transferId: id, cancelled: false }
    this.transfers.delete(id)
    await transfer.handle.close().catch(() => {})
    return { transferId: id, cancelled: true }
  }

  async finish({ transferId } = {}) {
    const transfer = this.take(transferId)
    this.transfers.delete(transfer.id)
    await transfer.handle.close().catch(() => {})
    return { transferId: transfer.id, completed: true, sha256: transfer.sha256 }
  }

  close() {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    for (const transfer of this.transfers.values()) {
      transfer.handle.close().catch(() => {})
    }
    this.transfers.clear()
  }
}

/**
 * Workspace-relative change notifications. One `fs.watch` per subscribed path,
 * debounced per file so an editor's save storm becomes one event. Directory
 * watches are recursive; file watches ignore the reported filename because the
 * platform may hand back either the basename or nothing at all.
 */
export class WatchManager {
  constructor({ debounceMs = 200, maxPaths = 32 } = {}) {
    this.debounceMs = Math.max(10, Number(debounceMs) || 200)
    this.maxPaths = Math.max(1, Number(maxPaths) || 32)
    this.watches = new Map()
    this.closed = false
  }

  async create({ root, workspaceId = '', paths = [], onEvent } = {}) {
    if (this.closed) throw new WorkspaceError('watch/unavailable', 'the watcher manager is closed')
    if (typeof onEvent !== 'function') throw new Error('onEvent callback is required')
    const requested = Array.isArray(paths) && paths.length > 0 ? paths : ['']
    if (requested.length > this.maxPaths) {
      throw new WorkspaceError('watch/limit', `at most ${this.maxPaths} paths per watch`, { limit: this.maxPaths })
    }
    const entries = []
    const seen = new Set()
    for (const item of requested) {
      const resolved = await resolveInside(root, String(item ?? ''))
      if (seen.has(resolved.absolute)) continue
      seen.add(resolved.absolute)
      const info = await fsp.stat(resolved.absolute).catch((error) => {
        if (error?.code === 'ENOENT') throw notFound(resolved.relative || '.')
        throw error
      })
      entries.push({ absolute: resolved.absolute, relative: resolved.relative, isDirectory: info.isDirectory() })
    }
    const watchId = crypto.randomUUID()
    const record = {
      id: watchId,
      workspaceId,
      root: await fsp.realpath(root),
      onEvent,
      watchers: [],
      timers: new Map()
    }
    this.watches.set(watchId, record)
    try {
      for (const entry of entries) {
        const watcher = fs.watch(entry.absolute, { recursive: entry.isDirectory, persistent: false }, (eventType, filename) => {
          this.onFsEvent(record, entry, eventType, filename)
        })
        watcher.on('error', () => {})
        record.watchers.push(watcher)
      }
    } catch (error) {
      this.close(watchId)
      throw error
    }
    return {
      watchId,
      workspaceId,
      paths: entries.map((entry) => entry.relative),
      watching: entries.length
    }
  }

  onFsEvent(record, entry, eventType, filename) {
    const name = typeof filename === 'string' ? filename : ''
    const absolute = entry.isDirectory && name.length > 0
      ? path.resolve(entry.absolute, name)
      : entry.absolute
    if (!isInside(record.root, absolute)) return
    const relative = toWirePath(record.root, absolute)
    const prior = record.timers.get(relative)
    if (prior !== undefined) clearTimeout(prior)
    const timer = setTimeout(() => {
      record.timers.delete(relative)
      if (this.watches.get(record.id) !== record) return
      fsp.stat(absolute).then((info) => {
        record.onEvent({
          watchId: record.id,
          workspaceId: record.workspaceId,
          path: relative,
          change: eventType,
          type: typeOf(info),
          size: info.size,
          version: versionOf(info),
          exists: true
        })
      }, () => {
        record.onEvent({
          watchId: record.id,
          workspaceId: record.workspaceId,
          path: relative,
          change: eventType,
          exists: false
        })
      })
    }, this.debounceMs)
    timer.unref?.()
    record.timers.set(relative, timer)
  }

  close(watchId) {
    const record = this.watches.get(String(watchId ?? ''))
    if (record === undefined) return false
    this.watches.delete(record.id)
    for (const timer of record.timers.values()) clearTimeout(timer)
    record.timers.clear()
    for (const watcher of record.watchers) {
      try { watcher.close() } catch {}
    }
    record.watchers.length = 0
    return true
  }

  closeAll() {
    for (const id of [...this.watches.keys()]) this.close(id)
    this.closed = true
  }

  get size() {
    return this.watches.size
  }
}

export {
  MAX_TEXT_BYTES,
  MAX_BINARY_BYTES,
  MAX_WRITE_BYTES,
  MAX_DIFF_BYTES,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_TTL_MS,
  DOWNLOAD_CHUNK_BYTES,
  DOWNLOAD_TTL_MS,
  MAX_DOWNLOAD_BYTES
}
