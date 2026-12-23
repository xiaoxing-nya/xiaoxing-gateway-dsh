/**
 * Isolated tests for Host plugin entry (`index.js`), CurrentInstanceBridge,
 * SuitePluginCoordinator, and XiaoxingGatewayService Remote RPC guardrails.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { GatewayManager } from '../deploy/core/manager.mjs'
import { createPlatformAdapter } from '../deploy/core/platform.mjs'
import {
  COMMANDS_SERVICE_KEY,
  REMOTE_METHODS,
  REMOTE_METHOD_DESCRIPTOR,
  SERVICE_KEY,
  apply,
} from '../index.js'
import { ERROR_CODES } from '../lib/errors.js'
import { CurrentInstanceBridge } from '../lib/host/instance-bridge.js'
import { SuitePluginCoordinator } from '../lib/host/plugin-suite.js'
import { XiaoxingGatewayService } from '../lib/host/service.js'
import { XiaoxingCommandsService } from '../lib/commands/registry.js'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function createMockHostContext({ commands, pluginManager, runtimeVersion = '0.3.0-rc.4' } = {}) {
  const provided = new Map()
  const events = new Map()
  const cleanups = []
  const emitted = []

  const ctx = {
    fiber: { entry: { name: '@xiaoxing/gateway' } },
    logger: { warn() {}, info() {}, error() {} },
    get(key) {
      if (key === 'commands') return commands
      if (key === 'pluginManager') return pluginManager
      if (key === 'runtime') return { version: runtimeVersion }
      if (key === 'agents') return { list: () => [] }
      return provided.get(key)
    },
    provide(key, value) {
      provided.set(key, value)
      return () => {
        if (provided.get(key) === value) provided.delete(key)
      }
    },
    on(event, fn) {
      let set = events.get(event)
      if (!set) { set = new Set(); events.set(event, set) }
      set.add(fn)
      return () => set.delete(fn)
    },
    emit(event, payload) {
      emitted.push({ event, payload })
      for (const fn of events.get(event) ?? []) fn(payload)
    },
    effect(fn) {
      const cleanup = fn()
      let done = false
      const dispose = () => {
        if (done) return
        done = true
        if (typeof cleanup === 'function') cleanup()
      }
      cleanups.push(dispose)
      return dispose
    },
    disposeAll() {
      while (cleanups.length > 0) cleanups.pop()()
    },
    _provided: provided,
    _emitted: emitted,
  }
  return ctx
}

function createMockNativeCommands() {
  const map = new Map()
  return {
    map,
    register(def) {
      if (map.has(def.name)) throw new Error(`duplicate ${def.name}`)
      map.set(def.name, def)
      return () => { map.delete(def.name) }
    },
    find(_agent, name) { return map.get(name) },
    list() { return [...map.values()] },
  }
}

function createMockPluginManager() {
  const calls = []
  return {
    calls,
    async listBundles() {
      return [
        {
          name: '@xiaoxing/gateway',
          version: '0.1.0',
          installed: true,
          enabled: true,
          engines: { dsh: '^0.3.0-rc.4' },
          meta: { title: '小星网关', description: 'Gateway' },
        },
        {
          name: '@xiaoxing/persona-manager',
          version: '0.2.0-rc.4',
          installed: true,
          enabled: true,
          engines: { dsh: '^0.3.0-rc.4' },
          meta: { title: '人格管理', description: 'Persona' },
        },
        {
          name: '@third-party/other-plugin',
          version: '1.0.0',
          installed: true,
          enabled: true,
          meta: { title: 'Other', description: 'Third party' },
        },
      ]
    },
    async listPlugins() {
      return [
        { entryId: 'xiaoxing-gateway', packageName: '@xiaoxing/gateway', enabled: true, active: true },
        { entryId: 'xiaoxing-persona-manager', packageName: '@xiaoxing/persona-manager', enabled: true, active: true },
        { entryId: 'other-row', packageName: '@third-party/other-plugin', enabled: true, active: true },
      ]
    },
    async setBundle(name, enabled) {
      calls.push({ method: 'setBundle', name, enabled })
      return { ok: true, application: 'applied' }
    },
    async updateBundle(name, opts) {
      calls.push({ method: 'updateBundle', name, opts })
      return { ok: true, result: { application: 'applied' } }
    },
    async removeBundle(name) {
      calls.push({ method: 'removeBundle', name })
      return { ok: true, application: 'applied' }
    },
  }
}

test('Host apply() registers xiaoxingCommands, xiaoxingGateway, Remote descriptors, and cleans up completely on dispose', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-host-'))
  try {
    const native = createMockNativeCommands()
    const pm = createMockPluginManager()
    const ctx = createMockHostContext({ commands: native, pluginManager: pm })

    apply(ctx, { dataDir: dir, profile: 'desktop' })
    await new Promise(r => setTimeout(r, 40))

    assert.ok(ctx._provided.has(COMMANDS_SERVICE_KEY))
    assert.ok(ctx._provided.has(SERVICE_KEY))
    assert.ok(native.map.has('xstatus'))
    assert.ok(native.map.has('xcommands'))

    // Remote descriptor matches REMOTE_METHODS and never includes `remove`
    const svc = ctx._provided.get(SERVICE_KEY)
    const desc = svc[REMOTE_METHOD_DESCRIPTOR]
    assert.equal(desc.version, 1)
    assert.deepEqual(desc.methods.map(m => m.method), [...REMOTE_METHODS])
    assert.equal(REMOTE_METHODS.includes('remove'), false)

    // DSH 0.3.0-rc.4 @deepseek-ai/dsh-api-gateway SRC binding + strict parameter signature contract
    assert.equal(svc.typertRemote.service, svc)
    assert.equal(svc.typertRemote.serviceKey, SERVICE_KEY)
    assert.equal(svc.typertRemote.namespace, 'xiaoxingGateway')
    for (const methodName of REMOTE_METHODS) {
      const fn = Object.getPrototypeOf(svc)[methodName]
      assert.equal(typeof fn, 'function', `Remote method ${methodName} must exist on prototype`)
      const sig = Function.prototype.toString.call(fn)
      const open = sig.indexOf('(')
      const close = sig.indexOf(')', open + 1)
      const params = sig.slice(open + 1, close).trim()
      assert.equal(params, 'request', `Remote method ${methodName} must take plain identifier "(request)" without default "=" for dsh-api-gateway SRC discovery`)
    }

    // Degraded mode when standalone manager is absent: overview + commands + read-only diagnostics still work!
    const ov = await svc.getOverview()
    assert.equal(ov.ok, true)
    assert.equal(ov.standaloneManagerAvailable, false)
    assert.equal(ov.dshVersion, '0.3.0-rc.4')
    assert.equal(ov.dshVersionReadOnly, true)
    assert.equal(ov.commands.active, 2)

    const diag = await svc.runDiagnostics({ mode: 'full' })
    assert.equal(diag.ok, true)
    assert.equal(diag.standaloneManagerAvailable, false)

    // System restart explains manager unavailability cleanly
    const prev = await svc.previewInstanceAction({ action: 'restart' })
    assert.equal(prev.ok, false)
    assert.equal(prev.code, ERROR_CODES.MANAGER_UNAVAILABLE)

    // Disposal leaves ZERO native commands or provided services
    ctx.disposeAll()
    assert.equal(native.map.has('xstatus'), false)
    assert.equal(native.map.has('xcommands'), false)
    assert.equal(ctx._provided.has(COMMANDS_SERVICE_KEY), false)
    assert.equal(ctx._provided.has(SERVICE_KEY), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Host service enforces Plan C single-instance boundary, read-only DSH version, Xiaoxing-only plugins, and one-shot external handoff', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-host2-'))
  try {
    const dataDir = join(dir, 'data')
    const stateDir = join(dataDir, 'manager')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), '{"name":"web","dsh":{"profile":{"bundles":[]}}}\n')
    await writeFile(join(profileDir, 'cordis.patch.yml'), '- insert: []\n')

    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async queryAutostart() { return { configured: false, managerKind: 'systemd-user', executableExists: true } },
    })
    const spawned = []
    const manager = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      spawnRunner(runnerPath, args) {
        spawned.push({ runnerPath, args })
        return { pid: 55555 }
      },
    })
    await manager.init()
    await manager.registerInstance({
      id: 'web-current',
      displayName: 'Current Web',
      mode: 'web',
      profileName: 'web',
      dshHome,
      profileDir,
      executablePath: join(dir, 'dsh'),
      version: '0.3.0-rc.4',
    })
    await manager.registerInstance({
      id: 'web-other',
      displayName: 'Other Web',
      mode: 'web',
      profileName: 'web2',
      dshHome,
      executablePath: join(dir, 'dsh'),
      version: '0.3.0-rc.4',
    })

    const bridge = new CurrentInstanceBridge({
      dataDir,
      stateDir,
      env: { DSH_PROFILE: 'web', DSH_PROFILE_DIR: profileDir, DSH_HOME: dshHome },
      runtimeVersion: '0.3.0-rc.4',
      platformAdapter: platform,
      manager,
    })
    const native = createMockNativeCommands()
    const commandsService = new XiaoxingCommandsService({ dataDir, profile: 'web', getNativeCommands: () => native })
    await commandsService.initialize()
    const pm = createMockPluginManager()
    const pluginCoordinator = new SuitePluginCoordinator({
      getPluginManager: () => pm,
      getDshVersion: () => bridge.getDshVersion(),
    })
    const svc = new XiaoxingGatewayService({ bridge, commandsService, pluginCoordinator })

    // 1. Plan C: rejects foreign instanceId
    const foreignOv = await svc.getOverview({ instanceId: 'web-other' })
    assert.equal(foreignOv.ok, false)
    assert.equal(foreignOv.code, ERROR_CODES.MULTI_INSTANCE_FORBIDDEN)

    // 2. Read-only DSH version barrier & no repair bypass & no daemon settings
    const hostRepair = await svc.applyRepair({ repairActionId: 'repair_host_reinstall_same_version', confirmed: true })
    assert.equal(hostRepair.ok, false)
    assert.equal(hostRepair.code, ERROR_CODES.HOST_MUTATION_FORBIDDEN)

    const badSettings = await svc.saveSettings({ daemonEnabled: true })
    assert.equal(badSettings.ok, false)
    assert.equal(badSettings.code, ERROR_CODES.FRONTEND_FORBIDDEN)

    const badCmdCode = await svc.configureCommand({ commandKey: '@xiaoxing/gateway:status', handler: '() => {}' })
    assert.equal(badCmdCode.ok, false)
    assert.equal(badCmdCode.code, ERROR_CODES.FRONTEND_FORBIDDEN)

    // 3. Xiaoxing-only plugin boundary
    const listed = await svc.listSuitePlugins()
    assert.equal(listed.ok, true)
    assert.equal(listed.plugins.length, 2)
    assert.equal(listed.nonXiaoxingCount, 1)
    assert.equal(listed.plugins.some(p => p.name === '@third-party/other-plugin'), false)

    const thirdPartyMut = await svc.manageSuitePlugin({ action: 'disable', packageName: '@third-party/other-plugin', confirmed: true })
    assert.equal(thirdPartyMut.ok, false)
    assert.equal(thirdPartyMut.code, ERROR_CODES.NON_XIAOXING_PLUGIN_FORBIDDEN)

    // 4. Gateway self-update previews first, then hands off to one-shot external task
    const selfPrev = await svc.manageSuitePlugin({ action: 'update', packageName: '@xiaoxing/gateway', confirmed: false })
    assert.equal(selfPrev.ok, true)
    assert.equal(selfPrev.previewOnly, true)
    assert.equal(selfPrev.requiresExternalTask, true)

    const selfExec = await svc.manageSuitePlugin({ action: 'update', packageName: '@xiaoxing/gateway', spec: '/tmp/gw-0.2.0.tgz', confirmed: true })
    assert.equal(selfExec.ok, true)
    assert.equal(selfExec.handedOff, true)
    assert.ok(selfExec.taskId)
    assert.equal(spawned.length, 1)

    // 5. Controlled restart dispatches one-shot task and is queryable on reconnect
    const restartExec = await svc.executeInstanceAction({ action: 'restart', confirmed: true })
    assert.equal(restartExec.ok, true)
    assert.ok(restartExec.taskId)
    const queried = await svc.getTaskStatus({ taskId: restartExec.taskId })
    assert.equal(queried.ok, true)
    assert.equal(queried.task.kind, 'restart_instance')

    commandsService.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('SuitePluginCoordinator normalizes real DSH 0.3.0-rc.4 LocalizedText, ManagementError, PluginInventoryEntry, and setBundleEnabled', async () => {
  const calls = []
  const realShapePm = {
    async listBundles() {
      return [
        {
          name: '@xiaoxing/gateway',
          version: '0.1.0',
          installed: true,
          enabled: true,
          availability: 'profile',
          removable: true,
          meta: {
            title: { en: 'Xiaoxing Gateway', zh: '小星网关' },
            description: { en: 'Gateway description', zh: '网关描述' },
          },
          rows: [{ rowId: 'xiaoxing-gateway', moduleName: '@xiaoxing/gateway', entryId: 'entry-gw-1' }],
          overrides: [],
        },
        {
          name: '@xiaoxing/broken-ext',
          version: '0.0.1',
          installed: true,
          enabled: true,
          availability: 'profile',
          removable: true,
          error: {
            code: 'incompatible-version',
            incompatible: [{ name: '@xiaoxing/broken-ext', version: '0.0.1', runtimeVersion: '0.3.0-rc.4', requirements: { 'engines.dsh': '^9.0.0' } }],
          },
          rows: [],
          overrides: [],
        },
      ]
    },
    async listPlugins() {
      return [
        { entryId: 'entry-gw-1', moduleName: '@xiaoxing/gateway', enabled: true, fiberPhase: 'active' },
      ]
    },
    async setBundleEnabled(name, enabled) {
      calls.push({ method: 'setBundleEnabled', name, enabled })
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
    async removeBundle(name) {
      calls.push({ method: 'removeBundle', name })
      return { changed: false, application: 'failed', stage: 'remove', target: name, error: { code: 'not-removable', diagnostic: 'locked' } }
    },
  }

  const coord = new SuitePluginCoordinator({
    getPluginManager: () => realShapePm,
    getDshVersion: async () => '0.3.0-rc.4',
  })
  const listed = await coord.listSuitePlugins()
  assert.equal(listed.available, true)
  assert.equal(listed.plugins.length, 2)
  const gw = listed.plugins[0]
  assert.equal(typeof gw.title, 'string')
  assert.equal(gw.title, '小星网关')
  assert.deepEqual(gw.localizedTitle, { en: 'Xiaoxing Gateway', zh: '小星网关' })
  assert.equal(gw.effectiveState, 'running')
  assert.equal(gw.rows.length, 1)
  assert.equal(gw.rows[0].active, true)

  const broken = listed.plugins[1]
  assert.equal(broken.effectiveState, 'failed')
  assert.equal(broken.compatibility.compatible, false)
  assert.equal(typeof broken.error, 'string')
  assert.match(broken.error, /incompatible-version/)

  const enabledRes = await coord.managePlugin({ action: 'enable', packageName: '@xiaoxing/broken-ext' })
  assert.equal(enabledRes.ok, true)
  assert.equal(calls[0].method, 'setBundleEnabled')

  const failedRemove = await coord.managePlugin({ action: 'uninstall', packageName: '@xiaoxing/broken-ext' })
  assert.equal(failedRemove.ok, false)
  assert.match(failedRemove.message, /not-removable/)

  // Real DSH BundleInfo omits `bundle.engines`; SuitePluginCoordinator must resolve actual engines.dsh from disk!
  assert.equal(gw.enginesDsh, '^0.3.0-rc.4')
  assert.equal(gw.compatibility.compatible, true)
  assert.equal(gw.compatibility.enginesDsh, '^0.3.0-rc.4')
  assert.match(gw.compatibility.reason, /\^0\.3\.0-rc\.4/)

  // Also verify resolving engines.dsh from profile node_modules/<pkg>/package.json for another @xiaoxing/* bundle
  const profDir = await mkdtemp(join(tmpdir(), 'xxgw-prof-engines-'))
  try {
    const extDir = join(profDir, 'node_modules', '@xiaoxing', 'sample-ext')
    await mkdir(extDir, { recursive: true })
    await writeFile(join(extDir, 'package.json'), JSON.stringify({ name: '@xiaoxing/sample-ext', version: '0.1.0', engines: { dsh: '^0.4.0' } }))
    const coord2 = new SuitePluginCoordinator({
      getPluginManager: () => ({
        async listBundles() {
          return [{ name: '@xiaoxing/sample-ext', version: '0.1.0', installed: true, enabled: true, rows: [] }]
        },
        async listPlugins() { return [] },
      }),
      getDshVersion: async () => '0.3.0-rc.4',
      getProfileDir: () => profDir,
    })
    const listed2 = await coord2.listSuitePlugins()
    assert.equal(listed2.plugins[0].enginesDsh, '^0.4.0')
    assert.equal(listed2.plugins[0].compatibility.compatible, false)
  } finally {
    await rm(profDir, { recursive: true, force: true })
  }
})

test('Built-in /xstatus and /xcommands provide localized EN/ZH descriptions without leaking Chinese into English UI', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-cmd-i18n-'))
  try {
    const native = createMockNativeCommands()
    const pm = createMockPluginManager()
    const ctx = createMockHostContext({ commands: native, pluginManager: pm })
    apply(ctx, { dataDir: dir, profile: 'web' })
    await new Promise(r => setTimeout(r, 40))
    const svc = ctx._provided.get(SERVICE_KEY)
    const listRes = await svc.listCommands()
    assert.equal(listRes.ok, true)
    const xstatus = listRes.commands.find(c => c.commandId === 'status')
    const xcommands = listRes.commands.find(c => c.commandId === 'commands')
    assert.ok(xstatus && xcommands)
    assert.doesNotMatch(xstatus.description, /[\u4e00-\u9fff]/u)
    assert.doesNotMatch(xcommands.description, /[\u4e00-\u9fff]/u)
    assert.ok(xstatus.localizedDescription?.en && xstatus.localizedDescription?.zh)
    assert.ok(xcommands.localizedDescription?.en && xcommands.localizedDescription?.zh)
    const diag = await svc.runDiagnostics({ mode: 'full' })
    assert.equal(diag.ok, true)
    assert.ok(Array.isArray(diag.checks) && diag.checks.length >= 5)
    ctx.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

let passed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS [host-service] ${name}`)
  } catch (error) {
    console.error(`FAIL [host-service] ${name}`)
    console.error(error)
    process.exit(1)
  }
}
console.log(`host-service.test.mjs: ${passed}/${tests.length} passed`)
