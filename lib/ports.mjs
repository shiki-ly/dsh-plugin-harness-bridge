import fsp from 'node:fs/promises'
import { execFile } from 'node:child_process'

const PROBE_TIMEOUT_MS = 2500
const MAX_BUFFER = 2 * 1024 * 1024

function run(file, args, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: timeoutMs, maxBuffer: MAX_BUFFER, windowsHide: true }, (error, stdout, stderr) => {
        resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      })
    } catch (error) {
      resolve({ error, stdout: '', stderr: String(error?.message ?? error) })
    }
  })
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** `ps -A -o pid=,ppid=` → pid → parent pid. */
export function parseProcessTable(text) {
  const table = new Map()
  for (const line of String(text ?? '').split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
    if (match === null) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    if (pid > 0) table.set(pid, ppid)
  }
  return table
}

/**
 * The shell hands us the pid of its `bash -c`; the program that actually
 * listens is usually a child (npm → node → server), so walk the tree.
 */
export function collectDescendants(rootPid, table) {
  const wanted = new Set()
  if (!Number.isInteger(rootPid) || rootPid <= 0) return []
  wanted.add(rootPid)
  const children = new Map()
  for (const [pid, ppid] of table) {
    if (!children.has(ppid)) children.set(ppid, [])
    children.get(ppid).push(pid)
  }
  const queue = [rootPid]
  while (queue.length > 0) {
    const current = queue.shift()
    for (const child of children.get(current) ?? []) {
      if (wanted.has(child)) continue
      wanted.add(child)
      queue.push(child)
    }
  }
  return [...wanted]
}

/** `*:3000`, `127.0.0.1:5173`, `[::1]:8080`. */
export function parseListeningName(name) {
  const text = String(name ?? '').trim()
  const match = /^(.*):(\d+)$/.exec(text)
  if (match === null) return undefined
  const port = Number(match[2])
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined
  let address = match[1]
  if (address === '*' || address === '') address = '0.0.0.0'
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1)
  return { address, port }
}

/** `lsof -nP -a -p <pids> -iTCP -sTCP:LISTEN -Fpn`. */
export function parseLsof(text) {
  const entries = []
  let pid = 0
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1))
      continue
    }
    if (!line.startsWith('n') || !Number.isInteger(pid) || pid <= 0) continue
    const parsed = parseListeningName(line.slice(1))
    if (parsed !== undefined) entries.push({ pid, ...parsed })
  }
  return entries
}

/** Linux `ss -ltnp`. */
export function parseSs(text) {
  const entries = []
  for (const line of String(text ?? '').split('\n')) {
    if (!/^LISTEN\b/.test(line.trim())) continue
    const columns = line.trim().split(/\s+/)
    const local = columns[3] ?? ''
    const parsed = parseListeningName(local)
    if (parsed === undefined) continue
    const pids = [...line.matchAll(/pid=(\d+)/g)].map((match) => Number(match[1]))
    if (pids.length === 0) entries.push({ pid: 0, ...parsed })
    else for (const value of pids) entries.push({ pid: value, ...parsed })
  }
  return entries
}

function decodeProcAddress(hex, family) {
  if (family === 4) {
    const num = Number.parseInt(hex, 16)
    if (!Number.isFinite(num)) return '0.0.0.0'
    return [0, 8, 16, 24].map((shift) => (num >>> shift) & 0xff).join('.')
  }
  return '::'
}

/** `{ inode → {address, port} }` from /proc/net/tcp{,6} LISTEN rows. */
export function parseProcNetTcp(text, family = 4) {
  const out = new Map()
  for (const line of String(text ?? '').split('\n').slice(1)) {
    const columns = line.trim().split(/\s+/)
    if (columns.length < 10) continue
    if (columns[3] !== '0A') continue
    const [addressHex, portHex] = String(columns[1] ?? '').split(':')
    const port = Number.parseInt(portHex ?? '', 16)
    const inode = Number(columns[9])
    if (!Number.isInteger(port) || port <= 0 || !Number.isInteger(inode) || inode <= 0) continue
    out.set(inode, { address: decodeProcAddress(addressHex, family), port })
  }
  return out
}

