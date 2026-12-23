/**
 * Shared Cross-Platform Management Core (`GatewayManager`).
 *
 * Used directly by:
 * - Standalone CLI & interactive menu (`deploy/core/cli.mjs` via `xiaoxing.ps1` / `xiaoxing.sh`)
 * - One-shot external task runner (`deploy/core/runner.mjs`)
 * - DSH Host plugin bridge (`lib/host/instance-bridge.js`) with strict current-instance
 *   and no-host-version-mutation boundaries enforced by the Host service layer.
 *
 * Zero external dependencies; no background daemon, no periodic health-check loop,
 * no standalone IPC server.
 *
 * @module deploy/core/manager
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRedactedDiagnosticReport, isXiaoxingPackage, runDiagnostics } from './diagnostics.mjs'
import { pathExists, readJsonSafe, writeJsonAtomic } from './fs-atomic.mjs'
import { createPlatformAdapter, renderAutostartDefinition } from './platform.mjs'
import { checkPidAlive, evaluateInstanceStatus, probeHttpEndpoint, verifyProcessOwnership } from './process-probe.mjs'
import { safeErrorMessage } from './redact.mjs'
import { checkDshCompatibility, loadReleaseManifest, resolveOfflineArtifact } from './release.mjs'
import { StateStore } from './state-store.mjs'
import { createScopedSnapshot, detectInterruptedTransactions, recoverInterruptedTransaction, restoreScopedSnapshot, runTransaction } from './transactions.mjs'

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url))
const RUNNER_SCRIPT = join(CURRENT_DIR, 'runner.mjs')

function makeError(code, message, details) {
  const err = new Error(message)
  err.code = code
  if (details !== undefined) err.details = details
  return err
}

function slugId(prefix, raw) {
  const clean = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 36)
  return `${prefix}-${clean || Date.now().toString(36)}`
}

/**
 * High-level local suite manager orchestrating Installations, Profiles, Instances,
 * Autostart, Transactions, Diagnostics, Xiaoxing plugins, and Offline Commands.
 */
export class GatewayManager {
  /**
   * @param {{
   *   stateDir?: string,
   *   platformAdapter?: object,
   *   httpProbe?: (url: string, timeoutMs?: number) => Promise<object>,
   *   spawnRunner?: (runnerPath: string, args: string[], opts: object) => { pid: number | null },
   * }} [options]
   */
  constructor(options = {}) {
    this.store = new StateStore(options.stateDir)
    this.platform = options.platformAdapter ?? createPlatformAdapter()
    this.httpProbe = options.httpProbe ?? probeHttpEndpoint
    this.spawnRunner = options.spawnRunner ?? defaultSpawnDetachedRunner
  }

  async init() {
    await this.store.ensureLayout()
    const reg = await this.store.mutateRegistry(r => r)
    await this.store.appendEvent({
      level: 'info',
      category: 'manager',
      action: 'init',
      message: `Initialized gateway state store at ${this.store.stateDir}`,
    })
    return {
      ok: true,
      stateDir: this.store.stateDir,
      capabilities: this.platform.getCapabilities(),
      instanceCount: Object.keys(reg.instances).length,
    }
  }

  async discoverExisting() {
    const discovered = await this.platform.detectExistingInstallations()
    return {
      ok: true,
      capabilities: this.platform.getCapabilities(),
      discovered,
    }
  }

