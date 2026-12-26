import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

test('panel inline script parses as JavaScript', () => {
  const html = fs.readFileSync(new URL('../lib/panel.html', import.meta.url), 'utf8')
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1])
  assert.ok(scripts.length > 0)
  for (const code of scripts) {
    assert.doesNotThrow(() => new vm.Script(code))
  }
})

test('client module registers the sidebar entry and the settings card', () => {
  let loaded
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) { loaded = spec }
      }
    },
    console
  }
  const code = fs.readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  vm.runInNewContext(code, sandbox)
  assert.ok(loaded)
  assert.equal(loaded.id, 'dsh-plugin-harness-bridge')

  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {}
  }
  const reactDom = { createPortal: (element) => element }
  const exports = loaded.factory((name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return reactDom
    throw new Error(`unexpected module: ${name}`)
  })
  assert.deepEqual(Array.from(exports.inject), ['slots'])

  const registrations = []
  const ctx = {
    slots: {
      inject(name, callback) {
        callback()
      },
      register(config, component) {
        registrations.push({ config, component })
        return () => {}
      }
    }
  }
  exports.apply(ctx)
  assert.equal(registrations.length, 2)

  const footer = registrations.find((entry) => entry.config.name === 'sidebar.footer.action')
  assert.ok(footer)
  assert.equal(footer.config.id, 'harness-bridge')
  const entry = footer.component({ wide: true })
  assert.equal(entry.type, react.Fragment)
  assert.equal(entry.children[0].type, 'button')
  assert.equal(entry.children[0].props['aria-label'], 'Harness Bridge')
  assert.equal(entry.children[1].type.name, 'BridgeOverlay')

  const settings = registrations.find((entry) => entry.config.name === 'settings.section')
  assert.ok(settings)
  assert.equal(settings.config.id, 'harness-bridge')
  assert.equal(settings.config.label(), 'Harness Bridge')
  const card = settings.component()
  assert.equal(card.type, 'div')
})
