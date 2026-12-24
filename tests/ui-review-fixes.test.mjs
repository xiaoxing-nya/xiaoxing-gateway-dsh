/**
 * Regression test suite for every product & UX finding in the Web UI review
 * (`gateway-v1-review.md`, items 01–12), exercising real `client.js` event handlers
 * wired directly to real `XiaoxingGatewayService` & `SuitePluginCoordinator`:
 *
 * - 01: Disabling `@xiaoxing/gateway` requires explicit confirmation; first click & Cancel
 *   never mutate plugin state; confirming disables exactly once.
 * - 02: Rolling back `@xiaoxing/gateway` by bare version (`0.0.9`) uses one canonical target
 *   (`@xiaoxing/gateway@0.0.9` + `version: '0.0.9'`) across preview, confirm, and queued task,
 *   uses rollback-specific copy, and resets preview if input changes.
 * - 03 & 08: Editing only command preferences never invokes `configureAutostart` or `saveSettings`;
 *   partial OS failure returns `ok: false, partialSuccess: true` and never displays "设置已保存。";
 *   unsaved Settings drafts survive tab switching with an unsaved badge and Discard button.
 * - 04 & 05: Overview surfaces above-the-fold stalled-task banner with 1-click preview; async
 *   `recover_task:` dispatch reports "已提交修复任务…等待执行与运行验证" (not "已执行修复。");
 *   Stop/Restart buttons are distinct and cleared on tab switch; Web stop preview shows host command.
 * - 06, 07, 09 & 10: Leading-slash command search (`/xstatus`) filters live immediately;
 *   Diagnostics sorts findings/failures above collapsed passed checks and offers Download JSON;
 *   command edit fields have accessible label associations and live `/name` preview.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { GatewayManager } from '../deploy/core/manager.mjs'
import { XiaoxingCommandsService } from '../lib/commands/registry.js'
import { SuitePluginCoordinator } from '../lib/host/plugin-suite.js'
import { XiaoxingGatewayService } from '../lib/host/service.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PKG = '@xiaoxing/gateway'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

async function mountClientHarness({
  autostartResult = { ok: true, policy: { enabled: true, scope: 'login', crashRecovery: 'os-managed' } },
  stalledTasks = [],
  findings = [],
  checks = [],
  commands = [],
} = {}) {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  const requests = []
  const effects = []
  let queued = null
  let savedResp = null
  let repairResp = null
  let lastExportReq = null
  let dispatches = 0

  const pluginData = {
    ok: true,
    nonXiaoxingCount: 29,
    plugins: [{
      name: PKG,
      version: '0.1.0',
      title: '小星网关',
      isGatewaySelf: true,
      installed: true,
      enabled: true,
      effectiveState: 'running',
      compatibility: { compatible: true },
    }],
  }
  const settings = {
    ok: true,
    standaloneManagerAvailable: true,
    autostartPolicy: { scope: 'login', enabled: true, crashRecovery: 'os-managed' },
    autostartCapabilities: { supportedScopes: ['login'], crashRecoveryByScope: { login: { supported: true } } },
    managerSettings: { autoUpgradePlugins: false, backupRetentionCount: 10, logRetentionLines: 500, redactPathsInReports: true },
    commandPreferences: { allowPartialAliases: true, showImChannelDisclaimer: true },
  }
  const pluginCoordinator = new SuitePluginCoordinator({
    getDshVersion: async () => '0.3.0-rc.5',
    getPluginManager: () => ({
      async setBundleEnabled(name, enabled) {
        effects.push({ name, enabled })
        return { ok: true }
      },
    }),
  })
  pluginCoordinator.listSuitePlugins = async () => pluginData

  const commandsService = {
    profile: 'web',
    listCommands: filter => {
      const needle = String(filter?.search ?? '').trim().replace(/^\/+/u, '').toLowerCase()
      return commands.filter(c => !needle || c.effectiveName.includes(needle) || c.commandKey.includes(needle))
    },
    inspectConflicts: () => ({ nativeCommandsAvailable: true, globalConflicts: [], agentShadows: [] }),
    store: {
      getPreferences: () => settings.commandPreferences,
      async savePreferences(value) {
        effects.push('savePreferences')
        return value
      },
    },
  }
  const manager = {
    store: {
      async saveSettings(value) {
        effects.push('saveSettings')
        return value
      },
      getTask: async id => ({ taskId: id, instanceId: 'demo', kind: 'gateway_self_update', status: 'running', holderPid: null }),
    },
    async configureAutostart(_instanceId, _policy) {
      effects.push('configureAutostart')
      return autostartResult
    },
    async queueAndDispatchExternalTask(task) {
      queued = task
      return { ok: true, taskId: 'task-demo-1', task: { taskId: 'task-demo-1', kind: task.kind } }
    },
    async listTasks() { return { ok: true, tasks: stalledTasks } },
    async readLogs() { return { ok: true, events: [] } },
    async getStatus() {
      return {
        status: { desiredState: 'running', processState: 'running', healthState: stalledTasks.length > 0 ? 'degraded' : 'healthy', reasonCode: 'current_host_healthy' },
        autostart: { configured: true, managerKind: 'systemd-user' },
        stalledTasks,
      }
    },
    applyDiagnosticRepair: GatewayManager.prototype.applyDiagnosticRepair,
    resumeStalledTask: GatewayManager.prototype.resumeStalledTask,
    runDiagnosticsForInstance: async () => ({
      ok: true,
      mode: 'quick',
      healthy: findings.length === 0,
      counts: {
        error: findings.filter(f => f.severity === 'error').length,
        warning: findings.filter(f => f.severity === 'warning').length,
        checksPassed: checks.filter(c => c.status === 'pass').length,
        checksTotal: checks.length,
      },
      checks,
      findings,
    }),
    dispatchQueuedTask(taskId) {
      assert.equal(taskId, 'demo')
      dispatches += 1
      return { dispatched: true, runnerPid: 123 }
    },
  }
  const bridge = {
    manager,
    platform: { getCapabilities: () => ({ platform: 'linux', arch: 'arm64', isElevated: false }) },
    inspectCurrentInstance: async () => ({
      standaloneManagerAvailable: true,
      currentInstance: { id: 'demo', displayName: 'Demo Web', mode: 'web' },
      profile: { name: 'web' },
      runtimeFacts: { mode: 'web', profileName: 'web', dshVersion: '0.3.0-rc.5' },
    }),
  }
  const service = new XiaoxingGatewayService({ bridge, commandsService, pluginCoordinator })
  const rpc = {
    getOverview: () => service.getOverview({}),
    previewInstanceAction: req => service.previewInstanceAction(req),
    executeInstanceAction: req => service.executeInstanceAction(req),
    getTaskStatus: () => service.getTaskStatus({}),
    listSuitePlugins: () => service.listSuitePlugins({}),
    listCommands: req => service.listCommands(req),
    getSettings: async () => settings,
    manageSuitePlugin(request) { requests.push(request); return service.manageSuitePlugin(request) },
    async saveSettings(request) {
      requests.push(request)
      savedResp = await service.saveSettings(request)
      return savedResp
    },
    runDiagnostics: () => manager.runDiagnosticsForInstance(),
    exportDiagnosticReport: async req => {
      lastExportReq = req
      return { ok: true, report: { redacted: true, redactPaths: req?.redactPaths, generatedAt: new Date().toISOString() } }
    },
    listBackups: async () => ({ ok: true, snapshots: [] }),
    previewRepair: req => service.previewRepair(req),
    async applyRepair(req) { repairResp = await service.applyRepair(req); return repairResp },
  }

  let moduleDef
  let section
  let zh
  let tree
  let stateIndex = 0
  let effectIndex = 0
  const states = []
  const dependencies = []
  const queue = []
  const react = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity) }
    },
    useState(initial) {
      const key = stateIndex++
      if (!(key in states)) states[key] = typeof initial === 'function' ? initial() : initial
      return [states[key], value => { states[key] = typeof value === 'function' ? value(states[key]) : value }]
    },
    useEffect(fn, deps) {
      const key = effectIndex++
      const next = JSON.stringify(deps)
      if (dependencies[key] !== next) {
        dependencies[key] = next
        queue.push(fn)
      }
    },
  }
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: mod => { moduleDef = mod } } },
    navigator: { clipboard: { async writeText() {} } },
    setTimeout,
    clearTimeout,
    console,
  })
  const plugin = moduleDef.factory(id => { assert.equal(id, 'react'); return react })
  await plugin.apply({
    locale: {
      register: (_ns, dict) => { zh = dict.zh },
      bind: () => key => zh[key] || key,
      getLocale: () => ({ active: 'zh' }),
    },
    effect: fn => fn(),
    remote: { $mount: async () => {}, xiaoxingGateway: rpc },
    slots: {
      inject: (_key, fn) => fn(),
      register(def, view) { if (def.name === 'settings.section') section = view },
    },
  })
  function render() {
    stateIndex = 0
    effectIndex = 0
    tree = section()
    for (const run of queue.splice(0)) run()
  }
  async function flush() {
    render()
    await new Promise(r => setImmediate(r))
    render()
    await new Promise(r => setImmediate(r))
    render()
  }
  function* nodes(node) {
    if (!node || typeof node !== 'object') return
    yield node
    for (const child of node.children ?? []) yield* nodes(child)
  }
  function findAll(predicate) {
    return [...nodes(tree)].filter(predicate)
  }
  function findOne(predicate) {
    const matches = findAll(predicate)
    assert.equal(matches.length, 1, `Expected 1 matching node, got ${matches.length}`)
    return matches[0]
  }
  async function click(label) {
    const button = findOne(n => n.type === 'button' && n.children.includes(label))
    assert.ok(!button.props.disabled, `Button "${label}" must not be disabled`)
    await button.props.onClick()
    await flush()
  }
  const getNotice = () => {
    const el = findAll(n => n.props?.role === 'status' || n.props?.role === 'alert')[0]
    return el ? el.children.join('') : null
  }
  await flush()
  return {
    requests,
    effects,
    getQueued: () => queued,
    getSaved: () => savedResp,
    getRepair: () => repairResp,
    getDispatches: () => dispatches,
    getLastExportReq: () => lastExportReq,
    findAll,
    findOne,
    click,
    flush,
    getNotice,
    getTree: () => tree,
  }
}

test('[01 & 02] Self-disable requires explicit confirmation; rollback by version keeps preview == queued target and uses rollback copy', async () => {
  const h = await mountClientHarness()

  // 01: First click on Disable for @xiaoxing/gateway sends confirmed: false and does NOT disable!
  await h.click('插件管理')
  await h.click('禁用')
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0].confirmed, false)
  assert.equal(h.effects.length, 0, 'first click on Disable @xiaoxing/gateway must NOT disable immediately')
  assert.ok(h.findAll(n => n.type === 'button' && n.children.includes('确认禁用小星网关')).length === 1)

  // Clicking Cancel aborts safely with 0 effects
  await h.click('取消')
  assert.equal(h.effects.length, 0)

  // Click Disable again -> click 确认禁用小星网关 -> disables exactly once!
  await h.click('禁用')
  await h.click('确认禁用小星网关')
  assert.deepEqual(h.effects, [{ name: PKG, enabled: false }])
  h.effects.length = 0

  // 02: Rollback by bare version '0.0.9' -> preview & queued task BOTH use `@xiaoxing/gateway@0.0.9` + `version: '0.0.9'`!
  const targetInput = h.findOne(n => n.type === 'input' && String(n.props.placeholder || '').includes('目标版本号'))
  targetInput.props.onChange({ target: { value: '0.0.9' } })
  await h.flush()
  await h.click('回退')
  assert.equal(h.getQueued(), null, 'preview must not queue task yet')

  // Changing input invalidates stale rollback preview!
  const targetInput2 = h.findOne(n => n.type === 'input' && String(n.props.placeholder || '').includes('目标版本号'))
  targetInput2.props.onChange({ target: { value: '0.0.8' } })
  await h.flush()
  assert.equal(h.findAll(n => n.type === 'button' && n.children.includes('确认执行回退')).length, 0, 'changing rollback target must clear stale preview')

  // Re-preview '0.0.9' and confirm with rollback-specific button & notice!
  const targetInput3 = h.findOne(n => n.type === 'input' && String(n.props.placeholder || '').includes('目标版本号'))
  targetInput3.props.onChange({ target: { value: '0.0.9' } })
  await h.flush()
  await h.click('回退')
  await h.click('确认执行回退')
  assert.equal(h.getQueued().payload.action, 'rollback')
  assert.equal(h.getQueued().payload.spec, '@xiaoxing/gateway@0.0.9')
  assert.equal(h.getQueued().payload.version, '0.0.9')
  assert.match(h.getNotice(), /网关回退已交由外部任务/u, 'rollback must use rollback wording, not self-update wording')
})

test('[03 & 08] Settings submits only modified groups, never reports saved on partial OS failure, and preserves unsaved draft across tab switches', async () => {
  // Part A: Editing ONLY IM disclaimer -> 0 calls to configureAutostart and 0 calls to saveSettings!
  const h1 = await mountClientHarness({ autostartResult: { ok: false, code: 'SIMULATED_OS_FAILURE', message: 'OS refused' } })
  await h1.click('设置')
  const imLabel = h1.findOne(n => n.type === 'label' && n.children.some(c => c?.children?.includes('在命令页显示第三方 IM 本地拦截提示')))
  imLabel.children.find(c => c?.type === 'input').props.onChange({ target: { checked: false } })
  await h1.flush()
  assert.ok(h1.findAll(n => n.type === 'strong' && n.children.includes('有未保存更改')).length === 1)
  await h1.click('保存')
  assert.deepEqual(h1.effects, ['savePreferences'], 'only commandPreferences must be submitted when only IM toggle changed')
  assert.equal(h1.getSaved().ok, true)

  // Part B: Editing BOTH IM disclaimer AND autostart when OS rejects autostart -> partialSuccess, ok: false, NEVER "设置已保存。"!
  const h2 = await mountClientHarness({ autostartResult: { ok: false, code: 'SIMULATED_OS_FAILURE', message: 'OS refused' } })
  await h2.click('设置')
  const imLabel2 = h2.findOne(n => n.type === 'label' && n.children.some(c => c?.children?.includes('在命令页显示第三方 IM 本地拦截提示')))
  imLabel2.children.find(c => c?.type === 'input').props.onChange({ target: { checked: false } })
  const autoLabel2 = h2.findOne(n => n.type === 'label' && n.children.some(c => c?.children?.includes('启用系统自启动')))
  autoLabel2.children.find(c => c?.type === 'input').props.onChange({ target: { checked: false } })
  await h2.flush()
  await h2.click('保存')
  assert.equal(h2.getSaved().ok, false)
  assert.equal(h2.getSaved().partialSuccess, true)
  assert.notEqual(h2.getNotice(), '设置已保存。')
  assert.match(h2.getNotice(), /未生效/u)

  // Part C (08): Unsaved Settings draft survives switching to Overview and returning to Settings!
  const h3 = await mountClientHarness()
  await h3.click('设置')
  const retInput = h3.findOne(n => n.type === 'input' && n.props.type === 'number' && n.props.max === 100)
  retInput.props.onChange({ target: { value: '11' } })
  await h3.flush()
  await h3.click('运行概览')
  await h3.click('设置')
  const retInputAfter = h3.findOne(n => n.type === 'input' && n.props.type === 'number' && n.props.max === 100)
  assert.equal(retInputAfter.props.value, 11, 'unsaved draft must survive tab switch')
  await h3.click('放弃更改')
  const retInputDiscarded = h3.findOne(n => n.type === 'input' && n.props.type === 'number' && n.props.max === 100)
  assert.equal(retInputDiscarded.props.value, 10, 'Discard changes must restore baseline')
})

test('[04, 05, 06, 07 & 09] Stalled-task alert & honest async repair notice, distinct stop/restart confirm cleared on tab switch, leading-slash command search & diagnostics ordering', async () => {
  const stalledTask = {
    taskId: 'demo',
    instanceId: 'demo',
    kind: 'gateway_self_update',
    status: 'running',
    holderPid: 99999,
    holderAlive: false,
  }
  const findings = [{
    id: 'DIAG_STALLED_TASK:demo',
    severity: 'error',
    title: 'External task stuck',
    impact: 'Runner exited',
    recommendation: 'Resume task',
    autoFixable: true,
    allowedForCaller: true,
    repairActionId: 'recover_task:demo',
    requiresRestart: true,
    recoveryConditions: 'Holder exited',
  }]
  const checks = [
    { id: 'CHECK_NODE_RUNTIME', status: 'pass', title: 'Node', params: { version: '24.22.3', requiredRange: '^24.22.3' } },
    { id: 'CHECK_EXTERNAL_TASKS', status: 'fail', title: 'Tasks', params: { stalled: 1 } },
  ]
  const commands = [
    { commandKey: '@xiaoxing/gateway:status', pluginId: '@xiaoxing/gateway', effectiveName: 'xstatus', defaultName: 'xstatus', effectiveAliases: [], effectiveEnabled: true, registrationState: 'active', conflicts: [], agentShadows: [], description: 'status' },
    { commandKey: '@xiaoxing/gateway:commands', pluginId: '@xiaoxing/gateway', effectiveName: 'xcommands', defaultName: 'xcommands', effectiveAliases: [], effectiveEnabled: true, registrationState: 'active', conflicts: [], agentShadows: [], description: 'commands' },
  ]

  const h = await mountClientHarness({ stalledTasks: [stalledTask], findings, checks, commands })

  // 04: Overview shows top stalled-task alert banner!
  assert.ok(h.findAll(n => n.type === 'button' && n.children.includes('预览修复方案')).length >= 1)

  // 05: Distinct Stop & Restart buttons + server-side stop hint + cleared on tab switch!
  await h.click('停止当前实例')
  assert.ok(h.findAll(n => n.type === 'button' && n.children.includes('停止 demo')).length === 1)
  assert.ok(h.findAll(n => typeof n.children?.[0] === 'string' && n.children[0].includes('xiaoxing start --instance demo')).length >= 1)
  await h.click('插件管理')
  await h.click('运行概览')
  assert.equal(h.findAll(n => n.type === 'button' && n.children.includes('停止 demo')).length, 0, 'stale confirmation must be cleared after tab switch')

  // 04: Async repair dispatch shows "已提交修复任务…等待执行与运行验证", NOT "已执行修复。"!
  await h.click('诊断与修复')
  // Findings appear cleanly & passed checks are collapsed inside <details>
  assert.ok(h.findAll(n => n.type === 'details').length >= 2, 'tech details and passed checks must be collapsible')
  await h.click('预览修复')
  await h.click('确认并修复')
  assert.equal(h.getDispatches(), 1)
  assert.equal(h.getRepair().dispatched, true)
  assert.notEqual(h.getNotice(), '已执行修复。')
  assert.match(h.getNotice(), /已提交修复任务.*等待执行与运行验证/u)

  // 07: Generate diagnostic report shows Copy & Download JSON buttons
  await h.click('生成诊断报告')
  assert.ok(h.findAll(n => n.type === 'button' && n.children.includes('下载 JSON')).length === 1)
  assert.equal(h.getLastExportReq()?.redactPaths, true, 'diagnostic report export must honor one-time redactPaths toggle')

  // 06 & 09: Leading-slash `/xstatus` filters live immediately; edit inputs have htmlFor/id a11y pairing!
  await h.click('自定义命令')
  const searchInput = h.findOne(n => n.type === 'input' && n.props.id === 'xxg-cmd-search')
  searchInput.props.onChange({ target: { value: '/xstatus' } })
  await h.flush()
  const shownNames = h.findAll(n => n.type === 'strong' && n.props.className === 'xxg-mono').map(n => n.children.join(''))
  assert.deepEqual(shownNames, ['/xstatus'], 'leading slash search /xstatus must filter immediately')

  // Server-side XiaoxingCommandsService.listCommands also strips leading `/`!
  const regSvc = new XiaoxingCommandsService({ dataDir: ROOT, profile: 'web', getNativeCommands: () => null })
  const mockProviderCtx = {
    fiber: { entry: { name: '@xiaoxing/gateway' } },
    effect(fn) {
      const cleanup = fn()
      return () => { if (typeof cleanup === 'function') cleanup() }
    },
  }
  regSvc.contribute(
    mockProviderCtx,
    { id: 'status', name: 'xstatus', description: 'status', handler: () => ({ kind: 'success', text: 'ok' }) },
  )
  assert.equal(regSvc.listCommands({ search: '/xstatus' }).length, 1)

  // 09: Edit form has label htmlFor matching input id and live conflict hint
  await h.click('编辑')
  const primaryLabel = h.findOne(n => n.type === 'label' && n.children.includes('主命令名（不含 /）'))
  assert.ok(primaryLabel.props.htmlFor, 'primary command label must have htmlFor')
  const primaryInput = h.findOne(n => n.type === 'input' && n.props.id === primaryLabel.props.htmlFor)
  assert.ok(primaryInput, 'primary command input must match label htmlFor')
  const aliasesLabel = h.findOne(n => n.type === 'label' && n.children.includes('纯别名（英文逗号分隔，不可带参数）'))
  const aliasesInput = h.findOne(n => n.type === 'input' && n.props.id === aliasesLabel.props.htmlFor)
  aliasesInput.props.onChange({ target: { value: '状态，xs, xcommands' } })
  await h.flush()
  assert.ok(
    h.findAll(n => n.props?.className?.includes('xxg-bannerErr') && n.children.join('').includes('无效别名')).length === 1,
    'invalid non-ASCII alias must trigger immediate inline error',
  )
  assert.ok(
    h.findAll(n => n.props?.className?.includes('xxg-bannerWarn') && n.children.join('').includes('xcommands')).length === 1,
    'conflicting alias must trigger immediate inline warning distinguishing partial alias behavior',
  )
})

let passed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS [ui-review-fixes] ${name}`)
  } catch (error) {
    console.error(`FAIL [ui-review-fixes] ${name}`)
    console.error(error)
    process.exitCode = 1
    break
  }
}

if (passed === tests.length) {
  console.log(`ui-review-fixes.test.mjs: ${passed}/${tests.length} passed`)
}