  /**
   * Register (adopt or create) an Installation, Profile, and Instance record cleanly.
   * By default, adopting an existing DSH preserves its existing run mode (`managementScope: 'adopted-preserve'`)
   * and does NOT hijack autostart or replace Desktop's built-in runtime.
   */
  async registerInstance(spec) {
    if (!spec || typeof spec !== 'object') {
      throw makeError('INVALID_ARGUMENT', 'Instance registration spec must be an object')
    }
    const mode = spec.mode === 'desktop' ? 'desktop' : 'web'
    const profileName = String(spec.profileName || (mode === 'desktop' ? 'desktop' : 'web')).trim()
    const dshHome = resolve(spec.dshHome || process.env.DSH_HOME || join(this.store.stateDir, '..', '..', '..'))
    const profileDir = resolve(spec.profileDir || join(dshHome, 'profiles', profileName))
    const installDir = resolve(spec.installDir || join(this.store.stateDir, 'installations', mode))
    const now = new Date().toISOString()

    return this.store.mutateRegistry(reg => {
      const installationId = spec.installationId || slugId('instl', `${mode}-${spec.version || 'local'}`)
      const existingInstl = reg.installations[installationId]
      reg.installations[installationId] = {
        id: installationId,
        kind: mode === 'desktop' ? 'desktop' : 'web-cli',
        source: spec.source === 'managed' ? 'managed' : 'adopted',
        version: String(spec.version || existingInstl?.version || 'unknown'),
        installDir,
        executablePath: spec.executablePath ? resolve(spec.executablePath) : (existingInstl?.executablePath ?? null),
        cliPath: spec.cliPath ? resolve(spec.cliPath) : (existingInstl?.cliPath ?? null),
        runtimeDir: spec.runtimeDir ? resolve(spec.runtimeDir) : (existingInstl?.runtimeDir ?? null),
        platform: this.platform.platform,
        arch: this.platform.arch,
        healthyVersions: Array.isArray(existingInstl?.healthyVersions)
          ? existingInstl.healthyVersions
          : (spec.version && spec.version !== 'unknown' ? [String(spec.version)] : []),
        createdAt: existingInstl?.createdAt ?? now,
        updatedAt: now,
      }

      const profileId = spec.profileId || slugId('prof', `${profileName}-${Buffer.from(profileDir).toString('hex').slice(0, 6)}`)
      const existingProf = reg.profiles[profileId]
      const writable = spec.writable !== false

      // Enforce handoff §4: concurrent instances must NOT share a writable Profile by default!
      if (writable && !spec.allowSharedWritableProfile) {
        const conflict = Object.values(reg.instances).find(inst =>
          inst.id !== spec.id && inst.profileId === profileId && reg.profiles[inst.profileId]?.writable !== false,
        )
        if (conflict) {
          throw makeError(
            'PROFILE_IN_USE',
            `Profile "${profileName}" (${profileDir}) is already bound as writable by instance "${conflict.id}". Use a separate profile or mark one read-only.`,
            { profileId, existingInstanceId: conflict.id },
          )
        }
      }

      reg.profiles[profileId] = {
        id: profileId,
        name: profileName,
        dshHome,
        profileDir,
        writable,
        isDesktopProfile: profileName.toLowerCase() === 'desktop',
        createdAt: existingProf?.createdAt ?? now,
        updatedAt: now,
      }

      const instanceId = spec.id || slugId('inst', `${mode}-${profileName}`)
      const existingInst = reg.instances[instanceId]
      reg.instances[instanceId] = {
        id: instanceId,
        displayName: String(spec.displayName || existingInst?.displayName || `${mode === 'desktop' ? 'DSH Desktop' : 'DSH Web'} (${profileName})`),
        mode,
        installationId,
        profileId,
        launchConfig: {
          host: mode === 'web' ? String(spec.host || existingInst?.launchConfig?.host || '127.0.0.1') : null,
          port: mode === 'web' ? (spec.port ?? existingInst?.launchConfig?.port ?? 3080) : null,
          openBrowser: mode === 'web' ? (spec.openBrowser ?? existingInst?.launchConfig?.openBrowser ?? false) : false,
          extraArgs: Array.isArray(spec.extraArgs) ? spec.extraArgs : (existingInst?.launchConfig?.extraArgs ?? []),
        },
        managementScope: spec.managementScope || (spec.source === 'managed' ? 'full' : 'adopted-preserve'),
        desiredState: spec.desiredState === 'running' ? 'running' : (existingInst?.desiredState ?? 'stopped'),
        lastUserStopAt: existingInst?.lastUserStopAt ?? null,
        autostartPolicy: {
          enabled: Boolean(spec.autostartEnabled ?? existingInst?.autostartPolicy?.enabled ?? false),
          scope: spec.autostartScope || existingInst?.autostartPolicy?.scope || 'login',
          crashRecovery: spec.crashRecovery || existingInst?.autostartPolicy?.crashRecovery || 'none',
          unitName: spec.unitName || existingInst?.autostartPolicy?.unitName || `xiaoxing-dsh-${instanceId}`,
        },
        runtimeMeta: {
          lastPid: existingInst?.runtimeMeta?.lastPid ?? null,
          lastCommandHint: existingInst?.runtimeMeta?.lastCommandHint ?? null,
          lastStartedAt: existingInst?.runtimeMeta?.lastStartedAt ?? null,
          lastHealthyAt: existingInst?.runtimeMeta?.lastHealthyAt ?? null,
          lastKnownVersion: spec.version || existingInst?.runtimeMeta?.lastKnownVersion || 'unknown',
        },
        createdAt: existingInst?.createdAt ?? now,
        updatedAt: now,
      }

      if (!reg.defaultInstanceId || Object.keys(reg.instances).length === 1) {
        reg.defaultInstanceId = instanceId
      }
      return reg
    }).then(reg => {
      const id = spec.id || Object.keys(reg.instances).find(k => reg.instances[k].profileId && reg.profiles[reg.instances[k].profileId]?.profileDir === profileDir)
      return {
        ok: true,
        instance: reg.instances[id],
        installation: reg.installations[reg.instances[id].installationId],
        profile: reg.profiles[reg.instances[id].profileId],
      }
    })
  }

  async listInstances() {
    const reg = await this.store.readRegistry()
    return {
      ok: true,
      defaultInstanceId: reg.defaultInstanceId,
      instances: Object.values(reg.instances).map(inst => ({
        ...inst,
        installation: reg.installations[inst.installationId] ?? null,
        profile: reg.profiles[inst.profileId] ?? null,
      })),
    }
  }

  async selectDefaultInstance(instanceId) {
    return this.store.mutateRegistry(reg => {
      if (!reg.instances[instanceId]) {
        throw makeError('INSTANCE_NOT_FOUND', `Instance "${instanceId}" does not exist`)
      }
      reg.defaultInstanceId = instanceId
      return reg
    }).then(reg => ({ ok: true, defaultInstanceId: reg.defaultInstanceId }))
  }

