/**
 * Client bundle contract tests (`client.js`):
 * - Verifies `window.__ModuleLoader__.load` module shape
 * - Verifies 1:1 alignment between Client Remote descriptors and Host `REMOTE_METHODS`
 * - Verifies `settings.section` and `settings.section.icon` slot registrations
 * - Verifies EN / ZH locale dictionary parity
 * - Verifies zero imports of `@deepseek-ai/dsh-client-ui-primitives` and zero forbidden UI surfaces
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { REMOTE_METHODS, REMOTE_NAMESPACE } from '../lib/host/service.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

test('client.js registers module, mounts exact Remote methods, registers settings slots, and has full EN/ZH locale parity', async () => {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')

  // Must never import DSH internal UI primitives
  assert.doesNotMatch(source, /@deepseek-ai\/dsh-client-ui-primitives/u)
  // Must style with DSH host theme tokens
  assert.match(source, /--dsw-alias-label-primary/u)
  assert.match(source, /--dsw-alias-bg-layer-1/u)

  let loadedModule = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          loadedModule = spec
        },
      },
    },
    navigator: { clipboard: { async writeText() {} } },
    setTimeout,
    clearTimeout,
    console,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })

  assert.ok(loadedModule, 'client.js must call window.__ModuleLoader__.load')
  assert.equal(loadedModule.id, '@xiaoxing/gateway')
  assert.equal(typeof loadedModule.factory, 'function')

  const mockReact = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(init) {
      return [typeof init === 'function' ? init() : init, () => {}]
    },
    useEffect() {},
  }

  const plugin = loadedModule.factory(id => {
    if (id === 'react') return mockReact
    throw new Error(`Unexpected client require: ${id}`)
  })

  assert.deepEqual([...plugin.inject], ['slots', 'remote', 'locale'])

  let mountedRemote = null
  let registeredLocales = null
  const registeredSlots = []

  const mockCtx = {
    logger: { warn() {} },
    get(key) {
      if (key === `remote.${REMOTE_NAMESPACE}`) {
        return Object.fromEntries(REMOTE_METHODS.map(m => [m, async () => ({ ok: true, value: { ok: true } })]))
      }
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    locale: {
      register(ns, dicts) {
        registeredLocales = { ns, dicts }
        return () => {}
      },
      bind() {
        return key => registeredLocales?.dicts?.zh?.[key] ?? key
      },
    },
    remote: {
      async $mount(payload) {
        mountedRemote = payload
      },
      [REMOTE_NAMESPACE]: Object.fromEntries(REMOTE_METHODS.map(m => [m, async () => ({ ok: true })])),
    },
    slots: {
      inject(slotName, fn) {
        fn()
        return () => {}
      },
      register(meta, Component) {
        registeredSlots.push({ meta, Component })
        return () => {}
      },
    },
  }

  await plugin.apply(mockCtx)

  // 1. Remote mount matches Host REMOTE_METHODS 1:1
  assert.equal(mountedRemote.package, '@xiaoxing/gateway')
  assert.deepEqual(Array.from(mountedRemote.descriptors, d => d.method), [...REMOTE_METHODS])
  for (const d of mountedRemote.descriptors) {
    assert.equal(d.namespace, REMOTE_NAMESPACE)
    assert.equal(d.service, 'xiaoxingGateway')
  }

  // 2. EN / ZH locale dictionaries have exact key parity
  assert.equal(registeredLocales.ns, 'xiaoxing-gateway')
  const enKeys = Object.keys(registeredLocales.dicts.en).sort()
  const zhKeys = Object.keys(registeredLocales.dicts.zh).sort()
  assert.deepEqual(enKeys, zhKeys, 'EN and ZH locale keys must match 1:1')
  assert.ok(enKeys.includes('commands.search'), 'commands.search must be localized')
  assert.ok(enKeys.includes('settings.recoveryNote.win32_web_login'), 'Task Scheduler note must be localized')
  assert.ok(enKeys.includes('status.reason.current_host_healthy'), 'status reasons must be localized')
  assert.ok(enKeys.includes('diag.checkTitle.CHECK_NODE_RUNTIME'), 'diagnostic check titles must be localized')
  assert.ok(enKeys.includes('settings.autoUpgradePlugins'), 'pre-start plugin auto-update label must be localized')
  assert.doesNotMatch(source, /label', \{ className: 'xxg-label' \}, 'Search'/u, 'Search label must not be hardcoded')
  assert.match(source, /ctx\.locale\?\.subscribe/u, 'client must subscribe to live locale changes')

  // 3. Slots registered for both settings.section and settings.section.icon
  const sectionSlot = registeredSlots.find(s => s.meta.name === 'settings.section')
  const iconSlot = registeredSlots.find(s => s.meta.name === 'settings.section.icon')
  assert.ok(sectionSlot, 'settings.section must be registered')
  assert.ok(iconSlot, 'settings.section.icon must be registered')
  assert.equal(sectionSlot.meta.id, 'xiaoxing-gateway')
  assert.equal(iconSlot.meta.id, 'xiaoxing-gateway')
  assert.equal(sectionSlot.meta.label(), '小星网关')

  // 4. Both React components render cleanly without throwing
  const renderedSection = sectionSlot.Component({})
  assert.equal(renderedSection.type, 'div')
  assert.equal(renderedSection.props.className, 'xxg-root')
  const renderedIcon = iconSlot.Component({ size: 16, active: true })
  assert.equal(renderedIcon.type, 'svg')
})

let passed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS [client-contract] ${name}`)
  } catch (error) {
    console.error(`FAIL [client-contract] ${name}`)
    console.error(error)
    process.exit(1)
  }
}
console.log(`client-contract.test.mjs: ${passed}/${tests.length} passed`)
