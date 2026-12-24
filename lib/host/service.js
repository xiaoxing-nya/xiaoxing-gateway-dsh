/**
 * `XiaoxingGatewayService` — Host Remote RPC service for Settings -> 小星网关.
 *
 * Enforces every architectural guardrail of V1:
 * - Current instance ONLY (Plan C): rejects foreign `instanceId` requests.
 * - DSH version is strictly READ-ONLY in Frontend: zero DSH install/upgrade/
 *   rollback/uninstall methods, and repair actions with `cliOnly: true` are blocked.
 * - Commands are configured as pure data only (enable/disable, rename, pure aliases,
 *   reset); frontend can NEVER submit executable handler code.
 * - Host-disrupting operations (restart, stop, gateway self-update) require preview +
 *   confirmation and hand off to a persisted one-shot external task (`runner.mjs`).
 * - Zero background daemon or periodic polling timer.
 * - Avoids naming any Remote method `remove` (conflicts with `RemoteNamespaceService`).
 *
 * @module @xiaoxing/gateway/lib/host/service
 */

import { homedir, tmpdir } from 'node:os'
import { evaluateInstanceStatus } from '../../deploy/core/process-probe.mjs'
import { ERROR_CODES, GatewayError, toFailureEnvelope } from '../errors.js'

export const SERVICE_KEY = 'xiaoxingGateway'
export const REMOTE_NAMESPACE = 'xiaoxingGateway'
export const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'

/**
 * Remote methods exposed to `client.js` (order mirrors `client.js` `REMOTE_METHODS`).
 * Deliberately excludes any DSH version mutation, multi-instance switcher, or `remove`.
 */
export const REMOTE_METHODS = Object.freeze([
  'getOverview',
  'previewInstanceAction',
  'executeInstanceAction',
  'getTaskStatus',
  'listSuitePlugins',
  'manageSuitePlugin',
  'listCommands',
  'configureCommand',
  'resetCommand',
  'pruneOrphanCommand',
  'inspectCommandConflicts',
  'runDiagnostics',
  'previewRepair',
  'applyRepair',
  'exportDiagnosticReport',
  'getSettings',
  'saveSettings',
  'createBackup',
  'listBackups',
  'restoreBackup',
])

const FORBIDDEN_FRONTEND_ACTIONS = new Set([
  'dsh_install',
  'dsh_upgrade',
  'dsh_set_version',
  'dsh_rollback',
  'dsh_uninstall',
])

/**
 * Host service backing the `Settings -> 小星网关` UI and `/xstatus` overview.
 */
export class XiaoxingGatewayService {
  /**
   * @param {{
   *   bridge: import('./instance-bridge.js').CurrentInstanceBridge,
   *   commandsService: import('../commands/registry.js').XiaoxingCommandsService,
   *   pluginCoordinator: import('./plugin-suite.js').SuitePluginCoordinator,
   * }} options
   */
  constructor({ bridge, commandsService, pluginCoordinator, inspectActiveWork, subscribeAgentActivity }) {
    this.bridge = bridge
    this.commandsService = commandsService
    this.pluginCoordinator = pluginCoordinator
    this.inspectActiveWork = typeof inspectActiveWork === 'function'
      ? inspectActiveWork
      : () => ({
        canDetect: false,
        busyCount: null,
        totalAgents: null,
        busySessionIds: [],
        reason: 'Active turn detection is not wired in this environment; restarting may interrupt running turns.',
      })
    this.subscribeAgentActivity = typeof subscribeAgentActivity === 'function' ? subscribeAgentActivity : null
    this._pendingIdleWaiters = new Set()
    // Required by @deepseek-ai/dsh-api-gateway validateBinding() for SRC Remote discovery.
    this.typertRemote = Object.freeze({
      service: this,
      serviceKey: SERVICE_KEY,
      namespace: REMOTE_NAMESPACE,
    })
  }

  dispose() {
    for (const cancel of this._pendingIdleWaiters) {
      try { cancel() } catch {}
    }
    this._pendingIdleWaiters.clear()
  }

  _safeInspectActiveWork() {
    try {
      const info = this.inspectActiveWork()
      if (info && typeof info.canDetect === 'boolean') return info
    } catch {}
    return {
      canDetect: false,
      busyCount: null,
      totalAgents: null,
      busySessionIds: [],
      reason: 'Active turn detection could not be verified; restarting may interrupt running turns.',
    }
  }

  _guardCurrentInstance(request, inspected) {
    if (request && typeof request === 'object' && request.instanceId !== undefined && request.instanceId !== null && request.instanceId !== '') {
      const currentId = inspected.currentInstance?.id
      if (!currentId || request.instanceId !== currentId) {
        throw new GatewayError(
          ERROR_CODES.MULTI_INSTANCE_FORBIDDEN,
          'DSH Frontend manages only the current running instance. Use the standalone deploy script for multi-instance operations.',
          { details: { requestedInstanceId: String(request.instanceId), currentInstanceId: currentId ?? null } },
        )
      }
    }
  }

