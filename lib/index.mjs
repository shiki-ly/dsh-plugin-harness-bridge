import { Config, resolveConfig } from './config.mjs'
import { Store } from './store.mjs'
import { createHost } from './host.mjs'
import { createGateway } from './gateway.mjs'
import { createHitl } from './hitl.mjs'
import { createAdmin } from './admin.mjs'
import { CloudflaredTunnel } from './tunnel.mjs'
import { NotifyInbox, notifyToolDefinitions } from './notify.mjs'

export const name = 'dsh-plugin-harness-bridge'
export { Config }

/**
 * dsh host plugin: one LAN WebSocket gateway + one loopback panel.
 *
 * The plugin deliberately owns no session or file state. Everything flows
 * through the same Remote Gateway API the desktop UI uses; this module only
 * authenticates devices, scopes capabilities and forwards frames.
 *
 * `ctx.inject` is essential: bundle plugins are composed before the API
 * gateway service exists, so reading `typertGateway` during `apply` would see
 * `undefined`. The callback runs once both Host services are available.
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig ?? {})
  ctx.inject(['typertGateway', 'connection'], (scope) => {
    const store = new Store(config)
    const inbox = new NotifyInbox({
      stateDir: config.stateDir,
      maxItems: config.notifyMaxItems
    })
    let gateway
    let admin
    let host
    let hitl
    let tunnel

    function registerAgentTools() {
      if (config.agentTools !== true || gateway === undefined) return
      // `tools` is optional: a headless profile may mount the host services
      // without a model-facing tool registry. Waiting on it keeps the plugin
      // loadable either way.
      scope.inject(['tools'], (toolScope) => {
        toolScope.effect(() => {
          const disposers = notifyToolDefinitions({
            inbox,
            shareFile: (request) => gateway.shareFile(request)
          }).map((definition) => {
            try {
              return toolScope.tools.register(definition)
            } catch (error) {
              store.log('warn', `notify tool registration failed: ${String(error?.message ?? error)}`)
              return undefined
            }
          }).filter((dispose) => typeof dispose === 'function')
          return () => {
            for (const dispose of disposers) {
              try { dispose() } catch {}
            }
          }
        }, 'harness-bridge: agent notification tools')
      })
    }

    store.load().then(async () => {
      await inbox.load()
      host = createHost(scope)
      gateway = createGateway({ config, store, host, inbox })
      tunnel = new CloudflaredTunnel({
        config,
        store,
        target: () => {
          const status = gateway.status()
          return { host: status.host, port: status.port }
        }
      })
      // `createAdmin` wires the tunnel → endpoint-push path itself.
      admin = createAdmin({ config, store, gateway, host, tunnel })
      hitl = createHitl({ ctx: scope, gateway, store })
      gateway.setHitl(hitl)
      gateway.setAdminHandler((request, response) => admin.handle(request, response))
      await gateway.start()
      await tunnel.load()
      // The tunnel is additive: the LAN listener above is already up and stays
      // the fast path. A missing cloudflared only shows up as a panel state.
      tunnel.autostart().catch((error) => {
        store.log('warn', `tunnel autostart failed: ${String(error?.message ?? error)}`)
      })
      registerAgentTools()
      store.log('info', `harness bridge ready · ${store.gatewayId} · mode=${store.mode}`)
    }).catch((error) => {
      store.log('error', `harness bridge failed to start: ${String(error?.message ?? error)}`)
    })

    scope.effect(() => () => {
      try { hitl?.dispose?.() } catch {}
      if (tunnel !== undefined) tunnel.dispose().catch(() => {})
      if (gateway !== undefined) gateway.stop().catch(() => {})
    }, 'harness-bridge: stop listener and peer')

  })
}

export default { name, Config, apply }
