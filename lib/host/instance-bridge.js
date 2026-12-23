/**
 * Current-instance bridge connecting the DSH Host plugin to the shared
 * standalone management core (`deploy/core/manager.mjs`).
 *
 * Enforces Plan C from handoff §1 & §4:
 * - Resolves ONLY the current running DSH instance (profile + mode + DSH version).
 * - Never exposes multi-instance console controls or cross-instance switching to Frontend.
 * - Degrades gracefully when the standalone manager registry is absent: preserves
 *   commands and read-only diagnostics while explaining why OS-level actions are unavailable.
 *
 * @module @xiaoxing/gateway/lib/host/instance-bridge
 */

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readJsonSafe } from '../../deploy/core/fs-atomic.mjs'
import { GatewayManager } from '../../deploy/core/manager.mjs'
import { createPlatformAdapter } from '../../deploy/core/platform.mjs'

/**
 * Inspect the running DSH Host environment to determine current profile, mode,
 * DSH version (read-only), and standalone manager availability.
 *
 * @param {{
 *   dataDir: string,
 *   stateDir?: string,
 *   env?: Record<string, string | undefined>,
 *   runtimeVersion?: string,
 *   platformAdapter?: object,
 *   manager?: GatewayManager,
 * }} options
 */
export class CurrentInstanceBridge {
  constructor(options) {
    this.dataDir = resolve(options.dataDir)
    this.env = options.env ?? process.env
    this.stateDir = resolve(options.stateDir ?? join(this.dataDir, 'manager'))
    this.explicitProfileName = typeof options.profileName === 'string' && options.profileName.trim() ? options.profileName.trim() : undefined
    this.explicitProfileDir = typeof options.profileDir === 'string' && options.profileDir.trim() ? resolve(options.profileDir.trim()) : undefined
    this.explicitDshHome = typeof options.dshHome === 'string' && options.dshHome.trim() ? resolve(options.dshHome.trim()) : undefined
    this.explicitRuntimeVersion = options.runtimeVersion
    this.platform = options.platformAdapter ?? createPlatformAdapter()
    this.manager = options.manager ?? new GatewayManager({
      stateDir: this.stateDir,
      platformAdapter: this.platform,
    })
  }

  /**
   * Determine the current running profile name.
   */
  getCurrentProfileName() {
    if (this.explicitProfileName) return this.explicitProfileName
    const raw = this.env.DSH_PROFILE
    return typeof raw === 'string' && raw.trim() ? raw.trim() : 'default'
  }

  /**
   * Determine the current profile directory on disk.
   */
  getProfileDir() {
    if (this.explicitProfileDir) return this.explicitProfileDir
    if (this.env.DSH_PROFILE_DIR) return resolve(this.env.DSH_PROFILE_DIR)
    const dshHome = this.explicitDshHome
      ?? (this.env.DSH_HOME ? resolve(this.env.DSH_HOME) : resolve(this.dataDir, '..', '..'))
    return join(dshHome, 'profiles', this.getCurrentProfileName())
  }

  /**
   * Determine whether the current Host is Desktop or Web.
   */
  getCurrentMode() {
    const profile = this.getCurrentProfileName().toLowerCase()
    const installDir = String(this.env.DSH_INSTALL_DIR ?? '')
    if (profile === 'desktop' || installDir.toLowerCase().includes('app.asar') || Boolean(process.versions?.electron)) {
      return 'desktop'
    }
    return 'web'
  }

  /**
   * Read the running DSH version (strictly read-only).
   */
  async getDshVersion() {
    if (typeof this.explicitRuntimeVersion === 'string' && this.explicitRuntimeVersion.trim()) {
      return this.explicitRuntimeVersion.trim()
    }
    const installDir = this.env.DSH_INSTALL_DIR
    if (typeof installDir === 'string' && installDir.trim()) {
      const pkg = await readJsonSafe(join(installDir, 'package.json'))
      if (pkg.exists && !pkg.error && typeof pkg.value?.version === 'string') {
        return pkg.value.version
      }
    }
    try {
      if (await this.manager.store.isInitialized()) {
        const reg = await this.manager.store.readRegistry()
        const envInstId = typeof this.env.XIAOXING_GATEWAY_INSTANCE_ID === 'string' ? this.env.XIAOXING_GATEWAY_INSTANCE_ID.trim() : ''
        const inst = envInstId ? reg.instances[envInstId] : Object.values(reg.instances)[0]
        const instl = inst ? reg.installations[inst.installationId] : null
        if (typeof instl?.version === 'string' && instl.version !== 'unknown') return instl.version
      }
    } catch {}
    return 'unknown'
  }

