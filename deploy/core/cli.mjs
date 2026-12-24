#!/usr/bin/env node
/**
 * Standalone CLI & Interactive Menu for XiaoxingBot Gateway V1.
 *
 * Works completely independently even when DSH is not installed, cannot start,
 * or `@xiaoxing/gateway` is not loaded in any profile.
 *
 * Supports:
 * - Global flags: `--instance <id>`, `--json`, `--dry-run`, `--yes`,
 *   `--state-dir <dir>`, `--offline-dir <dir>`, `--manifest <file>`, `--help`
 * - Interactive text menu when run in a TTY with no subcommand
 * - Non-interactive automation for every lifecycle, autostart, DSH version,
 *   Xiaoxing plugin, offline command, diagnostics/repair, backup, task, and log verb
 *
 * @module deploy/core/cli
 */

import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import { GatewayManager } from './manager.mjs'
import { safeErrorMessage } from './redact.mjs'
import {
  checkDshCompatibility,
  checkNodeCompatibility,
  DSH_RELEASE_CHANNELS,
  fetchNpmDshDistTags,
  resolvePluginSelection,
  XIAOXING_SUITE_CATALOG,
} from './release.mjs'

const HELP_TEXT = `XiaoxingBot Gateway V1 — Standalone Local Suite Manager

Usage:
  xiaoxing <command> [subcommand] [options]
  xiaoxing                                  (interactive menu when attached to a TTY)

Global Options:
  --instance <id>       Target instance ID (required for writes when multiple instances exist)
  --state-dir <dir>     Override manager state directory
  --offline-dir <dir>   Local directory containing verified offline artifacts
  --manifest <file>     Release manifest JSON file (for checksum-verified install/update)
  --dry-run             Preview impact without mutating files, processes, or OS services
  --yes                 Confirm mutating/repair actions in non-interactive mode
  --json                Emit machine-readable JSON output
  -h, --help            Show this help

Commands:
  setup [--interactive] [--mode web|desktop] [--channel stable|dev] [--version <ver>]
        [--plugins full|core|none|<list>] [--auto-update-plugins | --no-auto-update-plugins]
        [--gateway-spec <spec>] [--start]
                                            Guided wizard or one-command setup (DSH + Xiaoxing plugins)
  init                                      Initialize standalone manager state store
  discover                                  Discover existing DSH Desktop/Web installations (read-only)
  instance list                             List registered instances
  instance add --mode <web|desktop> ...     Register or adopt an instance
  instance detach [--instance <id>] [--dry-run | --yes]
                                            Stop managing an instance (keeps DSH files & user data)
  instance select <id>                      Set default instance for read-only commands
  status                                    Show desired, process/service, and health status
  start | stop | restart                    Manage instance lifecycle
  autostart status                          Inspect OS autostart registration & capabilities
  autostart enable [--scope login|boot] [--crash-recovery os-managed|none]
  autostart disable                         Disable managed OS autostart
  autostart repair                          Re-register managed OS autostart entry
  dsh impact                                Preview affected instances for the shared Installation
  dsh install|upgrade|set-version|rollback [--channel stable|dev] [--version <ver>]
                                            Manage DSH host installation (CLI-only, never exposed in UI)
  dsh uninstall [--instance <id>] [--dry-run | --yes]
                                            Uninstall managed DSH Web prefix (preserves user data; refuses adopted)
  plugin install|update|rollback|uninstall <@xiaoxing/pkg> [--spec <spec>]
  plugin enable|disable <@xiaoxing/pkg>     Inspect official offline toggle support & recovery paths
  plugin update-all [--if-enabled]
                                            Manage Xiaoxing suite plugins via official DSH CLI
  commands list|conflicts                   Inspect profile command config offline (marks live status unknown)
  commands enable|disable|reset|prune <pluginId:commandId>
  commands rename <pluginId:commandId> <newName>
  commands aliases <pluginId:commandId> <a,b|clear>
                                            Edit persisted profile command overrides offline (applies on next start)
  doctor check [--full]                     Run on-demand diagnostics
  doctor repair <repairActionId>            Preview (--dry-run) or execute matched safe repair
  doctor report                             Print redacted diagnostic report
  backup create [--reason <text>]           Create scoped config backup (excludes user data)
  backup list                               List available snapshots
  backup restore <snapshotId>               Restore scoped config snapshot (preserves user data)
  task list | task status|resume <taskId>   Inspect or resume persisted one-shot external tasks
  logs [--limit <n>]                        Print redacted audit events
`

/**
 * Parse argv into positional words and flag dictionary.
 * @param {readonly string[]} argv
 */
