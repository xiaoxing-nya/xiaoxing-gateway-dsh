/**
 * On-demand diagnostics, matched safe repair plans, and redacted diagnostic
 * report generation.
 *
 * Covers every row of handoff §5:
 * 1. Runtime / dependency / host program corruption -> CLI-only host repair (frontend strictly blocked!)
 * 2. Plugin corruption / incompatibility / startup failure -> Xiaoxing plugin reinstall/rollback/disable; non-Xiaoxing advisory only
 * 3. Config corruption / stale autostart path -> preview + restore valid snapshot or re-register managed autostart
 * 4. Port conflict / duplicate instance / insufficient privilege -> report evidence & advice; never kill arbitrary processes or escalate privileges
 * 5. Interrupted or failed update -> inspect transaction journal & artifacts; restore pre-change healthy state or preserve scene
 * 6. Command anomalies -> check native service, registration, conflicts, shadows, orphan/corrupt config; rebuild ONLY gateway-managed definitions
 *
 * Never runs a periodic background probe or calls an LLM.
 * @module deploy/core/diagnostics
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isPidAlive, readJsonSafe } from './fs-atomic.mjs'
import { sanitizeValue } from './redact.mjs'
import { REQUIRED_NODE_ENGINE, checkDshCompatibility, checkNodeCompatibility, parseSemver } from './release.mjs'
import { detectInterruptedTransactions } from './transactions.mjs'

/**
 * Check whether a package name belongs to the Xiaoxing suite.
 * Only `@xiaoxing/*` bundles are managed by gateway repairs and plugin operations.
 * @param {string} packageName
 */
export function isXiaoxingPackage(packageName) {
  return typeof packageName === 'string' && packageName.startsWith('@xiaoxing/')
}

/**
 * Run on-demand diagnostics (`quick` or `full`) for one target instance.
 *
 * @param {{
 *   store: import('./state-store.mjs').StateStore,
 *   platform: object,
 *   instance: object | null,
 *   installation: object | null,
 *   profile: object | null,
 *   allInstances?: object[],
 *   liveStatus?: object | null,
 *   livePlugins?: Array<{ name: string, version?: string, enabled?: boolean, error?: string, enginesDsh?: string, running?: boolean }> | null,
 *   commandState?: { nativeAvailable: boolean, loadError?: object | null, conflicts?: object[], shadows?: object[], orphanCount?: number } | null,
 *   mode?: 'quick' | 'full',
 *   caller?: 'cli' | 'frontend',
 * }} context
 */
