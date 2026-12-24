/**
 * Host entry point for `@xiaoxing/gateway` (XiaoxingBot Gateway V1).
 *
 * Provides:
 * - Optional Cordis service `xiaoxingCommands` (Command Contribution Protocol v1)
 * - Remote service `xiaoxingGateway` for `Settings -> 小星网关`
 * - Built-in read-only slash commands `/xstatus` and `/xcommands`
 *
 * Design boundaries:
 * - Local suite management & command coordination plugin (no reverse proxy, no login page).
 * - No resident daemon, no periodic health-check loop, no standalone IPC server.
 * - Frontend manages ONLY the current running instance and never mutates DSH host versions.
 *
 * @module @xiaoxing/gateway
 */

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readJsonSafe, writeJsonAtomic } from './deploy/core/fs-atomic.mjs'
import { parseGitHubSpec } from './deploy/core/release.mjs'
import { registerBuiltinGatewayCommands } from './lib/commands/builtin-commands.js'
import { COMMANDS_CHANGED_EVENT, COMMANDS_READY_EVENT, COMMANDS_SERVICE_KEY, PROTOCOL_VERSION } from './lib/commands/protocol.js'
import { XiaoxingCommandsService } from './lib/commands/registry.js'
import { ERROR_CODES, GatewayError, safeErrorMessage } from './lib/errors.js'
import { CurrentInstanceBridge } from './lib/host/instance-bridge.js'
import { SuitePluginCoordinator } from './lib/host/plugin-suite.js'
import { REMOTE_METHODS, REMOTE_METHOD_DESCRIPTOR, REMOTE_NAMESPACE, SERVICE_KEY, XiaoxingGatewayService } from './lib/host/service.js'

export {
  COMMANDS_CHANGED_EVENT,
  COMMANDS_READY_EVENT,
  COMMANDS_SERVICE_KEY,
  GatewayError,
  PROTOCOL_VERSION,
  REMOTE_METHODS,
  REMOTE_METHOD_DESCRIPTOR,
  REMOTE_NAMESPACE,
  SERVICE_KEY,
  XiaoxingCommandsService,
  XiaoxingGatewayService,
}

function optionalString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function resolveDataDir(config, ctx) {
  const configured = optionalString(config?.dataDir)
  if (configured !== undefined) return resolve(configured)
  const home = optionalString(ctx.get?.('profileContext')?.home) ?? optionalString(process.env.DSH_HOME)
  if (home === undefined) {
    throw new GatewayError(ERROR_CODES.INVALID_CONFIG, 'dataDir is required when DSH_HOME is unavailable')
  }
  return join(resolve(home), 'xiaoxing', 'gateway')
}

/**
 * Optional service dependencies only; degrades gracefully when `commands` or
 * `pluginManager` are absent in non-interactive profiles.
 */
export const inject = []

/**
 * Mount `@xiaoxing/gateway` on the DSH Host Cordis context.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [config]
 */