export function parseCliArgs(argv) {
  const positionals = []
  const flags = {
    json: false,
    dryRun: false,
    yes: false,
    help: false,
    full: false,
    interactive: false,
    ifEnabled: false,
    instance: undefined,
    stateDir: undefined,
    offlineDir: undefined,
    manifest: undefined,
    mode: undefined,
    channel: undefined,
    plugins: undefined,
    autoUpdatePlugins: undefined,
    profile: undefined,
    dshHome: undefined,
    installDir: undefined,
    executable: undefined,
    cliPath: undefined,
    displayName: undefined,
    version: undefined,
    spec: undefined,
    scope: undefined,
    crashRecovery: undefined,
    host: undefined,
    port: undefined,
    reason: undefined,
    limit: undefined,
    id: undefined,
    source: undefined,
    gatewaySpec: undefined,
    skipGateway: false,
    start: false,
    registry: undefined,
  }

  const valueFlags = new Map([
    ['--instance', 'instance'],
    ['--state-dir', 'stateDir'],
    ['--offline-dir', 'offlineDir'],
    ['--manifest', 'manifest'],
    ['--mode', 'mode'],
    ['--channel', 'channel'],
    ['--plugins', 'plugins'],
    ['--profile', 'profile'],
    ['--dsh-home', 'dshHome'],
    ['--install-dir', 'installDir'],
    ['--executable', 'executable'],
    ['--cli-path', 'cliPath'],
    ['--display-name', 'displayName'],
    ['--version', 'version'],
    ['--spec', 'spec'],
    ['--scope', 'scope'],
    ['--crash-recovery', 'crashRecovery'],
    ['--host', 'host'],
    ['--port', 'port'],
    ['--reason', 'reason'],
    ['--limit', 'limit'],
    ['--id', 'id'],
    ['--source', 'source'],
    ['--gateway-spec', 'gatewaySpec'],
    ['--registry', 'registry'],
  ])

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--json') flags.json = true
    else if (token === '--dry-run') flags.dryRun = true
    else if (token === '--yes' || token === '-y') flags.yes = true
    else if (token === '--help' || token === '-h') flags.help = true
    else if (token === '--full') flags.full = true
    else if (token === '--interactive' || token === '-i') flags.interactive = true
    else if (token === '--if-enabled') flags.ifEnabled = true
    else if (token === '--auto-update-plugins') flags.autoUpdatePlugins = true
    else if (token === '--no-auto-update-plugins') flags.autoUpdatePlugins = false
    else if (token === '--skip-gateway') flags.skipGateway = true
    else if (token === '--start') flags.start = true
    else if (valueFlags.has(token)) {
      const key = valueFlags.get(token)
      const next = argv[i + 1]
      if (next === undefined) throw new Error(`Option ${token} requires a value`)
      flags[key] = next
      i += 1
    } else if (token.startsWith('--') && token.includes('=')) {
      const eq = token.indexOf('=')
      const name = token.slice(0, eq)
      const val = token.slice(eq + 1)
      if (!valueFlags.has(name)) throw new Error(`Unknown option: ${name}`)
      flags[valueFlags.get(name)] = val
    } else if (token.startsWith('-')) {
      throw new Error(`Unknown option: ${token}`)
    } else {
      positionals.push(token)
    }
  }
  return { positionals, flags }
}

/**
 * Execute one parsed CLI command against a {@link GatewayManager} instance.
 * Returns `{ exitCode, data, text }` so tests and wrappers can inspect results cleanly.
 */