  /**
   * Resolve target instance enforcing handoff §4 multi-instance safety guard:
   * - Single instance: auto-selected when `instanceId` is omitted.
   * - Multiple instances: write operations REQUIRE an explicit `instanceId` (never guess silently!).
   */
  async resolveTargetInstance(instanceId, { requireExplicitWhenMultiple = false } = {}) {
    const reg = await this.store.readRegistry()
    const all = Object.values(reg.instances)
    if (all.length === 0) {
      throw makeError('INSTANCE_NOT_FOUND', 'No DSH instances are registered yet. Run `init` or `adopt` first.')
    }
    let selected
    if (instanceId) {
      selected = reg.instances[instanceId]
      if (!selected) {
        throw makeError('INSTANCE_NOT_FOUND', `Unknown instance "${instanceId}". Available: ${all.map(i => i.id).join(', ')}`)
      }
    } else if (all.length === 1) {
      selected = all[0]
    } else if (requireExplicitWhenMultiple) {
      throw makeError(
        'INSTANCE_REQUIRED',
        `Multiple instances exist (${all.map(i => i.id).join(', ')}). Pass --instance <id> explicitly for mutating operations.`,
        { availableInstances: all.map(i => ({ id: i.id, displayName: i.displayName, mode: i.mode })) },
      )
    } else {
      selected = (reg.defaultInstanceId && reg.instances[reg.defaultInstanceId]) || all[0]
    }
    return {
      registry: reg,
      instance: selected,
      installation: reg.installations[selected.installationId] ?? null,
      profile: reg.profiles[selected.profileId] ?? null,
      allInstances: all,
    }
  }