async function procProbe(pids) {
  const sockets = new Map()
  for (const [file, family] of [['/proc/net/tcp', 4], ['/proc/net/tcp6', 6]]) {
    try {
      const text = await fsp.readFile(file, 'utf8')
      for (const [inode, value] of parseProcNetTcp(text, family)) sockets.set(inode, value)
    } catch {
      // A kernel without that table simply skips the family.
    }
  }
  if (sockets.size === 0) return { entries: [], supported: false }
  const entries = []
  for (const pid of pids) {
    let fds
    try {
      fds = await fsp.readdir(`/proc/${pid}/fd`)
    } catch {
      continue
    }
    for (const fd of fds) {
      try {
        const target = await fsp.readlink(`/proc/${pid}/fd/${fd}`)
        const match = /^socket:\[(\d+)\]$/.exec(target)
        if (match === null) continue
        const socket = sockets.get(Number(match[1]))
        if (socket !== undefined) entries.push({ pid, ...socket })
      } catch {
        // The descriptor may have closed between readdir and readlink.
      }
    }
  }
  return { entries, supported: true }
}

/**
 * Listening TCP ports owned by `pid` or any descendant. `method` says which
 * probe produced the answer so a caller can explain an empty result.
 */
export async function probeListenerPorts(pid, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const rootPid = Number(pid)
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return { pid: null, alive: false, ports: [], supported: false, method: '', error: 'no pid' }
  }
  const alive = isAlive(rootPid)
  if (!alive) return { pid: rootPid, alive: false, ports: [], supported: false, method: '', error: '' }
  const ps = await run('ps', ['-A', '-o', 'pid=,ppid='], timeoutMs)
  const pids = collectDescendants(rootPid, parseProcessTable(ps.stdout))

  const lsof = await run('lsof', ['-nP', '-a', '-p', pids.join(','), '-iTCP', '-sTCP:LISTEN', '-Fpn'], timeoutMs)
  if (lsof.error === null || lsof.error?.code !== 'ENOENT') {
    // A non-zero exit with empty output means lsof ran but found no listener
    // (or could not inspect one); either way the parser is the source of truth.
    return {
      pid: rootPid,
      alive: true,
      pids,
      ports: mergePorts(parseLsof(lsof.stdout)),
      supported: true,
      method: 'lsof',
      error: ''
    }
  }

  const ss = await run('ss', ['-ltnp'], timeoutMs)
  if (ss.error === null || ss.error?.code !== 'ENOENT') {
    const wanted = new Set(pids)
    const entries = parseSs(ss.stdout).filter((entry) => entry.pid === 0 || wanted.has(entry.pid))
    return { pid: rootPid, alive: true, pids, ports: mergePorts(entries), supported: true, method: 'ss', error: '' }
  }

  const proc = await procProbe(pids)
  return {
    pid: rootPid,
    alive: true,
    pids,
    ports: mergePorts(proc.entries),
    supported: proc.supported,
    method: proc.supported ? 'proc' : '',
    error: proc.supported ? '' : 'no port probe available on this host'
  }
}

export function mergePorts(entries) {
  const byKey = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    const port = Number(entry?.port)
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue
    const address = String(entry?.address ?? '0.0.0.0')
    const key = `${address}:${port}`
    if (!byKey.has(key)) byKey.set(key, { address, port, pids: [] })
    const item = byKey.get(key)
    const pid = Number(entry?.pid)
    if (Number.isInteger(pid) && pid > 0 && !item.pids.includes(pid)) item.pids.push(pid)
  }
  return [...byKey.values()].sort((left, right) => left.port - right.port || left.address.localeCompare(right.address))
}