export async function runCliCommand(argv, options = {}) {
  let parsed
  try {
    parsed = parseCliArgs(argv)
  } catch (error) {
    return {
      exitCode: 2,
      data: { ok: false, code: 'INVALID_ARGUMENT', message: safeErrorMessage(error) },
      text: `Error: ${safeErrorMessage(error)}\nRun with --help for usage.`,
    }
  }

  const { positionals, flags } = parsed
  if (flags.help) {
    return { exitCode: 0, data: { ok: true, help: HELP_TEXT }, text: HELP_TEXT }
  }

  const manager = options.manager ?? new GatewayManager({ stateDir: flags.stateDir })
  const [cmd, sub, arg3, arg4] = positionals

  if (!cmd) {
    return {
      exitCode: 0,
      needsInteractiveMenu: true,
      data: { ok: true, help: HELP_TEXT },
      text: HELP_TEXT,
    }
  }

  try {
    let data
    switch (cmd) {
      case 'setup':
        if (
          flags.interactive
          || (
            options.interactiveTty === true
            && !flags.json
            && !flags.yes
            && !flags.dryRun
            && !flags.mode
            && !flags.channel
            && !flags.version
            && flags.plugins === undefined
            && !flags.skipGateway
            && !flags.start
            && !flags.manifest
            && !flags.gatewaySpec
            && !flags.dshHome
          )
        ) {
          return {
            exitCode: 0,
            needsSetupWizard: true,
            flags,
            data: { ok: true, interactive: true },
            text: '',
          }
        }
        data = await manager.bootstrapSetup({
          mode: flags.mode === 'desktop' ? 'desktop' : 'web',
          channel: flags.channel,
          version: flags.version,
          instanceId: flags.id || flags.instance,
          displayName: flags.displayName,
          profileName: flags.profile,
          dshHome: flags.dshHome,
          installDir: flags.installDir,
          host: flags.host || '127.0.0.1',
          port: flags.port ? Number(flags.port) : 3480,
          plugins: flags.plugins,
          gatewaySpec: flags.gatewaySpec,
          skipGateway: flags.skipGateway,
          autoUpdatePlugins: flags.autoUpdatePlugins,
          start: flags.start,
          manifestPath: flags.manifest,
          offlineDir: flags.offlineDir,
          registry: flags.registry,
          dryRun: flags.dryRun,
        })
        break
      case 'init':
        data = await manager.init()
        break
      case 'discover':
        data = await manager.discoverExisting()
        break
      case 'instance': {
        if (sub === 'list' || !sub) {
          data = await manager.listInstances()
        } else if (sub === 'select') {
          if (!arg3) throw new Error('Usage: instance select <instanceId>')
          data = await manager.selectDefaultInstance(arg3)
        } else if (sub === 'detach') {
          data = await manager.detachInstance(arg3 || flags.instance, {
            dryRun: flags.dryRun,
            confirmed: flags.yes,
          })
        } else if (sub === 'add' || sub === 'adopt') {
          data = await manager.registerInstance({
            id: flags.id,
            displayName: flags.displayName,
            mode: flags.mode === 'desktop' ? 'desktop' : 'web',
            source: sub === 'adopt' ? 'adopted' : (flags.source || 'managed'),
            profileName: flags.profile,
            dshHome: flags.dshHome,
            installDir: flags.installDir,
            executablePath: flags.executable,
            cliPath: flags.cliPath,
            version: flags.version,
            host: flags.host,
            port: flags.port ? Number(flags.port) : undefined,
          })
        } else {
          throw new Error(`Unknown instance subcommand: ${sub}`)
        }
        break
      }
      case 'status':
        data = await manager.getStatus(flags.instance)
        break
      case 'start':
        data = await manager.startInstance(flags.instance, { dryRun: flags.dryRun })
        break
      case 'stop':
        data = await manager.stopInstance(flags.instance, { dryRun: flags.dryRun })
        break
      case 'restart':
        data = await manager.restartInstance(flags.instance, { dryRun: flags.dryRun })
        break
      case 'autostart': {
        if (!sub || sub === 'status' || sub === 'verify') {
          data = await manager.getAutostartStatus(flags.instance)
        } else if (sub === 'enable' || sub === 'repair') {
          data = await manager.configureAutostart(flags.instance, {
            enabled: true,
            ...(flags.scope ? { scope: flags.scope } : {}),
            ...(flags.crashRecovery ? { crashRecovery: flags.crashRecovery } : {}),
          }, { dryRun: flags.dryRun })
        } else if (sub === 'disable') {
          data = await manager.configureAutostart(flags.instance, { enabled: false }, { dryRun: flags.dryRun })
        } else {
          throw new Error(`Unknown autostart subcommand: ${sub}`)
        }
        break
      }
      case 'dsh': {
        if (sub === 'impact') {
          const target = await manager.resolveTargetInstance(flags.instance, { requireExplicitWhenMultiple: false })
          data = await manager.previewInstallationImpact(target.installation.id)
        } else if (sub === 'detach') {
          data = await manager.detachInstance(flags.instance, {
            dryRun: flags.dryRun,
            confirmed: flags.yes,
          })
        } else if (['install', 'upgrade', 'set-version', 'rollback', 'uninstall'].includes(sub)) {
          data = await manager.applyDshVersionOperation({
            operation: sub,
            instanceId: flags.instance,
            targetVersion: flags.version,
            channel: flags.channel,
            manifestPath: flags.manifest,
            offlineDir: flags.offlineDir,
            registry: flags.registry,
            dryRun: flags.dryRun,
            confirmed: flags.yes,
          })
        } else {
          throw new Error(`Unknown dsh subcommand: ${sub ?? '(missing)'}`)
        }
        break
      }
      case 'plugin': {
        if (sub === 'update-all') {
          data = await manager.updateInstalledXiaoxingPlugins(flags.instance, {
            ifEnabledOnly: flags.ifEnabled,
            dryRun: flags.dryRun,
            manifestPath: flags.manifest,
            offlineDir: flags.offlineDir,
          })
          break
        }
        if ((sub === 'enable' || sub === 'disable') && arg3) {
          if (!arg3.startsWith('@xiaoxing/')) {
            throw Object.assign(
              new Error(`Gateway only manages Xiaoxing suite plugins (@xiaoxing/*); refusing to manage "${arg3}".`),
              { code: 'NON_XIAOXING_PLUGIN_FORBIDDEN' },
            )
          }
          const instHint = flags.instance ? ` --instance ${flags.instance}` : ''
          data = {
            ok: false,
            code: 'OFFLINE_PLUGIN_TOGGLE_UNSUPPORTED',
            packageName: arg3,
            action: sub,
            message: `DSH 0.3.x official CLI ("dsh plugin") does not provide an offline bundle ${sub} command; Gateway refuses to tamper with DSH internal profile files directly.`,
            recoveryPaths: [
              'When DSH is running: toggle this plugin in Web UI (Settings -> Xiaoxing Gateway -> Plugins) or DSH native Plugins.',
              `When a faulty plugin prevents DSH from starting: uninstall it cleanly via "xiaoxing plugin uninstall ${arg3}${instHint}" (uses official dsh plugin remove + snapshot), or restore a prior config snapshot via "xiaoxing backup restore <snapshotId>".`,
            ],
          }
          break
        }
        if (!['install', 'update', 'rollback', 'uninstall'].includes(sub) || !arg3) {
          throw new Error('Usage: plugin <install|update|rollback|uninstall|enable|disable> <@xiaoxing/pkg> [--spec <spec>] | plugin update-all [--if-enabled]')
        }
        data = await manager.manageXiaoxingPlugin({
          action: sub,
          packageName: arg3,
          spec: flags.spec,
          instanceId: flags.instance,
          manifestPath: flags.manifest,
          offlineDir: flags.offlineDir,
          dryRun: flags.dryRun,
        })
        break
      }
      case 'commands': {
        if (!sub || sub === 'list' || sub === 'conflicts') {
          data = await manager.inspectOfflineCommands(flags.instance)
        } else if (['enable', 'disable', 'reset', 'prune'].includes(sub)) {
          if (!arg3) throw new Error(`Usage: commands ${sub} <pluginId:commandId>`)
          data = await manager.editOfflineCommand(flags.instance, {
            action: sub,
            commandKey: arg3,
            dryRun: flags.dryRun,
          })
        } else if (sub === 'rename') {
          if (!arg3 || !arg4) throw new Error('Usage: commands rename <pluginId:commandId> <newPrimaryName>')
          data = await manager.editOfflineCommand(flags.instance, {
            action: 'rename',
            commandKey: arg3,
            name: arg4,
            dryRun: flags.dryRun,
          })
        } else if (sub === 'aliases') {
          if (!arg3 || arg4 === undefined) throw new Error('Usage: commands aliases <pluginId:commandId> <a,b|clear>')
          data = await manager.editOfflineCommand(flags.instance, {
            action: 'aliases',
            commandKey: arg3,
            aliases: arg4,
            dryRun: flags.dryRun,
          })
        } else {
          throw new Error(`Unknown commands subcommand: ${sub}`)
        }
        break
      }
      case 'doctor': {
        if (!sub || sub === 'check') {
          data = await manager.runDiagnosticsForInstance(flags.instance, {
            mode: flags.full ? 'full' : 'quick',
            caller: 'cli',
          })
        } else if (sub === 'repair') {
          if (!arg3) throw new Error('Usage: doctor repair <repairActionId> [--dry-run | --yes]')
          data = await manager.applyDiagnosticRepair(flags.instance, arg3, {
            caller: 'cli',
            dryRun: flags.dryRun,
            confirmed: flags.yes,
          })
        } else if (sub === 'report') {
          data = { ok: true, report: await manager.exportRedactedReport(flags.instance, { caller: 'cli' }) }
        } else {
          throw new Error(`Unknown doctor subcommand: ${sub}`)
        }
        break
      }
      case 'backup': {
        if (sub === 'create') {
          data = await manager.createBackup(flags.instance, { reason: flags.reason ?? 'cli manual backup' })
        } else if (sub === 'list' || !sub) {
          data = await manager.listBackups()
        } else if (sub === 'restore') {
          if (!arg3) throw new Error('Usage: backup restore <snapshotId> [--dry-run]')
          data = await manager.restoreBackup(arg3, { dryRun: flags.dryRun })
        } else {
          throw new Error(`Unknown backup subcommand: ${sub}`)
        }
        break
      }
      case 'task': {
        if (!sub || sub === 'list') {
          data = await manager.listTasks(flags.limit ? Number(flags.limit) : 20)
        } else if (sub === 'status') {
          if (!arg3) throw new Error('Usage: task status <taskId>')
          data = await manager.getTask(arg3)
        } else if (sub === 'resume') {
          if (!arg3) throw new Error('Usage: task resume <taskId> [--dry-run]')
          data = await manager.resumeStalledTask(arg3, { dryRun: flags.dryRun, executeInline: true })
        } else {
          throw new Error(`Unknown task subcommand: ${sub}`)
        }
        break
      }
      case 'logs':
        data = await manager.readLogs({
          limit: flags.limit ? Number(flags.limit) : 50,
          instanceId: flags.instance ?? null,
        })
        break
      default:
        throw new Error(`Unknown command: ${cmd}. Run with --help for usage.`)
    }

    const ok = data?.ok !== false
    return {
      exitCode: ok ? 0 : 1,
      data,
      text: flags.json ? JSON.stringify(data, null, 2) : formatHumanSummary(cmd, sub, data),
    }
  } catch (error) {
    const errObj = {
      ok: false,
      code: typeof error?.code === 'string' ? error.code : 'OPERATION_FAILED',
      message: safeErrorMessage(error),
      ...(error?.details !== undefined ? { details: error.details } : {}),
    }
    return {
      exitCode: 1,
      data: errObj,
      text: flags.json ? JSON.stringify(errObj, null, 2) : `Error [${errObj.code}]: ${errObj.message}`,
    }
  }
}

