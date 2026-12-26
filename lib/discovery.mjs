import http from 'node:http'

const DISCOVERY_PORT = 3085

function loopbackRequest(request) {
  const address = String(request.socket?.remoteAddress ?? '')
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function loopbackHost(request) {
  const host = String(request.headers.host ?? '').toLowerCase()
  return host.startsWith('127.0.0.1:') || host === '127.0.0.1'
    || host.startsWith('localhost:') || host === 'localhost'
    || host.startsWith('[::1]:') || host === '[::1]'
}

function json(response, status, value) {
  const body = `${JSON.stringify(value)}\n`
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    connection: 'close'
  })
  response.end(body)
}

/**
 * Stable loopback entry at `127.0.0.1:3085` after the gateway port changes.
 * The dsh sidebar hardcodes that origin, so this tiny server answers
 * `/__bridge` with the live panel URL and redirects `/` there. It never
 * proxies API calls and never leaves loopback.
 */
export function createDiscoveryServer({ getPanelUrl, getGatewayId = () => '', version = '', logger = () => {} } = {}) {
  let server
  let error = ''
  let url = ''

  function handle(request, response) {
    if (!loopbackRequest(request) || !loopbackHost(request)) {
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
      response.end('forbidden')
      return
    }
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    const search = new URL(request.url ?? '/', 'http://127.0.0.1').search
    const panelUrl = String(getPanelUrl?.() ?? '')
    if (pathname === '/__bridge') {
      json(response, 200, { panelUrl, gatewayId: String(getGatewayId() ?? ''), bridgeVersion: version })
      return
    }
    if (pathname === '/' || pathname === '/panel' || pathname === '/panel.html') {
      response.writeHead(302, { location: `${panelUrl}${search}`, connection: 'close', 'cache-control': 'no-store' })
      response.end()
      return
    }
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
    response.end('not found')
  }

  function start() {
    if (server !== undefined) return status()
    error = ''
    url = `http://127.0.0.1:${DISCOVERY_PORT}/`
    server = http.createServer(handle)
    server.on('error', (cause) => {
      error = String(cause?.code ?? cause?.message ?? cause)
      logger('warn', `panel discovery listener failed: ${error}`)
      server = undefined
    })
    server.listen(DISCOVERY_PORT, '127.0.0.1', () => {
      logger('info', `panel discovery listening on 127.0.0.1:${DISCOVERY_PORT}`)
    })
    return status()
  }

  async function stop() {
    if (server === undefined) return
    const current = server
    server = undefined
    await new Promise((resolve) => {
      current.close(() => resolve())
      current.closeAllConnections?.()
    })
  }

  function status() {
    return { url, listening: server !== undefined && error.length === 0, port: DISCOVERY_PORT, error }
  }

  return { start, stop, status }
}

export { DISCOVERY_PORT }
