/*
 * Session-scoped reads for the phone transcript's media (2026-10-30).
 *
 * A dsh session's durable log names files the desktop already shows: a
 * `tool/result` carries image attachment refs, `deliverables/presented`
 * carries absolute paths. The phone mirrors that transcript, so it needs the
 * bytes — and the bridge is the only door it has.
 *
 * Two doors, both read-only and both narrow:
 *
 *   * an image attachment is read through `session.attachment`, which the host
 *     authorizes by proving the addressed session's own log references it (the
 *     bytes live in the desktop's attachment store, outside every workspace);
 *   * a presented file is read here, and is accepted only when its absolute
 *     path sits inside one of the roots handed in — a dsh workspace, or the
 *     session's own working directory. `resolveInside` re-checks the realpath,
 *     so a symlink planted inside a workspace cannot walk out of it.
 *
 * Chunks, not whole files: a design shot is a few hundred kilobytes, a deck is
 * tens of megabytes, and one JSON frame carrying the latter would stall the
 * socket every other frame rides on. The phone loops until `nextOffset` is
 * null, which is the same cursor protocol `files.read` already speaks.
 */
import path from 'node:path'
import { WorkspaceError, isInside, readFile, realpathLoose } from './workspace.mjs'

/** One `session.files.read` chunk. Matches `files.read`'s base64 window. */
export const SESSION_FILE_CHUNK_BYTES = 512 * 1024

/**
 * The roots a presented path may come from.
 *
 * A session's `cwd` is included for sessions whose working directory is not a
 * registered workspace (a scratch directory the desktop created); the
 * filesystem root is not a working directory and is refused, so a malformed
 * summary cannot widen this to everything.
 */
export function sessionFileRoots(workspacePaths, cwd) {
  const out = []
  for (const value of Array.isArray(workspacePaths) ? workspacePaths : []) {
    if (typeof value === 'string' && value.length > 0 && path.isAbsolute(value)) {
      out.push(path.resolve(value))
    }
  }
  if (typeof cwd === 'string' && cwd.length > 1 && path.isAbsolute(cwd)) {
    out.push(path.resolve(cwd))
  }
  return [...new Set(out)]
}

/**
 * Read one chunk of an absolute path, authorized by root containment alone.
 *
 * The path is resolved textually and then re-resolved through
 * `resolveInside` (which realpaths the deepest existing ancestor), so the
 * containment test and the read agree on the same object.
 */
export async function readSessionFile({ roots, target, offset = 0, maxBytes } = {}) {
  const requested = typeof target === 'string' ? target : ''
  if (requested.length === 0 || requested.includes('\0')) {
    throw new WorkspaceError('files/invalid-path', 'path is required')
  }
  if (!path.isAbsolute(requested)) {
    throw new WorkspaceError('files/invalid-path', `"${requested}" is not an absolute path`)
  }
  // Both sides are compared **after** realpath: macOS hands out `/private/tmp`
  // for what a session records as `/tmp`, and the desktop's own presenter
  // records whichever spelling the tool resolved. A textual test would refuse
  // the one file the host had just announced.
  const absolute = await realpathLoose(path.resolve(requested))
  let root
  for (const candidate of Array.isArray(roots) ? roots : []) {
    const resolved = await realpathLoose(path.resolve(candidate))
    if (isInside(resolved, absolute)) {
      root = resolved
      break
    }
  }
  if (root === undefined) {
    throw new WorkspaceError('files/outside-workspace',
      `"${requested}" is outside every workspace of this session`)
  }
  const wanted = Number.isSafeInteger(maxBytes)
    ? Math.max(1, Math.min(SESSION_FILE_CHUNK_BYTES, maxBytes))
    : SESSION_FILE_CHUNK_BYTES
  const relative = path.relative(root, absolute)
  const value = await readFile(root, relative, {
    offset,
    length: wanted,
    encoding: 'base64'
  })
  return {
    path: absolute,
    name: path.basename(absolute),
    encoding: value.encoding,
    data: value.data,
    offset: value.offset,
    bytes: value.bytes,
    size: value.size,
    // `null` means "this was the last chunk"; the phone's download loop stops
    // on it instead of guessing from a short body (an exact-multiple file would
    // otherwise cost one extra empty round trip).
    nextOffset: value.nextOffset
  }
}