function formatHumanSummary(cmd, sub, data) {
  if (!data || typeof data !== 'object') return String(data)
  if (cmd === 'setup') {
    const lines = [
      data.dryRun
        ? `Setup Preview (${data.mode}, channel=${data.channel ?? 'stable'})`
        : (data.ok === false
          ? `Setup Incomplete (${data.mode}, channel=${data.channel ?? 'stable'}): ${data.message ?? data.code ?? 'error'}`
          : `Setup Complete (${data.mode}, channel=${data.channel ?? 'stable'})`),
    ]
    const inst = data.instance ?? data.plannedInstance
    if (inst) {
      lines.push(`Instance: ${inst.displayName} (${inst.id}) | Profile: ${data.profile?.name ?? inst.profileName}`)
      lines.push(`DSH Version: ${data.installation?.version ?? inst.version ?? 'latest'} (channel: ${data.channel ?? inst.channel ?? 'stable'})`)
      if (inst.mode === 'web' && (inst.launchConfig?.port || inst.port)) {
        const h = inst.launchConfig?.host ?? inst.host ?? '127.0.0.1'
        const p = inst.launchConfig?.port ?? inst.port
        lines.push(`Web Address: http://${h}:${p}`)
      }
    }
    const pluginAutoVal = data.settings?.autoUpgradePlugins ?? data.autoUpgradePlugins
    if (typeof pluginAutoVal === 'boolean') {
      lines.push(`Plugin Auto-Update (pre-start): ${pluginAutoVal ? 'enabled' : 'disabled'}`)
    }
    if (Array.isArray(data.steps)) {
      for (const s of data.steps) {
        const extra = [
          s.packageName ? s.packageName : '',
          s.version ? `v${s.version}` : '',
          s.pid ? `pid=${s.pid}` : '',
          typeof s.autoUpgradePlugins === 'boolean' ? (s.autoUpgradePlugins ? 'enabled' : 'disabled') : '',
        ].filter(Boolean).join(', ')
        lines.push(`- ${s.step}: ${s.status}${extra ? ` (${extra})` : ''}`)
      }
    }
    if (Array.isArray(data.nextSteps) && data.nextSteps.length > 0) {
      lines.push('Next steps:')
      for (const n of data.nextSteps) lines.push(`  ${n}`)
    }
    return lines.join('\n')
  }
  if (cmd === 'plugin' && sub === 'update-all') {
    if (data.skipped) {
      return `Plugin update-all skipped: ${data.reason ?? 'nothing to update'}`
    }
    const lines = [
      `Xiaoxing Plugin Update (${data.dryRun ? 'dry-run' : 'live'}): ${data.updated?.length ?? 0} updated, ${data.upToDate?.length ?? 0} up-to-date, ${data.failed?.length ?? 0} failed`,
    ]
    for (const u of data.updated ?? []) lines.push(`- [OK] ${u.packageName} (${u.spec})`)
    for (const cur of data.upToDate ?? []) lines.push(`- [UP-TO-DATE] ${cur.packageName} (${cur.sha ? cur.sha.slice(0, 8) : cur.spec})`)
    for (const f of data.failed ?? []) lines.push(`- [FAIL] ${f.packageName}: ${f.message}`)
    return lines.join('\n')
  }
  if (cmd === 'status' && data.status) {
    return [
      `Instance: ${data.instance.displayName} (${data.instance.id})`,
      `Mode / Profile: ${data.instance.mode} / ${data.profile?.name ?? 'unknown'}`,
      `DSH Version: ${data.installation?.version ?? 'unknown'}`,
      `Desired: ${data.status.desiredState} | Process: ${data.status.processState} | Health: ${data.status.healthState}`,
      `Reason: ${data.status.reason}`,
      `Autostart: ${data.autostart?.configured ? `enabled (${data.autostart.managerKind})` : 'disabled'}`,
    ].join('\n')
  }
  if (cmd === 'doctor' && (!sub || sub === 'check') && Array.isArray(data.findings)) {
    const lines = [
      `Diagnostics (${data.mode}) for ${data.instanceId ?? 'none'}: ${data.healthy ? 'HEALTHY' : 'ISSUES FOUND'} (${data.counts.checksPassed ?? 0}/${data.counts.checksTotal ?? 0} checks passed; ${data.counts.error} error, ${data.counts.warning} warning, ${data.counts.info} info)`,
    ]
    if (Array.isArray(data.checks) && data.checks.length > 0 && (data.mode === 'full' || data.findings.length === 0)) {
      for (const c of data.checks) {
        lines.push(`- [${String(c.status).toUpperCase()}] ${c.title}: ${c.detail}`)
      }
    }
    for (const f of data.findings) {
      lines.push(`- [${f.severity.toUpperCase()}] ${f.id}: ${f.title}`)
      lines.push(`  Advice: ${f.recommendation}${f.repairActionId ? ` (repair: ${f.repairActionId})` : ''}`)
    }
    return lines.join('\n')
  }
  return JSON.stringify(data, null, 2)
}