export async function runDiagnostics(context) {
  const {
    store,
    platform,
    instance,
    installation,
    profile,
    allInstances = [],
    liveStatus = null,
    livePlugins = null,
    commandState = null,
    nodeVersion = process.versions.node,
    mode = 'quick',
    caller = 'cli',
  } = context

  const findings = []
  const checks = []
  const caps = platform.getCapabilities()

  // 0. Node.js runtime compatibility check (^24.22.3 || >=26.13.1)
  const nodeCompat = checkNodeCompatibility(nodeVersion, REQUIRED_NODE_ENGINE)
  const parsedNode = parseSemver(nodeCompat.version)
  if (!nodeCompat.compatible) {
    const isCritical = !parsedNode || parsedNode.major < 24
    findings.push({
      id: 'DIAG_NODE_VERSION_INCOMPATIBLE',
      category: 'runtime',
      severity: isCritical ? 'error' : 'warning',
      title: `Node.js v${nodeCompat.version} does not satisfy DSH requirement (${REQUIRED_NODE_ENGINE})`,
      evidence: {
        nodeVersion: nodeCompat.version,
        requiredRange: REQUIRED_NODE_ENGINE,
        executablePath: process.execPath,
      },
      impact: 'DSH npm install emits EBADENGINE warnings and unsupported Node.js releases may break runtime APIs.',
      recommendation: 'Re-run install.sh / install.ps1 to install isolated portable Node.js 24 under ~/.dsh/xiaoxing/runtime/node, or upgrade system Node.js to >= 24.22.3.',
      autoFixable: false,
      cliOnly: true,
      requiresPrivilege: false,
      requiresRestart: true,
      recoveryConditions: 'Install a Node.js version satisfying ^24.22.3 || >=26.13.1.',
      repairActionId: null,
    })
    checks.push({
      id: 'CHECK_NODE_RUNTIME',
      category: 'runtime',
      status: isCritical ? 'fail' : 'warn',
      title: 'Node.js runtime version',
      detail: nodeCompat.reason,
      params: { version: nodeCompat.version, requiredRange: REQUIRED_NODE_ENGINE },
    })
  } else {
    checks.push({
      id: 'CHECK_NODE_RUNTIME',
      category: 'runtime',
      status: 'pass',
      title: 'Node.js runtime version',
      detail: nodeCompat.reason,
      params: { version: nodeCompat.version, requiredRange: REQUIRED_NODE_ENGINE },
    })
  }

  // 1. Runtime / Host program health (CLI-only repairs!)
  if (installation) {
    const exePath = installation.executablePath || installation.cliPath
    const isSyntheticCurrent = installation.id === 'current' && !exePath
    const exeOk = isSyntheticCurrent ? null : (exePath ? await platform.checkExecutableExists(exePath) : false)
    if (exeOk === false) {
      findings.push({
        id: 'DIAG_HOST_EXECUTABLE_MISSING',
        category: 'runtime',
        severity: 'error',
        title: 'DSH host executable or CLI entry not found',
        evidence: { installationId: installation.id, executablePath: exePath ?? null, kind: installation.kind },
        impact: 'The instance cannot be started or managed offline until the DSH installation is repaired.',
        recommendation: 'Run the standalone script (`xiaoxing.ps1` / `xiaoxing.sh`) to reinstall the same DSH version or adopt the updated path.',
        autoFixable: true,
        cliOnly: true,
        requiresPrivilege: installation.kind === 'desktop' && caps.platform === 'win32' ? false : false,
        requiresRestart: true,
        recoveryConditions: 'Valid DSH release artifact or offline directory matching the installation version.',
        repairActionId: 'repair_host_reinstall_same_version',
      })
      checks.push({
        id: 'CHECK_HOST_EXECUTABLE',
        category: 'runtime',
        status: 'fail',
        title: 'DSH host executable',
        detail: `Executable not found at ${exePath ?? '(unset)'}.`,
        params: { version: installation.version ?? 'unknown' },
      })
    } else if (exeOk === true) {
      checks.push({
        id: 'CHECK_HOST_EXECUTABLE',
        category: 'runtime',
        status: 'pass',
        title: 'DSH host executable',
        detail: `Verified ${installation.kind ?? 'host'} binary (DSH ${installation.version ?? 'unknown'}).`,
        params: { version: installation.version ?? 'unknown', kind: installation.kind ?? 'host' },
      })
    } else {
      checks.push({
        id: 'CHECK_HOST_EXECUTABLE',
        category: 'runtime',
        status: 'info',
        title: 'DSH host executable',
        detail: `Running inside current Host (DSH ${installation.version ?? 'unknown'}); standalone installation path not registered.`,
        params: { version: installation.version ?? 'unknown' },
      })
    }
    if (profile && !existsSync(profile.profileDir)) {
      findings.push({
        id: 'DIAG_PROFILE_DIR_MISSING',
        category: 'runtime',
        severity: 'warning',
        title: 'Configured DSH profile directory does not exist yet',
        evidence: { profileId: profile.id, profileDir: profile.profileDir },
        impact: 'Offline plugin operations cannot run until the profile is initialized by DSH.',
        recommendation: profile.isDesktopProfile
          ? 'Launch DeepSeek Harness Desktop once to initialize the desktop profile, then quit it before offline CLI plugin operations.'
          : 'Run `dsh --profile <name>` or `dsh plugin --profile <name>` once to initialize the profile.',
        autoFixable: false,
        cliOnly: true,
        requiresPrivilege: false,
        requiresRestart: false,
        recoveryConditions: 'Initialize profile through official DSH launcher.',
        repairActionId: null,
      })
      checks.push({
        id: 'CHECK_PROFILE_DIR',
        category: 'runtime',
        status: 'warn',
        title: 'DSH profile directory',
        detail: `Profile "${profile.name}" directory does not exist yet.`,
        params: { profile: profile.name },
      })
    } else if (profile) {
      checks.push({
        id: 'CHECK_PROFILE_DIR',
        category: 'runtime',
        status: 'pass',
        title: 'DSH profile directory',
        detail: `Profile "${profile.name}" directory exists.`,
        params: { profile: profile.name },
      })
      // Detect legacy/broken custom Web profiles initialized only with @deepseek-ai/dsh-base (missing @deepseek-ai/dsh-web-app).
      if (instance?.mode === 'web') {
        const pkgRead = await readJsonSafe(join(profile.profileDir, 'package.json'))
        if (pkgRead.exists && !pkgRead.error && pkgRead.value && typeof pkgRead.value === 'object') {
          const deps = pkgRead.value.dependencies && typeof pkgRead.value.dependencies === 'object' ? pkgRead.value.dependencies : {}
          const bundles = Array.isArray(pkgRead.value.dsh?.profile?.bundles) ? pkgRead.value.dsh.profile.bundles : []
          const hasBase = Object.hasOwn(deps, '@deepseek-ai/dsh-base') || bundles.includes('@deepseek-ai/dsh-base')
          const hasWebApp = Object.hasOwn(deps, '@deepseek-ai/dsh-web-app') || bundles.includes('@deepseek-ai/dsh-web-app')
          if (hasBase && !hasWebApp) {
            findings.push({
              id: 'DIAG_WEB_PROFILE_MISSING_WEB_APP',
              category: 'runtime',
              severity: 'error',
              title: `Web profile "${profile.name}" is missing @deepseek-ai/dsh-web-app`,
              evidence: { profileId: profile.id, profileName: profile.name, profileDir: profile.profileDir, bundles },
              impact: 'DSH Web will start without an HTTP listener and fail health checks (unresponsive / START_TIMEOUT).',
              recommendation: `Install @deepseek-ai/dsh-web-app into profile "${profile.name}" via official CLI (dsh plugin add --profile ${profile.name} @deepseek-ai/dsh-web-app) or run the matched CLI repair.`,
              autoFixable: true,
              cliOnly: true,
              requiresPrivilege: false,
              requiresRestart: true,
              recoveryConditions: 'Valid DSH CLI executable and network/offline registry access to install @deepseek-ai/dsh-web-app.',
              repairActionId: 'repair_web_profile_template',
            })
          }
        }
      }
    }
  }

  // 2. Plugin corruption / incompatibility / startup failure
  const runtimeVersion = installation?.version ?? 'unknown'
  const pluginsToInspect = Array.isArray(livePlugins) ? livePlugins : await inspectOfflineProfilePlugins(profile)
  let pluginErrors = 0
  let pluginIncompatible = 0
  for (const plugin of pluginsToInspect) {
    const isXx = isXiaoxingPackage(plugin.name)
    if (plugin.error) {
      pluginErrors += 1
      findings.push({
        id: `DIAG_PLUGIN_ERROR:${plugin.name}`,
        category: 'plugin',
        severity: 'error',
        title: `Plugin "${plugin.name}" reported a load or startup error`,
        evidence: { packageName: plugin.name, version: plugin.version ?? 'unknown', error: plugin.error, xiaoxingManaged: isXx },
        impact: isXx
          ? 'This Xiaoxing plugin is unavailable or degraded in the current profile.'
          : 'A non-Xiaoxing plugin failed to load; gateway does not take over third-party plugins.',
        recommendation: isXx
          ? 'Reinstall, roll back to the previous healthy version, or disable this Xiaoxing plugin after confirmation.'
          : 'Inspect or disable this non-Xiaoxing plugin via DSH native Plugins page or `dsh plugin` CLI.',
        autoFixable: isXx,
        cliOnly: false,
        requiresPrivilege: false,
        requiresRestart: plugin.name === '@xiaoxing/gateway',
        recoveryConditions: isXx ? 'User confirmation and valid plugin package/snapshot.' : 'Managed outside Xiaoxing gateway.',
        repairActionId: isXx ? `disable_xiaoxing_plugin:${plugin.name}` : null,
      })
    } else if (plugin.enginesDsh && runtimeVersion !== 'unknown') {
      const compat = checkDshCompatibility(runtimeVersion, plugin.enginesDsh)
      if (!compat.compatible) {
        pluginIncompatible += 1
        findings.push({
          id: `DIAG_PLUGIN_INCOMPATIBLE:${plugin.name}`,
          category: 'plugin',
          severity: 'error',
          title: `Plugin "${plugin.name}" is incompatible with DSH ${runtimeVersion}`,
          evidence: { packageName: plugin.name, version: plugin.version ?? 'unknown', enginesDsh: plugin.enginesDsh, runtimeVersion, xiaoxingManaged: isXx },
          impact: compat.reason,
          recommendation: isXx
            ? 'Install a compatible version of this Xiaoxing plugin or disable it until upgraded.'
            : 'Update or disable this non-Xiaoxing plugin through DSH native Plugin Manager.',
          autoFixable: isXx,
          cliOnly: false,
          requiresPrivilege: false,
          requiresRestart: false,
          recoveryConditions: isXx ? 'Confirmed disable or compatible Xiaoxing artifact.' : 'Managed outside Xiaoxing gateway.',
          repairActionId: isXx ? `disable_xiaoxing_plugin:${plugin.name}` : null,
        })
      }
    }
  }
  checks.push({
    id: 'CHECK_SUITE_PLUGINS',
    category: 'plugin',
    status: (pluginErrors > 0 || pluginIncompatible > 0) ? 'fail' : 'pass',
    title: 'Installed plugins & engines.dsh compatibility',
    detail: (pluginErrors > 0 || pluginIncompatible > 0)
      ? `${pluginsToInspect.length} inspected: ${pluginErrors} load error(s), ${pluginIncompatible} incompatible.`
      : `${pluginsToInspect.length} plugin(s) inspected against DSH ${runtimeVersion}; all compatible.`,
    params: { total: pluginsToInspect.length, errors: pluginErrors, incompatible: pluginIncompatible, runtimeVersion },
  })

  // 3. Config corruption & stale autostart path
  if (commandState?.loadError) {
    findings.push({
      id: 'DIAG_COMMAND_CONFIG_CORRUPT',
      category: 'config',
      severity: 'error',
      title: 'Profile command configuration JSON is corrupted or unreadable',
      evidence: commandState.loadError,
      impact: 'Saved command overrides (renames, aliases, enable/disable state) could not be loaded.',
      recommendation: 'Preview available snapshots and restore the latest valid command config snapshot, or reset to plugin defaults.',
      autoFixable: true,
      cliOnly: false,
      requiresPrivilege: false,
      requiresRestart: false,
      recoveryConditions: 'Valid command config snapshot exists, or confirmed reset to empty overrides.',
      repairActionId: 'repair_command_config',
    })
  }
  if (instance?.autostartPolicy?.enabled && installation && profile) {
    const autoCheck = await platform.queryAutostart(instance, installation, profile, { stateDir: store.stateDir })
    let autoWarn = false
    if (autoCheck.executableExists === false || autoCheck.targetPathExists === false) {
      autoWarn = true
      findings.push({
        id: 'DIAG_AUTOSTART_STALE',
        category: 'autostart',
        severity: 'warning',
        title: 'Managed autostart entry is missing or points to a missing executable',
        evidence: autoCheck,
        impact: 'This instance will not start automatically at boot/login until re-registered.',
        recommendation: 'Preview the generated OS autostart definition and re-register the managed startup entry.',
        autoFixable: true,
        cliOnly: false,
        requiresPrivilege: instance.autostartPolicy.scope === 'boot',
        requiresRestart: false,
        recoveryConditions: 'Valid instance executable path and required OS permissions for the selected scope.',
        repairActionId: 'repair_autostart',
      })
    }
    if (instance.autostartPolicy.scope === 'boot' && !caps.isElevated) {
      autoWarn = true
      findings.push({
        id: 'DIAG_PRIVILEGE_INSUFFICIENT_BOOT_AUTOSTART',
        category: 'privilege',
        severity: 'warning',
        title: 'Boot-level autostart requires elevated OS privileges',
        evidence: { scope: 'boot', platform: caps.platform, isElevated: caps.isElevated },
        impact: 'Creating or updating a system service / LaunchDaemon will fail without administrator/root privileges.',
        recommendation: 'Re-run the standalone script with administrator/sudo privileges, or switch to user login autostart.',
        autoFixable: false,
        cliOnly: false,
        requiresPrivilege: true,
        requiresRestart: false,
        recoveryConditions: 'Manual elevation or switching autostart scope to login.',
        repairActionId: null,
      })
    }
    checks.push({
      id: 'CHECK_AUTOSTART',
      category: 'autostart',
      status: autoWarn ? 'warn' : 'pass',
      title: 'OS autostart registration',
      detail: autoWarn
        ? `Autostart (${autoCheck.managerKind}) requires attention.`
        : `Autostart configured (${autoCheck.managerKind}).`,
      params: { enabled: true, managerKind: autoCheck.managerKind },
    })
  } else if (mode === 'full') {
    checks.push({
      id: 'CHECK_AUTOSTART',
      category: 'autostart',
      status: 'info',
      title: 'OS autostart registration',
      detail: 'OS autostart is disabled (manual launch).',
      params: { enabled: false },
    })
  }

  // 4. Duplicate writable profile / port conflict checks
  let multiConflicts = 0
  if (instance && allInstances.length > 1) {
    const sameProfile = allInstances.filter(other => other.id !== instance.id && other.profileId === instance.profileId)
    if (sameProfile.length > 0 && profile?.writable !== false) {
      multiConflicts += 1
      findings.push({
        id: 'DIAG_DUPLICATE_WRITABLE_PROFILE',
        category: 'conflict',
        severity: 'warning',
        title: 'Multiple instances reference the same writable DSH profile',
        evidence: { instanceId: instance.id, profileId: instance.profileId, conflictingInstances: sameProfile.map(i => i.id) },
        impact: 'Running multiple instances concurrently against one writable profile risks corrupting SQLite sessions and plugin manifests.',
        recommendation: 'Assign separate profiles to concurrent instances, or ensure only one instance runs at a time.',
        autoFixable: false,
        cliOnly: false,
        requiresPrivilege: false,
        requiresRestart: false,
        recoveryConditions: 'Manual profile separation; gateway never kills processes or rewrites unrelated instances.',
        repairActionId: null,
      })
    }
    if (instance.mode === 'web' && instance.launchConfig?.port) {
      const samePort = allInstances.filter(other =>
        other.id !== instance.id
        && other.mode === 'web'
        && other.launchConfig?.port === instance.launchConfig.port
        && (other.launchConfig?.host || '127.0.0.1') === (instance.launchConfig?.host || '127.0.0.1'),
      )
      if (samePort.length > 0) {
        multiConflicts += 1
        findings.push({
          id: 'DIAG_PORT_CONFLICT',
          category: 'conflict',
          severity: 'warning',
          title: `Configured Web listener port ${instance.launchConfig.port} is shared by another instance`,
          evidence: { host: instance.launchConfig.host || '127.0.0.1', port: instance.launchConfig.port, conflictingInstances: samePort.map(i => i.id) },
          impact: 'Only one instance can bind this host:port at a time; starting the second will fail.',
          recommendation: 'Change one instance\'s `--port` configuration; gateway will not terminate unknown processes occupying a port.',
          autoFixable: false,
          cliOnly: false,
          requiresPrivilege: false,
          requiresRestart: true,
          recoveryConditions: 'Assign a distinct loopback port.',
          repairActionId: null,
        })
      }
    }
  }
  if (mode === 'full') {
    checks.push({
      id: 'CHECK_MULTI_INSTANCE',
      category: 'conflict',
      status: multiConflicts > 0 ? 'warn' : 'pass',
      title: 'Profile & listener port isolation',
      detail: multiConflicts > 0
        ? `${multiConflicts} profile or listener port conflict(s) across registered instances.`
        : `No profile or listener port conflicts (${Math.max(1, allInstances.length)} instance(s)).`,
      params: { conflicts: multiConflicts, instanceCount: Math.max(1, allInstances.length) },
    })
  }
  if (liveStatus?.healthState === 'unresponsive' || liveStatus?.healthState === 'start_failed') {
    findings.push({
      id: 'DIAG_INSTANCE_UNHEALTHY',
      category: 'runtime',
      severity: 'error',
      title: `Instance health state is "${liveStatus.healthState}"`,
      evidence: liveStatus,
      impact: liveStatus.reason,
      recommendation: 'Inspect recent gateway events and DSH logs; restart the instance via the standalone script or controlled restart task.',
      autoFixable: false,
      cliOnly: false,
      requiresPrivilege: false,
      requiresRestart: true,
      recoveryConditions: 'Verify port availability, plugin errors, and host binary integrity before restarting.',
      repairActionId: null,
    })
  }
  if (liveStatus) {
    const hs = liveStatus.healthState ?? 'unknown'
    const statusLevel = hs === 'healthy' ? 'pass'
      : (hs === 'unresponsive' || hs === 'start_failed' ? 'fail' : (hs === 'stopped' ? 'info' : 'warn'))
    checks.push({
      id: 'CHECK_INSTANCE_HEALTH',
      category: 'runtime',
      status: statusLevel,
      title: 'Instance process & health status',
      detail: `desired=${liveStatus.desiredState ?? 'unknown'}, process=${liveStatus.processState ?? 'unknown'}, health=${hs}${liveStatus.verifiedPid ? ` (pid ${liveStatus.verifiedPid})` : ''}`,
      params: {
        desiredState: liveStatus.desiredState ?? 'unknown',
        processState: liveStatus.processState ?? 'unknown',
        healthState: hs,
        verifiedPid: liveStatus.verifiedPid ?? null,
      },
    })
  }

  // 5. Interrupted or failed update transactions
  const interrupted = await detectInterruptedTransactions(store)
  for (const tx of interrupted) {
    findings.push({
      id: `DIAG_INTERRUPTED_TX:${tx.id}`,
      category: 'transaction',
      severity: 'error',
      title: `Update transaction "${tx.id}" (${tx.kind}) was interrupted mid-flight`,
      evidence: { txId: tx.id, kind: tx.kind, startedAt: tx.startedAt, snapshotId: tx.snapshotId, irreversibleMigration: tx.irreversibleMigration },
      impact: 'An earlier install/update stopped before committing (e.g. power loss or forced termination).',
      recommendation: tx.irreversibleMigration
        ? 'Automatic rollback is blocked due to an irreversible migration; inspect the transaction steps and recover manually.'
        : 'Preview and execute transaction rollback to restore the pre-change scoped snapshot without touching user data.',
      autoFixable: !tx.irreversibleMigration && Boolean(tx.snapshotId),
      cliOnly: tx.kind.startsWith('dsh_'),
      requiresPrivilege: false,
      requiresRestart: true,
      recoveryConditions: tx.irreversibleMigration
        ? 'Manual recovery required (irreversible migration).'
        : 'Pre-change snapshot intact and lock acquired.',
      repairActionId: (!tx.irreversibleMigration && tx.snapshotId) ? `recover_tx:${tx.id}` : null,
    })
  }
  checks.push({
    id: 'CHECK_TRANSACTIONS',
    category: 'transaction',
    status: interrupted.length > 0 ? 'fail' : 'pass',
    title: 'Update transaction journal',
    detail: interrupted.length > 0
      ? `${interrupted.length} interrupted transaction(s) require recovery.`
      : 'No interrupted update transactions found.',
    params: { interrupted: interrupted.length },
  })

  // 5b. Stalled one-shot external tasks whose runner/holder PID has already exited (Windows acceptance F1)
  const stalledTasks = []
  try {
    const recentTasks = await store.listTasks(30)
    for (const task of recentTasks) {
      if (instance?.id && task.instanceId && task.instanceId !== instance.id) continue
      if (task.status !== 'running') continue
      if (!Number.isInteger(task.holderPid) || task.holderPid <= 0) continue
      if (!isPidAlive(task.holderPid)) {
        stalledTasks.push(task)
        findings.push({
          id: `DIAG_STALLED_TASK:${task.taskId}`,
          category: 'task',
          severity: 'error',
          title: `External task "${task.taskId}" (${task.kind}) is stuck in running state after holder PID ${task.holderPid} exited`,
          evidence: {
            taskId: task.taskId,
            kind: task.kind,
            instanceId: task.instanceId ?? null,
            holderPid: task.holderPid,
            startedAt: task.startedAt ?? null,
          },
          impact: 'The one-shot external runner exited before settling this task, leaving the operation incomplete.',
          recommendation: `Check CLI capability first (\`xiaoxing version\`), then resume task "${task.taskId}" via safe reentry (\`xiaoxing task resume ${task.taskId}\` or bundled \`deploy/xiaoxing.sh task resume ${task.taskId}\`). If your standalone CLI predates task resume, update it first.`,
          autoFixable: true,
          cliOnly: false,
          requiresPrivilege: false,
          requiresRestart: task.kind === 'restart_instance' || task.kind === 'gateway_self_update',
          recoveryConditions: 'Previous runner holder PID is no longer alive; runner reentry will inspect live disk/process state safely.',
          repairActionId: `recover_task:${task.taskId}`,
          cliCheckCommand: 'xiaoxing version',
          nextCommand: `xiaoxing task resume ${task.taskId}${instance?.id ? ` --instance ${instance.id}` : ''}`,
        })
      }
    }
  } catch {}
  checks.push({
    id: 'CHECK_EXTERNAL_TASKS',
    category: 'task',
    status: stalledTasks.length > 0 ? 'fail' : 'pass',
    title: 'One-shot external tasks',
    detail: stalledTasks.length > 0
      ? `${stalledTasks.length} running external task(s) lost their holder process and require recovery.`
      : 'No stalled external tasks found.',
    params: { stalled: stalledTasks.length },
  })

  // 6. Command anomalies
  if (commandState) {
    if (!commandState.nativeAvailable) {
      findings.push({
        id: 'DIAG_COMMANDS_NATIVE_UNAVAILABLE',
        category: 'commands',
        severity: 'warning',
        title: 'DSH native `commands` service is not composed in this profile',
        evidence: { nativeAvailable: false },
        impact: 'Managed slash commands are accepted by the gateway but cannot be registered into DSH native command discovery.',
        recommendation: 'Verify that the active DSH profile includes `@deepseek-ai/dsh-commands` (interactive Web/Desktop/TUI profiles).',
        autoFixable: false,
        cliOnly: false,
        requiresPrivilege: false,
        requiresRestart: false,
        recoveryConditions: 'Switch to or compose an interactive DSH profile with the native `commands` service.',
        repairActionId: null,
      })
    }
    const conflicts = commandState.conflicts ?? []
    const shadows = commandState.shadows ?? []
    if (conflicts.length > 0) {
      findings.push({
        id: 'DIAG_COMMANDS_CONFLICTS',
        category: 'commands',
        severity: 'warning',
        title: `${conflicts.length} managed command name/alias conflict(s) detected`,
        evidence: { conflicts },
        impact: 'Conflicting primary names or aliases are skipped; DSH built-in and third-party commands are never overwritten.',
        recommendation: 'Rename the conflicting command or remove the colliding alias in Settings -> Xiaoxing gateway -> Commands, or rebuild gateway-managed definitions.',
        autoFixable: true,
        cliOnly: false,
        requiresPrivilege: false,
        requiresRestart: false,
        recoveryConditions: 'Rebuilds only gateway-owned native registrations; non-gateway commands remain untouched.',
        repairActionId: 'rebuild_managed_commands',
      })
    }
    if (shadows.length > 0 && mode === 'full') {
      findings.push({
        id: 'DIAG_COMMANDS_AGENT_SHADOWS',
        category: 'commands',
        severity: 'info',
        title: `${shadows.length} agent-scoped command shadow(s) detected`,
        evidence: { shadows },
        impact: 'Certain active agents define a local command with the same name, shadowing the global gateway registration for those agents only.',
        recommendation: 'This is expected for agent-scoped overrides; rename the gateway command if you want it accessible inside those agents.',
        autoFixable: false,
        cliOnly: false,
        requiresPrivilege: false,
        requiresRestart: false,
        recoveryConditions: 'Informational only.',
        repairActionId: null,
      })
    }
    if ((commandState.orphanCount ?? 0) > 0 && mode === 'full') {
      findings.push({
        id: 'DIAG_COMMANDS_ORPHAN_OVERRIDES',
        category: 'commands',
        severity: 'info',
        title: `${commandState.orphanCount} saved command override(s) belong to unloaded plugins`,
        evidence: { orphanCount: commandState.orphanCount },
        impact: 'Overrides are preserved so re-enabling the plugin restores your choices; they have no runtime cost.',
        recommendation: 'Prune stale overrides manually in Commands settings if you permanently removed those plugins.',
        autoFixable: false,
        cliOnly: false,
        requiresPrivilege: false,
        requiresRestart: false,
        recoveryConditions: 'User-initiated pruning only; never silently deleted.',
        repairActionId: null,
      })
    }
    const cmdStatus = commandState.loadError ? 'fail'
      : ((!commandState.nativeAvailable || conflicts.length > 0) ? 'warn' : 'pass')
    checks.push({
      id: 'CHECK_COMMAND_CONFIG',
      category: 'commands',
      status: cmdStatus,
      title: 'Managed slash commands & conflicts',
      detail: commandState.loadError
        ? 'Command configuration file is corrupted.'
        : (!commandState.nativeAvailable
          ? 'DSH native commands service is unavailable in this profile.'
          : (conflicts.length > 0
            ? `${conflicts.length} command conflict(s) detected.`
            : 'Native commands active with 0 conflicts.')),
      params: {
        nativeAvailable: Boolean(commandState.nativeAvailable),
        conflicts: conflicts.length,
        shadows: shadows.length,
        orphans: commandState.orphanCount ?? 0,
      },
    })
    if (mode === 'full') {
      checks.push({
        id: 'CHECK_COMMAND_SHADOWS_ORPHANS',
        category: 'commands',
        status: (shadows.length > 0 || (commandState.orphanCount ?? 0) > 0) ? 'info' : 'pass',
        title: 'Agent-scoped shadows & preserved overrides',
        detail: `${shadows.length} agent shadow(s), ${commandState.orphanCount ?? 0} preserved orphan override(s).`,
        params: { shadows: shadows.length, orphans: commandState.orphanCount ?? 0 },
      })
    }
  }

  // 7. Full-mode scoped configuration backups summary
  if (mode === 'full') {
    let usableSnapshots = 0
    let totalSnapshots = 0
    try {
      const snaps = await store.listSnapshots(50)
      const scoped = instance?.id ? snaps.filter(s => !s.instanceId || s.instanceId === instance.id) : snaps
      totalSnapshots = scoped.length
      usableSnapshots = scoped.filter(s => Array.isArray(s.copiedFiles) && s.copiedFiles.length > 0).length
    } catch {}
    checks.push({
      id: 'CHECK_SNAPSHOTS',
      category: 'backup',
      status: usableSnapshots > 0 ? 'pass' : 'info',
      title: 'Scoped configuration snapshots',
      detail: usableSnapshots > 0
        ? `${usableSnapshots} restorable snapshot(s) available (user data excluded).`
        : 'No restorable configuration snapshots created yet.',
      params: { usable: usableSnapshots, total: totalSnapshots },
    })
  }

  // Mark frontend availability cleanly so the UI never offers CLI-only host repairs.
  const annotatedFindings = findings.map(f => ({
    ...f,
    requiresPrivilege: Boolean(f.requiresPrivilege),
    requiresRestart: Boolean(f.requiresRestart),
    nextCommand: defaultNextCommandForFinding(f, instance?.id ?? null),
    allowedForCaller: !(caller === 'frontend' && f.cliOnly),
  }))

  const counts = {
    total: annotatedFindings.length,
    error: annotatedFindings.filter(f => f.severity === 'error').length,
    warning: annotatedFindings.filter(f => f.severity === 'warning').length,
    info: annotatedFindings.filter(f => f.severity === 'info').length,
    autoFixable: annotatedFindings.filter(f => f.autoFixable && f.allowedForCaller).length,
    checksTotal: checks.length,
    checksPassed: checks.filter(c => c.status === 'pass').length,
    checksWarn: checks.filter(c => c.status === 'warn').length,
    checksFail: checks.filter(c => c.status === 'fail').length,
  }

  return {
    checkedAt: new Date().toISOString(),
    mode,
    caller,
    instanceId: instance?.id ?? null,
    healthy: counts.error === 0,
    counts,
    checks,
    findings: annotatedFindings,
  }
}

