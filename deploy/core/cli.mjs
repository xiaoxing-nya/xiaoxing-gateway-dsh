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
  setup [--mode web|desktop] [--version <ver>] [--gateway-spec <spec>] [--start]
                                            One-command setup from zero (install DSH + register + @xiaoxing/gateway)
  init                                      Initialize standalone manager state store
  discover                                  Discover existing DSH Desktop/Web installations (read-only)
  instance list                             List registered instances
  instance add --mode <web|desktop> ...     Register or adopt an instance
  instance select <id>                      Set default instance for read-only commands
  status                                    Show desired, process/service, and health status
  start | stop | restart                    Manage instance lifecycle
  autostart status                          Inspect OS autostart registration & capabilities
  autostart enable [--scope login|boot] [--crash-recovery os-managed|none]
  autostart disable                         Disable managed OS autostart
  autostart repair                          Re-register managed OS autostart entry
  dsh impact                                Preview affected instances for the shared Installation
  dsh install|upgrade|set-version|rollback|uninstall [--version <ver>]
                                            Manage DSH host installation (CLI-only, never exposed in UI)
  plugin install|update|rollback|uninstall <@xiaoxing/pkg> [--spec <spec>]
                                            Manage Xiaoxing suite plugins via official DSH CLI
  commands list|conflicts                   Inspect profile command config offline (marks live status unknown)
  doctor check [--full]                     Run on-demand diagnostics
  doctor repair <repairActionId>            Preview (--dry-run) or execute matched safe repair
  doctor report                             Print redacted diagnostic report
  backup create [--reason <text>]           Create scoped config backup (excludes user data)
  backup list                               List available snapshots
  backup restore <snapshotId>               Restore scoped config snapshot (preserves user data)
  task list | task status <taskId>          Inspect persisted one-shot external tasks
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
    instance: undefined,
    stateDir: undefined,
    offlineDir: undefined,
    manifest: undefined,
    mode: undefined,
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
  const [cmd, sub, arg3] = positionals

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
        data = await manager.bootstrapSetup({
          mode: flags.mode === 'desktop' ? 'desktop' : 'web',
          version: flags.version || 'latest',
          instanceId: flags.id || flags.instance,
          displayName: flags.displayName,
          profileName: flags.profile,
          dshHome: flags.dshHome,
          installDir: flags.installDir,
          host: flags.host || '127.0.0.1',
          port: flags.port ? Number(flags.port) : 3480,
          gatewaySpec: flags.gatewaySpec,
          skipGateway: flags.skipGateway,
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
        } else if (['install', 'upgrade', 'set-version', 'rollback', 'uninstall'].includes(sub)) {
          data = await manager.applyDshVersionOperation({
            operation: sub,
            instanceId: flags.instance,
            targetVersion: flags.version,
            manifestPath: flags.manifest,
            offlineDir: flags.offlineDir,
            registry: flags.registry,
            dryRun: flags.dryRun,
          })
        } else {
          throw new Error(`Unknown dsh subcommand: ${sub ?? '(missing)'}`)
        }
        break
      }
      case 'plugin': {
        if (!['install', 'update', 'rollback', 'uninstall'].includes(sub) || !arg3) {
          throw new Error('Usage: plugin <install|update|rollback|uninstall> <@xiaoxing/pkg> [--spec <spec>]')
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
        ? `Setup Preview (${data.mode})`
        : `Setup Complete (${data.mode})`,
    ]
    const inst = data.instance ?? data.plannedInstance
    if (inst) {
      lines.push(`Instance: ${inst.displayName} (${inst.id}) | Profile: ${data.profile?.name ?? inst.profileName}`)
      lines.push(`DSH Version: ${data.installation?.version ?? inst.version ?? 'latest'}`)
    }
    if (Array.isArray(data.steps)) {
      for (const s of data.steps) {
        lines.push(`- ${s.step}: ${s.status}${s.version ? ` (${s.version})` : ''}${s.pid ? ` (pid=${s.pid})` : ''}`)
      }
    }
    if (Array.isArray(data.nextSteps) && data.nextSteps.length > 0) {
      lines.push('Next steps:')
      for (const n of data.nextSteps) lines.push(`  ${n}`)
    }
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

async function runInteractiveMenu(stateDir) {
  const manager = new GatewayManager({ stateDir })
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    while (true) {
      console.log('\n=== XiaoxingBot Gateway V1 — Local Suite Manager ===')
      console.log('1) Setup from scratch (Web CLI + @xiaoxing/gateway, dry-run preview)')
      console.log('2) Discover existing DSH installations')
      console.log('3) List instances')
      console.log('4) Show instance status')
      console.log('5) Run full diagnostics')
      console.log('6) Inspect offline command config')
      console.log('7) List backups / tasks / recent logs')
      console.log('0) Exit')
      const choice = (await rl.question('\nSelect an option [0-7]: ')).trim()
      if (choice === '0' || choice.toLowerCase() === 'q') break
      const mapping = {
        '1': ['setup', '--mode', 'web', '--dry-run'],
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
  const res = await runCliCommand(argv)
  if (res.needsInteractiveMenu && process.stdin.isTTY && process.stdout.isTTY) {
    const parsed = parseCliArgs(argv)
    await runInteractiveMenu(parsed.flags.stateDir)
    process.exit(0)
  }
  console.log(res.text)
  process.exit(res.exitCode)
}
