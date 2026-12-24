/**
 * Xiaoxing suite plugin management facade built atop DSH native `pluginManager`.
 *
 * Boundaries enforced per handoff §4 & §7:
 * - Strictly manages `@xiaoxing/*` packages ONLY. Non-Xiaoxing plugins are never
 *   toggled, installed, updated, or removed here (only counted for context).
 * - Reports installed, enabled, effective runtime status, and `engines.dsh` compatibility.
 * - `@xiaoxing/gateway` self-update/rollback is NEVER mutated silently in-process;
 *   it previews disruption and hands off to a persisted one-shot external task.
 *
 * @module @xiaoxing/gateway/lib/host/plugin-suite
 */

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isXiaoxingPackage } from '../../deploy/core/diagnostics.mjs'
import { readJsonSafe } from '../../deploy/core/fs-atomic.mjs'
import { checkDshCompatibility, findXiaoxingCatalogEntry, resolveGitHubTarballSpec } from '../../deploy/core/release.mjs'
import { ERROR_CODES, GatewayError } from '../errors.js'

export const GATEWAY_PACKAGE_NAME = '@xiaoxing/gateway'
const GATEWAY_OWN_PACKAGE_JSON = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json')

/**
 * Unwrap DSH `LocalizedText` (`string | { en: string, [locale]: string }`) into a safe string.
 */
function flattenLocalizedText(value, fallback = '') {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    if (typeof value.zh === 'string' && value.zh.trim()) return value.zh
    if (typeof value.en === 'string' && value.en.trim()) return value.en
    const first = Object.values(value).find(v => typeof v === 'string' && v.trim())
    if (first) return first
  }
  return fallback
}

/**
 * Extract a plain localized dictionary when `LocalizedText` carries translations.
 */
function extractLocalizedMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v
  }
  return Object.keys(out).length > 0 ? out : null
}

/**
 * Format a DSH `ManagementError` (`{ code, diagnostic?, incompatible?, platforms? }`) or string safely.
 */
function formatManagementError(error) {
  if (!error) return null
  if (typeof error === 'string') return error
  if (typeof error === 'object') {
    if (typeof error.diagnostic === 'string' && error.diagnostic.trim()) {
      return error.code ? `${error.code}: ${error.diagnostic}` : error.diagnostic
    }
    if (Array.isArray(error.incompatible) && error.incompatible.length > 0) {
      const summary = error.incompatible
        .map(item => `${item.name}@${item.version} requires ${JSON.stringify(item.requirements)} (runtime ${item.runtimeVersion})`)
        .join('; ')
      return `${error.code || 'incompatible-version'}: ${summary}`
    }
    if (typeof error.message === 'string' && error.message.trim()) return error.message
    if (typeof error.code === 'string') return error.code
  }
  return String(error)
}

/**
 * Determine whether a DSH `ChangeResult` or `PluginUpdateResult` succeeded.
 */
function isChangeResultOk(res) {
  if (!res || typeof res !== 'object') return true
  const change = res.result && typeof res.result === 'object' && 'application' in res.result ? res.result : res
  if (typeof change.ok === 'boolean') return change.ok
  if (change.error) return false
  if (change.application === 'failed' || change.application === 'cancelled') return false
  return true
}

function isRowActive(row) {
  return row.fiberPhase === 'active' || row.active === true || row.status === 'active'
}

function isRowFailed(row) {
  return row.fiberPhase === 'failed' || row.status === 'failed' || Boolean(row.diagnostic || row.error)
}

function isLocalOrTarballSpec(spec) {
  if (typeof spec !== 'string') return false
  const s = spec.trim()
  return s.startsWith('file:') || s.startsWith('/') || s.startsWith('./') || s.startsWith('../')
    || /^[A-Za-z]:[\\/]/u.test(s) || s.endsWith('.tgz') || s.endsWith('.tar.gz')
}

/**
 * Derive effective state of one bundle from `BundleInfo` + `PluginInfo[]`.
 */