function parseYesNo(answer, defaultValue) {
  const clean = String(answer ?? '').trim().toLowerCase()
  if (!clean) return defaultValue
  if (['y', 'yes', '1', 'true', '是', '好', '开启'].includes(clean)) return true
  if (['n', 'no', '0', 'false', '否', '不', '关闭'].includes(clean)) return false
  return null
}

/**
 * Interactive guided installation wizard invoked by default from `install.sh` / `install.ps1`
 * (when attached to a terminal) or via `xiaoxing setup --interactive`.
 *
 * Guides the user through:
 * 1. Deployment mode (Web vs verified Desktop, auto-selecting Web when Desktop feed is unavailable)
 * 2. DSH release channel (正式版 stable -> latest/stable.yml vs 开发版 dev -> next/nightly.yml, or custom)
 * 3. Xiaoxing suite plugin combination (full 3-plugin suite / core gateway / custom / none)
 * 4. Plugin auto-update policy (pre-start check before launching instance; no resident daemon)
 * 5. Listening port (Web) & immediate start confirmation + optional dry-run preview
 */
export async function runSetupWizard(options = {}) {
  const flags = options.flags ?? {}
  const manager = options.manager ?? new GatewayManager({ stateDir: flags.stateDir })
  const write = options.write ?? (line => console.log(line))
  const fetchDistTags = options.fetchDistTags ?? fetchNpmDshDistTags

  let ownRl = null
  let ask = options.ask
  if (typeof ask !== 'function') {
    if (!process.stdin.isTTY) {
      const msg = 'Interactive setup requires a terminal (TTY). Run non-interactively instead, e.g.: xiaoxing setup --mode web --channel stable --plugins full --start'
      return {
        exitCode: 2,
        data: { ok: false, code: 'INTERACTIVE_TTY_REQUIRED', message: msg },
        text: msg,
      }
    }
    ownRl = createInterface({ input: process.stdin, output: process.stdout })
    ask = prompt => ownRl.question(prompt)
  }

  try {
    const caps = manager.platform.getCapabilities()
    const nodeCompat = checkNodeCompatibility(process.versions.node)
    const discovery = await manager.discoverExisting().catch(() => ({ discovered: [] }))
    const discoveredDesktop = (discovery.discovered ?? []).find(d => d.kind === 'desktop') ?? null
    const discoveredWeb = (discovery.discovered ?? []).find(d => d.kind === 'web-cli') ?? null
    const existingList = (await manager.store.isInitialized())
      ? (await manager.listInstances().catch(() => ({ instances: [] }))).instances
      : []

    write('')
    write('============================================================')
    write('  小星Bot 网关 · 交互式安装向导 (XiaoxingBot Setup Wizard)')
    write('============================================================')
    write(`当前系统: ${caps.platform}/${caps.arch} | Node.js: v${process.versions.node}${nodeCompat.compatible ? '' : ` (⚠ 建议 ${nodeCompat.requiredRange})`}`)
    if (discoveredDesktop || discoveredWeb) {
      const found = [
        discoveredDesktop ? `Desktop (${discoveredDesktop.version})` : null,
        discoveredWeb ? `Web CLI (${discoveredWeb.version})` : null,
      ].filter(Boolean).join(', ')
      write(`检测到已有 DSH 安装: ${found}`)
    }
    if (existingList.length > 0) {
      write(`已登记托管实例: ${existingList.map(i => `${i.id}(${i.mode})`).join(', ')}`)
    }

    // --- Step 1: Deployment mode ---
    let mode = flags.mode === 'desktop' ? 'desktop' : (flags.mode === 'web' ? 'web' : null)
    const desktopViable = Boolean(caps.desktopFeed?.verified || discoveredDesktop)
    if (!mode) {
      if (desktopViable) {
        write('')
        write('[1/5] 选择部署形态:')
        write('  1) Web 服务模式（推荐：自动安装管理 @deepseek-ai/dsh，本机 127.0.0.1 访问） [默认]')
        write(`  2) Desktop 桌面版（${discoveredDesktop ? `接入已有桌面版 ${discoveredDesktop.version}` : '官方校验安装包'}）`)
        while (!mode) {
          const ans = (await ask('请选择 [1-2，直接回车选 1]: ')).trim()
          if (!ans || ans === '1' || ans.toLowerCase() === 'web') mode = 'web'
          else if (ans === '2' || ans.toLowerCase() === 'desktop') mode = 'desktop'
          else write('  请输入 1 或 2。')
        }
      } else {
        mode = 'web'
        write('')
        write(`[1/5] 部署形态: 自动选择 Web 服务模式（${caps.platform}/${caps.arch} 无已验证官方桌面自动安装源）。`)
      }
    }

    // --- Step 2: DSH Release Channel (正式版 / 开发版) ---
    let channel = flags.channel === 'dev' ? 'dev' : (flags.channel === 'stable' ? 'stable' : null)
    let customVersion = flags.version
    let distTags = null
    if (mode === 'web' && !customVersion) {
      distTags = await fetchDistTags({ registry: flags.registry }).catch(() => null)
    }
    if (!channel && !customVersion) {
      const stableVerHint = mode === 'web'
        ? (distTags?.latest ? `，当前 ${distTags.latest}` : '')
        : '（官方 stable.yml）'
      const devVerHint = mode === 'web'
        ? (distTags?.next ? `，当前 ${distTags.next}` : '')
        : '（官方 nightly.yml）'
      write('')
      write('[2/5] 选择 DeepSeek Harness (DSH) 版本通道:')
      write(`  1) 正式版 (${DSH_RELEASE_CHANNELS.stable.id} -> ${mode === 'web' ? 'npm @latest' : 'stable.yml'}${stableVerHint}) [推荐/默认]`)
      write(`  2) 开发版 (${DSH_RELEASE_CHANNELS.dev.id} -> ${mode === 'web' ? 'npm @next' : 'nightly.yml'}${devVerHint}，兼容当前小星插件 ^0.3.0-rc.4)`)
      write('  3) 手动指定版本号 / dist-tag（如 0.3.0-rc.5 或 alpha）')
      while (!channel && !customVersion) {
        const ans = (await ask('请选择 [1-3，直接回车选 1]: ')).trim()
        if (!ans || ans === '1' || ans.toLowerCase() === 'stable') {
          channel = 'stable'
        } else if (ans === '2' || ans.toLowerCase() === 'dev' || ans.toLowerCase() === 'next') {
          channel = 'dev'
        } else if (ans === '3') {
          const rawVer = (await ask('请输入目标 DSH 版本号或标签（直接回车返回重选）: ')).trim()
          if (!rawVer) continue
          const resolvedTagVer = rawVer === 'alpha' && distTags?.alpha ? distTags.alpha : rawVer
          const isKnownIncompat = rawVer === 'alpha' || (checkDshCompatibility(resolvedTagVer, '^0.3.0-rc.4').compatible === false && /^\d+\.\d+\.\d+/u.test(resolvedTagVer))
          if (isKnownIncompat) {
            write(`  ⚠ 提示：所选版本 "${rawVer}"${resolvedTagVer !== rawVer ? ` (${resolvedTagVer})` : ''} 可能不满足当前小星插件的 engines.dsh (^0.3.0-rc.4)，安装小星插件时可能被版本门禁拒绝。`)
            const proceed = parseYesNo(await ask('  仍要使用此版本吗？[y/N]: '), false)
            if (!proceed) continue
          }
          customVersion = rawVer
          channel = rawVer.includes('alpha') || rawVer === 'next' || rawVer === 'nightly' ? 'dev' : 'stable'
        } else {
          write('  请输入 1、2 或 3。')
        }
      }
    }
    if (!channel) channel = 'stable'

    // --- Step 3: Xiaoxing Suite Plugin Combination ---
    let selectedPlugins = null
    if (flags.plugins !== undefined) {
      selectedPlugins = resolvePluginSelection(flags.plugins, { skipGateway: flags.skipGateway })
    } else if (flags.skipGateway) {
      selectedPlugins = []
    } else {
      write('')
      write('[3/5] 选择需要安装的小星插件组合（仅 @xiaoxing/* 套件，通过官方 dsh plugin add 安装）:')
      write('  1) 完整小星套件（推荐）：小星网关 + 人格管理 + 第三方 API 管理 [默认]')
      for (const entry of XIAOXING_SUITE_CATALOG) {
        write(`       · ${entry.title.zh} (${entry.packageName}) — ${entry.description.zh}`)
      }
      write('  2) 仅核心网关：@xiaoxing/gateway')
      write('  3) 自定义勾选小星三件套（逐个选择）')
      write('  4) 暂不安装插件（仅部署 DSH 宿主）')
      while (!selectedPlugins) {
        const ans = (await ask('请选择 [1-4，直接回车选 1]: ')).trim()
        if (!ans || ans === '1' || ans.toLowerCase() === 'full') {
          selectedPlugins = resolvePluginSelection('full')
        } else if (ans === '2' || ans.toLowerCase() === 'core') {
          selectedPlugins = resolvePluginSelection('core')
        } else if (ans === '4' || ans.toLowerCase() === 'none') {
          selectedPlugins = []
        } else if (ans === '3' || ans.toLowerCase() === 'custom') {
          const chosen = []
          for (const entry of XIAOXING_SUITE_CATALOG) {
            let yn = null
            while (yn === null) {
              yn = parseYesNo(await ask(`  安装 ${entry.title.zh} (${entry.packageName})？[Y/n]: `), true)
              if (yn === null) write('    请输入 y 或 n。')
            }
            if (yn) chosen.push(entry.packageName)
          }
          selectedPlugins = chosen
        } else {
          write('  请输入 1、2、3 或 4。')
        }
      }
    }

    // --- Step 4: Plugin Auto-Update Policy (Pre-Start Check) ---
    let autoUpdatePlugins = typeof flags.autoUpdatePlugins === 'boolean' ? flags.autoUpdatePlugins : null
    if (autoUpdatePlugins === null) {
      write('')
      write('[4/5] 是否开启小星插件自动更新？')
      write('  说明：开启后仅在每次通过 xiaoxing 启动实例前自动检查更新已安装的 @xiaoxing/* 插件')
      write('        （带配置快照与回退保护，离线失败不阻塞启动；无常驻守护进程，也不会自动升级 DSH 本体）。')
      while (autoUpdatePlugins === null) {
        autoUpdatePlugins = parseYesNo(await ask('开启实例启动前插件自动更新？[y/N，直接回车关闭]: '), false)
        if (autoUpdatePlugins === null) write('  请输入 y 或 n。')
      }
    }

    // --- Step 5: Port & Immediate Start ---
    let port = flags.port ? Number(flags.port) : 3480
    if (mode === 'web' && !flags.port) {
      write('')
      while (true) {
        const rawPort = (await ask(`[5/5] Web 本机回环监听端口 (127.0.0.1，直接回车默认 ${port}): `)).trim()
        if (!rawPort) break
        const num = Number(rawPort)
        if (Number.isInteger(num) && num >= 1024 && num <= 65535) {
          port = num
          break
        }
        write('  请输入 1024–65535 之间的有效整数端口。')
      }
    } else {
      write('')
      write(`[5/5] 启动设置（${mode === 'web' ? `127.0.0.1:${port}` : 'Desktop 桌面版'}）`)
    }

    let startNow = flags.start ? true : null
    if (startNow === null) {
      while (startNow === null) {
        startNow = parseYesNo(await ask('安装完成后立即启动 DSH 实例？[Y/n，直接回车立即启动]: '), true)
        if (startNow === null) write('  请输入 y 或 n。')
      }
    }

    // --- Summary & Confirmation ---
    const channelLabel = customVersion
      ? `自定义版本 (${customVersion})`
      : (channel === 'dev'
        ? `开发版 (dev -> ${mode === 'web' ? `npm @next${distTags?.next ? `, ${distTags.next}` : ''}` : 'nightly.yml'})`
        : `正式版 (stable -> ${mode === 'web' ? `npm @latest${distTags?.latest ? `, ${distTags.latest}` : ''}` : 'stable.yml'})`)

    write('')
    write('==================== 安装配置确认 ====================')
    write(`  部署形态     : ${mode === 'web' ? `Web 服务模式 (http://127.0.0.1:${port})` : 'Desktop 桌面版'}`)
    write(`  DSH 版本通道 : ${channelLabel}`)
    write(`  安装插件组合 : ${selectedPlugins.length > 0 ? selectedPlugins.join(', ') : '（无，仅安装 DSH 宿主）'}`)
    write(`  插件自动更新 : ${autoUpdatePlugins ? '开启（实例启动前自动检查更新）' : '关闭（仅手动更新）'}`)
    write(`  安装后启动   : ${startNow ? '是' : '否'}`)
    write('======================================================')

    let runDryFirst = Boolean(flags.dryRun)
    if (!flags.yes && !flags.dryRun) {
      let decision = null
      while (!decision) {
        const confirmAns = (await ask('确认开始安装？[Y=开始安装 / d=仅预览(dry-run) / n=取消，直接回车开始]: ')).trim().toLowerCase()
        if (!confirmAns || confirmAns === 'y' || confirmAns === 'yes') decision = 'apply'
        else if (confirmAns === 'd' || confirmAns === 'dry' || confirmAns === 'dry-run') decision = 'dry-run'
        else if (confirmAns === 'n' || confirmAns === 'no' || confirmAns === 'q') decision = 'cancel'
        else write('  请输入 Y、d 或 n。')
      }
      if (decision === 'cancel') {
        write('已取消安装。随时可运行 `xiaoxing setup --interactive` 重新启动安装向导。')
        return { exitCode: 0, cancelled: true, data: { ok: true, cancelled: true }, text: '' }
      }
      runDryFirst = decision === 'dry-run'
    }

    const setupParams = {
      mode,
      channel,
      version: customVersion,
      instanceId: flags.id || flags.instance,
      displayName: flags.displayName,
      profileName: flags.profile,
      dshHome: flags.dshHome,
      installDir: flags.installDir,
      host: flags.host || '127.0.0.1',
      port,
      plugins: selectedPlugins,
      gatewaySpec: flags.gatewaySpec,
      autoUpdatePlugins,
      start: startNow,
      manifestPath: flags.manifest,
      offlineDir: flags.offlineDir,
      registry: flags.registry,
    }

    if (runDryFirst) {
      const preview = await manager.bootstrapSetup({ ...setupParams, dryRun: true })
      write('')
      write(formatHumanSummary('setup', undefined, preview))
      if (flags.dryRun) {
        return { exitCode: preview.ok ? 0 : 1, data: preview, text: '' }
      }
      const proceedReal = parseYesNo(await ask('\n预览完成，是否立即执行真实安装？[y/N]: '), false)
      if (!proceedReal) {
        write('已仅完成预览，未改动任何文件。')
        return { exitCode: 0, cancelled: true, data: preview, text: '' }
      }
    }

    write('')
    write('正在执行安装，请稍候…')
    const result = await manager.bootstrapSetup({ ...setupParams, dryRun: false })
    write('')
    write(formatHumanSummary('setup', undefined, result))
    return {
      exitCode: result.ok ? 0 : 1,
      data: result,
      text: '',
    }
  } finally {
    if (ownRl) ownRl.close()
  }
}

async function runInteractiveMenu(stateDir) {
  const manager = new GatewayManager({ stateDir })
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    while (true) {
      console.log('\n=== XiaoxingBot Gateway V1 — Local Suite Manager ===')
      console.log('1) Guided installation wizard (DSH channel + Xiaoxing plugin suite + auto-update)')
      console.log('2) Discover existing DSH installations')
      console.log('3) List instances')
      console.log('4) Show instance status')
      console.log('5) Run full diagnostics')
      console.log('6) Inspect offline command config')
      console.log('7) List backups / tasks / recent logs')
      console.log('0) Exit')
      const choice = (await rl.question('\nSelect an option [0-7]: ')).trim()
      if (choice === '0' || choice.toLowerCase() === 'q') break
      if (choice === '1') {
        await runSetupWizard({
          manager,
          ask: prompt => rl.question(prompt),
          write: line => console.log(line),
        })
        continue
      }
      const mapping = {
        '2': ['discover'],
        '3': ['instance', 'list'],
        '4': ['status'],
        '5': ['doctor', 'check', '--full'],
        '6': ['commands', 'list'],
        '7': ['logs', '--limit', '20'],
      }
      const cmdArgs = mapping[choice]
      if (!cmdArgs) {
        console.log('Unknown selection.')
        continue
      }
      const res = await runCliCommand(cmdArgs, { manager })
      console.log('\n' + res.text)
    }
  } finally {
    rl.close()
  }
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const argv = process.argv.slice(2)
  const res = await runCliCommand(argv, { interactiveTty: Boolean(process.stdin.isTTY && process.stdout.isTTY) })
  if (res.needsSetupWizard) {
    const wizRes = await runSetupWizard({ flags: res.flags })
    if (wizRes.text) console.log(wizRes.text)
    process.exit(wizRes.exitCode)
  }
  if (res.needsInteractiveMenu && process.stdin.isTTY && process.stdout.isTTY) {
    const parsed = parseCliArgs(argv)
    await runInteractiveMenu(parsed.flags.stateDir)
    process.exit(0)
  }
  console.log(res.text)
  process.exit(res.exitCode)
}