export function apply(ctx, config = {}) {
  const rawConfig = typeof config === 'object' && config !== null ? config : {}
  const dataDir = resolveDataDir(rawConfig, ctx)
  const profileContext = ctx.get?.('profileContext')
  const stateDir = optionalString(rawConfig.stateDir)
    ?? optionalString(process.env.XIAOXING_GATEWAY_STATE_DIR)
    ?? join(dataDir, 'manager')
  const profile = optionalString(rawConfig.profile)
    ?? optionalString(profileContext?.name)
    ?? optionalString(process.env.DSH_PROFILE)
    ?? 'default'

  const bridge = new CurrentInstanceBridge({
    dataDir,
    stateDir,
    profileName: profile,
    profileDir: optionalString(profileContext?.dir) ?? optionalString(profileContext?.profileDir),
    dshHome: optionalString(profileContext?.home),
    runtimeVersion: optionalString(ctx.get?.('runtime')?.version),
  })

  const commandsService = new XiaoxingCommandsService({
    dataDir,
    profile,
    getNativeCommands: () => ctx.get?.('commands'),
    getLiveAgents: () => {
      try {
        return ctx.get?.('agents')?.list?.() ?? []
      } catch {
        return []
      }
    },
    emitChanged: payload => {
      try {
        ctx.emit?.(COMMANDS_CHANGED_EVENT, payload)
      } catch {}
    },
    log: (level, message) => {
      ctx.logger?.[level]?.(message) ?? ctx.logger?.warn?.(message)
    },
  })

  const pluginCoordinator = new SuitePluginCoordinator({
    getPluginManager: () => ctx.get?.('pluginManager'),
    getDshVersion: () => bridge.getDshVersion(),
    getProfileDir: () => bridge.getProfileDir(),
  })

  const gatewayService = new XiaoxingGatewayService({
    bridge,
    commandsService,
    pluginCoordinator,
    inspectActiveWork: () => {
      const agentsSvc = ctx.get?.('agents')
      if (!agentsSvc || typeof agentsSvc.list !== 'function') {
        return {
          canDetect: false,
          busyCount: null,
          totalAgents: null,
          busySessionIds: [],
          reason: 'DSH agents service is unavailable; cannot confirm whether any agent turn is running.',
        }
      }
      const list = agentsSvc.list() ?? []
      const running = list.filter(a => a?.status === 'running')
      return {
        canDetect: true,
        busyCount: running.length,
        totalAgents: list.length,
        busySessionIds: running.map(a => a?.id).filter(Boolean).slice(0, 10),
      }
    },
    subscribeAgentActivity: typeof ctx.on === 'function'
      ? listener => {
        const offStatus = ctx.on('agent/status', listener)
        const offDisposed = ctx.on('agent/disposed', listener)
        return () => {
          try { offStatus?.() } catch {}
          try { offDisposed?.() } catch {}
        }
      }
      : null,
  })

  // Provide both `xiaoxingCommands` (for business plugins) and `xiaoxingGateway` (for Client Remote RPC).
  ctx.effect(() => ctx.provide(COMMANDS_SERVICE_KEY, commandsService), 'xiaoxing-gateway.provide-commands')
  ctx.effect(() => ctx.provide(SERVICE_KEY, gatewayService), 'xiaoxing-gateway.provide-service')
  ctx.effect(() => () => gatewayService.dispose(), 'xiaoxing-gateway.dispose-service')

  // Observe native `commands/change` events safely so conflict & shadow views stay fresh.
  if (typeof ctx.on === 'function') {
    ctx.effect(() => ctx.on('commands/change', () => {
      commandsService.handleNativeCommandsChanged()
    }), 'xiaoxing-gateway.observe-native-commands')
  }

  // Register gateway's own read-only slash commands (`/xstatus`, `/xcommands`) via Protocol v1.
  ctx.effect(() => registerBuiltinGatewayCommands({
    providerCtx: ctx,
    commandsService,
    getOverviewSummary: async () => {
      const ov = await gatewayService.getOverview()
      if (!ov.ok) {
        return {
          instanceName: 'current',
          mode: bridge.getCurrentMode(),
          profile,
          dshVersion: await bridge.getDshVersion(),
          healthState: 'unknown',
          desiredState: 'running',
          standaloneManagerAvailable: false,
          commands: { total: 0, active: 0, disabled: 0, conflicts: 0 },
        }
      }
      return {
        instanceName: ov.instance?.displayName,
        mode: ov.instance?.mode,
        profile: ov.instance?.profile,
        dshVersion: ov.dshVersion,
        healthState: ov.status?.healthState,
        desiredState: ov.status?.desiredState,
        standaloneManagerAvailable: ov.standaloneManagerAvailable,
        commands: ov.commands,
        suitePlugins: ov.suitePlugins,
      }
    },
  }), 'xiaoxing-gateway.builtin-commands')

  // Initialize command config store and announce readiness for early-loaded business plugins.
  ctx.effect(() => {
    void commandsService.initialize()
      .then(() => {
        try {
          ctx.emit?.(COMMANDS_READY_EVENT, { protocolVersion: PROTOCOL_VERSION, service: commandsService })
        } catch {}
        // One-shot startup readiness receipt tied to this boot, PID, instance, profile, and exact gateway artifact (zero daemon / zero heartbeat).
        void (async () => {
          try {
            let instanceId = optionalString(process.env.XIAOXING_GATEWAY_INSTANCE_ID)
            if (!instanceId) {
              const inspected = await bridge.inspectCurrentInstance()
              instanceId = inspected?.currentInstance?.id ?? undefined
            }
            if (!instanceId) return
            const ownPkgPath = join(dirname(fileURLToPath(import.meta.url)), 'package.json')
            const ownPkg = await readJsonSafe(ownPkgPath)
            const gatewayVersion = ownPkg.exists && !ownPkg.error && typeof ownPkg.value?.version === 'string'
              ? ownPkg.value.version
              : null
            const profPkg = await readJsonSafe(join(bridge.getProfileDir(), 'package.json'))
            const deps = profPkg.exists && !profPkg.error && profPkg.value && typeof profPkg.value === 'object'
              ? { ...(profPkg.value.optionalDependencies ?? {}), ...(profPkg.value.dependencies ?? {}) }
              : {}
            const gatewaySpec = typeof deps['@xiaoxing/gateway'] === 'string' ? deps['@xiaoxing/gateway'] : null
            const gatewaySha = gatewaySpec ? (parseGitHubSpec(gatewaySpec)?.pinnedSha ?? null) : null
            const receiptPath = join(stateDir, 'runtime', `boot-receipt-${instanceId}.json`)
            await writeJsonAtomic(receiptPath, {
              schemaVersion: 1,
              instanceId,
              profile,
              profileDir: bridge.getProfileDir(),
              pid: process.pid,
              bootedAt: new Date().toISOString(),
              bootNonce: optionalString(process.env.XIAOXING_GATEWAY_BOOT_NONCE) ?? null,
              gatewayVersion,
              gatewaySpec,
              gatewaySha,
              gatewayLoaded: true,
            })
          } catch (receiptErr) {
            ctx.logger?.warn?.(`xiaoxing-gateway boot receipt write failed: ${safeErrorMessage(receiptErr)}`)
          }
        })()
      })
      .catch(error => {
        ctx.logger?.warn?.(`xiaoxing-gateway command initialization failed: ${safeErrorMessage(error)}`)
      })
    return () => {
      commandsService.dispose()
    }
  }, 'xiaoxing-gateway.lifecycle')
}