function deriveEffectiveState(bundle, matchingRows) {
  if (!bundle.installed && bundle.availability === 'missing') return 'not-installed'
  if (bundle.error) return 'failed'
  if (!bundle.enabled) return 'disabled'
  if (matchingRows.some(isRowFailed)) return 'failed'
  if (matchingRows.some(r => r.restartRequired)) return 'restart-required'
  if (matchingRows.length === 0 || matchingRows.some(r => isRowActive(r) || (r.fiberPhase === undefined && r.enabled !== false))) return 'running'
  return 'disabled'
}

/**
 * Manage `@xiaoxing/*` plugins inside the current running DSH instance.
 */
export class SuitePluginCoordinator {
  /**
   * @param {{
   *   getPluginManager: () => object | undefined,
   *   getDshVersion: () => Promise<string>,
   *   getProfileDir?: () => string | undefined,
   * }} options
   */
  constructor({ getPluginManager, getDshVersion, getProfileDir }) {
    this.getPluginManager = getPluginManager
    this.getDshVersion = getDshVersion
    this.getProfileDir = typeof getProfileDir === 'function' ? getProfileDir : () => undefined
  }

  async _resolveBundleEnginesDsh(bundle) {
    const declared = bundle?.engines?.dsh ?? bundle?.enginesDsh
    if (typeof declared === 'string' && declared.trim()) return declared.trim()
    const profileDir = this.getProfileDir()
    if (profileDir && typeof bundle?.name === 'string' && bundle.name) {
      const pkgPath = join(profileDir, 'node_modules', ...bundle.name.split('/'), 'package.json')
      const read = await readJsonSafe(pkgPath)
      if (read.exists && !read.error && typeof read.value?.engines?.dsh === 'string' && read.value.engines.dsh.trim()) {
        return read.value.engines.dsh.trim()
      }
    }
    if (bundle?.name === GATEWAY_PACKAGE_NAME) {
      const own = await readJsonSafe(GATEWAY_OWN_PACKAGE_JSON)
      if (own.exists && !own.error && typeof own.value?.engines?.dsh === 'string' && own.value.engines.dsh.trim()) {
        return own.value.engines.dsh.trim()
      }
    }
    return undefined
  }

  _requirePluginManager() {
    const pm = this.getPluginManager()
    if (!pm) {
      throw new GatewayError(
        ERROR_CODES.MANAGER_UNAVAILABLE,
        'DSH native pluginManager service is unavailable in this profile.',
      )
    }
    return pm
  }

  _assertXiaoxingPackage(packageName) {
    if (!isXiaoxingPackage(packageName)) {
      throw new GatewayError(
        ERROR_CODES.NON_XIAOXING_PLUGIN_FORBIDDEN,
        `Xiaoxing gateway manages only @xiaoxing/* suite plugins; "${packageName}" must be managed in DSH native Plugins.`,
        { details: { packageName } },
      )
    }
  }