  _buildCommandStateForDiagnostics() {
    const all = this.commandsService.listCommands()
    const conflictsInfo = this.commandsService.inspectConflicts()
    return {
      nativeAvailable: conflictsInfo.nativeCommandsAvailable,
      loadError: this.commandsService.store.loadError,
      conflicts: conflictsInfo.globalConflicts,
      shadows: conflictsInfo.agentShadows,
      orphanCount: all.filter(c => c.contributionState === 'unloaded').length,
    }
  }

  async _safe(fn) {
    try {
      return await fn()
    } catch (error) {
      return toFailureEnvelope(error)
    }
  }

  /**
   * 1. Current instance overview (used by both Overview tab and built-in `/xstatus`).
   */
  async getOverview(request) {
    return this._safe(async () => {
      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)

      const commands = this.commandsService.listCommands()
      const commandStats = {
        total: commands.length,
        active: commands.filter(c => c.registrationState === 'active' || c.registrationState === 'partially_active').length,
        disabled: commands.filter(c => c.registrationState === 'disabled').length,
        conflicts: commands.filter(c => c.conflicts.length > 0).length,
        shadows: commands.filter(c => c.agentShadows.length > 0).length,
      }

      const suite = await this.pluginCoordinator.listSuitePlugins()
      const suiteSummary = {
        available: suite.available,
        total: suite.plugins.length,
        active: suite.plugins.filter(p => p.effectiveState === 'running').length,
        failed: suite.plugins.filter(p => p.effectiveState === 'failed').length,
        incompatible: suite.plugins.filter(p => !p.compatibility.compatible).length,
      }

      let status
      let autostart = null
      let recentEvents = []
      let recentTasks = []
      let stalledTasks = []

      if (inspected.standaloneManagerAvailable && inspected.currentInstance) {
        const live = await this.bridge.manager.getStatus(inspected.currentInstance.id, { inCurrentHostProcess: true })
        status = live.status
        autostart = live.autostart
        stalledTasks = Array.isArray(live.stalledTasks) ? live.stalledTasks : []
        recentEvents = (await this.bridge.manager.readLogs({ limit: 12, instanceId: inspected.currentInstance.id })).events
        recentTasks = (await this.bridge.manager.listTasks(8)).tasks.filter(t => t.instanceId === inspected.currentInstance.id)
      } else {
        const hasDegraded = commandStats.conflicts > 0 || suiteSummary.failed > 0 || suiteSummary.incompatible > 0 || Boolean(this.commandsService.store.loadError)
        status = evaluateInstanceStatus({
          instance: { desiredState: 'running', mode: inspected.runtimeFacts.mode },
          inCurrentHostProcess: true,
          hasDegradedDiagnostics: hasDegraded,
        })
      }

      const capabilities = this.bridge.platform.getCapabilities()
      return {
        ok: true,
        instance: inspected.currentInstance
          ? {
            id: inspected.currentInstance.id,
            displayName: inspected.currentInstance.displayName,
            mode: inspected.currentInstance.mode,
            profile: inspected.profile?.name ?? inspected.runtimeFacts.profileName,
            managementScope: inspected.currentInstance.managementScope,
          }
          : {
            id: null,
            displayName: inspected.runtimeFacts.mode === 'desktop' ? 'Current DSH Desktop' : 'Current DSH Web',
            mode: inspected.runtimeFacts.mode,
            profile: inspected.runtimeFacts.profileName,
            managementScope: 'unregistered',
          },
        dshVersion: inspected.runtimeFacts.dshVersion,
        dshVersionReadOnly: true,
        dshVersionGuidance: 'DSH host installation, upgrade, rollback, and uninstall are available only in the standalone deploy script (xiaoxing.ps1 / xiaoxing.sh).',
        platform: {
          os: capabilities.platform,
          arch: capabilities.arch,
          isElevated: capabilities.isElevated,
        },
        standaloneManagerAvailable: inspected.standaloneManagerAvailable,
        unavailableReasonCode: inspected.unavailableReasonCode ?? null,
        unavailableReason: inspected.unavailableReason,
        status,
        autostart,
        commands: commandStats,
        suitePlugins: suiteSummary,
        recentEvents,
        recentTasks,
        stalledTasks,
      }
    })
  }

  /**
   * 2. Preview disruption for restarting or stopping the current instance.
   */
  async previewInstanceAction(request) {
    return this._safe(async () => {
      const action = request?.action
      if (FORBIDDEN_FRONTEND_ACTIONS.has(action)) {
        throw new GatewayError(
          ERROR_CODES.HOST_MUTATION_FORBIDDEN,
          'DSH host version installation, upgrade, rollback, and uninstall are forbidden in the Frontend; use the standalone script.',
        )
      }
      if (action !== 'restart' && action !== 'stop') {
        throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, `Unsupported instance action "${String(action)}". Allowed: restart, stop`)
      }
      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)
      if (!inspected.standaloneManagerAvailable || !inspected.currentInstance) {
        throw new GatewayError(
          ERROR_CODES.MANAGER_UNAVAILABLE,
          inspected.unavailableReason ?? 'Standalone manager is unavailable.',
        )
      }
      const mode = inspected.currentInstance.mode
      const caps = this.bridge.platform?.getCapabilities?.() ?? { platform: process.platform, arch: process.arch }
      const activity = this._safeInspectActiveWork()
      const waitForIdleSupported = Boolean(action === 'restart' && activity.canDetect && typeof this.subscribeAgentActivity === 'function')
      let activityNote = ''
      if (!activity.canDetect) {
        activityNote = activity.reason ?? 'Unable to reliably detect active agent turns; proceeding may interrupt in-flight work.'
      } else if (activity.busyCount > 0) {
        activityNote = `${activity.busyCount} active session(s) are currently running. Choose "Wait until idle" to restart once they finish, or restart immediately.`
      } else {
        activityNote = 'No active agent turns detected right now.'
      }
      return {
        ok: true,
        action,
        instanceId: inspected.currentInstance.id,
        disruptionPreview: {
          willDisconnectSessions: true,
          willDropWebPage: mode === 'web',
          instanceId: inspected.currentInstance.id,
          platform: { os: caps.platform, arch: caps.arch },
          restartCommandHint: `xiaoxing start --instance ${inspected.currentInstance.id}`,
          activity: {
            ...activity,
            waitForIdleSupported,
            note: activityNote,
          },
          reconnectNote: action === 'stop'
            ? (mode === 'web'
              ? 'Stopping the current Web instance disconnects this browser page immediately. Start it again with xiaoxing.ps1 / xiaoxing.sh start.'
              : 'Stopping the current Desktop instance will close the Desktop host.')
            : 'Restarting hands off to the OS service manager or one-shot external runner. This page will briefly disconnect and can query the task result after reconnecting.',
          reconnectNoteKey: action === 'stop'
            ? (mode === 'web' ? 'stop_web' : 'stop_desktop')
            : 'restart',
        },
      }
    })
  }

  /**
   * 3. Execute confirmed restart or stop on the current instance via one-shot external task.
   * Supports `waitForIdle: true` for safe Hermes-aligned restarts when DSH `agents` service
   * can reliably detect active turns (uses Host events + one-shot runner, zero resident daemon).
   */
  async executeInstanceAction(request) {
    return this._safe(async () => {
      const action = request?.action
      if (FORBIDDEN_FRONTEND_ACTIONS.has(action)) {
        throw new GatewayError(
          ERROR_CODES.HOST_MUTATION_FORBIDDEN,
          'DSH host version mutations are forbidden in the Frontend; use the standalone script.',
        )
      }
      if (action !== 'restart' && action !== 'stop') {
        throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, `Unsupported instance action "${String(action)}". Allowed: restart, stop`)
      }
      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)
      if (!inspected.standaloneManagerAvailable || !inspected.currentInstance) {
        throw new GatewayError(
          ERROR_CODES.MANAGER_UNAVAILABLE,
          inspected.unavailableReason ?? 'Standalone manager is unavailable.',
        )
      }
      if (request?.confirmed !== true) {
        throw new GatewayError(
          ERROR_CODES.INVALID_ARGUMENT,
          `Explicit confirmation (confirmed: true) is required before executing "${action}".`,
        )
      }

      const preview = await this.previewInstanceAction({ action, instanceId: inspected.currentInstance.id })
      const taskKind = action === 'restart' ? 'restart_instance' : 'stop_instance'
      const waitForIdle = Boolean(request?.waitForIdle === true && action === 'restart')
      const activity = preview.disruptionPreview?.activity ?? this._safeInspectActiveWork()

      if (waitForIdle) {
        if (!activity.canDetect || !this.subscribeAgentActivity) {
          throw new GatewayError(
            ERROR_CODES.UNSUPPORTED_PLATFORM,
            'Cannot wait for idle because DSH active-turn detection is unavailable in this environment. Confirm immediate restart instead.',
          )
        }
        if (activity.busyCount > 0) {
          const idleTimeoutMs = Number.isInteger(request?.idleTimeoutMs) && request.idleTimeoutMs >= 100
            ? Math.min(request.idleTimeoutMs, 300_000)
            : 60_000
          const handoff = await this.bridge.manager.queueAndDispatchExternalTask({
            kind: taskKind,
            instanceId: inspected.currentInstance.id,
            payload: { waitForIdle: true, busyCountAtQueue: activity.busyCount },
            disruptionPreview: preview.disruptionPreview,
            spawnNow: false,
          })
          let settled = false
          let unsub = null
          let timer = null
          const cleanup = () => {
            if (timer) { clearTimeout(timer); timer = null }
            if (unsub) { try { unsub() } catch {} unsub = null }
            this._pendingIdleWaiters.delete(cleanup)
          }
          const tryDispatch = async () => {
            if (settled) return
            const nowAct = this._safeInspectActiveWork()
            if (nowAct.canDetect && nowAct.busyCount === 0) {
              settled = true
              cleanup()
              if (request?.spawnNow !== false) {
                await this.bridge.manager.store.updateTask(handoff.taskId, t => {
                  t.logs.push(`[${new Date().toISOString()}] All active agent turns settled idle; dispatching one-shot restart runner.`)
                  return t
                }).catch(() => {})
                this.bridge.manager.dispatchQueuedTask(handoff.taskId, { delayMs: 300 })
              }
            }
          }
          unsub = this.subscribeAgentActivity(() => { void tryDispatch() })
          timer = setTimeout(async () => {
            if (settled) return
            settled = true
            cleanup()
            await this.bridge.manager.store.updateTask(handoff.taskId, t => {
              t.status = 'failed'
              t.finishedAt = new Date().toISOString()
              t.error = `Timed out waiting ${idleTimeoutMs}ms for active agent turns to become idle; restart cancelled safely.`
              t.verificationState = 'failed'
              t.result = {
                ok: false,
                outcome: 'idle_wait_timeout',
                verificationState: 'failed',
                error: t.error,
              }
              t.logs.push(`[${t.finishedAt}] Idle wait timed out after ${idleTimeoutMs}ms.`)
              return t
            }).catch(() => {})
          }, idleTimeoutMs)
          timer.unref?.()
          this._pendingIdleWaiters.add(cleanup)
          // Re-check once immediately in case turns went idle between preview and subscribe.
          void tryDispatch()
          return {
            ok: true,
            action,
            waitingForIdle: true,
            busyCount: activity.busyCount,
            taskId: handoff.taskId,
            task: handoff.task,
            dispatched: false,
            disruptionPreview: preview.disruptionPreview,
          }
        }
      }

      const handoff = await this.bridge.manager.queueAndDispatchExternalTask({
        kind: taskKind,
        instanceId: inspected.currentInstance.id,
        disruptionPreview: preview.disruptionPreview,
        spawnNow: request?.spawnNow !== false,
      })
      return {
        ok: true,
        action,
        taskId: handoff.taskId,
        task: handoff.task,
        dispatched: handoff.dispatched,
        disruptionPreview: preview.disruptionPreview,
      }
    })
  }

  /**
   * 4. Query persisted one-shot task status (after reconnect or manual refresh).
   */
  async getTaskStatus(request) {
    return this._safe(async () => {
      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)
      if (!inspected.standaloneManagerAvailable || !inspected.currentInstance) {
        return { ok: true, standaloneManagerAvailable: false, tasks: [], task: null }
      }
      if (typeof request?.taskId === 'string' && request.taskId.trim()) {
        const res = await this.bridge.manager.getTask(request.taskId.trim())
        if (res.task.instanceId && res.task.instanceId !== inspected.currentInstance.id) {
          throw new GatewayError(ERROR_CODES.MULTI_INSTANCE_FORBIDDEN, 'Task belongs to another instance.')
        }
        return { ok: true, standaloneManagerAvailable: true, task: res.task }
      }
      const all = await this.bridge.manager.listTasks(20)
      const scoped = all.tasks.filter(t => !t.instanceId || t.instanceId === inspected.currentInstance.id)
      return { ok: true, standaloneManagerAvailable: true, tasks: scoped }
    })
  }

  /**
   * 5. List Xiaoxing suite plugins (`@xiaoxing/*`).
   */
  async listSuitePlugins(request) {
    return this._safe(async () => {
      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)
      const list = await this.pluginCoordinator.listSuitePlugins()
      let gatewayActiveTasks = []
      let gatewayRecoveryPoint = null
      if (inspected.standaloneManagerAvailable && inspected.currentInstance) {
        try {
          const all = await this.bridge.manager.listTasks(15)
          gatewayActiveTasks = (all.tasks ?? []).filter(t =>
            t.instanceId === inspected.currentInstance.id
            && t.kind === 'gateway_self_update'
            && (t.status === 'running' || t.status === 'queued'),
          )
        } catch {}
        try {
          if (typeof this.bridge.manager.getVerifiedPluginRecoveryPoint === 'function') {
            const rp = await this.bridge.manager.getVerifiedPluginRecoveryPoint(inspected.currentInstance.id, '@xiaoxing/gateway')
            if (rp?.spec) gatewayRecoveryPoint = rp
          }
        } catch {}
      }
      return { ok: true, ...list, gatewayActiveTasks, gatewayRecoveryPoint }
    })
  }

  /**
   * 6. Manage one `@xiaoxing/*` plugin (gateway self-update hands off to one-shot runner).
   */
  async manageSuitePlugin(request) {
    return this._safe(async () => {
      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)

      const affectedCommandCount = this.commandsService.listCommands().filter(c => c.effectiveEnabled).length
      let gatewayRecoveryPoint = null
      let currentGatewayVersion = null
      if (request?.packageName === '@xiaoxing/gateway' && (request?.action === 'update' || request?.action === 'rollback')) {
        try {
          const listed = await this.pluginCoordinator.listSuitePlugins()
          currentGatewayVersion = listed.plugins?.find(p => p.name === '@xiaoxing/gateway')?.version ?? null
        } catch {}
        if (inspected.standaloneManagerAvailable && inspected.currentInstance && typeof this.bridge.manager.getVerifiedPluginRecoveryPoint === 'function') {
          try {
            const rp = await this.bridge.manager.getVerifiedPluginRecoveryPoint(inspected.currentInstance.id, '@xiaoxing/gateway')
            if (rp?.spec) gatewayRecoveryPoint = rp
          } catch {}
        }
      }

      return this.pluginCoordinator.managePlugin(request, {
        affectedCommandCount,
        gatewayRecoveryPoint,
        currentGatewayVersion,
        instanceId: inspected.currentInstance?.id ?? null,
        onGatewaySelfUpdate: async ({ action, spec, version, targetSha, disruptionPreview }) => {
          if (!inspected.standaloneManagerAvailable || !inspected.currentInstance) {
            throw new GatewayError(
              ERROR_CODES.MANAGER_UNAVAILABLE,
              'Gateway self-update requires the standalone manager and one-shot runner. Update @xiaoxing/gateway using deploy/xiaoxing.ps1 or deploy/xiaoxing.sh.',
            )
          }
          const handoff = await this.bridge.manager.queueAndDispatchExternalTask({
            kind: 'gateway_self_update',
            instanceId: inspected.currentInstance.id,
            payload: {
              action: action === 'rollback' ? 'rollback' : 'update',
              spec,
              ...(version ? { version } : {}),
              ...(targetSha ? { targetSha } : {}),
              restartAfter: request?.restartAfter !== false,
            },
            disruptionPreview,
            spawnNow: request?.spawnNow !== false,
          })
          return {
            ok: true,
            handedOff: true,
            action: action === 'rollback' ? 'rollback' : 'update',
            taskId: handoff.taskId,
            task: handoff.task,
            disruptionPreview,
          }
        },
      })
    })
  }

  /**
   * 7. List gateway-managed commands + IM disclaimer.
   */
  async listCommands(request) {
    return this._safe(async () => {
      const commands = this.commandsService.listCommands({
        pluginId: request?.pluginId,
        status: request?.status,
        search: request?.search,
      })
      const plugins = [...new Set(commands.map(c => c.pluginId))].sort()
      const conflicts = this.commandsService.inspectConflicts()
      return {
        ok: true,
        profile: this.commandsService.profile,
        nativeCommandsAvailable: conflicts.nativeCommandsAvailable,
        imChannelOpacity: conflicts.imChannelOpacity,
        preferences: this.commandsService.store.getPreferences(),
        plugins,
        commands,
      }
    })
  }

  /**
   * 8. Configure user overrides for a command (pure data only; handler code forbidden).
   */
  async configureCommand(request) {
    return this._safe(async () => {
      if (request && ('handler' in request || typeof request.code === 'string')) {
        throw new GatewayError(
          ERROR_CODES.FRONTEND_FORBIDDEN,
          'Frontend cannot submit executable command handlers or scripts; commands must be contributed by Host plugins via xiaoxingCommands.',
        )
      }
      if (Array.isArray(request?.batch)) {
        return this.commandsService.configureCommandsBatch(request.batch)
      }
      return this.commandsService.configureCommand(request?.commandKey, {
        enabled: request?.enabled,
        name: request?.name,
        aliases: request?.aliases,
        allowPartialAliases: request?.allowPartialAliases,
      })
    })
  }

  /**
   * 9. Reset one command back to its plugin declaration defaults.
   */
  async resetCommand(request) {
    return this._safe(async () => this.commandsService.resetCommandConfig(request?.commandKey))
  }

  /**
   * 10. Prune one preserved orphan override of an unloaded plugin.
   */
  async pruneOrphanCommand(request) {
    return this._safe(async () => this.commandsService.pruneOrphanOverride(request?.commandKey))
  }

  /**
   * 11. Inspect command conflicts & live agent-scoped shadows.
   */
  async inspectCommandConflicts(request) {
    return this._safe(async () => {
      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)
      return { ok: true, ...this.commandsService.inspectConflicts() }
    })
  }

  /**
   * 12. Run on-demand diagnostics (`quick` or `full`) as `caller: 'frontend'`.
   */
  async runDiagnostics(request) {
    return this._safe(async () => {
      const mode = request?.mode === 'full' ? 'full' : 'quick'
      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)

      const suite = await this.pluginCoordinator.listSuitePlugins()
      const livePlugins = suite.plugins.map(p => ({
        name: p.name,
        version: p.version,
        enabled: p.enabled,
        error: p.error,
        enginesDsh: p.enginesDsh ?? undefined,
      }))
      const commandState = this._buildCommandStateForDiagnostics()

      if (inspected.standaloneManagerAvailable && inspected.currentInstance) {
        return this.bridge.manager.runDiagnosticsForInstance(inspected.currentInstance.id, {
          mode,
          caller: 'frontend',
          liveContext: { livePlugins, commandState },
        })
      }

      // Degraded read-only diagnostics even when standalone manager is absent!
      const { runDiagnostics } = await import('../../deploy/core/diagnostics.mjs')
      const diag = await runDiagnostics({
        store: this.bridge.manager.store,
        platform: this.bridge.platform,
        instance: null,
        installation: { id: 'current', version: inspected.runtimeFacts.dshVersion, kind: inspected.runtimeFacts.mode === 'desktop' ? 'desktop' : 'web-cli' },
        profile: { id: 'current', name: inspected.runtimeFacts.profileName, profileDir: inspected.runtimeFacts.profileDir, writable: true, isDesktopProfile: inspected.runtimeFacts.mode === 'desktop' },
        livePlugins,
        commandState,
        mode,
        caller: 'frontend',
      })
      return {
        ok: true,
        standaloneManagerAvailable: false,
        ...diag,
      }
    })
  }

  /**
   * 13. Preview a matched repair action (strictly blocks CLI-only host repairs!).
   */
  async previewRepair(request) {
    return this._safe(async () => {
      const repairActionId = request?.repairActionId
      if (typeof repairActionId !== 'string' || !repairActionId.trim()) {
        throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, 'repairActionId is required')
      }
      if (repairActionId === 'repair_host_reinstall_same_version' || repairActionId.startsWith('dsh_')) {
        throw new GatewayError(
          ERROR_CODES.HOST_MUTATION_FORBIDDEN,
          'Host DSH version repair/reinstall is CLI-only and cannot be invoked from the Frontend.',
        )
      }
      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)

      const suite = await this.pluginCoordinator.listSuitePlugins()
      const commandState = this._buildCommandStateForDiagnostics()
      if (!inspected.standaloneManagerAvailable || !inspected.currentInstance) {
        if (repairActionId === 'rebuild_managed_commands') {
          return {
            ok: true,
            dryRun: true,
            preview: {
              repairActionId,
              requiresPrivilege: false,
              requiresRestart: false,
              recoveryConditions: 'Rebuilds only gateway-owned native command registrations.',
            },
          }
        }
        throw new GatewayError(ERROR_CODES.MANAGER_UNAVAILABLE, inspected.unavailableReason ?? 'Standalone manager unavailable.')
      }

      return this.bridge.manager.applyDiagnosticRepair(inspected.currentInstance.id, repairActionId, {
        caller: 'frontend',
        dryRun: true,
        callbacks: {
          liveContext: {
            livePlugins: suite.plugins.map(p => ({ name: p.name, version: p.version, enabled: p.enabled, error: p.error, enginesDsh: p.enginesDsh ?? undefined })),
            commandState,
          },
        },
      })
    })
  }

  /**
   * 14. Execute an allowed, confirmed repair action (strictly blocks CLI-only host repairs!).
   */
  async applyRepair(request) {
    return this._safe(async () => {
      const repairActionId = request?.repairActionId
      if (typeof repairActionId !== 'string' || !repairActionId.trim()) {
        throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, 'repairActionId is required')
      }
      if (repairActionId === 'repair_host_reinstall_same_version' || repairActionId.startsWith('dsh_')) {
        throw new GatewayError(
          ERROR_CODES.HOST_MUTATION_FORBIDDEN,
          'Host DSH version repair/reinstall is CLI-only and cannot be invoked from the Frontend.',
        )
      }
      if (request?.confirmed !== true) {
        throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, 'Explicit confirmation (confirmed: true) is required.')
      }

      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)

      if (repairActionId === 'rebuild_managed_commands') {
        const res = this.commandsService.rebuildManagedRegistrations()
        return { ok: true, repairActionId, result: res }
      }

      if (!inspected.standaloneManagerAvailable || !inspected.currentInstance) {
        throw new GatewayError(ERROR_CODES.MANAGER_UNAVAILABLE, inspected.unavailableReason ?? 'Standalone manager unavailable.')
      }

      const suite = await this.pluginCoordinator.listSuitePlugins()
      const commandState = this._buildCommandStateForDiagnostics()
      return this.bridge.manager.applyDiagnosticRepair(inspected.currentInstance.id, repairActionId, {
        caller: 'frontend',
        dryRun: false,
        confirmed: true,
        callbacks: {
          liveContext: {
            livePlugins: suite.plugins.map(p => ({ name: p.name, version: p.version, enabled: p.enabled, error: p.error, enginesDsh: p.enginesDsh ?? undefined })),
            commandState,
          },
          rebuildCommands: () => this.commandsService.rebuildManagedRegistrations(),
          disablePlugin: pkg => this.pluginCoordinator.managePlugin({ action: 'disable', packageName: pkg, confirmed: true }),
        },
      })
    })
  }

  /**
   * 15. Export redacted diagnostic report + recent transactions & backups.
   */
  async exportDiagnosticReport(request) {
    return this._safe(async () => {
      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)

      const suite = await this.pluginCoordinator.listSuitePlugins()
      const commandState = this._buildCommandStateForDiagnostics()

      if (inspected.standaloneManagerAvailable && inspected.currentInstance) {
        const report = await this.bridge.manager.exportRedactedReport(inspected.currentInstance.id, {
          caller: 'frontend',
          ...(typeof request?.redactPaths === 'boolean' ? { redactPaths: request.redactPaths } : {}),
          liveContext: {
            livePlugins: suite.plugins.map(p => ({ name: p.name, version: p.version, enabled: p.enabled, error: p.error, enginesDsh: p.enginesDsh ?? undefined })),
            commandState,
          },
        })
        return { ok: true, report }
      }

      const diag = await this.runDiagnostics({ mode: 'full' })
      const { buildRedactedDiagnosticReport } = await import('../../deploy/core/diagnostics.mjs')
      const shouldRedactFallback = typeof request?.redactPaths === 'boolean' ? request.redactPaths : true
      const fallbackRedactPaths = [
        inspected.runtimeFacts.profileDir,
        homedir(),
        tmpdir(),
        process.env.USERPROFILE,
        process.env.HOME,
      ].filter(p => typeof p === 'string' && p.trim().length > 0)
      return {
        ok: true,
        report: buildRedactedDiagnosticReport({
          diagnostics: diag,
          standaloneManagerAvailable: false,
          recentTransactions: [],
          recentTasks: [],
          recentEvents: [],
        }, {
          redactPaths: shouldRedactFallback ? fallbackRedactPaths : [],
          redactUserPaths: shouldRedactFallback,
        }),
      }
    })
  }

  /**
   * 16. Read platform-supported settings ONLY (no daemon, no periodic probe, no DSH version controls).
   */
  async getSettings(request) {
    return this._safe(async () => {
      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)
      const caps = this.bridge.platform.getCapabilities()
      const mode = inspected.currentInstance?.mode ?? inspected.runtimeFacts.mode
      const autostartCapabilities = caps.autostart[mode] ?? caps.autostart.web
      const managerSettings = inspected.standaloneManagerAvailable
        ? await this.bridge.manager.store.readSettings()
        : null
      const autostartPolicy = inspected.currentInstance?.autostartPolicy ?? null

      return {
        ok: true,
        standaloneManagerAvailable: inspected.standaloneManagerAvailable,
        unavailableReasonCode: inspected.unavailableReasonCode ?? null,
        unavailableReason: inspected.unavailableReason,
        platform: { os: caps.platform, arch: caps.arch, isElevated: caps.isElevated, mode },
        autostartCapabilities,
        autostartPolicy,
        managerSettings: managerSettings
          ? {
            autoUpgradePlugins: managerSettings.autoUpgradePlugins,
            backupRetentionCount: managerSettings.backupRetentionCount,
            logRetentionLines: managerSettings.logRetentionLines,
            redactPathsInReports: managerSettings.redactPathsInReports,
          }
          : null,
        commandPreferences: this.commandsService.store.getPreferences(),
      }
    })
  }

  /**
   * 17. Save allowed preferences & platform-supported autostart policy.
   */
  async saveSettings(request) {
    return this._safe(async () => {
      if (request && ('autoUpgradeHost' in request || 'dshVersion' in request || 'daemonEnabled' in request || 'healthPollIntervalMs' in request)) {
        throw new GatewayError(
          ERROR_CODES.FRONTEND_FORBIDDEN,
          'Host DSH version management, background daemons, and periodic health polling are not permitted in Gateway V1 settings.',
        )
      }

      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)

      const updated = {}
      const results = {}
      const succeededGroups = []
      const failedGroups = []
      if (request?.commandPreferences && typeof request.commandPreferences === 'object') {
        try {
          updated.commandPreferences = await this.commandsService.store.savePreferences(request.commandPreferences)
          results.commandPreferences = { ok: true }
          succeededGroups.push('commandPreferences')
        } catch (err) {
          const env = toFailureEnvelope(err)
          results.commandPreferences = env
          failedGroups.push({ group: 'commandPreferences', code: env.code, message: env.message })
        }
      }
      if (request?.managerSettings && typeof request.managerSettings === 'object') {
        if (!inspected.standaloneManagerAvailable) {
          throw new GatewayError(ERROR_CODES.MANAGER_UNAVAILABLE, inspected.unavailableReason ?? 'Standalone manager unavailable.')
        }
        try {
          updated.managerSettings = await this.bridge.manager.store.saveSettings({
            autoUpgradePlugins: request.managerSettings.autoUpgradePlugins,
            backupRetentionCount: request.managerSettings.backupRetentionCount,
            logRetentionLines: request.managerSettings.logRetentionLines,
            redactPathsInReports: request.managerSettings.redactPathsInReports,
          })
          results.managerSettings = { ok: true }
          succeededGroups.push('managerSettings')
        } catch (err) {
          const env = toFailureEnvelope(err)
          results.managerSettings = env
          failedGroups.push({ group: 'managerSettings', code: env.code, message: env.message })
        }
      }
      if (request?.autostartPolicy && typeof request.autostartPolicy === 'object') {
        if (!inspected.standaloneManagerAvailable || !inspected.currentInstance) {
          throw new GatewayError(ERROR_CODES.MANAGER_UNAVAILABLE, inspected.unavailableReason ?? 'Standalone manager unavailable.')
        }
        try {
          const autoRes = await this.bridge.manager.configureAutostart(
            inspected.currentInstance.id,
            request.autostartPolicy,
            { dryRun: request.dryRun === true },
          )
          updated.autostart = autoRes
          if (autoRes?.ok === false) {
            results.autostart = autoRes
            failedGroups.push({
              group: 'autostart',
              code: autoRes.code || 'AUTOSTART_FAILED',
              message: autoRes.message || 'OS autostart configuration did not apply.',
            })
          } else {
            results.autostart = { ok: true, policy: autoRes?.policy ?? null }
            succeededGroups.push('autostart')
          }
        } catch (err) {
          const env = toFailureEnvelope(err)
          updated.autostart = env
          results.autostart = env
          failedGroups.push({ group: 'autostart', code: env.code, message: env.message })
        }
      }
      if (failedGroups.length > 0) {
        return {
          ok: false,
          partialSuccess: succeededGroups.length > 0,
          code: failedGroups[0].code,
          message: failedGroups[0].message,
          succeededGroups,
          failedGroups,
          results,
          updated,
        }
      }
      return { ok: true, partialSuccess: false, succeededGroups, failedGroups: [], results, updated }
    })
  }

  /**
   * 18-20. Scoped config backups for the current instance (never overwrites user data).
   */
  async createBackup(request) {
    return this._safe(async () => {
      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)
      if (!inspected.standaloneManagerAvailable || !inspected.currentInstance) {
        throw new GatewayError(ERROR_CODES.MANAGER_UNAVAILABLE, inspected.unavailableReason ?? 'Standalone manager unavailable.')
      }
      return this.bridge.manager.createBackup(inspected.currentInstance.id, {
        reason: typeof request?.reason === 'string' && request.reason.trim() ? request.reason.trim() : 'ui manual backup',
      })
    })
  }

  async listBackups(request) {
    return this._safe(async () => {
      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)
      if (!inspected.standaloneManagerAvailable || !inspected.currentInstance) {
        return { ok: true, standaloneManagerAvailable: false, snapshots: [] }
      }
      const res = await this.bridge.manager.listBackups({ instanceId: inspected.currentInstance.id })
      const scoped = res.snapshots.filter(s => !s.instanceId || s.instanceId === inspected.currentInstance.id)
      return { ok: true, standaloneManagerAvailable: true, snapshots: scoped }
    })
  }

  async restoreBackup(request) {
    return this._safe(async () => {
      const inspected = await this.bridge.inspectCurrentInstance()
      this._guardCurrentInstance(request, inspected)
      if (!inspected.standaloneManagerAvailable || !inspected.currentInstance) {
        throw new GatewayError(ERROR_CODES.MANAGER_UNAVAILABLE, inspected.unavailableReason ?? 'Standalone manager unavailable.')
      }
      const snapshotId = request?.snapshotId
      if (typeof snapshotId !== 'string' || !snapshotId.trim()) {
        throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, 'snapshotId is required')
      }
      const meta = await this.bridge.manager.store.readSnapshotMetadata(snapshotId)
      if (meta?.instanceId && meta.instanceId !== inspected.currentInstance.id) {
        throw new GatewayError(ERROR_CODES.MULTI_INSTANCE_FORBIDDEN, 'Snapshot belongs to another instance.')
      }
      if (request?.dryRun !== true && request?.confirmed !== true) {
        throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, 'Explicit confirmation (confirmed: true) is required to restore a backup.')
      }
      return this.bridge.manager.restoreBackup(snapshotId, { dryRun: request?.dryRun === true })
    })
  }
}

Object.defineProperty(XiaoxingGatewayService.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: Object.freeze({
    version: 1,
    methods: Object.freeze(REMOTE_METHODS.map(method => Object.freeze({
      method,
      invocation: Object.freeze({ kind: 'direct' }),
    }))),
  }),
})
