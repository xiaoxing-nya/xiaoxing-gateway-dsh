/**
 * Exhaustive isolated tests for XiaoxingBot Command Contribution Protocol v1,
 * profile-isolated config persistence, conflict/shadowing handling, lifecycle
 * cleanup, invocation boundaries, and built-in read-only `/xstatus` & `/xcommands`.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { registerBuiltinGatewayCommands } from '../lib/commands/builtin-commands.js'
import { resolveCommandConfigPath } from '../lib/commands/config-store.js'
import {
  PROTOCOL_VERSION,
  makeAliasDefinitionId,
  makeCommandKey,
  makePrimaryDefinitionId,
  parseGatewayDefinitionId,
} from '../lib/commands/protocol.js'
import { XiaoxingCommandsService } from '../lib/commands/registry.js'
import { ERROR_CODES } from '../lib/errors.js'

/** Minimal faithful mock of `@deepseek-ai/dsh-commands` `CommandRuntime`. */
function createMockNativeCommands() {
  const globalLayer = new Map()
  const agentLayers = new Map() // agentId -> Map<name, def>
  const listeners = new Set()
  const log = []
  let seq = 0

  function emitChange() {
    for (const fn of listeners) fn()
  }

  function registerIn(layer, def) {
    if (!/^[a-z][a-z0-9_-]*$/u.test(def.name)) {
      throw new TypeError(`invalid native command name: ${def.name}`)
    }
    if (layer.has(def.name)) {
      throw new Error(`command "${def.name}" is already registered`)
    }
    const frozen = Object.freeze({ ...def })
    layer.set(def.name, frozen)
    emitChange()
    let active = true
    return () => {
      if (!active) return
      active = false
      if (layer.get(def.name) === frozen) {
        layer.delete(def.name)
        emitChange()
      }
    }
  }

  function mergedView(agent) {
    const out = new Map(globalLayer)
    const scoped = agent?.id ? agentLayers.get(agent.id) : undefined
    if (scoped) {
      for (const [k, v] of scoped.entries()) out.set(k, v)
    }
    return out
  }

  return {
    globalLayer,
    log,
    onChange(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    register(def) {
      return registerIn(globalLayer, def)
    },
    registerForAgent(agent, def) {
      let layer = agentLayers.get(agent.id)
      if (!layer) {
        layer = new Map()
        agentLayers.set(agent.id, layer)
      }
      return registerIn(layer, def)
    },
    list(agent) {
      return [...mergedView(agent).values()]
        .map(d => ({ definitionId: d.definitionId, name: d.name, description: d.description, input: d.input }))
        .sort((a, b) => a.name.localeCompare(b.name))
    },
    find(agent, name) {
      return mergedView(agent).get(name)
    },
    async execute(agent, line, submittedAttachments = [], signal = new AbortController().signal) {
      const match = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/u.exec(line)
      if (!match) return undefined
      const name = match[1]
      const rawInput = line.slice(match[0].length)
      const def = mergedView(agent).get(name)
      if (!def) return undefined
      if (signal.aborted) throw signal.reason ?? new Error('command aborted')
      seq += 1
      const commandId = `cmd-test-${seq}`
      log.push({
        type: 'command/run',
        commandId,
        name,
        ...(def.recordInput === false ? {} : { args: rawInput }),
      })
      if (submittedAttachments.length > 0 && def.input?.attachments !== true) {
        const result = { kind: 'error', text: `/${name} does not accept attachments` }
        log.push({ type: 'command/done', commandId, ...result })
        return { commandId, result }
      }
      try {
        const result = await def.handler({
          commandId,
          agent,
          rawInput,
          attachments: Object.freeze([...submittedAttachments]),
          signal,
        })
        log.push({ type: 'command/done', commandId, ...result })
        return { commandId, result }
      } catch (error) {
        log.push({ type: 'command/done', commandId, kind: 'error', text: error.message || String(error) })
        throw error
      }
    },
  }
}

/** Minimal mock Cordis plugin context with effect tracking and optional verified fiber name. */
function createMockProviderCtx(fiberPackageName) {
  const cleanups = []
  const ctx = {
    ...(fiberPackageName !== undefined ? { fiber: { entry: { name: fiberPackageName } } } : {}),
    effect(fn) {
      const cleanup = fn()
      let disposed = false
      const dispose = () => {
        if (disposed) return
        disposed = true
        if (typeof cleanup === 'function') cleanup()
      }
      cleanups.push(dispose)
      return dispose
    },
    disposeAll() {
      while (cleanups.length > 0) {
        const fn = cleanups.pop()
        fn()
      }
    },
  }
  return ctx
}

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

test('identity helpers and definitionId round-trip', async () => {
  assert.equal(PROTOCOL_VERSION, 1)
  assert.equal(makeCommandKey('@xiaoxing/demo', 'ping'), '@xiaoxing/demo:ping')
  const primaryId = makePrimaryDefinitionId('@xiaoxing/demo', 'ping')
  const aliasId = makeAliasDefinitionId('@xiaoxing/demo', 'ping', 'p')
  assert.deepEqual(parseGatewayDefinitionId(primaryId), {
    pluginId: '@xiaoxing/demo',
    commandId: 'ping',
    commandKey: '@xiaoxing/demo:ping',
    aliasName: null,
  })
  assert.deepEqual(parseGatewayDefinitionId(aliasId), {
    pluginId: '@xiaoxing/demo',
    commandId: 'ping',
    commandKey: '@xiaoxing/demo:ping',
    aliasName: 'p',
  })
  assert.equal(parseGatewayDefinitionId('@deepseek-ai/dsh-plan-mode'), null)
})

test('provider verification blocks frontend payloads and cross-plugin impersonation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-cmd-'))
  try {
    const native = createMockNativeCommands()
    const svc = new XiaoxingCommandsService({ dataDir: dir, profile: 'test', getNativeCommands: () => native })
    await svc.initialize()

    // Plain object without ctx.effect() rejected
    assert.throws(
      () => svc.contribute({}, '@xiaoxing/fake', { id: 'a', name: 'a', description: 'desc', handler: () => ({ kind: 'success' }) }),
      err => err.code === ERROR_CODES.INVALID_PROVIDER,
    )

    // Impersonation rejected when fiber says @xiaoxing/plugin-a
    const ctxA = createMockProviderCtx('@xiaoxing/plugin-a')
    assert.throws(
      () => svc.contribute(ctxA, '@xiaoxing/plugin-b', { id: 'a', name: 'a', description: 'desc', handler: () => ({ kind: 'success' }) }),
      err => err.code === ERROR_CODES.IMPERSONATION_DENIED,
    )

    // Infers pluginId cleanly from verified fiber when omitted
    svc.contribute(ctxA, { id: 'hello', name: 'hello', description: 'Say hi', handler: () => ({ kind: 'success', text: 'hi' }) })
    const view = svc.getCommandView('@xiaoxing/plugin-a:hello')
    assert.equal(view.pluginId, '@xiaoxing/plugin-a')
    assert.equal(view.verifiedByFiber, true)
    assert.equal(view.registrationState, 'active')

    // Strict Cordis 4.2 Context Proxy that throws on unknown top-level properties (e.g. `scope`)
    const strictCtx = new Proxy({
      fiber: { runtime: { name: '@xiaoxing/strict-proxy' } },
      effect(fn) {
        const cleanup = fn()
        return typeof cleanup === 'function' ? cleanup : () => {}
      },
    }, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver)
        throw new Error(`cannot get property "${String(prop)}" without inject`)
      },
    })
    svc.contribute(strictCtx, { id: 'strict', name: 'xstrict', description: 'Strict proxy check', handler: () => ({ kind: 'success', text: 'ok' }) })
    assert.equal(svc.getCommandView('@xiaoxing/strict-proxy:strict').verifiedByFiber, true)
    svc.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('strict validation rejects prefilled-arg shortcuts, leading slashes, and malformed inputs; records unknown fields', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-cmd-'))
  try {
    const native = createMockNativeCommands()
    const svc = new XiaoxingCommandsService({ dataDir: dir, profile: 'test', getNativeCommands: () => native })
    await svc.initialize()
    const ctx = createMockProviderCtx('@xiaoxing/sample')

    // Leading slash rejected
    assert.throws(
      () => svc.contribute(ctx, { id: 'x1', name: '/bad', description: 'd', handler: () => ({ kind: 'success' }) }),
      err => err.code === ERROR_CODES.INVALID_COMMAND_NAME,
    )
    // Prefilled argument alias rejected
    assert.throws(
      () => svc.contribute(ctx, { id: 'x2', name: 'good', aliases: ['good --fast'], description: 'd', handler: () => ({ kind: 'success' }) }),
      err => err.code === ERROR_CODES.INVALID_COMMAND_NAME,
    )
    // Uppercase rejected
    assert.throws(
      () => svc.contribute(ctx, { id: 'x3', name: 'BadName', description: 'd', handler: () => ({ kind: 'success' }) }),
      err => err.code === ERROR_CODES.INVALID_COMMAND_NAME,
    )
    // Unknown field is ignored with warning, sensitive forces recordInput: false
    svc.contribute(ctx, {
      id: 'secretcmd',
      name: 'secretcmd',
      description: 'Sensitive op',
      sensitive: true,
      recordInput: true,
      futureV2Field: 'ignored',
      handler: ({ rawInput }) => ({ kind: 'success', text: `len=${rawInput.length}` }),
    })
    const view = svc.getCommandView('@xiaoxing/sample:secretcmd')
    assert.equal(view.recordInput, false)
    assert.equal(view.warnings.length, 2)
    const execRes = await native.execute({ id: 'agent-1' }, '/secretcmd   my-secret-value')
    assert.equal(execRes.result.text, 'len=18') // preserves leading whitespace!
    const runEvent = native.log.find(e => e.type === 'command/run' && e.name === 'secretcmd')
    assert.equal('args' in runEvent, false) // recordInput=false suppressed args!
    svc.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('load order, duplicate rejection, batch atomicity, update, unload & gateway reload leave zero residue', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-cmd-'))
  try {
    const native = createMockNativeCommands()
    // Pre-existing DSH built-in and third-party commands must never be disturbed!
    native.register({ definitionId: '@deepseek-ai/dsh-plan-mode', name: 'plan', description: 'Plan mode', handler: () => ({ kind: 'success', text: 'native-plan' }) })
    native.register({ definitionId: 'third-party:foo', name: 'foo', description: 'Third party', handler: () => ({ kind: 'success', text: 'third-foo' }) })

    const svc = new XiaoxingCommandsService({ dataDir: dir, profile: 'web', getNativeCommands: () => native })
    const pluginCtx = createMockProviderCtx('@xiaoxing/demo')

    // Contribute BEFORE svc.initialize() (plugin loaded before gateway initialized)
    const disposeDemo = svc.contribute(pluginCtx, {
      id: 'ping',
      name: 'xping',
      aliases: ['xp'],
      description: 'Ping test',
      handler: () => ({ kind: 'success', text: 'pong-v1' }),
    })
    await svc.initialize()
    assert.ok(native.globalLayer.has('xping'))
    assert.ok(native.globalLayer.has('xp'))

    // Duplicate commandId fails cleanly
    assert.throws(
      () => svc.contribute(pluginCtx, { id: 'ping', name: 'xping2', description: 'dup', handler: () => ({ kind: 'success' }) }),
      err => err.code === ERROR_CODES.DUPLICATE_COMMAND_ID,
    )

    // contributeMany is atomic on failure
    assert.throws(
      () => svc.contributeMany(pluginCtx, [
        { id: 'batch1', name: 'xbatch1', description: 'ok', handler: () => ({ kind: 'success' }) },
        { id: 'batch2', name: '/bad', description: 'bad', handler: () => ({ kind: 'success' }) },
      ]),
      err => err.code === ERROR_CODES.INVALID_COMMAND_NAME,
    )
    assert.equal(native.globalLayer.has('xbatch1'), false)
    assert.equal(svc.getCommandView('@xiaoxing/demo:batch1'), null)

    // Update contribution swaps aliases without leaving old alias behind
    svc.updateContribution(pluginCtx, {
      id: 'ping',
      name: 'xping',
      aliases: ['xp2'],
      description: 'Ping v2',
      handler: () => ({ kind: 'success', text: 'pong-v2' }),
    })
    assert.equal(native.globalLayer.has('xp'), false)
    assert.equal(native.globalLayer.has('xp2'), true)
    const r2 = await native.execute({ id: 'a1' }, '/xp2')
    assert.equal(r2.result.text, 'pong-v2')

    // Persist a user rename override, then unload plugin: native handles vanish, override survives!
    await svc.configureCommand('@xiaoxing/demo:ping', { name: 'xping_custom', aliases: ['xpc'] })
    assert.equal(native.globalLayer.has('xping_custom'), true)
    assert.equal(native.globalLayer.has('xping'), false)

    pluginCtx.disposeAll() // simulates plugin unload
    assert.equal(native.globalLayer.has('xping_custom'), false)
    assert.equal(native.globalLayer.has('xpc'), false)
    // Calling returned disposer again is idempotent
    disposeDemo()

    // Orphan override still visible as unloaded with preserved override
    const unloadedView = svc.getCommandView('@xiaoxing/demo:ping')
    assert.equal(unloadedView.contributionState, 'unloaded')
    assert.equal(unloadedView.override.name, 'xping_custom')

    // Re-loading plugin automatically re-applies persisted override
    const pluginCtx2 = createMockProviderCtx('@xiaoxing/demo')
    svc.contribute(pluginCtx2, {
      id: 'ping',
      name: 'xping',
      aliases: ['xp'],
      description: 'Ping restored',
      handler: () => ({ kind: 'success', text: 'pong-restored' }),
    })
    assert.equal(native.globalLayer.has('xping_custom'), true)
    assert.equal(native.globalLayer.has('xpc'), true)
    assert.equal(native.globalLayer.has('xping'), false)

    // Gateway reload/dispose releases all gateway handles while preserving DSH built-in & third-party commands
    svc.dispose()
    assert.equal(native.globalLayer.has('xping_custom'), false)
    assert.equal(native.globalLayer.has('xpc'), false)
    assert.equal(native.globalLayer.has('plan'), true)
    assert.equal(native.globalLayer.has('foo'), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('conflicts, atomic rename rollback, partial alias conflict, batch update, reset, and agent shadowing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-cmd-'))
  try {
    const native = createMockNativeCommands()
    native.register({ definitionId: '@deepseek-ai/dsh-plan-mode', name: 'plan', description: 'Built-in plan', handler: () => ({ kind: 'success', text: 'builtin-plan' }) })
    native.register({ definitionId: 'ext:busy', name: 'busy', description: 'External busy', handler: () => ({ kind: 'success', text: 'ext-busy' }) })

    const agent1 = { id: 'agent-shadow-1' }
    const agent2 = { id: 'agent-normal-2' }
    // Agent 1 shadows /xalpha locally
    native.registerForAgent(agent1, { definitionId: 'scoped:alpha', name: 'xalpha', description: 'Scoped alpha', handler: () => ({ kind: 'success', text: 'scoped' }) })

    const svc = new XiaoxingCommandsService({
      dataDir: dir,
      profile: 'desktop',
      getNativeCommands: () => native,
      getLiveAgents: () => [agent1, agent2],
    })
    await svc.initialize()
    const ctx = createMockProviderCtx('@xiaoxing/alpha')

    svc.contribute(ctx, {
      id: 'alpha',
      name: 'xalpha',
      aliases: ['xa'],
      description: 'Alpha cmd',
      handler: ({ rawInput }) => ({ kind: 'success', text: `alpha:${rawInput.trim()}` }),
    })

    // Rename to built-in /plan fails AND keeps /xalpha + /xa working!
    await assert.rejects(
      () => svc.configureCommand('@xiaoxing/alpha:alpha', { name: 'plan' }),
      err => err.code === ERROR_CODES.NAME_CONFLICT,
    )
    assert.equal(native.globalLayer.has('xalpha'), true)
    assert.equal(native.globalLayer.has('xa'), true)
    assert.equal((await native.execute(agent2, '/xalpha ok')).result.text, 'alpha:ok')

    // Partial alias conflict with allowPartialAliases: true
    const partialRes = await svc.configureCommand('@xiaoxing/alpha:alpha', {
      aliases: ['xa2', 'busy'],
      allowPartialAliases: true,
    })
    assert.equal(partialRes.ok, true)
    assert.equal(partialRes.command.registrationState, 'partially_active')
    assert.deepEqual(partialRes.command.activeAliases, ['xa2'])
    assert.equal(partialRes.conflicts.length, 1)
    assert.equal(partialRes.conflicts[0].name, 'busy')
    assert.equal(partialRes.conflicts[0].kind, 'third_party_native_conflict')

    // Partial alias conflict with allowPartialAliases: false fails atomically and preserves prior state
    await assert.rejects(
      () => svc.configureCommand('@xiaoxing/alpha:alpha', { aliases: ['xa3', 'plan'], allowPartialAliases: false }),
      err => err.code === ERROR_CODES.NAME_CONFLICT,
    )
    assert.equal(native.globalLayer.has('xa2'), true)
    assert.equal(native.globalLayer.has('xa3'), false)

    // Swapping primary with its own alias works cleanly
    const swapRes = await svc.configureCommand('@xiaoxing/alpha:alpha', { name: 'xa2', aliases: ['xalpha'] })
    assert.equal(swapRes.command.activePrimaryName, 'xa2')
    assert.deepEqual(swapRes.command.activeAliases, ['xalpha'])

    // Agent shadowing detected for agent1 on alias /xalpha
    const conflicts = svc.inspectConflicts()
    assert.equal(conflicts.agentShadows.length, 1)
    assert.equal(conflicts.agentShadows[0].agentId, 'agent-shadow-1')
    assert.equal(conflicts.agentShadows[0].name, 'xalpha')
    assert.equal(conflicts.imChannelOpacity.status, 'unobservable')

    // Disable unregisters everything; reset restores plugin defaults (/xalpha + /xa)
    await svc.configureCommand('@xiaoxing/alpha:alpha', { enabled: false })
    assert.equal(native.globalLayer.has('xa2'), false)
    assert.equal(native.globalLayer.has('xalpha'), false)
    await svc.resetCommandConfig('@xiaoxing/alpha:alpha')
    assert.equal(native.globalLayer.has('xalpha'), true)
    assert.equal(native.globalLayer.has('xa'), true)

    // Batch update reports per-item success & failure
    const batch = await svc.configureCommandsBatch([
      { commandKey: '@xiaoxing/alpha:alpha', aliases: ['xnew'] },
      { commandKey: '@xiaoxing/alpha:missing', enabled: false },
    ])
    assert.equal(batch.ok, false)
    assert.equal(batch.succeeded, 1)
    assert.equal(batch.failed, 1)
    assert.equal(native.globalLayer.has('xnew'), true)

    // Rebuild touches ONLY gateway-owned handles
    const rebuilt = svc.rebuildManagedRegistrations()
    assert.equal(rebuilt.rebuilt, 1)
    assert.equal(native.globalLayer.has('plan'), true)
    assert.equal(native.globalLayer.has('busy'), true)
    svc.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('profile isolation, attachments, cancellation, error redaction, and built-in /xstatus & /xcommands', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-cmd-'))
  try {
    assert.notEqual(resolveCommandConfigPath(dir, 'web'), resolveCommandConfigPath(dir, 'desktop'))

    const nativeWeb = createMockNativeCommands()
    const nativeDesk = createMockNativeCommands()
    const svcWeb = new XiaoxingCommandsService({ dataDir: dir, profile: 'web', getNativeCommands: () => nativeWeb })
    const svcDesk = new XiaoxingCommandsService({ dataDir: dir, profile: 'desktop', getNativeCommands: () => nativeDesk })
    await svcWeb.initialize()
    await svcDesk.initialize()

    const gwCtxWeb = createMockProviderCtx('@xiaoxing/gateway')
    const gwCtxDesk = createMockProviderCtx('@xiaoxing/gateway')

    registerBuiltinGatewayCommands({
      providerCtx: gwCtxWeb,
      commandsService: svcWeb,
      getOverviewSummary: () => ({
        instanceName: 'local-web',
        mode: 'web',
        profile: 'web',
        dshVersion: '0.3.0-rc.4',
        healthState: 'healthy',
        desiredState: 'running',
        standaloneManagerAvailable: true,
        commands: { total: 2, active: 2, disabled: 0, conflicts: 0 },
      }),
    })
    registerBuiltinGatewayCommands({
      providerCtx: gwCtxDesk,
      commandsService: svcDesk,
      getOverviewSummary: () => ({
        instanceName: 'local-desktop',
        mode: 'desktop',
        profile: 'desktop',
        dshVersion: '0.3.0-rc.4',
        healthState: 'healthy',
        desiredState: 'running',
        standaloneManagerAvailable: false,
        commands: { total: 2, active: 2, disabled: 0, conflicts: 0 },
      }),
    })

    // Rename /xstatus in web profile ONLY; desktop stays /xstatus
    await svcWeb.configureCommand('@xiaoxing/gateway:status', { name: 'xs_web', aliases: ['xw'] })
    assert.equal(nativeWeb.globalLayer.has('xs_web'), true)
    assert.equal(nativeDesk.globalLayer.has('xstatus'), true)
    assert.equal(nativeDesk.globalLayer.has('xs_web'), false)

    // Execute built-in /xstatus via alias and /xcommands with filter
    const stRes = await nativeWeb.execute({ id: 'a1' }, '/xw')
    assert.equal(stRes.result.kind, 'success')
    assert.match(stRes.result.text, /local-web/)
    assert.match(stRes.result.text, /0\.3\.0-rc\.4/)

    const cmdRes = await nativeDesk.execute({ id: 'a1' }, '/xcommands status')
    assert.equal(cmdRes.result.kind, 'success')
    assert.match(cmdRes.result.text, /\/xstatus/)

    // Attachments rejection vs admission + cancellation + secret redaction in thrown errors
    const utilCtx = createMockProviderCtx('@xiaoxing/util')
    svcDesk.contributeMany(utilCtx, [
      {
        id: 'attach',
        name: 'xattach',
        description: 'Accept attachments',
        input: { hint: '<note>', attachments: true },
        handler: ({ attachments, rawInput }) => ({ kind: 'success', text: `count=${attachments.length}:${rawInput}` }),
      },
      {
        id: 'boom',
        name: 'xboom',
        description: 'Throws secret',
        handler: () => {
          throw new Error('Upstream failed with sk-secret1234567890abcdef and Authorization: Bearer topsecret9999')
        },
      },
      {
        id: 'slow',
        name: 'xslow',
        description: 'Async cancel',
        async handler({ signal }) {
          if (signal.aborted) throw new Error('aborted')
          return { kind: 'success', text: 'done' }
        },
      },
    ])

    // /xstatus rejects attachments
    const noAttach = await nativeDesk.execute({ id: 'a1' }, '/xstatus', [{ type: 'image' }])
    assert.equal(noAttach.result.kind, 'error')
    assert.match(noAttach.result.text, /does not accept attachments/)

    // /xattach accepts attachments and preserves rawInput
    const yesAttach = await nativeDesk.execute({ id: 'a1' }, '/xattach  hi', [{ type: 'image' }])
    assert.equal(yesAttach.result.kind, 'success')
    assert.equal(yesAttach.result.text, 'count=1:  hi')

    // /xboom redacts secrets from thrown error
    const boomRes = await nativeDesk.execute({ id: 'a1' }, '/xboom')
    assert.equal(boomRes.result.kind, 'error')
    assert.doesNotMatch(boomRes.result.text, /sk-secret1234567890abcdef/)
    assert.doesNotMatch(boomRes.result.text, /topsecret9999/)
    assert.match(boomRes.result.text, /\[REDACTED/)

    // AbortSignal cancellation propagates cleanly
    const ac = new AbortController()
    ac.abort(new Error('user cancelled'))
    await assert.rejects(() => nativeDesk.execute({ id: 'a1' }, '/xslow', [], ac.signal), /user cancelled/)

    svcWeb.dispose()
    svcDesk.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

let passed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS [command-protocol] ${name}`)
  } catch (error) {
    console.error(`FAIL [command-protocol] ${name}`)
    console.error(error)
    process.exit(1)
  }
}
console.log(`command-protocol.test.mjs: ${passed}/${tests.length} passed`)