  /**
   * List all `@xiaoxing/*` suite bundles in the current profile along with a read-only
   * count of non-Xiaoxing bundles (never managed by gateway).
   */
  async listSuitePlugins() {
    const pm = this.getPluginManager()
    const runtimeVersion = await this.getDshVersion()
    if (!pm) {
      return {
        available: false,
        reason: 'DSH native pluginManager service is unavailable in this profile.',
        runtimeVersion,
        plugins: [],
        nonXiaoxingCount: 0,
      }
    }

    const [bundles, rows] = await Promise.all([
      pm.listBundles(),
      typeof pm.listPlugins === 'function' ? pm.listPlugins() : Promise.resolve([]),
    ])

    const suitePlugins = []
    let nonXiaoxingCount = 0

    for (const bundle of bundles ?? []) {
      if (!isXiaoxingPackage(bundle.name)) {
        nonXiaoxingCount += 1
        continue
      }
      const bundleEntryIds = new Set(
        (Array.isArray(bundle.rows) ? bundle.rows : [])
          .map(r => r?.entryId)
          .filter(Boolean),
      )
      const matchingRows = (rows ?? []).filter(r =>
        (r.entryId && bundleEntryIds.has(r.entryId))
        || r.moduleName === bundle.name
        || (typeof r.moduleName === 'string' && r.moduleName.startsWith(`${bundle.name}/`))
        || r.packageName === bundle.name
        || r.bundle === bundle.name
        || r.name === bundle.name,
      )

      const resolvedEnginesDsh = await this._resolveBundleEnginesDsh(bundle)
      let compatibility
      if (bundle.error?.code === 'incompatible-version' && Array.isArray(bundle.error.incompatible) && bundle.error.incompatible.length > 0) {
        compatibility = {
          compatible: false,
          reason: formatManagementError(bundle.error),
          incompatible: bundle.error.incompatible,
          enginesDsh: resolvedEnginesDsh ?? null,
        }
      } else if (bundle.incompatible) {
        compatibility = {
          compatible: false,
          reason: bundle.incompatible.reason ?? `Incompatible with DSH ${runtimeVersion}`,
          enginesDsh: resolvedEnginesDsh ?? null,
        }
      } else {
        compatibility = {
          ...checkDshCompatibility(runtimeVersion, resolvedEnginesDsh),
          enginesDsh: resolvedEnginesDsh ?? null,
        }
      }

      suitePlugins.push({
        name: bundle.name,
        version: bundle.version ?? 'unknown',
        enginesDsh: resolvedEnginesDsh ?? null,
        title: flattenLocalizedText(bundle.meta?.title, bundle.name),
        localizedTitle: extractLocalizedMap(bundle.meta?.title),
        description: flattenLocalizedText(bundle.meta?.description, typeof bundle.description === 'string' ? bundle.description : ''),
        localizedDescription: extractLocalizedMap(bundle.meta?.description),
        installed: Boolean(bundle.installed),
        enabled: Boolean(bundle.enabled),
        effectiveState: deriveEffectiveState(bundle, matchingRows),
        isGatewaySelf: bundle.name === GATEWAY_PACKAGE_NAME,
        source: bundle.source ?? null,
        removable: bundle.removable !== false && bundle.name !== GATEWAY_PACKAGE_NAME,
        compatibility,
        error: formatManagementError(bundle.error),
        rows: matchingRows.map(r => ({
          entryId: r.entryId ?? r.id ?? '',
          moduleName: r.moduleName ?? bundle.name,
          enabled: r.enabled !== false,
          active: isRowActive(r),
          fiberPhase: r.fiberPhase ?? null,
          error: formatManagementError(r.diagnostic ?? r.error),
        })),
      })
    }

    suitePlugins.sort((a, b) => {
      if (a.isGatewaySelf !== b.isGatewaySelf) return a.isGatewaySelf ? -1 : 1
      return a.name.localeCompare(b.name)
    })

    return {
      available: true,
      runtimeVersion,
      plugins: suitePlugins,
      nonXiaoxingCount,
    }
  }

  /**
   * Perform an allowed lifecycle action (`install`, `update`, `enable`, `disable`, `rollback`, `uninstall`)
   * on a `@xiaoxing/*` plugin.
   *
   * For `@xiaoxing/gateway` self-update or rollback, returns a disruption handoff signal
   * (`requiresExternalTask: true`) so the Host service delegates to the one-shot runner!
   */
  async managePlugin(request, { onGatewaySelfUpdate, affectedCommandCount = null, gatewayRecoveryPoint = null, currentGatewayVersion = null, instanceId = null } = {}) {
    const { action, packageName, spec, version, confirmed = false, approvedBuilds, registry } = request ?? {}
    if (typeof action !== 'string') {
      throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, 'Plugin action is required')
    }

    const pm = this._requirePluginManager()