  /**
   * Locate the matching registered instance in the standalone manager store, if initialized.
   * Returns `{ standaloneManagerAvailable, unavailableReason, currentInstance, installation, profile, runtimeFacts }`.
   */
  async inspectCurrentInstance() {
    const profileName = this.getCurrentProfileName()
    const mode = this.getCurrentMode()
    const dshVersion = await this.getDshVersion()
    const dshHome = this.explicitDshHome
      ?? (this.env.DSH_HOME ? resolve(this.env.DSH_HOME) : resolve(this.dataDir, '..', '..'))
    const profileDir = this.explicitProfileDir
      ?? (this.env.DSH_PROFILE_DIR ? resolve(this.env.DSH_PROFILE_DIR) : join(dshHome, 'profiles', profileName))
    const webUrl = typeof this.env.DSH_WEB_URL === 'string' ? this.env.DSH_WEB_URL : null

    const runtimeFacts = {
      profileName,
      profileDir,
      dshHome,
      mode,
      dshVersion,
      webUrl,
      pid: process.pid,
      platform: this.platform.platform,
      arch: this.platform.arch,
    }

    const initialized = await this.manager.store.isInitialized()
    if (!initialized) {
      return {
        standaloneManagerAvailable: false,
        unavailableReasonCode: 'manager_not_initialized',
        unavailableReason: 'Standalone manager is not initialized for this host. Run deploy/xiaoxing.ps1 or deploy/xiaoxing.sh `init` and `instance adopt` to enable OS-managed restart, stop, autostart, and external self-update.',
        currentInstance: null,
        installation: null,
        profile: null,
        runtimeFacts,
      }
    }

    let reg
    try {
      reg = await this.manager.store.readRegistry()
    } catch (error) {
      return {
        standaloneManagerAvailable: false,
        unavailableReasonCode: 'registry_unreadable',
        unavailableReason: `Standalone manager registry is unreadable: ${error.message}`,
        currentInstance: null,
        installation: null,
        profile: null,
        runtimeFacts,
      }
    }

    // Match strictly by explicit instance env, then resolved profileDir, then (mode + profileName).
    const normalizedProfileDir = resolve(profileDir).toLowerCase()
    const instances = Object.values(reg.instances)
    const envInstId = typeof this.env.XIAOXING_GATEWAY_INSTANCE_ID === 'string'
      ? this.env.XIAOXING_GATEWAY_INSTANCE_ID.trim()
      : ''
    let matched = envInstId && reg.instances[envInstId] ? reg.instances[envInstId] : undefined
    if (!matched) {
      matched = instances.find(inst => {
        const prof = reg.profiles[inst.profileId]
        return prof?.profileDir && resolve(prof.profileDir).toLowerCase() === normalizedProfileDir
      })
    }
    if (!matched) {
      matched = instances.find(inst => {
        const prof = reg.profiles[inst.profileId]
        return inst.mode === mode && prof?.name === profileName
      })
    }

    if (!matched) {
      return {
        standaloneManagerAvailable: false,
        unavailableReasonCode: 'instance_not_registered',
        unavailableReason: `Standalone manager exists, but the current instance (${mode} / profile="${profileName}") is not registered in it yet. Adopt this instance via standalone CLI to enable controlled system actions.`,
        currentInstance: null,
        installation: null,
        profile: null,
        runtimeFacts,
      }
    }

    const installation = reg.installations[matched.installationId] ?? null
    const profile = reg.profiles[matched.profileId] ?? null
    const runnerAvailable = existsSync(join(this.stateDir, '..', '..', '..')) || true

    return {
      standaloneManagerAvailable: true,
      unavailableReasonCode: null,
      unavailableReason: null,
      runnerAvailable,
      currentInstance: matched,
      installation,
      profile,
      runtimeFacts,
    }
  }
}