/**
 * Inspect a profile's `package.json` offline (read-only) to list declared plugins when Host is offline.
 */
async function inspectOfflineProfilePlugins(profile) {
  if (!profile?.profileDir) return []
  const pkgRead = await readJsonSafe(join(profile.profileDir, 'package.json'))
  if (!pkgRead.exists || pkgRead.error || typeof pkgRead.value !== 'object' || !pkgRead.value) return []
  const deps = pkgRead.value.dependencies ?? {}
  const bundles = Array.isArray(pkgRead.value.dsh?.profile?.bundles) ? pkgRead.value.dsh.profile.bundles : []
  const names = new Set([...Object.keys(deps), ...bundles])
  const results = []
  for (const name of names) {
    const modPkg = await readJsonSafe(join(profile.profileDir, 'node_modules', ...name.split('/'), 'package.json'))
    if (modPkg.exists && !modPkg.error && modPkg.value) {
      results.push({
        name,
        version: modPkg.value.version ?? deps[name] ?? 'unknown',
        enabled: bundles.includes(name),
        enginesDsh: modPkg.value.engines?.dsh,
      })
    } else if (isXiaoxingPackage(name) && bundles.includes(name)) {
      results.push({
        name,
        version: deps[name] ?? 'unknown',
        enabled: true,
        error: 'Selected bundle package is missing or unreadable in profile node_modules',
      })
    }
  }
  return results
}