    if (action === 'install') {
      let targetSpec = typeof spec === 'string' && spec.trim() ? spec.trim() : packageName
      if (!targetSpec) {
        throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, 'Install requires a @xiaoxing/* package name or local spec')
      }
      targetSpec = (await resolveGitHubTarballSpec(targetSpec)).spec
      // Verify the package name via pluginManager.inspect() when available before installing.
      if (typeof pm.inspect === 'function') {
        const inspected = await pm.inspect(targetSpec, registry !== undefined ? { registry } : undefined)
        if (inspected?.status === 'refused') {
          return { ok: false, code: 'INSPECT_REFUSED', message: inspected.reason, inspected }
        }
        if (inspected?.name) {
          this._assertXiaoxingPackage(inspected.name)
        } else if (!targetSpec.includes('@xiaoxing/') && !isXiaoxingPackage(packageName)) {
          throw new GatewayError(
            ERROR_CODES.NON_XIAOXING_PLUGIN_FORBIDDEN,
            'Cannot verify that install spec belongs to @xiaoxing/* suite; pass packageName starting with "@xiaoxing/".',
          )
        }
      } else {
        this._assertXiaoxingPackage(packageName || targetSpec)
      }
      const res = await pm.installBundle(targetSpec, {
        ...(registry !== undefined ? { registry } : {}),
        ...(Array.isArray(approvedBuilds) ? { approvedBuilds } : {}),
      })
      return {
        ok: isChangeResultOk(res),
        action,
        targetSpec,
        message: formatManagementError(res?.error) ?? undefined,
        result: res,
      }
    }

    this._assertXiaoxingPackage(packageName)

    if (action === 'enable' || action === 'disable') {
      if (packageName === GATEWAY_PACKAGE_NAME && action === 'disable' && !confirmed) {
        return {
          ok: false,
          code: 'CONFIRMATION_REQUIRED',
          requiresConfirmation: true,
          disruptionPreview: {
            action: 'disable',
            packageName: GATEWAY_PACKAGE_NAME,
            affectedCommandCount: typeof affectedCommandCount === 'number' ? affectedCommandCount : null,
            reenablePath: 'Plugins -> Installed -> @xiaoxing/gateway',
            message: 'Disabling @xiaoxing/gateway will remove this settings panel and unregister all gateway-managed slash commands until re-enabled via DSH native Plugins or CLI.',
          },
          message: 'Confirm disabling @xiaoxing/gateway.',
        }
      }
      const desired = action === 'enable'
      const res = typeof pm.setBundleEnabled === 'function'
        ? await pm.setBundleEnabled(packageName, desired)
        : await pm.setBundle(packageName, desired)
      return {
        ok: isChangeResultOk(res),
        action,
        packageName,
        message: formatManagementError(res?.error) ?? undefined,
        result: res,
      }
    }

    // Gateway self-update / self-rollback MUST hand off to one-shot external task!
    if (packageName === GATEWAY_PACKAGE_NAME && (action === 'update' || action === 'rollback')) {
      const rawSpec = typeof spec === 'string' && spec.trim() ? spec.trim() : undefined
      const rawVersion = typeof version === 'string' && version.trim() ? version.trim() : undefined
      const looksLikeBareVersion = value => Boolean(
        typeof value === 'string'
        && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(value)
        && !value.includes('/')
        && !value.includes('\\')
        && !value.endsWith('.tgz')
        && !value.endsWith('.tar.gz'),
      )

      // 02: Produce one canonical target spec + version reused identically across preview, confirm, queue, and runner.
      let resolvedVersion = rawVersion
      let resolvedTargetSpec = rawSpec
      let targetSha = null
      if (resolvedTargetSpec && looksLikeBareVersion(resolvedTargetSpec)) {
        resolvedVersion = resolvedVersion ?? resolvedTargetSpec
        resolvedTargetSpec = `${packageName}@${resolvedTargetSpec}`
      } else if (!resolvedTargetSpec && resolvedVersion) {
        resolvedTargetSpec = `${packageName}@${resolvedVersion}`
      } else if (!resolvedTargetSpec && !resolvedVersion && action === 'rollback' && gatewayRecoveryPoint?.spec) {
        resolvedTargetSpec = gatewayRecoveryPoint.spec
        resolvedVersion = gatewayRecoveryPoint.version ?? undefined
        targetSha = gatewayRecoveryPoint.sha ?? null
      }
      if (!resolvedVersion && typeof resolvedTargetSpec === 'string' && resolvedTargetSpec.startsWith(`${packageName}@`)) {
        const tail = resolvedTargetSpec.slice(`${packageName}@`.length)
        if (looksLikeBareVersion(tail)) resolvedVersion = tail
      }

      if (action === 'update' && !resolvedTargetSpec && !resolvedVersion) {
        const entry = findXiaoxingCatalogEntry(packageName)
        if (entry?.defaultSpec) {
          resolvedTargetSpec = confirmed
            ? (await resolveGitHubTarballSpec(entry.defaultSpec)).spec
            : entry.defaultSpec
        }
      } else if (resolvedTargetSpec && action === 'update') {
        // Only resolve branch/shorthand -> immutable SHA for updates; never refresh an explicit rollback target!
        resolvedTargetSpec = confirmed ? (await resolveGitHubTarballSpec(resolvedTargetSpec, { refreshPinned: false })).spec : resolvedTargetSpec
      } else if (resolvedTargetSpec && action === 'rollback') {
        // Preserve exact immutable rollback target without refreshing SHA or touching mutable main.
        resolvedTargetSpec = (await resolveGitHubTarballSpec(resolvedTargetSpec, { resolveLatestSha: false, refreshPinned: false })).spec
      }

      const operationPlan = {
        action,
        instanceId: instanceId ?? null,
        packageName,
        currentVersion: currentGatewayVersion ?? null,
        targetSpec: resolvedTargetSpec ?? null,
        targetVersion: resolvedVersion ?? null,
        targetSha,
        recoveryPointAvailable: Boolean(gatewayRecoveryPoint?.spec),
      }
      const disruptionPreview = {
        packageName,
        action,
        targetSpec: resolvedTargetSpec ?? '(previous verified artifact)',
        targetVersion: resolvedVersion ?? null,
        currentVersion: currentGatewayVersion ?? null,
        targetSha,
        instanceId: instanceId ?? null,
        operationPlan,
        willDisconnectSessions: true,
        message: action === 'rollback'
          ? `Rolling back @xiaoxing/gateway to ${resolvedTargetSpec ?? 'the previous verified version'} will hand off to the one-shot external runner and briefly restart this instance.`
          : `Updating @xiaoxing/gateway to ${resolvedTargetSpec ?? 'the latest version'} will hand off to the one-shot external runner and briefly restart this instance.`,
      }
      if (!confirmed) {
        return {
          ok: true,
          previewOnly: true,
          requiresConfirmation: true,
          requiresExternalTask: true,
          disruptionPreview,
        }
      }
      if (typeof onGatewaySelfUpdate !== 'function') {
        throw new GatewayError(
          ERROR_CODES.MANAGER_UNAVAILABLE,
          'Gateway self-update requires the standalone one-shot runner, which is not available in this environment. Use deploy/xiaoxing.ps1 or deploy/xiaoxing.sh instead.',
        )
      }
      return onGatewaySelfUpdate({
        packageName,
        action,
        spec: resolvedTargetSpec,
        version: resolvedVersion,
        targetSha,
        disruptionPreview,
      })
    }

    if (action === 'update') {
      let effectiveSpec = spec
      if (effectiveSpec) {
        effectiveSpec = (await resolveGitHubTarballSpec(effectiveSpec)).spec
      }
      if (effectiveSpec && isLocalOrTarballSpec(effectiveSpec)) {
        const res = await pm.installBundle(effectiveSpec, {
          ...(registry !== undefined ? { registry } : {}),
          ...(Array.isArray(approvedBuilds) ? { approvedBuilds } : {}),
        })
        return { ok: isChangeResultOk(res), action, packageName, message: formatManagementError(res?.error) ?? undefined, result: res }
      }
      let targetVersion = typeof version === 'string' && version.trim() ? version.trim() : undefined
      if (!targetVersion && typeof pm.listVersions === 'function') {
        const listed = await pm.listVersions(packageName, registry !== undefined ? { registry } : undefined)
        if (listed?.status === 'refused') {
          const catalog = findXiaoxingCatalogEntry(packageName)
          if (!catalog?.defaultSpec) {
            return { ok: false, code: 'UPDATE_REFUSED', message: listed.reason, listed }
          }
          const gh = await resolveGitHubTarballSpec(catalog.defaultSpec)
          const res = await pm.installBundle(gh.spec, {
            ...(registry !== undefined ? { registry } : {}),
            ...(Array.isArray(approvedBuilds) ? { approvedBuilds } : {}),
          })
          return { ok: isChangeResultOk(res), action, packageName, targetSpec: gh.spec, message: formatManagementError(res?.error) ?? undefined, result: res }
        }
        const compatible = (listed?.versions ?? []).find(v => v.bundle !== false && !v.incompatible)
        if (!compatible) {
          return { ok: true, action, packageName, upToDate: true, message: `${packageName} is already at the latest compatible version.` }
        }
        targetVersion = compatible.version
      }
      if (!targetVersion && !effectiveSpec) {
        const catalog = findXiaoxingCatalogEntry(packageName)
        if (catalog?.defaultSpec && typeof pm.updateBundle !== 'function') {
          const gh = await resolveGitHubTarballSpec(catalog.defaultSpec)
          const res = await pm.installBundle(gh.spec, {
            ...(registry !== undefined ? { registry } : {}),
            ...(Array.isArray(approvedBuilds) ? { approvedBuilds } : {}),
          })
          return { ok: isChangeResultOk(res), action, packageName, targetSpec: gh.spec, message: formatManagementError(res?.error) ?? undefined, result: res }
        }
      }
      const updateOpts = {
        ...(effectiveSpec ? { spec: effectiveSpec } : {}),
        ...(registry !== undefined ? { registry } : {}),
        ...(Array.isArray(approvedBuilds) ? { approvedBuilds } : {}),
      }
      const res = targetVersion !== undefined
        ? await pm.updateBundle(packageName, targetVersion, updateOpts)
        : await pm.updateBundle(packageName, updateOpts)
      const errMsg = formatManagementError(res?.result?.error ?? res?.error)
      return { ok: isChangeResultOk(res), action, packageName, version: targetVersion, message: errMsg ?? undefined, result: res }
    }

    if (action === 'rollback') {
      if (!spec && !version) {
        throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, 'Rollback requires a target version or local artifact spec')
      }
      const targetSpec = spec && isLocalOrTarballSpec(spec) ? spec : null
      if (targetSpec) {
        const res = await pm.installBundle(targetSpec, {
          ...(registry !== undefined ? { registry } : {}),
        })
        return { ok: isChangeResultOk(res), action, packageName, rollbackSpec: targetSpec, message: formatManagementError(res?.error) ?? undefined, result: res }
      }
      const rollbackVersion = version || (typeof spec === 'string' && spec.startsWith(`${packageName}@`) ? spec.slice(packageName.length + 1) : spec)
      const res = await pm.updateBundle(packageName, rollbackVersion, {
        spec: spec || `${packageName}@${rollbackVersion}`,
        ...(registry !== undefined ? { registry } : {}),
      })
      const errMsg = formatManagementError(res?.result?.error ?? res?.error)
      return { ok: isChangeResultOk(res), action, packageName, rollbackSpec: spec || `${packageName}@${rollbackVersion}`, message: errMsg ?? undefined, result: res }
    }

    if (action === 'uninstall') {
      if (packageName === GATEWAY_PACKAGE_NAME) {
        throw new GatewayError(
          ERROR_CODES.FRONTEND_FORBIDDEN,
          'Cannot uninstall @xiaoxing/gateway from inside its own settings page. Use DSH native Plugins or the standalone CLI script.',
        )
      }
      const res = await pm.removeBundle(packageName)
      return { ok: isChangeResultOk(res), action, packageName, message: formatManagementError(res?.error) ?? undefined, result: res }
    }

    throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, `Unknown plugin action "${action}"`)
  }
}