  /**
   * Compute full 3-axis status (desired, process/service, health) with real ownership verification.
   */
  async getStatus(instanceId, { inCurrentHostProcess = false } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: false })
    const { instance, installation, profile } = target

    const interrupted = await detectInterruptedTransactions(this.store)
    const activeTasks = (await this.store.listTasks(20)).filter(t => t.instanceId === instance.id && (t.status === 'running' || t.status === 'queued'))
    const inMaintenance = activeTasks.length > 0

    const serviceStatus = await this.platform.queryServiceStatus(instance)
    let processInfo = null
    const candidatePid = serviceStatus?.pid ?? instance.runtimeMeta?.lastPid ?? null
    if (!inCurrentHostProcess && Number.isInteger(candidatePid) && candidatePid > 0) {
      const inspected = await this.platform.inspectProcess(candidatePid)
      const alive = Boolean(inspected?.alive) || checkPidAlive(candidatePid)
      if (alive) {
        const ownership = verifyProcessOwnership(
          { pid: candidatePid, commandLine: inspected?.commandLine, executablePath: inspected?.executablePath },
          { instance, installation, profile },
        )
        processInfo = { alive: true, owned: ownership.owned, pid: candidatePid, reason: ownership.reason }
      } else {
        processInfo = { alive: false, owned: false, pid: candidatePid, reason: 'Recorded process is no longer running.' }
      }
    } else if (!inCurrentHostProcess && !serviceStatus?.known) {
      processInfo = { alive: false, owned: false, pid: null, reason: 'No active PID recorded.' }
    }

    let httpProbe = { attempted: false, reachable: false, statusCode: null }
    if (!inCurrentHostProcess && instance.mode === 'web' && (processInfo?.owned || serviceStatus?.active)) {
      const host = instance.launchConfig?.host || '127.0.0.1'
      const port = instance.launchConfig?.port || 3080
      const probe = await this.httpProbe(`http://${host}:${port}/`, 2000)
      httpProbe = { attempted: true, ...probe }
    }

    const status = evaluateInstanceStatus({
      instance,
      installation,
      profile,
      serviceStatus,
      processInfo,
      httpProbe,
      inMaintenance,
      hasDegradedDiagnostics: interrupted.length > 0,
      inCurrentHostProcess,
    })

    const autostart = installation && profile
      ? await this.platform.queryAutostart(instance, installation, profile)
      : null

    return {
      ok: true,
      instance,
      installation,
      profile,
      status,
      autostart,
      interruptedTransactions: interrupted.length,
      activeTasks,
      offlineMode: !inCurrentHostProcess,
    }
  }

  /**
   * Start an instance, setting `desiredState: 'running'` and checking concurrent writable profile safety.
   */
  async startInstance(instanceId, { dryRun = false } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    const { instance, installation, profile, allInstances } = target

    // Prevent starting a second instance that shares the same writable profile while another is running.
    if (profile?.writable !== false) {
      for (const other of allInstances) {
        if (other.id === instance.id || other.profileId !== instance.profileId) continue
        if (other.desiredState === 'running' && other.runtimeMeta?.lastPid && checkPidAlive(other.runtimeMeta.lastPid)) {
          throw makeError(
            'PROFILE_IN_USE',
            `Cannot start "${instance.id}": another running instance ("${other.id}") is using the same writable profile "${profile.name}".`,
          )
        }
      }
    }

    const startRes = await this.platform.startInstance(instance, installation, profile, {
      dryRun,
      logDir: this.store.logsDir,
      stateDir: this.store.stateDir,
    })
    if (!dryRun && startRes.ok) {
      await this.store.mutateRegistry(reg => {
        const row = reg.instances[instance.id]
        row.desiredState = 'running'
        row.runtimeMeta.lastStartedAt = new Date().toISOString()
        if (Number.isInteger(startRes.pid)) row.runtimeMeta.lastPid = startRes.pid
        if (typeof startRes.commandHint === 'string') row.runtimeMeta.lastCommandHint = startRes.commandHint
        return reg
      })
      await this.store.appendEvent({
        level: 'info',
        category: 'lifecycle',
        instanceId: instance.id,
        action: 'start',
        message: `Started instance "${instance.id}".`,
      })
    }
    return { ...startRes, instanceId: instance.id }
  }

  /**
   * Stop an instance explicitly on user request.
   * Records `desiredState: 'stopped'` & `lastUserStopAt` so OS/recovery never misclassifies it as a crash.
   * Refuses to kill a PID whose ownership is not verified.
   */
  async stopInstance(instanceId, { dryRun = false } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    const { instance, installation, profile } = target

    const probe = await this.getStatus(instance.id)
    const pid = instance.runtimeMeta?.lastPid
    if (pid && checkPidAlive(pid) && probe.status.verifiedPid !== pid && !dryRun) {
      const inspected = await this.platform.inspectProcess(pid)
      const ownership = verifyProcessOwnership(
        { pid, commandLine: inspected?.commandLine, executablePath: inspected?.executablePath },
        { instance, installation, profile },
      )
      if (!ownership.owned) {
        throw makeError(
          'PROCESS_OWNERSHIP_UNVERIFIED',
          `Refusing to terminate PID ${pid}: ${ownership.reason}`,
        )
      }
    }

    const stopRes = await this.platform.stopInstance(instance, probe, { dryRun })
    if (!dryRun && stopRes.ok) {
      const now = new Date().toISOString()
      await this.store.mutateRegistry(reg => {
        const row = reg.instances[instance.id]
        row.desiredState = 'stopped'
        row.lastUserStopAt = now
        row.runtimeMeta.lastPid = null
        return reg
      })
      await this.store.appendEvent({
        level: 'info',
        category: 'lifecycle',
        instanceId: instance.id,
        action: 'stop',
        message: `User stopped instance "${instance.id}".`,
      })
    }
    return {
      ...stopRes,
      instanceId: instance.id,
      reconnectGuidance: instance.mode === 'web'
        ? 'Stopping the Web instance disconnects the browser page. Start it again with xiaoxing.ps1 / xiaoxing.sh start.'
        : 'Desktop instance stopped.',
    }
  }

  async restartInstance(instanceId, { dryRun = false } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        instanceId: target.instance.id,
        disruptionPreview: {
          willDisconnectSessions: true,
          mode: target.instance.mode,
          message: `Restarting "${target.instance.displayName}" will temporarily disconnect open clients and active turns.`,
        },
      }
    }
    const stopRes = await this.stopInstance(target.instance.id, { dryRun: false })
    if (!stopRes.ok) return stopRes
    return this.startInstance(target.instance.id, { dryRun: false })
  }

  // --- Autostart ---

  async getAutostartStatus(instanceId) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: false })
    const caps = this.platform.getCapabilities()
    const modeCaps = caps.autostart[target.instance.mode] ?? caps.autostart.web
    const live = await this.platform.queryAutostart(target.instance, target.installation, target.profile)
    const preview = renderAutostartDefinition({
      instance: target.instance,
      installation: target.installation,
      profile: target.profile,
      platform: this.platform.platform,
    })
    return {
      ok: true,
      instanceId: target.instance.id,
      policy: target.instance.autostartPolicy,
      capabilities: modeCaps,
      live,
      preview,
    }
  }

  async configureAutostart(instanceId, policyPatch, { dryRun = false } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    const { instance, installation, profile } = target
    const caps = this.platform.getCapabilities()
    const modeCaps = caps.autostart[instance.mode]

    const nextEnabled = policyPatch.enabled !== undefined ? Boolean(policyPatch.enabled) : instance.autostartPolicy.enabled
    const nextScope = policyPatch.scope ?? instance.autostartPolicy.scope ?? 'login'
    const nextRecovery = policyPatch.crashRecovery ?? instance.autostartPolicy.crashRecovery ?? 'none'

    if (nextEnabled && !modeCaps.supportedScopes.includes(nextScope)) {
      throw makeError(
        'UNSUPPORTED_PLATFORM',
        `Autostart scope "${nextScope}" is not supported for ${instance.mode} on ${caps.platform}. Supported: ${modeCaps.supportedScopes.join(', ') || 'none'}`,
      )
    }
    if (nextEnabled && nextRecovery === 'os-managed') {
      const recoveryInfo = modeCaps.crashRecoveryByScope?.[nextScope]
      if (!recoveryInfo?.supported) {
        throw makeError(
          'UNSUPPORTED_PLATFORM',
          `OS crash recovery is not available for ${instance.mode} (${nextScope}) on ${caps.platform}: ${recoveryInfo?.note ?? 'unsupported'}`,
        )
      }
    }

    const previewInstance = {
      ...instance,
      autostartPolicy: {
        ...instance.autostartPolicy,
        enabled: nextEnabled,
        scope: nextScope,
        crashRecovery: nextRecovery,
      },
    }

    const applyRes = await this.platform.applyAutostart(previewInstance, installation, profile, {
      enabled: nextEnabled,
      dryRun,
    })

    if (!dryRun && applyRes.ok) {
      await this.store.mutateRegistry(reg => {
        reg.instances[instance.id].autostartPolicy = previewInstance.autostartPolicy
        return reg
      })
      await this.store.appendEvent({
        level: 'info',
        category: 'autostart',
        instanceId: instance.id,
        action: nextEnabled ? 'enable' : 'disable',
        message: `Autostart ${nextEnabled ? 'enabled' : 'disabled'} (${nextScope}, crashRecovery=${nextRecovery}) for ${instance.id}.`,
      })
    }

    return {
      ...applyRes,
      instanceId: instance.id,
      policy: previewInstance.autostartPolicy,
    }
  }

  // --- Shared Installation Impact & DSH Host Version Operations (CLI-ONLY!) ---

  /**
   * List every instance referencing one Installation before modifying/upgrading/uninstalling it.
   */
  async previewInstallationImpact(installationId) {
    const reg = await this.store.readRegistry()
    const installation = reg.installations[installationId]
    if (!installation) {
      throw makeError('INSTALLATION_NOT_FOUND', `Installation "${installationId}" not found`)
    }
    const affectedInstances = Object.values(reg.instances).filter(i => i.installationId === installationId)
    return {
      ok: true,
      installation,
      affectedInstances: affectedInstances.map(i => ({
        id: i.id,
        displayName: i.displayName,
        mode: i.mode,
        profileId: i.profileId,
        desiredState: i.desiredState,
      })),
      affectedCount: affectedInstances.length,
    }
  }

  /**
   * Transactional DSH host version install / upgrade / set-version / rollback (CLI ONLY).
   * Never replaces Desktop's built-in runtime in place; verifies artifact SHA-256 and records healthy versions.
   */
  async applyDshVersionOperation({
    operation,
    instanceId,
    targetVersion,
    manifestPath,
    offlineDir,
    dryRun = false,
    irreversibleMigration = false,
    applyHook,
    verifyHook,
  }) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    const { instance, installation, profile } = target
    const impact = await this.previewInstallationImpact(installation.id)

    let artifactInfo = null
    if (manifestPath) {
      const loaded = await loadReleaseManifest(manifestPath)
      const artifactKey = installation.kind === 'desktop'
        ? `${this.platform.platform}-${this.platform.arch}-desktop`
        : 'web-cli'
      const entry = loaded.manifest.dsh?.artifacts?.[artifactKey]
      if (!entry) {
        throw makeError(
          'UNSUPPORTED_PLATFORM',
          `Release manifest has no "${artifactKey}" artifact for ${this.platform.platform}-${this.platform.arch}.`,
        )
      }
      if (entry.file || entry.path) {
        const verified = await resolveOfflineArtifact(entry, offlineDir ?? loaded.baseDir)
        if (!verified.ok) {
          throw makeError('ARTIFACT_VERIFICATION_FAILED', verified.message, verified)
        }
        artifactInfo = { ...entry, ...verified }
      } else {
        artifactInfo = entry
      }
      targetVersion = targetVersion ?? loaded.manifest.dsh?.version
    }

    if (operation === 'rollback') {
      const history = installation.healthyVersions ?? []
      const previous = targetVersion ?? history.filter(v => v !== installation.version).at(-1)
      if (!previous) {
        throw makeError('NO_ROLLBACK_VERSION', `No previous healthy DSH version recorded for installation "${installation.id}".`)
      }
      targetVersion = previous
    }

    const txRes = await runTransaction(this.store, {
      kind: `dsh_${operation}`,
      instanceId: instance.id,
      installationId: installation.id,
      lockKey: `installation-${installation.id}`,
      irreversibleMigration,
      dryRun,
      snapshotSpec: {
        scope: 'dsh-installation-metadata',
        targetRoot: profile.profileDir,
        relativePaths: ['package.json', 'cordis.patch.yml'],
        reason: `Pre-${operation} snapshot for DSH ${installation.version} -> ${targetVersion ?? 'reinstall'}`,
        metadata: { previousVersion: installation.version, targetVersion: targetVersion ?? installation.version },
      },
      preCheck: async () => {
        if (installation.kind === 'desktop' && !artifactInfo && operation !== 'rollback' && !applyHook) {
          const feed = target.installation.platform ? createPlatformAdapter({ platform: installation.platform, arch: installation.arch }).getCapabilities().desktopFeed : null
          if (!feed?.verified) {
            return {
              ok: false,
              message: `No verified official Desktop artifact feed for ${installation.platform}-${installation.arch}; provide --manifest / --offline-dir.`,
            }
          }
        }
        return { ok: true, message: `Impact checked (${impact.affectedCount} instance(s))` }
      },
      apply: async tx => {
        if (typeof applyHook === 'function') {
          await applyHook({ installation, profile, targetVersion, artifactInfo, tx })
        }
        if (operation === 'uninstall') {
          await this.store.mutateRegistry(reg => {
            delete reg.instances[instance.id]
            const remaining = Object.values(reg.instances).filter(i => i.installationId === installation.id)
            if (remaining.length === 0) delete reg.installations[installation.id]
            if (reg.defaultInstanceId === instance.id) {
              reg.defaultInstanceId = Object.keys(reg.instances)[0] ?? null
            }
            return reg
          })
          return { uninstalled: true, preservedUserData: true }
        }
        const nextVersion = targetVersion || installation.version
        await this.store.mutateRegistry(reg => {
          const instl = reg.installations[installation.id]
          instl.version = nextVersion
          if (!instl.healthyVersions.includes(nextVersion)) {
            instl.healthyVersions.push(nextVersion)
          }
          for (const aff of Object.values(reg.instances)) {
            if (aff.installationId === installation.id) {
              aff.runtimeMeta.lastKnownVersion = nextVersion
            }
          }
          return reg
        })
        return { previousVersion: installation.version, version: nextVersion, affectedInstances: impact.affectedInstances }
      },
      verify: verifyHook,
      onRollback: async () => {
        await this.store.mutateRegistry(reg => {
          if (reg.installations[installation.id]) {
            reg.installations[installation.id].version = installation.version
          }
          return reg
        })
      },
    })

    return { ...txRes, impact }
  }

  // --- Xiaoxing Suite Plugin Operations (Strictly `@xiaoxing/*` via official DSH CLI) ---

  async manageXiaoxingPlugin({
    action,
    packageName,
    spec,
    instanceId,
    manifestPath,
    offlineDir,
    dryRun = false,
    applyHook,
    verifyHook,
  }) {
    if (!isXiaoxingPackage(packageName)) {
      throw makeError(
        'NON_XIAOXING_PLUGIN_FORBIDDEN',
        `Gateway only manages Xiaoxing suite plugins (@xiaoxing/*); refusing to manage "${packageName}". Use DSH native Plugin Manager instead.`,
      )
    }
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    const { instance, installation, profile } = target

    let resolvedSpec = spec ?? packageName
    let declaredEnginesDsh
    if (manifestPath) {
      const loaded = await loadReleaseManifest(manifestPath)
      const entry = loaded.manifest.plugins?.[packageName]
      if (!entry) {
        throw makeError('PLUGIN_NOT_IN_MANIFEST', `Plugin "${packageName}" not found in manifest ${manifestPath}`)
      }
      declaredEnginesDsh = entry.enginesDsh
      if (entry.file || entry.path) {
        const verified = await resolveOfflineArtifact(entry, offlineDir ?? loaded.baseDir)
        if (!verified.ok) {
          throw makeError('ARTIFACT_VERIFICATION_FAILED', verified.message, verified)
        }
        resolvedSpec = verified.resolvedPath
      } else if (entry.spec) {
        resolvedSpec = entry.spec
      }
    }

    return runTransaction(this.store, {
      kind: `plugin_${action}`,
      instanceId: instance.id,
      installationId: installation.id,
      lockKey: `profile-${profile.id}`,
      dryRun,
      snapshotSpec: {
        scope: 'profile-plugin-manifest',
        targetRoot: profile.profileDir,
        relativePaths: ['package.json', 'cordis.patch.yml'],
        reason: `Pre-${action} snapshot for ${packageName}`,
      },
      preCheck: async () => {
        if (declaredEnginesDsh && installation.version !== 'unknown') {
          const compat = checkDshCompatibility(installation.version, declaredEnginesDsh)
          if (!compat.compatible) {
            return { ok: false, message: compat.reason, details: compat }
          }
        }
        return { ok: true, message: `Compatibility verified for ${packageName}` }
      },
      apply: async tx => {
        if (typeof applyHook === 'function') {
          return applyHook({ action, packageName, resolvedSpec, instance, installation, profile, tx })
        }
        if (action === 'install' || action === 'update' || action === 'rollback') {
          const cliRes = await this.platform.runDshPluginCli(installation, profile, ['add', resolvedSpec], { dryRun })
          if (!cliRes.ok) throw makeError('PLUGIN_CLI_FAILED', cliRes.message ?? `dsh plugin add failed (exit ${cliRes.exitCode})`)
          return { action, packageName, spec: resolvedSpec, cliResult: cliRes }
        }
        if (action === 'uninstall') {
          const cliRes = await this.platform.runDshPluginCli(installation, profile, ['remove', packageName], { dryRun })
          if (!cliRes.ok) throw makeError('PLUGIN_CLI_FAILED', cliRes.message ?? `dsh plugin remove failed (exit ${cliRes.exitCode})`)
          return { action, packageName, cliResult: cliRes }
        }
        throw makeError('INVALID_ARGUMENT', `Unsupported offline plugin action "${action}". Enable/disable uses live DSH Plugin Manager or profile selection.`)
      },
      verify: verifyHook,
    })
  }

  // --- Offline Command Config Inspection & Editing ---

  resolveProfileCommandConfigPath(profile) {
    const clean = String(profile?.name || 'default').replace(/[^A-Za-z0-9._-]/gu, '_')
    return join(profile.dshHome, 'xiaoxing', 'gateway', 'profiles', clean, 'commands.json')
  }

  async inspectOfflineCommands(instanceId) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: false })
    const filePath = this.resolveProfileCommandConfigPath(target.profile)
    const read = await readJsonSafe(filePath)
    if (!read.exists) {
      return {
        ok: true,
        offline: true,
        liveRegistrationStatus: 'unknown',
        note: 'Host is offline; showing persisted command overrides only. Live native DSH command registration and conflicts cannot be verified offline.',
        filePath,
        overrides: {},
      }
    }
    if (read.error) {
      return {
        ok: false,
        code: 'INVALID_CONFIG',
        offline: true,
        filePath,
        message: `Command configuration is corrupted: ${read.error.message}`,
      }
    }
    const overrides = read.value?.overrides ?? {}
    // Check intra-config duplicate primary/alias names statically while offline.
    const used = new Map()
    const staticConflicts = []
    for (const [cmdKey, cfg] of Object.entries(overrides)) {
      if (cfg.enabled === false) continue
      const names = [...(cfg.name ? [cfg.name] : []), ...(Array.isArray(cfg.aliases) ? cfg.aliases : [])]
      for (const name of names) {
        if (used.has(name)) {
          staticConflicts.push({ name, commandKeys: [used.get(name), cmdKey], note: 'Static conflict between saved overrides' })
        } else {
          used.set(name, cmdKey)
        }
      }
    }
    return {
      ok: true,
      offline: true,
      liveRegistrationStatus: 'unknown',
      note: 'Host is offline; showing persisted command overrides only. Live DSH built-in/third-party conflicts are marked unknown until Host is running.',
      filePath,
      overrides,
      staticConflicts,
    }
  }

  // --- Diagnostics & Repair ---

  async runDiagnosticsForInstance(instanceId, { mode = 'quick', caller = 'cli', liveContext = {} } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: false })
    const liveStatus = liveContext.liveStatus ?? (await this.getStatus(target.instance.id, { inCurrentHostProcess: caller === 'frontend' })).status
    const result = await runDiagnostics({
      store: this.store,
      platform: this.platform,
      instance: target.instance,
      installation: target.installation,
      profile: target.profile,
      allInstances: target.allInstances,
      liveStatus,
      livePlugins: liveContext.livePlugins ?? null,
      commandState: liveContext.commandState ?? null,
      mode,
      caller,
    })
    return { ok: true, ...result }
  }

  async applyDiagnosticRepair(instanceId, repairActionId, { caller = 'cli', dryRun = false, confirmed = false, callbacks = {} } = {}) {
    const diag = await this.runDiagnosticsForInstance(instanceId, { mode: 'full', caller, liveContext: callbacks.liveContext ?? {} })
    const finding = diag.findings.find(f => f.repairActionId === repairActionId)
    if (!finding) {
      throw makeError('REPAIR_NOT_FOUND', `No applicable diagnostic finding matches repair action "${repairActionId}".`)
    }
    if (caller === 'frontend' && finding.cliOnly) {
      throw makeError(
        'HOST_MUTATION_FORBIDDEN',
        'Host DSH version installation, repair, or rollback is only available in the standalone CLI script and cannot be executed from the DSH Frontend.',
      )
    }
    if (!finding.autoFixable) {
      throw makeError('REPAIR_NOT_AUTO_FIXABLE', `Finding "${finding.id}" cannot be auto-repaired safely: ${finding.recommendation}`)
    }
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        finding,
        preview: {
          repairActionId,
          requiresPrivilege: finding.requiresPrivilege,
          requiresRestart: finding.requiresRestart,
          recoveryConditions: finding.recoveryConditions,
        },
      }
    }
    if (!confirmed) {
      throw makeError('CONFIRMATION_REQUIRED', `Explicit confirmation is required before applying repair "${repairActionId}".`)
    }

    if (repairActionId === 'repair_autostart') {
      return this.configureAutostart(instanceId, { enabled: true }, { dryRun: false })
    }
    if (repairActionId === 'rebuild_managed_commands') {
      if (typeof callbacks.rebuildCommands === 'function') {
        const res = await callbacks.rebuildCommands()
        return { ok: true, repairActionId, result: res }
      }
      throw makeError('HOST_REQUIRED', 'Rebuilding live native command registrations requires a running Host.')
    }
    if (repairActionId === 'repair_command_config') {
      const snaps = (await this.store.listSnapshots(50)).filter(s => s.scope === 'command-config')
      if (snaps.length > 0) {
        return restoreScopedSnapshot(this.store, snaps[0].snapshotId, { dryRun: false })
      }
      const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: false })
      const cfgPath = this.resolveProfileCommandConfigPath(target.profile)
      await writeJsonAtomic(cfgPath, {
        schemaVersion: 1,
        protocolVersion: 1,
        profile: target.profile.name,
        updatedAt: new Date().toISOString(),
        preferences: { allowPartialAliases: true, showImChannelDisclaimer: true },
        overrides: {},
      })
      return { ok: true, repairActionId, resetToDefaults: true, filePath: cfgPath }
    }
    if (repairActionId.startsWith('recover_tx:')) {
      const txId = repairActionId.slice('recover_tx:'.length)
      return recoverInterruptedTransaction(this.store, txId, { dryRun: false })
    }
    if (repairActionId.startsWith('disable_xiaoxing_plugin:')) {
      const pkg = repairActionId.slice('disable_xiaoxing_plugin:'.length)
      if (!isXiaoxingPackage(pkg)) {
        throw makeError('NON_XIAOXING_PLUGIN_FORBIDDEN', `Cannot disable non-Xiaoxing plugin "${pkg}"`)
      }
      if (typeof callbacks.disablePlugin === 'function') {
        const res = await callbacks.disablePlugin(pkg)
        return { ok: true, repairActionId, packageName: pkg, result: res }
      }
      throw makeError('HOST_REQUIRED', 'Disabling a plugin requires live Plugin Manager or explicit CLI action.')
    }
    if (repairActionId === 'repair_host_reinstall_same_version') {
      return this.applyDshVersionOperation({ operation: 'reinstall', instanceId, dryRun: false })
    }
    throw makeError('UNSUPPORTED_REPAIR', `Unknown repair action "${repairActionId}"`)
  }

  async exportRedactedReport(instanceId, extra = {}) {
    const diag = await this.runDiagnosticsForInstance(instanceId, { mode: 'full', caller: extra.caller ?? 'cli', liveContext: extra.liveContext ?? {} })
    const transactions = await this.store.listTransactions(15)
    const tasks = await this.store.listTasks(15)
    const events = await this.store.readEvents({ limit: 50, instanceId: diag.instanceId })
    const settings = await this.store.readSettings()
    return buildRedactedDiagnosticReport({
      diagnostics: diag,
      recentTransactions: transactions,
      recentTasks: tasks,
      recentEvents: events,
    }, {
      redactPaths: settings.redactPathsInReports ? [this.store.stateDir] : [],
    })
  }

  // --- Backups ---

  async createBackup(instanceId, { reason = 'manual backup' } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    const snap = await createScopedSnapshot(this.store, {
      scope: 'instance-config',
      targetRoot: target.profile.profileDir,
      relativePaths: ['package.json', 'cordis.patch.yml'],
      reason,
      instanceId: target.instance.id,
      installationId: target.installation.id,
    })
    await this.store.appendEvent({
      level: 'info',
      category: 'backup',
      instanceId: target.instance.id,
      action: 'create',
      message: `Created scoped backup ${snap.snapshotId} (${snap.copiedFiles.length} files; user data excluded).`,
    })
    return { ok: true, snapshot: snap }
  }

  async listBackups() {
    const snapshots = await this.store.listSnapshots(50)
    return { ok: true, snapshots }
  }

  async restoreBackup(snapshotId, { dryRun = false } = {}) {
    const res = await restoreScopedSnapshot(this.store, snapshotId, { dryRun })
    if (!dryRun && res.ok) {
      await this.store.appendEvent({
        level: 'warn',
        category: 'backup',
        action: 'restore',
        message: `Restored scoped backup ${snapshotId} (${res.restored.length} files; user data preserved).`,
      })
    }
    return res
  }

  // --- One-Shot External Task Handoff (Zero Resident Daemon!) ---

  /**
   * Persist a host-disrupting task (restart current host, stop current host, gateway self-update)
   * and optionally spawn the one-shot detached `runner.mjs` which executes once and exits immediately.
   */
  async queueAndDispatchExternalTask({ kind, instanceId, payload = {}, disruptionPreview, spawnNow = true }) {
    const allowedKinds = new Set(['restart_instance', 'stop_instance', 'gateway_self_update', 'repair_action'])
    if (!allowedKinds.has(kind)) {
      throw makeError('INVALID_ARGUMENT', `Unsupported external task kind "${kind}"`)
    }
    const task = await this.store.createTask({
      kind,
      instanceId,
      payload,
      disruptionPreview,
    })
    await this.store.appendEvent({
      level: 'info',
      category: 'task',
      instanceId,
      action: `queue:${kind}`,
      message: `Queued one-shot external task ${task.taskId} (${kind}).`,
    })

    let dispatched = false
    let runnerPid = null
    if (spawnNow && existsSync(RUNNER_SCRIPT)) {
      const spawned = this.spawnRunner(
        RUNNER_SCRIPT,
        ['--task', task.taskId, '--state-dir', this.store.stateDir],
        { cwd: this.store.stateDir },
      )
      dispatched = true
      runnerPid = spawned?.pid ?? null
    }
    return {
      ok: true,
      taskId: task.taskId,
      task,
      dispatched,
      runnerPid,
    }
  }

  async getTask(taskId) {
    const task = await this.store.getTask(taskId)
    if (!task) throw makeError('TASK_NOT_FOUND', `Task "${taskId}" not found`)
    return { ok: true, task }
  }

  async listTasks(limit = 20) {
    return { ok: true, tasks: await this.store.listTasks(limit) }
  }

  async readLogs({ limit = 100, instanceId = null, category = null } = {}) {
    return { ok: true, events: await this.store.readEvents({ limit, instanceId, category }) }
  }
}

function defaultSpawnDetachedRunner(runnerPath, args, opts = {}) {
  const child = spawn(process.execPath, [runnerPath, ...args], {
    cwd: opts.cwd,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.unref()
  return { pid: child.pid ?? null }
}