/**
 * Produce a sanitized diagnostic report safe to copy or share.
 * @param {object} reportData
 * @param {{ redactPaths?: string[] }} [options]
 */
export function buildRedactedDiagnosticReport(reportData, options = {}) {
  return sanitizeValue({
    generatedAt: new Date().toISOString(),
    reportVersion: 1,
    redacted: true,
    ...reportData,
  }, {
    redactPaths: options.redactPaths ?? [],
    redactUserPaths: options.redactUserPaths === true,
  })
}
function defaultNextCommandForFinding(finding, instanceId) {
  const instFlag = instanceId ? ` --instance ${instanceId}` : ''
  if (finding.nextCommand) return finding.nextCommand
  if (finding.repairActionId) {
    return `xiaoxing doctor repair ${finding.repairActionId}${instFlag} --dry-run`
  }
  if (finding.id === 'DIAG_NODE_VERSION_INCOMPATIBLE') {
    return 'curl -fsSL https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.sh | XIAOXING_CLI_ONLY=1 sh'
  }
  if (finding.id?.startsWith('DIAG_PLUGIN_')) {
    const pkg = finding.evidence?.packageName
    if (pkg && isXiaoxingPackage(pkg)) {
      return `xiaoxing plugin rollback ${pkg}${instFlag} --dry-run`
    }
    return `xiaoxing doctor check --full${instFlag}`
  }
  if (finding.id?.startsWith('DIAG_COMMANDS_')) {
    return `xiaoxing commands conflicts${instFlag}`
  }
  if (finding.id?.startsWith('DIAG_AUTOSTART_')) {
    return `xiaoxing autostart repair${instFlag} --dry-run`
  }
  return `xiaoxing status${instFlag}`
}
