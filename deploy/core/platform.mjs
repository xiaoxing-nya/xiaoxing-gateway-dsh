/**
 * Cross-platform OS adapter for Windows, Linux, and macOS.
 *
 * Covers:
 * - Platform / architecture / privilege / GUI-session capability detection
 * - Read-only discovery of existing DSH installations (Web CLI & official Desktop)
 * - Verified process inspection (`/proc/<pid>` on Linux, `ps` on macOS, CIM on Windows)
 * - Live process start / graceful stop with ownership checks & log redirection
 * - Native OS autostart definition rendering, live verification, and honest container/systemd-offline handling
 * - Official `dsh plugin --profile <name>` CLI invocation (including Desktop bundled CLI carrier)
 *
 * Never spawns a resident daemon or polling monitor.
 * @module deploy/core/platform
 */

import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { mkdir, open, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { isPidAlive, pathExists, readJsonSafe } from './fs-atomic.mjs'
import { isShellWrapperProcess, verifyProcessOwnership } from './process-probe.mjs'
import { fetchDesktopFeedRelease, fetchNpmDshDistTags, verifyArtifactChecksum } from './release.mjs'

/**
 * Known official Desktop feed URLs verified from actual installations.
 * Platforms not verified on real hardware remain explicitly `null` (unverified).
 */
export const VERIFIED_DESKTOP_FEEDS = Object.freeze({
  'win32-x64': {
    verified: true,
    channel: 'stable',
    channels: Object.freeze({
      stable: 'stable.yml',
      dev: 'nightly.yml',
      nightly: 'nightly.yml',
    }),
    feedManifest: 'stable.yml',
    feedUrl: 'https://download.deepseek.com/dsh-desk/feeds/win-x64/',
    publisher: 'Hangzhou DeepSeek Artificial Intelligence Co., Ltd.',
    note: 'Verified from local Windows x64 DSH Desktop app-update.yml and live stable.yml / nightly.yml feeds.',
  },
  'darwin-arm64': {
    verified: false,
    channel: 'stable',
    feedUrl: null,
    note: 'macOS arm64 Desktop artifact availability requires verification on macOS or a supplied release manifest (--manifest / --offline-dir).',
  },
  'darwin-x64': {
    verified: false,
    channel: 'stable',
    feedUrl: null,
    note: 'macOS x64 Desktop artifact availability requires verification on macOS or a supplied release manifest.',
  },
  'linux-x64': {
    verified: false,
    channel: 'stable',
    feedUrl: null,
    note: 'Linux Desktop official artifact availability is unverified; Web service mode is supported on Linux.',
  },
})

function delay(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

/**
 * Decode Windows console output cleanly without GBK/OEM mojibake when native tools
 * (such as `schtasks.exe`, `sc.exe`, or `taskkill.exe`) emit non-UTF-8 codepage bytes.
 * @param {Buffer | Uint8Array | string | null | undefined} raw
 * @returns {string}
 */
export function decodeWindowsOutput(raw) {
  if (typeof raw === 'string') return raw
  if (!raw || !(raw instanceof Uint8Array)) return ''
  if (raw.byteLength === 0) return ''
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(raw)
  } catch {}
  for (const enc of ['gb18030', 'windows-1252']) {
    try {
      return new TextDecoder(enc, { fatal: false }).decode(raw)
    } catch {}
  }
  return Buffer.from(raw).toString('utf8')
}

function escapePowerShellSingleQuoted(value) {
  return String(value ?? '').replace(/'/gu, "''")
}

/**
 * Split a Windows Task Scheduler full task name such as `\XiaoxingBot\xiaoxing-dsh-win-web`
 * into `{ taskPath: '\\XiaoxingBot\\', leafName: 'xiaoxing-dsh-win-web' }`.
 * @param {string} unitName
 */
export function splitWindowsTaskName(unitName) {
  const normalized = String(unitName ?? '').replace(/\//gu, '\\').trim()
  const withLeading = normalized.startsWith('\\') ? normalized : `\\${normalized}`
  const idx = withLeading.lastIndexOf('\\')
  if (idx <= 0) {
    return { taskPath: '\\', leafName: withLeading.replace(/^\\/u, '') }
  }
  return {
    taskPath: withLeading.slice(0, idx + 1),
    leafName: withLeading.slice(idx + 1),
  }
}

/**
 * Build a UTF-8 PowerShell script that registers a current-user-scoped logon scheduled task
 * (`Interactive` / `Limited`) via the Windows Task Scheduler API so non-admin standard users
 * can enable login autostart without Administrator elevation (Windows acceptance F3).
 */
export function buildWindowsLogonTaskPowerShellScript({ unitName, launcherPath, description = 'XiaoxingBot Managed DSH Instance' }) {
  const { taskPath, leafName } = splitWindowsTaskName(unitName)
  return [
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$OutputEncoding = [Console]::OutputEncoding',
    "$ErrorActionPreference = 'Stop'",
    '$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name',
    `$action = New-ScheduledTaskAction -Execute '${escapePowerShellSingleQuoted(launcherPath)}'`,
    '$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user',
    '$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited',
    '$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew',
    `Register-ScheduledTask -TaskPath '${escapePowerShellSingleQuoted(taskPath)}' -TaskName '${escapePowerShellSingleQuoted(leafName)}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description '${escapePowerShellSingleQuoted(description)}' -Force | Out-Null`,
  ].join('; ')
}

function buildWindowsUnregisterTaskPowerShellScript(unitName) {
  const { taskPath, leafName } = splitWindowsTaskName(unitName)
  return [
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$OutputEncoding = [Console]::OutputEncoding',
    "$ErrorActionPreference = 'Stop'",
    `Unregister-ScheduledTask -TaskPath '${escapePowerShellSingleQuoted(taskPath)}' -TaskName '${escapePowerShellSingleQuoted(leafName)}' -Confirm:$false`,
  ].join('; ')
}

/**
 * Compute the exact non-protected Windows PIDs to terminate when stopping `targetPid`,
 * strictly excluding `selfPid`, every ancestor of `selfPid`, and any `runner.mjs` task process
 * so stopping a DSH host NEVER kills its own one-shot runner or invoking shell (Windows acceptance F1).
 *
 * @param {number} targetPid
 * @param {number} selfPid
 * @param {Array<{ pid: number, parentPid?: number, executablePath?: string, commandLine?: string }>} [processRows]
 */
export function selectWindowsStopTargets(targetPid, selfPid, processRows = []) {
  if (Number.isInteger(selfPid) && selfPid > 0 && targetPid === selfPid) {
    return {
      ok: false,
      refusedSelf: true,
      targetPid,
      protectedPids: [selfPid],
      childPids: [],
      stopPids: [],
      hasProtectedDescendant: true,
    }
  }
  const parentByPid = new Map()
  const childrenByPid = new Map()
  const runnerPids = new Set()
  for (const row of Array.isArray(processRows) ? processRows : []) {
    const pid = Number(row?.pid ?? row?.ProcessId)
    const parentPid = Number(row?.parentPid ?? row?.ParentProcessId ?? 0)
    if (!Number.isInteger(pid) || pid <= 0) continue
    if (Number.isInteger(parentPid) && parentPid > 0) {
      parentByPid.set(pid, parentPid)
      let list = childrenByPid.get(parentPid)
      if (!list) {
        list = []
        childrenByPid.set(parentPid, list)
      }
      list.push(pid)
    }
    const cmdLine = String(row?.commandLine ?? row?.CommandLine ?? '').replace(/\\/gu, '/')
    if (/(?:^|[\s/"'])(?:deploy\/core\/)?runner\.mjs(?:[\s"']|$)/iu.test(cmdLine)) {
      runnerPids.add(pid)
    }
  }

  const protectedPids = new Set()
  const markAncestorsProtected = startPid => {
    let cur = startPid
    let guard = 0
    while (Number.isInteger(cur) && cur > 0 && !protectedPids.has(cur) && guard < 128) {
      // If `targetPid` itself is an ancestor of `selfPid` (e.g. a fallback runner stopping the DSH host
      // that launched it), stop walking BEFORE `targetPid` so `targetPid` can still be terminated while
      // `selfPid` and every intermediate process below `targetPid` remain strictly protected!
      if (cur === targetPid) break
      protectedPids.add(cur)
      cur = parentByPid.get(cur) ?? 0
      guard += 1
    }
  }
  if (Number.isInteger(selfPid) && selfPid > 0) markAncestorsProtected(selfPid)
  for (const rPid of runnerPids) {
    if (rPid !== targetPid) protectedPids.add(rPid)
  }

  const childPids = []
  const visited = new Set([targetPid])
  let hasProtectedDescendant = false

  const collectDescendants = pid => {
    const kids = childrenByPid.get(pid) ?? []
    for (const kid of kids) {
      if (visited.has(kid)) continue
      visited.add(kid)
      if (protectedPids.has(kid)) {
        hasProtectedDescendant = true
        continue
      }
      collectDescendants(kid)
      childPids.push(kid)
    }
  }
  collectDescendants(targetPid)

  return {
    ok: true,
    refusedSelf: false,
    targetPid,
    protectedPids: [...protectedPids],
    childPids,
    stopPids: [...childPids, targetPid],
    hasProtectedDescendant,
  }
}

function quoteWindowsCmdToken(token) {
  const str = String(token ?? '')
  // Inside double quotes, cmd.exe treats spaces and & ^ | < > ( ) literally.
  // Escape embedded double quotes safely and wrap every token.
  return `"${str.replace(/"/gu, '""')}"`
}

/**
 * Safe `cmd.exe /d /s /c` fallback for `.cmd`/`.bat` files when no JS entrypoint can be resolved,
 * avoiding Node.js `shell: true` with arguments (DEP0190) and preserving spaces / `& ^ |` cleanly.
 * @param {string} exe
 * @param {string[]} args
 */
export function buildWindowsCmdFallbackLaunch(exe, args = []) {
  const inner = [quoteWindowsCmdToken(exe), ...(Array.isArray(args) ? args : []).map(quoteWindowsCmdToken)].join(' ')
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${inner}"`],
    shell: false,
    windowsVerbatimArguments: true,
    resolvedEntry: null,
  }
}

function resolvePreferredWindowsNodeExe(dshHome = null) {
  const resolvedHome = dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const managedNode = join(resolvedHome, 'xiaoxing', 'runtime', 'node', 'node.exe')
  if (typeof process.env.XIAOXING_NODE === 'string' && process.env.XIAOXING_NODE.trim() && existsSync(process.env.XIAOXING_NODE.trim())) {
    return process.env.XIAOXING_NODE.trim()
  }
  if (existsSync(managedNode)) return managedNode
  if (process.execPath && /^node(?:\.exe)?$/iu.test(basename(process.execPath))) {
    return process.execPath
  }
  return 'node.exe'
}

/**
 * Resolve `npm.cmd` directly to `[nodeExe, npm-cli.js, ...args]` on Windows so `npm install`
 * never triggers Node.js DEP0190 (`shell: true` with args). Falls back to `buildWindowsCmdFallbackLaunch`.
 * @param {string[]} npmArgs
 * @param {string | null} [envPath]
 * @param {string | null} [dshHome]
 */
export function resolveWindowsNpmDirectLaunch(npmArgs, envPath = null, dshHome = null) {
  const nodeExe = resolvePreferredWindowsNodeExe(dshHome)
  const candidateDirs = []
  if (nodeExe && nodeExe !== 'node.exe') candidateDirs.push(dirname(nodeExe))
  if (process.execPath) candidateDirs.push(dirname(process.execPath))
  for (const part of String(envPath ?? process.env.PATH ?? '').split(';')) {
    const trimmed = part.trim()
    if (trimmed) candidateDirs.push(trimmed)
  }
  for (const dir of [...new Set(candidateDirs)]) {
    const npmCli = join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (existsSync(npmCli)) {
      return {
        command: nodeExe,
        args: [npmCli, ...npmArgs],
        shell: false,
        windowsVerbatimArguments: false,
        resolvedEntry: npmCli,
      }
    }
  }
  return buildWindowsCmdFallbackLaunch('npm.cmd', npmArgs)
}

/**
 * Parse `systemctl [ --user ] is-system-running` stdout cleanly so error messages on stderr
 * (such as `Failed to connect to bus: No medium found`) never cause false positives.
 */
function parseSystemdRunningOutput(res) {
  if (!res || res.error) return false
  const firstToken = String(res.stdout ?? '').trim().toLowerCase().split(/\s+/u)[0] ?? ''
  return firstToken === 'running' || firstToken === 'degraded' || firstToken === 'starting'
}

/**
 * Detect whether Linux systemd is active for system scope (PID 1) or user scope (`systemctl --user` D-Bus).
 * System PID 1 can be `running` while `systemd --user` is unavailable (non-login shell / no linger / no user D-Bus).
 */
function detectSystemdRunning(platform, { user = false, execFn = null } = {}) {
  if (platform !== 'linux') return false
  try {
    const args = user ? ['--user', 'is-system-running'] : ['is-system-running']
    const res = typeof execFn === 'function'
      ? execFn('systemctl', args, { encoding: 'utf8', timeout: 3000 })
      : spawnSync('systemctl', args, { encoding: 'utf8', timeout: 3000 })
    return parseSystemdRunningOutput(res)
  } catch {
    return false
  }
}

/**
 * Build platform capability matrix honestly for the current OS & mode.
 * @param {{ platform?: string, arch?: string, isElevated?: boolean, hasGraphicalSession?: boolean, systemdRunning?: boolean, systemdUserRunning?: boolean, execCmd?: Function }} [env]
 */
export function describePlatformCapabilities(env = {}) {
  const platform = env.platform ?? process.platform
  const arch = env.arch ?? process.arch
  const isElevated = typeof env.isElevated === 'boolean' ? env.isElevated : detectElevation(platform)
  const hasGraphicalSession = typeof env.hasGraphicalSession === 'boolean'
    ? env.hasGraphicalSession
    : detectGraphicalSession(platform)
  const rawWinWrapper = env.windowsServiceWrapper !== undefined
    ? env.windowsServiceWrapper
    : (process.env.XIAOXING_WINDOWS_SERVICE_WRAPPER || null)
  const hasWinServiceWrapper = Boolean(typeof rawWinWrapper === 'string' && rawWinWrapper.trim() && (env.windowsServiceWrapper !== undefined || existsSync(rawWinWrapper.trim())))

  const desktopFeed = VERIFIED_DESKTOP_FEEDS[`${platform}-${arch}`] ?? {
    verified: false,
    feedUrl: null,
    note: `No verified official Desktop artifact feed for ${platform}-${arch}; supply --manifest or --offline-dir.`,
  }

  if (platform === 'win32') {
    return {
      platform,
      arch,
      isElevated,
      hasGraphicalSession,
      desktopFeed,
      autostart: {
        web: {
          supportedScopes: hasWinServiceWrapper ? ['login', 'boot'] : ['login'],
          loginManager: 'windows-task-scheduler',
          bootManager: hasWinServiceWrapper ? 'windows-service' : null,
          bootRequiresPrivilege: true,
          bootRequiresServiceWrapper: true,
          windowsServiceWrapper: hasWinServiceWrapper ? rawWinWrapper.trim() : null,
          bootUnavailableReason: hasWinServiceWrapper
            ? null
            : 'Windows boot services require a Win32 SCM service wrapper (set XIAOXING_WINDOWS_SERVICE_WRAPPER to WinSW/NSSM) plus Administrator privilege; plain Node.js/dsh.cmd cannot answer Windows SCM directly. Use login Task Scheduler instead.',
          crashRecoveryByScope: {
            login: { supported: false, mechanism: 'none', noteKey: 'win32_web_login', note: 'Windows Task Scheduler logon tasks launch at sign-in without continuous crash-restart supervision.' },
            boot: {
              supported: hasWinServiceWrapper,
              mechanism: hasWinServiceWrapper ? 'windows-service-recovery' : 'none',
              noteKey: 'win32_web_boot',
              note: hasWinServiceWrapper
                ? 'Windows Service Control Manager supports native failure restart actions (sc failure).'
                : 'Unavailable without a Win32 SCM service wrapper (XIAOXING_WINDOWS_SERVICE_WRAPPER).',
            },
          },
        },
        desktop: {
          supportedScopes: ['login'],
          loginManager: 'windows-task-scheduler',
          bootManager: null,
          requiresGraphicalSession: true,
          crashRecoveryByScope: {
            login: { supported: false, mechanism: 'none', noteKey: 'win32_desktop_login', note: 'Desktop relies on interactive user graphical session; OS does not auto-restart GUI apps.' },
          },
        },
      },
    }
  }

  if (platform === 'linux') {
    const canProbeLive = platform === process.platform || typeof env.execCmd === 'function'
    const systemdRunning = typeof env.systemdRunning === 'boolean'
      ? env.systemdRunning
      : (canProbeLive ? detectSystemdRunning(platform, { user: false, execFn: env.execCmd }) : true)
    const systemdUserRunning = typeof env.systemdUserRunning === 'boolean'
      ? env.systemdUserRunning
      : (typeof env.systemdRunning === 'boolean'
        ? env.systemdRunning
        : (canProbeLive ? detectSystemdRunning(platform, { user: true, execFn: env.execCmd }) : true))
    return {
      platform,
      arch,
      isElevated,
      hasGraphicalSession,
      systemdRunning,
      systemdUserRunning,
      desktopFeed,
      autostart: {
        web: {
          supportedScopes: ['login', 'boot'],
          loginManager: 'systemd-user',
          bootManager: 'systemd-system',
          bootRequiresPrivilege: true,
          systemdRunning,
          systemdUserRunning,
          crashRecoveryByScope: {
            login: {
              supported: systemdUserRunning,
              mechanism: systemdUserRunning ? 'systemd-restart-on-failure' : 'none',
              noteKey: systemdUserRunning ? 'linux_web_login_systemd' : 'linux_web_login_offline',
              note: systemdUserRunning
                ? 'systemd --user unit uses Restart=on-failure (user stop via systemctl stop is not treated as failure).'
                : (systemdRunning
                  ? 'systemd --user session D-Bus is unavailable in this environment (for example, non-login shell or user linger disabled); unit files can be rendered for preview, but live systemd --user supervision is unavailable.'
                  : 'systemd is offline in this environment (for example, inside a container without PID 1 systemd); unit files can be rendered for preview, but live systemd supervision is unavailable.'),
            },
            boot: {
              supported: systemdRunning,
              mechanism: systemdRunning ? 'systemd-restart-on-failure' : 'none',
              noteKey: systemdRunning ? 'linux_web_boot_systemd' : 'linux_web_boot_offline',
              note: systemdRunning
                ? 'systemd system unit uses Restart=on-failure (user stop via systemctl stop is not treated as failure).'
                : 'systemd is offline in this environment (container without PID 1 systemd); live boot-service activation is unavailable.',
            },
          },
        },
        desktop: {
          supportedScopes: hasGraphicalSession ? ['login'] : [],
          loginManager: 'xdg-autostart',
          bootManager: null,
          requiresGraphicalSession: true,
          crashRecoveryByScope: {
            login: { supported: false, mechanism: 'none', noteKey: 'linux_desktop_login', note: 'XDG desktop autostart starts once on graphical login without crash-restart supervision.' },
          },
        },
      },
    }
  }

  if (platform === 'darwin') {
    return {
      platform,
      arch,
      isElevated,
      hasGraphicalSession,
      desktopFeed,
      autostart: {
        web: {
          supportedScopes: ['login', 'boot'],
          loginManager: 'launchd-agent',
          bootManager: 'launchd-daemon',
          bootRequiresPrivilege: true,
          crashRecoveryByScope: {
            login: { supported: true, mechanism: 'launchd-keepalive-nonsuccess', noteKey: 'darwin_web_login', note: 'launchd LaunchAgent supports KeepAlive.SuccessfulExit=false so clean user stop is not restarted.' },
            boot: { supported: true, mechanism: 'launchd-keepalive-nonsuccess', noteKey: 'darwin_web_boot', note: 'launchd LaunchDaemon supports KeepAlive.SuccessfulExit=false.' },
          },
        },
        desktop: {
          supportedScopes: ['login'],
          loginManager: 'launchd-agent',
          bootManager: null,
          requiresGraphicalSession: true,
          crashRecoveryByScope: {
            login: { supported: false, mechanism: 'none', noteKey: 'darwin_desktop_login', note: 'macOS GUI Desktop launchd agent runs on user login without forced restart after user quit.' },
          },
        },
      },
    }
  }

  return {
    platform,
    arch,
    isElevated,
    hasGraphicalSession,
    desktopFeed,
    autostart: {
      web: { supportedScopes: [], loginManager: null, bootManager: null, bootRequiresPrivilege: false, crashRecoveryByScope: {} },
      desktop: { supportedScopes: [], loginManager: null, bootManager: null, requiresGraphicalSession: true, crashRecoveryByScope: {} },
    },
  }
}

function detectElevation(platform) {
  if (platform !== 'win32' && typeof process.getuid === 'function') {
    return process.getuid() === 0
  }
  if (platform === 'win32') {
    try {
      const res = spawnSync('net', ['session'], { encoding: 'utf8', timeout: 2000, windowsHide: true })
      return res.status === 0
    } catch {
      return false
    }
  }
  return false
}

function detectGraphicalSession(platform) {
  if (platform === 'win32' || platform === 'darwin') return true
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
}

function formatSystemdEnv(key, value) {
  const escaped = String(value).replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')
  return `Environment="${key}=${escaped}"`
}

function resolveAutostartEnv({ instance, profile, platform, stateDir = null, nodePath = null }) {
  const samePlatform = platform === process.platform
  const resolvedStateDir = typeof stateDir === 'string' && stateDir.trim()
    ? stateDir.trim()
    : (samePlatform && typeof process.env.XIAOXING_GATEWAY_STATE_DIR === 'string' && process.env.XIAOXING_GATEWAY_STATE_DIR.trim()
      ? process.env.XIAOXING_GATEWAY_STATE_DIR.trim()
      : null)
  const resolvedNodePath = typeof nodePath === 'string' && nodePath.trim()
    ? nodePath.trim()
    : (samePlatform && typeof process.env.XIAOXING_NODE === 'string' && process.env.XIAOXING_NODE.trim()
      ? process.env.XIAOXING_NODE.trim()
      : null)
  const xNodeDir = resolvedNodePath ? dirname(resolvedNodePath) : null
  const currentNodeDir = samePlatform && process.execPath && /^node(?:\.exe)?$/iu.test(basename(process.execPath))
    ? dirname(process.execPath)
    : null
  const customEnv = []
  if (instance?.launchConfig?.env && typeof instance.launchConfig.env === 'object') {
    for (const [k, v] of Object.entries(instance.launchConfig.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(k)) continue
      if (typeof v !== 'string' || /[\r\n\0]/u.test(v)) continue
      if (['DSH_HOME', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'XIAOXING_GATEWAY_INSTANCE_ID', 'XIAOXING_GATEWAY_STATE_DIR', 'XIAOXING_NODE', 'PATH'].includes(k)) continue
      customEnv.push([k, v])
    }
  }
  return { resolvedStateDir, resolvedNodePath, xNodeDir, currentNodeDir, customEnv }
}

/**
 * Generate the native OS autostart unit/task definition for an instance (pure, testable, previewable).
 * @param {{ instance: object, installation: object, profile: object, platform?: string, stateDir?: string | null, nodePath?: string | null, homeDir?: string | null }} params
 */
export function renderAutostartDefinition({ instance, installation, profile, platform = process.platform, stateDir = null, nodePath = null, homeDir = null }) {
  const resolvedHomeDir = typeof homeDir === 'string' && homeDir.trim() ? homeDir.trim() : homedir()
  const scope = instance.autostartPolicy?.scope ?? 'login'
  const unitName = instance.autostartPolicy?.unitName || `xiaoxing-dsh-${instance.id.replace(/[^a-zA-Z0-9_-]/gu, '-')}`
  const crashRecovery = instance.autostartPolicy?.crashRecovery === 'os-managed'
  const launchArgs = buildInstanceLaunchArgs(instance, profile)
  const exe = installation.executablePath || installation.cliPath || 'dsh'
  const { resolvedStateDir, resolvedNodePath, xNodeDir, currentNodeDir, customEnv } = resolveAutostartEnv({
    instance,
    profile,
    platform,
    stateDir,
    nodePath,
  })

  if (platform === 'linux') {
    const isBoot = scope === 'boot'
    const execStart = [exe, ...launchArgs].map(quotePosixArg).join(' ')
    const managedNodeBin = join(profile.dshHome, 'xiaoxing', 'runtime', 'node', 'bin')
    const exeDir = dirname(exe)
    const stdDirs = ['/usr/local/bin', '/usr/bin', '/bin']
    const pathEntries = [
      xNodeDir,
      managedNodeBin,
      ...(exeDir && !stdDirs.includes(exeDir) ? [exeDir] : []),
      ...(currentNodeDir && !stdDirs.includes(currentNodeDir) ? [currentNodeDir] : []),
      ...stdDirs,
    ].filter((v, idx, arr) => v && arr.indexOf(v) === idx)
    const envLines = [
      formatSystemdEnv('DSH_HOME', profile.dshHome),
      ...(profile?.name ? [formatSystemdEnv('DSH_PROFILE', profile.name)] : []),
      ...(profile?.profileDir ? [formatSystemdEnv('DSH_PROFILE_DIR', profile.profileDir)] : []),
      ...(instance?.id ? [formatSystemdEnv('XIAOXING_GATEWAY_INSTANCE_ID', instance.id)] : []),
      ...(resolvedStateDir ? [formatSystemdEnv('XIAOXING_GATEWAY_STATE_DIR', resolvedStateDir)] : []),
      ...(resolvedNodePath ? [formatSystemdEnv('XIAOXING_NODE', resolvedNodePath)] : []),
      ...customEnv.map(([k, v]) => formatSystemdEnv(k, v)),
      formatSystemdEnv('PATH', pathEntries.join(':')),
    ]
    const unitText = [
      '[Unit]',
      `Description=Xiaoxing Managed DSH Instance (${instance.displayName})`,
      'After=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      ...envLines,
      `ExecStart=${execStart}`,
      `Restart=${crashRecovery ? 'on-failure' : 'no'}`,
      ...(crashRecovery ? ['RestartSec=5'] : []),
      '',
      '[Install]',
      `WantedBy=${isBoot ? 'multi-user.target' : 'default.target'}`,
      '',
    ].join('\n')
    const targetPath = isBoot
      ? `/etc/systemd/system/${unitName}.service`
      : join(resolvedHomeDir, '.config', 'systemd', 'user', `${unitName}.service`)
    return {
      managerKind: isBoot ? 'systemd-system' : 'systemd-user',
      unitName: `${unitName}.service`,
      targetPath,
      requiresPrivilege: isBoot,
      content: unitText,
      commandPreview: isBoot
        ? `systemctl daemon-reload && systemctl enable ${unitName}.service`
        : `systemctl --user daemon-reload && systemctl --user enable ${unitName}.service`,
    }
  }

  if (platform === 'darwin') {
    const isBoot = scope === 'boot'
    const label = `my.luoli.xiaoxing.dsh.${instance.id.replace(/[^a-zA-Z0-9_-]/gu, '-')}`
    const plistArgs = [exe, ...launchArgs].map(a => `    <string>${escapeXml(a)}</string>`).join('\n')
    const managedNodeBin = join(profile.dshHome, 'xiaoxing', 'runtime', 'node', 'bin')
    const exeDir = dirname(exe)
    const stdDirs = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
    const pathEntries = [
      xNodeDir,
      managedNodeBin,
      ...(exeDir && !stdDirs.includes(exeDir) ? [exeDir] : []),
      ...(currentNodeDir && !stdDirs.includes(currentNodeDir) ? [currentNodeDir] : []),
      ...stdDirs,
    ].filter((v, idx, arr) => v && arr.indexOf(v) === idx)
    const plistEnvEntries = [
      ['DSH_HOME', profile.dshHome],
      ...(profile?.name ? [['DSH_PROFILE', profile.name]] : []),
      ...(profile?.profileDir ? [['DSH_PROFILE_DIR', profile.profileDir]] : []),
      ...(instance?.id ? [['XIAOXING_GATEWAY_INSTANCE_ID', instance.id]] : []),
      ...(resolvedStateDir ? [['XIAOXING_GATEWAY_STATE_DIR', resolvedStateDir]] : []),
      ...(resolvedNodePath ? [['XIAOXING_NODE', resolvedNodePath]] : []),
      ...customEnv,
      ['PATH', pathEntries.join(':')],
    ]
    const plistEnvLines = plistEnvEntries.flatMap(([k, v]) => [
      `    <key>${escapeXml(k)}</key>`,
      `    <string>${escapeXml(v)}</string>`,
    ])
    const keepAliveBlock = crashRecovery
      ? '  <key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>\n'
      : ''
    const plist = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key>',
      `  <string>${escapeXml(label)}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      plistArgs,
      '  </array>',
      '  <key>EnvironmentVariables</key>',
      '  <dict>',
      ...plistEnvLines,
      '  </dict>',
      '  <key>RunAtLoad</key>',
      '  <true/>',
      ...(keepAliveBlock ? [keepAliveBlock.trimEnd()] : []),
      '</dict>',
      '</plist>',
      '',
    ].join('\n')
    const targetPath = isBoot
      ? `/Library/LaunchDaemons/${label}.plist`
      : join(resolvedHomeDir, 'Library', 'LaunchAgents', `${label}.plist`)
    return {
      managerKind: isBoot ? 'launchd-daemon' : 'launchd-agent',
      unitName: label,
      targetPath,
      requiresPrivilege: isBoot,
      content: plist,
      commandPreview: `launchctl bootstrap ${isBoot ? 'system' : 'gui/$UID'} ${targetPath}`,
    }
  }

  // Windows
  const isBoot = scope === 'boot' && instance.mode === 'web'
  if (isBoot) {
    const wrapperPath = typeof process.env.XIAOXING_WINDOWS_SERVICE_WRAPPER === 'string' && process.env.XIAOXING_WINDOWS_SERVICE_WRAPPER.trim()
      ? process.env.XIAOXING_WINDOWS_SERVICE_WRAPPER.trim()
      : null
    const binPath = wrapperPath
      ? `"${wrapperPath}" "${exe}" ${launchArgs.map(a => `"${a}"`).join(' ')}`.trim()
      : `"${exe}" ${launchArgs.map(a => `"${a}"`).join(' ')}`.trim()
    return {
      managerKind: 'windows-service',
      unitName,
      targetPath: `Service:${unitName}`,
      requiresPrivilege: true,
      requiresServiceWrapper: true,
      serviceWrapperPath: wrapperPath,
      content: binPath,
      commandPreview: crashRecovery
        ? `sc.exe create "${unitName}" binPath= "${binPath}" start= auto && sc.exe failure "${unitName}" reset= 86400 actions= restart/5000/restart/15000/restart/30000`
        : `sc.exe create "${unitName}" binPath= "${binPath}" start= auto`,
    }
  }
  const taskName = `\\XiaoxingBot\\${unitName}`
  const taskArgs = launchArgs.join(' ')
  const launcherPath = join(profile.dshHome, 'xiaoxing', 'gateway', 'autostart', `${unitName}.cmd`)
  const managedNodeDir = join(profile.dshHome, 'xiaoxing', 'runtime', 'node')
  const directWin = instance.mode === 'web' ? resolveWindowsDirectLaunch(exe, launchArgs, profile.dshHome) : { command: exe, args: launchArgs }
  const launchLine = instance.mode === 'web'
    ? `"${directWin.command}" ${directWin.args.map(a => `"${a}"`).join(' ')}`.trim()
    : `start "" "${exe}" ${launchArgs.map(a => `"${a}"`).join(' ')}`.trim()
  const winPathEntries = [xNodeDir, managedNodeDir, dirname(exe), currentNodeDir]
    .filter((v, idx, arr) => v && arr.indexOf(v) === idx)
  const launcherScript = [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal',
    `set "DSH_HOME=${profile.dshHome}"`,
    `set "DSH_PROFILE=${profile.name}"`,
    `set "DSH_PROFILE_DIR=${profile.profileDir}"`,
    `set "XIAOXING_GATEWAY_INSTANCE_ID=${instance.id}"`,
    ...(resolvedStateDir ? [`set "XIAOXING_GATEWAY_STATE_DIR=${resolvedStateDir}"`] : []),
    ...(resolvedNodePath ? [`set "XIAOXING_NODE=${resolvedNodePath}"`] : []),
    ...customEnv.map(([k, v]) => `set "${k}=${v}"`),
    `set "PATH=${winPathEntries.join(';')};%PATH%"`,
    launchLine,
    '',
  ].join('\r\n')
  return {
    managerKind: 'windows-task-scheduler',
    unitName: taskName,
    targetPath: `TaskScheduler:${taskName}`,
    launcherPath,
    launcherScript,
    requiresPrivilege: false,
    content: JSON.stringify({ taskName, launcherPath, executable: exe, arguments: taskArgs, dshHome: profile.dshHome }, null, 2),
    commandPreview: `Register-ScheduledTask -TaskPath "\\XiaoxingBot\\" -TaskName "${unitName}" -AtLogOn (CurrentUser, Interactive/Limited) -> "${launcherPath}"`,
  }
}

/**
 * Build DSH CLI launch arguments for a Web or Desktop instance.
 * Web defaults to loopback only (127.0.0.1) per handoff §4.
 * @param {object} instance
 * @param {object} profile
 * @returns {string[]}
 */
export function buildInstanceLaunchArgs(instance, profile) {
  if (instance.mode === 'desktop') {
    return Array.isArray(instance.launchConfig?.extraArgs) ? [...instance.launchConfig.extraArgs] : []
  }
  const args = ['--profile', profile.name]
  const host = instance.launchConfig?.host || '127.0.0.1'
  const port = instance.launchConfig?.port
  args.push('--host', String(host))
  if (Number.isInteger(port) && port > 0) {
    args.push('--port', String(port))
  }
  if (instance.launchConfig?.openBrowser === false) {
    args.push('--no-open')
  }
  if (Array.isArray(instance.launchConfig?.extraArgs)) {
    args.push(...instance.launchConfig.extraArgs.map(String))
  }
  return args
}

function buildRuntimePath(platform, extraDirs = [], dshHome = null) {
  const sep = platform === 'win32' ? ';' : ':'
  const dirs = []
  for (const dir of extraDirs) {
    if (typeof dir === 'string' && dir.trim()) dirs.push(dir.trim())
  }
  const resolvedHome = dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const managedBin = platform === 'win32'
    ? join(resolvedHome, 'xiaoxing', 'runtime', 'node')
    : join(resolvedHome, 'xiaoxing', 'runtime', 'node', 'bin')
  if (existsSync(managedBin)) dirs.push(managedBin)
  if (process.execPath) dirs.push(dirname(process.execPath))
  if (process.env.PATH) dirs.push(process.env.PATH)
  return [...new Set(dirs.filter(Boolean))].join(sep)
}

/**
 * Parse JSON returned by PowerShell `Get-CimInstance Win32_Process | ConvertTo-Json -Compress`.
 * Exported for deterministic unit testing across platforms.
 * @param {string} raw
 * @returns {{ pid: number, executablePath: string, commandLine: string } | null}
 */
export function parseWindowsCimProcessJson(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed)
    const item = Array.isArray(parsed) ? parsed[0] : parsed
    if (!item || typeof item !== 'object') return null
    const pid = Number(item.pid ?? item.ProcessId)
    if (!Number.isInteger(pid) || pid <= 0) return null
    return {
      pid,
      executablePath: typeof (item.executablePath ?? item.ExecutablePath) === 'string'
        ? String(item.executablePath ?? item.ExecutablePath).trim()
        : '',
      commandLine: typeof (item.commandLine ?? item.CommandLine) === 'string'
        ? String(item.commandLine ?? item.CommandLine).trim()
        : '',
    }
  } catch {
    return null
  }
}

/**
 * Resolve an npm `.cmd` bin shim (such as `node_modules\.bin\dsh.cmd`) on Windows directly
 * to `[nodeExe, jsEntry, ...args]` so spawning detached avoids an intermediate `cmd.exe` wrapper,
 * records the real `node.exe` PID, and captures stdout/stderr logs cleanly into the log file.
 *
 * @param {string} exe
 * @param {string[]} args
 * @param {string | null} [dshHome]
 * @returns {{ command: string, args: string[], shell: boolean, resolvedEntry: string | null }}
 */
export function resolveWindowsDirectLaunch(exe, args, dshHome = null) {
  if (typeof exe !== 'string' || !exe.toLowerCase().endsWith('.cmd')) {
    return { command: exe, args, shell: false, resolvedEntry: null }
  }
  const binDir = dirname(exe)
  let jsEntry = null

  // 1. Standard npm prefix layout: <prefix>/node_modules/.bin/dsh.cmd -> ../@deepseek-ai/dsh/package.json bin
  const dshPkgPath = join(binDir, '..', '@deepseek-ai', 'dsh', 'package.json')
  if (existsSync(dshPkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(dshPkgPath, 'utf8'))
      const relBin = typeof pkg?.bin === 'string' ? pkg.bin : pkg?.bin?.dsh
      if (typeof relBin === 'string' && relBin.trim()) {
        const cand = resolve(dirname(dshPkgPath), relBin.trim())
        if (existsSync(cand)) jsEntry = cand
      }
    } catch {}
  }

  // 2. Fallback: parse npm's generated .cmd shim (`"%dp0%\..\...\*.js"`).
  if (!jsEntry && existsSync(exe)) {
    try {
      const text = readFileSync(exe, 'utf8')
      const match = /"%dp0%[\\/]([^"\r\n]+\.(?:mjs|cjs|js))"/iu.exec(text)
      if (match?.[1]) {
        const cand = resolve(binDir, match[1].replace(/\\/gu, '/'))
        if (existsSync(cand)) jsEntry = cand
      }
    } catch {}
  }

  if (!jsEntry) {
    return buildWindowsCmdFallbackLaunch(exe, args)
  }

  const nodeExe = resolvePreferredWindowsNodeExe(dshHome)

  return {
    command: nodeExe,
    args: [jsEntry, ...args],
    shell: false,
    windowsVerbatimArguments: false,
    resolvedEntry: jsEntry,
  }
}

/**
 * Create the real cross-platform OS adapter. All mutating methods support
 * `dryRun: true` and can be overridden cleanly in isolated unit tests.
 */
async function readDesktopAsarVersion(asarPath) {
  let fh = null
  try {
    fh = await open(asarPath, 'r')
    const pre = Buffer.alloc(16)
    const { bytesRead } = await fh.read(pre, 0, 16, 0)
    if (bytesRead < 16) return null
    const headerPickleSize = pre.readUInt32LE(4)
    const headerJsonLen = pre.readUInt32LE(12)
    if (headerJsonLen <= 0 || headerJsonLen > 32 * 1024 * 1024) return null
    const hdrBuf = Buffer.alloc(headerJsonLen)
    await fh.read(hdrBuf, 0, headerJsonLen, 16)
    const header = JSON.parse(hdrBuf.toString('utf8'))
    const entry = header?.files?.dsh?.files?.node_modules?.files?.['@deepseek-ai']?.files?.dsh?.files?.['package.json']
      ?? header?.files?.['package.json']
    if (!entry || typeof entry.size !== 'number' || entry.size <= 0 || entry.size > 1024 * 1024) return null
    const offset = Number(entry.offset)
    if (!Number.isFinite(offset) || offset < 0) return null
    const fileBuf = Buffer.alloc(entry.size)
    await fh.read(fileBuf, 0, entry.size, 8 + headerPickleSize + offset)
    const pkg = JSON.parse(fileBuf.toString('utf8'))
    return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null
  } catch {
    return null
  } finally {
    if (fh) await fh.close().catch(() => {})
  }
}

function resolveDesktopPathsFromAsar(rawPath, platform) {
  const match = /^(.*?)([\\/])app\.asar(?:[\\/].*)?$/iu.exec(rawPath)
  if (!match) return null
  const resourcesDir = resolve(match[1])
  const asarPath = join(resourcesDir, 'app.asar')
  const parent = dirname(resourcesDir)
  const installDir = platform === 'darwin' && basename(parent).toLowerCase() === 'contents'
    ? dirname(parent)
    : parent
  const cliPath = join(resourcesDir, 'runtime', 'cli', 'bin', platform === 'win32' ? 'dsh.cmd' : 'dsh')
  return { resourcesDir, asarPath, installDir, cliPath }
}

export function createPlatformAdapter(overrides = {}) {
  const platform = overrides.platform ?? process.platform
  const arch = overrides.arch ?? process.arch
  const execCmd = typeof overrides.execCmd === 'function'
    ? overrides.execCmd
    : (cmd, args, opts = {}) => {
      if (platform === 'win32' && opts.encoding !== 'buffer') {
        const res = spawnSync(cmd, args, {
          timeout: 10_000,
          windowsHide: true,
          ...opts,
          encoding: 'buffer',
        })
        return {
          ...res,
          stdout: decodeWindowsOutput(res.stdout),
          stderr: decodeWindowsOutput(res.stderr),
        }
      }
      return spawnSync(cmd, args, {
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
        ...opts,
      })
    }
  const getUid = typeof overrides.getUid === 'function'
    ? overrides.getUid
    : () => (typeof process.getuid === 'function' ? process.getuid() : 0)
  const windowsServiceWrapper = overrides.windowsServiceWrapper
  const resolvedHomeDir = typeof overrides.homeDir === 'string' && overrides.homeDir.trim() ? overrides.homeDir.trim() : homedir()
  const isSystemdRunningForManager = managerKind => {
    if (platform !== 'linux') return false
    if (managerKind === 'systemd-user') {
      if (typeof overrides.systemdUserRunning === 'boolean') return overrides.systemdUserRunning
      if (typeof overrides.systemdRunning === 'boolean') return overrides.systemdRunning
      if (platform === process.platform || typeof overrides.execCmd === 'function') {
        return detectSystemdRunning('linux', { user: true, execFn: execCmd })
      }
      return false
    }
    if (typeof overrides.systemdRunning === 'boolean') return overrides.systemdRunning
    if (platform === process.platform || typeof overrides.execCmd === 'function') {
      return detectSystemdRunning('linux', { user: false, execFn: execCmd })
    }
    return false
  }

  return {
    platform,
    arch,

    getCapabilities() {
      return describePlatformCapabilities({
        platform,
        arch,
        isElevated: overrides.isElevated,
        hasGraphicalSession: overrides.hasGraphicalSession,
        systemdRunning: overrides.systemdRunning,
        systemdUserRunning: overrides.systemdUserRunning,
        execCmd: overrides.execCmd,
        windowsServiceWrapper,
      })
    },

    /**
     * Read-only discovery of existing DSH installations on this host.
     */
    async detectExistingInstallations() {
      const found = []
      const candidates = []
      if (platform === process.platform && process.env.DSH_INSTALL_DIR) {
        candidates.push({ source: 'env', path: process.env.DSH_INSTALL_DIR })
      }
      if (platform === 'win32' && process.env.LOCALAPPDATA) {
        const winDeskRoot = join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness')
        candidates.push({
          source: 'desktop-standard',
          kind: 'desktop',
          installDir: winDeskRoot,
          executablePath: join(winDeskRoot, 'DeepSeek Harness.exe'),
          cliPath: join(winDeskRoot, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
          asarPath: join(winDeskRoot, 'resources', 'app.asar'),
        })
      } else if (platform === 'darwin') {
        const macDeskRoot = '/Applications/DeepSeek Harness.app'
        candidates.push({
          source: 'desktop-standard',
          kind: 'desktop',
          installDir: macDeskRoot,
          executablePath: join(macDeskRoot, 'Contents', 'MacOS', 'DeepSeek Harness'),
          cliPath: join(macDeskRoot, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh'),
          asarPath: join(macDeskRoot, 'Contents', 'Resources', 'app.asar'),
        })
      } else if (platform === 'linux') {
        // Check `dsh` on PATH on Linux
        try {
          const which = spawnSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8', timeout: 3000 })
          const dshBin = which.stdout?.trim()
          if (which.status === 0 && dshBin && existsSync(dshBin)) {
            let version = 'unknown'
            try {
              const ver = spawnSync(dshBin, ['--version'], { encoding: 'utf8', timeout: 5000 })
              if (ver.status === 0 && ver.stdout?.trim()) version = ver.stdout.trim()
            } catch {}
            found.push({
              kind: 'web-cli',
              source: 'adopted',
              version,
              installDir: dirname(dshBin),
              executablePath: dshBin,
              cliPath: dshBin,
              platform,
              arch,
            })
          }
        } catch {}
      }

      for (const item of candidates) {
        if (item.source === 'desktop-standard') {
          if (await pathExists(item.executablePath)) {
            const version = (item.asarPath && await readDesktopAsarVersion(item.asarPath)) || 'unknown'
            found.push({
              kind: 'desktop',
              source: 'adopted',
              version,
              installDir: item.installDir,
              executablePath: item.executablePath,
              cliPath: (await pathExists(item.cliPath)) ? item.cliPath : null,
              platform,
              arch,
            })
          }
        } else if (item.source === 'env') {
          const asarResolved = resolveDesktopPathsFromAsar(item.path, platform)
          if (asarResolved) {
            const version = (await readDesktopAsarVersion(asarResolved.asarPath)) || 'unknown'
            found.push({
              kind: 'desktop',
              source: 'adopted',
              version,
              installDir: asarResolved.installDir,
              executablePath: process.env.DSH_NODE_EXECUTABLE || join(asarResolved.installDir, platform === 'win32' ? 'DeepSeek Harness.exe' : 'Contents/MacOS/DeepSeek Harness'),
              cliPath: (await pathExists(asarResolved.cliPath)) ? asarResolved.cliPath : null,
              platform,
              arch,
            })
          } else {
            const pkg = await readJsonSafe(join(item.path, 'package.json'))
            const version = pkg.exists && !pkg.error && typeof pkg.value?.version === 'string' ? pkg.value.version : 'unknown'
            found.push({
              kind: 'web-cli',
              source: 'adopted',
              version,
              installDir: item.path,
              executablePath: process.env.DSH_NODE_EXECUTABLE || item.path,
              cliPath: join(item.path, 'lib', 'bin.js'),
              platform,
              arch,
            })
          }
        }
      }

      const dedup = []
      const seen = new Set()
      for (const entry of found) {
        const key = `${entry.kind}:${resolve(entry.installDir).toLowerCase()}`
        if (seen.has(key)) continue
        seen.add(key)
        dedup.push(entry)
      }
      return dedup
    },

    /**
     * Independently read the ACTUAL installed DSH version from disk (never trusting registry metadata).
     * - `web-cli`: reads `<installDir>/node_modules/@deepseek-ai/dsh/package.json`.
     * - `desktop`: reads `resources/app.asar` (or macOS `Contents/Resources/app.asar`) or falls back to `detectExistingInstallations()`.
     * Returns `null` when the actual on-disk version cannot be verified.
     */
    async readInstalledDshVersion(installation) {
      if (typeof overrides.readInstalledDshVersion === 'function') {
        return overrides.readInstalledDshVersion(installation)
      }
      if (!installation || typeof installation !== 'object') return null
      if (installation.kind === 'web-cli') {
        if (!installation.installDir) return null
        const pkg = await readJsonSafe(join(installation.installDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
        if (pkg.exists && !pkg.error && typeof pkg.value?.version === 'string' && pkg.value.version.trim()) {
          return pkg.value.version.trim()
        }
        return null
      }
      if (installation.kind === 'desktop') {
        if (installation.installDir) {
          const asarCandidates = platform === 'darwin'
            ? [join(installation.installDir, 'Contents', 'Resources', 'app.asar'), join(installation.installDir, 'resources', 'app.asar')]
            : [join(installation.installDir, 'resources', 'app.asar'), join(installation.installDir, 'Contents', 'Resources', 'app.asar')]
          for (const asarPath of asarCandidates) {
            if (await pathExists(asarPath)) {
              const ver = await readDesktopAsarVersion(asarPath)
              if (ver) return ver
            }
          }
        }
        const detected = (await this.detectExistingInstallations()).find(item => item.kind === 'desktop')
        if (detected && typeof detected.version === 'string' && detected.version.trim() && detected.version !== 'unknown') {
          return detected.version.trim()
        }
        return null
      }
      return null
    },

    async checkExecutableExists(targetPath) {
      if (!targetPath) return false
      return pathExists(targetPath)
    },

    /**
     * Query OS autostart registration status honestly (including container systemd-offline detection).
     */
    async queryAutostart(instance, installation, profile, { stateDir = null } = {}) {
      const def = renderAutostartDefinition({ instance, installation, profile, platform, stateDir, homeDir: resolvedHomeDir })
      const exeExists = await pathExists(installation?.executablePath || installation?.cliPath || '')
      const isLiveWin = platform === 'win32'
      const isLiveDarwin = platform === 'darwin'
      const isLiveLinux = platform === 'linux'

      if (isLiveLinux) {
        if (def.managerKind === 'xdg-autostart') {
          const fileExists = existsSync(def.targetPath)
          return {
            configured: Boolean(instance.autostartPolicy?.enabled),
            managerKind: def.managerKind,
            unitName: def.unitName,
            targetPath: def.targetPath,
            targetPathExists: fileExists,
            executableExists: exeExists,
            verifiedLive: true,
            enabledLive: fileExists,
            note: 'Verified against XDG autostart desktop file.',
          }
        }
        const isUserScope = def.managerKind === 'systemd-user'
        const systemdSystemRunning = isSystemdRunningForManager('systemd-system')
        const systemdUserRunning = isUserScope ? isSystemdRunningForManager('systemd-user') : null
        const systemdRunning = isUserScope ? Boolean(systemdUserRunning) : systemdSystemRunning
        const targetExists = existsSync(def.targetPath)
        let enabledLive = null
        if (systemdRunning && targetExists) {
          const scopeArgs = isUserScope ? ['--user'] : []
          const res = execCmd('systemctl', [...scopeArgs, 'is-enabled', def.unitName], { timeout: 3000 })
          enabledLive = res.status === 0
        } else if (systemdRunning) {
          enabledLive = false
        }
        return {
          configured: Boolean(instance.autostartPolicy?.enabled),
          managerKind: def.managerKind,
          unitName: def.unitName,
          targetPath: def.targetPath,
          targetPathExists: targetExists,
          executableExists: exeExists,
          systemdRunning,
          systemdSystemRunning,
          ...(isUserScope ? { systemdUserRunning } : {}),
          verifiedLive: systemdRunning,
          enabledLive,
          note: systemdRunning
            ? `Verified against live Linux ${def.managerKind}.`
            : (isUserScope && systemdSystemRunning
              ? 'systemd --user session D-Bus is unavailable in this environment (no active user login session or linger disabled); user unit files cannot be activated live.'
              : 'systemd is offline in this environment (container without PID 1 systemd); unit files cannot be activated live.'),
        }
      }

      if (isLiveWin) {
        if (def.managerKind === 'windows-task-scheduler') {
          const res = execCmd('schtasks', ['/Query', '/TN', def.unitName, '/FO', 'LIST'], { timeout: 5000 })
          const exists = !res.error && res.status === 0
          const launcherExists = def.launcherPath ? existsSync(def.launcherPath) : true
          return {
            configured: Boolean(instance.autostartPolicy?.enabled),
            managerKind: def.managerKind,
            unitName: def.unitName,
            targetPath: def.targetPath,
            launcherPath: def.launcherPath,
            targetPathExists: exists,
            launcherExists,
            executableExists: exeExists,
            verifiedLive: !res.error,
            enabledLive: exists,
            note: exists ? 'Verified against Windows Task Scheduler.' : 'Task Scheduler entry is not registered.',
          }
        }
        if (def.managerKind === 'windows-service') {
          const res = execCmd('sc.exe', ['query', def.unitName], { timeout: 5000 })
          const exists = !res.error && res.status === 0
          return {
            configured: Boolean(instance.autostartPolicy?.enabled),
            managerKind: def.managerKind,
            unitName: def.unitName,
            targetPath: def.targetPath,
            targetPathExists: exists,
            executableExists: exeExists,
            verifiedLive: !res.error,
            enabledLive: exists,
            note: exists ? 'Verified against Windows Service Control Manager.' : 'Windows Service is not registered.',
          }
        }
      }

      if (isLiveDarwin) {
        const targetExists = existsSync(def.targetPath)
        const domain = def.managerKind === 'launchd-daemon' ? 'system' : `gui/${getUid()}`
        const res = execCmd('launchctl', ['print', `${domain}/${def.unitName}`], { timeout: 5000 })
        const loadedLive = !res.error && res.status === 0
        return {
          configured: Boolean(instance.autostartPolicy?.enabled),
          managerKind: def.managerKind,
          unitName: def.unitName,
          targetPath: def.targetPath,
          targetPathExists: targetExists,
          executableExists: exeExists,
          verifiedLive: !res.error,
          enabledLive: targetExists && loadedLive,
          loadedLive,
          note: loadedLive
            ? `Verified against macOS launchd (${domain}).`
            : (targetExists ? `Plist exists at ${def.targetPath}, but job is not loaded in launchd (${domain}).` : `macOS launchd job is not registered (${domain}).`),
        }
      }

      const targetExists = def.targetPath.startsWith('Service:') || def.targetPath.startsWith('TaskScheduler:')
        ? null
        : existsSync(def.targetPath)
      return {
        configured: Boolean(instance.autostartPolicy?.enabled),
        managerKind: def.managerKind,
        unitName: def.unitName,
        targetPath: def.targetPath,
        targetPathExists: targetExists,
        executableExists: exeExists,
        verifiedLive: false,
        note: `Unsupported OS autostart platform: ${platform}.`,
      }
    },

    /**
     * Apply, verify via read-back, or remove OS autostart registration across Linux, Windows, and macOS.
     * Never writes success if privilege is missing, service manager is offline, or read-back fails.
     */
    async applyAutostart(instance, installation, profile, { enabled, dryRun = true, stateDir = null } = {}) {
      const def = renderAutostartDefinition({ instance, installation, profile, platform, stateDir, homeDir: resolvedHomeDir })
      const caps = this.getCapabilities()
      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          enabled,
          definition: def,
          message: `[dry-run] Would ${enabled ? 'register' : 'remove'} ${def.managerKind} (${def.unitName})`,
        }
      }

      if (platform === 'linux') {
        if (def.managerKind === 'xdg-autostart') {
          if (enabled) {
            if (!caps.hasGraphicalSession) {
              return { ok: false, code: 'NO_GRAPHICAL_SESSION', definition: def, message: 'XDG desktop autostart requires a graphical session (DISPLAY/WAYLAND_DISPLAY).' }
            }
            await mkdir(dirname(def.targetPath), { recursive: true })
            await writeFile(def.targetPath, def.content, 'utf8')
            if (!existsSync(def.targetPath)) {
              return { ok: false, code: 'AUTOSTART_VERIFY_FAILED', definition: def, message: `XDG desktop file was not found after write: ${def.targetPath}` }
            }
            return { ok: true, enabled: true, verifiedLive: true, definition: def }
          }
          await rm(def.targetPath, { force: true })
          if (existsSync(def.targetPath)) {
            return { ok: false, code: 'AUTOSTART_VERIFY_FAILED', definition: def, message: `Failed to remove XDG desktop file: ${def.targetPath}` }
          }
          return { ok: true, enabled: false, verifiedLive: true, definition: def }
        }

        if (def.managerKind === 'systemd-system' && !caps.isElevated) {
          return {
            ok: false,
            code: 'PRIVILEGE_REQUIRED',
            definition: def,
            message: `System-wide systemd unit (${def.unitName}) requires root privilege (sudo). Use scope=login for systemd --user instead.`,
          }
        }
        const isUserScope = def.managerKind === 'systemd-user'
        const systemdSystemRunning = isSystemdRunningForManager('systemd-system')
        const systemdRunning = isSystemdRunningForManager(def.managerKind)
        if (!systemdRunning) {
          return {
            ok: false,
            code: 'SYSTEMD_OFFLINE',
            definition: def,
            message: isUserScope && systemdSystemRunning
              ? `Cannot activate ${def.managerKind} (${def.unitName}): systemd --user session D-Bus is unavailable in this environment (no active user login session or linger disabled). Unit preview: ${def.targetPath}`
              : `Cannot activate ${def.managerKind} (${def.unitName}): systemd is offline in this container/host (PID 1 is not systemd). Unit preview: ${def.targetPath}`,
          }
        }
        const scopeArgs = isUserScope ? ['--user'] : []
        if (enabled) {
          const existedBefore = existsSync(def.targetPath)
          const previousContent = existedBefore ? await readFile(def.targetPath, 'utf8').catch(() => null) : null
          const rollbackUnitFile = async ({ alsoDisable = false } = {}) => {
            if (alsoDisable) {
              try { execCmd('systemctl', [...scopeArgs, 'disable', def.unitName]) } catch {}
            }
            try {
              if (existedBefore && previousContent !== null) {
                await writeFile(def.targetPath, previousContent, 'utf8')
              } else if (!existedBefore) {
                await rm(def.targetPath, { force: true })
              }
            } catch {}
            try { execCmd('systemctl', [...scopeArgs, 'daemon-reload']) } catch {}
          }
          await mkdir(dirname(def.targetPath), { recursive: true })
          await writeFile(def.targetPath, def.content, 'utf8')
          const reload = execCmd('systemctl', [...scopeArgs, 'daemon-reload'])
          if (reload.error || reload.status !== 0) {
            await rollbackUnitFile()
            return { ok: false, code: 'SYSTEMCTL_FAILED', definition: def, message: reload.stderr?.trim() || reload.error?.message || 'systemctl daemon-reload failed' }
          }
          const enable = execCmd('systemctl', [...scopeArgs, 'enable', def.unitName])
          if (enable.error || enable.status !== 0) {
            await rollbackUnitFile()
            return { ok: false, code: 'SYSTEMCTL_FAILED', definition: def, message: enable.stderr?.trim() || enable.error?.message || 'systemctl enable failed' }
          }
          const verify = execCmd('systemctl', [...scopeArgs, 'is-enabled', def.unitName])
          if (verify.error || verify.status !== 0) {
            await rollbackUnitFile({ alsoDisable: true })
            return { ok: false, code: 'AUTOSTART_VERIFY_FAILED', definition: def, message: `systemctl is-enabled verification failed for ${def.unitName}: ${verify.stderr?.trim() || verify.stdout?.trim() || 'not enabled'}` }
          }
          return { ok: true, enabled: true, verifiedLive: true, definition: def }
        }
        const preEnabled = execCmd('systemctl', [...scopeArgs, 'is-enabled', def.unitName])
        if (!preEnabled.error && preEnabled.status === 0) {
          const dis = execCmd('systemctl', [...scopeArgs, 'disable', def.unitName])
          if (dis.error || dis.status !== 0) {
            return { ok: false, code: 'SYSTEMCTL_FAILED', definition: def, message: dis.stderr?.trim() || dis.error?.message || `systemctl disable ${def.unitName} failed` }
          }
        }
        try {
          await rm(def.targetPath, { force: true })
        } catch (rmErr) {
          return { ok: false, code: 'AUTOSTART_REMOVE_FAILED', definition: def, message: `Failed to remove unit file ${def.targetPath}: ${rmErr.message}` }
        }
        const reload = execCmd('systemctl', [...scopeArgs, 'daemon-reload'])
        if (reload.error || reload.status !== 0) {
          return { ok: false, code: 'SYSTEMCTL_FAILED', definition: def, message: reload.stderr?.trim() || reload.error?.message || 'systemctl daemon-reload failed after disable' }
        }
        if (existsSync(def.targetPath)) {
          return { ok: false, code: 'AUTOSTART_VERIFY_FAILED', definition: def, message: `Unit file still exists after removal: ${def.targetPath}` }
        }
        const postEnabled = execCmd('systemctl', [...scopeArgs, 'is-enabled', def.unitName])
        if (!postEnabled.error && postEnabled.status === 0) {
          return { ok: false, code: 'AUTOSTART_VERIFY_FAILED', definition: def, message: `Unit ${def.unitName} still reports enabled after disable.` }
        }
        return { ok: true, enabled: false, verifiedLive: true, definition: def }
      }

      if (platform === 'win32') {
        if (def.managerKind === 'windows-task-scheduler') {
          if (enabled) {
            const launcherExistedBefore = Boolean(def.launcherPath && existsSync(def.launcherPath))
            const prevLauncher = launcherExistedBefore ? await readFile(def.launcherPath, 'utf8').catch(() => null) : null
            const rollbackLauncher = async () => {
              if (!def.launcherPath) return
              try {
                if (launcherExistedBefore && prevLauncher !== null) {
                  await writeFile(def.launcherPath, prevLauncher, 'utf8')
                } else if (!launcherExistedBefore) {
                  await rm(def.launcherPath, { force: true })
                }
              } catch {}
            }
            if (def.launcherPath && def.launcherScript) {
              await mkdir(dirname(def.launcherPath), { recursive: true })
              await writeFile(def.launcherPath, def.launcherScript, 'utf8')
            }
            // F3: Prefer current-user-scoped Windows Task Scheduler API (Interactive / Limited)
            // so standard (non-admin) users can register login autostart cleanly with UTF-8 errors.
            const launcherTarget = def.launcherPath || installation?.executablePath || 'dsh'
            const psScript = buildWindowsLogonTaskPowerShellScript({
              unitName: def.unitName,
              launcherPath: launcherTarget,
              description: `Xiaoxing Managed DSH Instance (${instance.displayName ?? instance.id})`,
            })
            const psEncoded = Buffer.from(psScript, 'utf16le').toString('base64')
            let registered = false
            let psErrorDetail = null
            for (const shellBin of ['powershell.exe', 'pwsh']) {
              const psRes = execCmd(shellBin, ['-NoProfile', '-NonInteractive', '-EncodedCommand', psEncoded], { timeout: 15_000 })
              if (!psRes.error && psRes.status === 0) {
                registered = true
                break
              }
              const detail = String(psRes.stderr ?? psRes.stdout ?? psRes.error?.message ?? '').trim()
              if (detail && detail !== 'unexpected' && !/ENOENT/iu.test(detail)) {
                psErrorDetail = detail
              }
            }
            if (!registered) {
              const tr = def.launcherPath ? `"${def.launcherPath}"` : `"${installation?.executablePath || 'dsh'}"`
              const create = execCmd('schtasks', ['/Create', '/TN', def.unitName, '/SC', 'ONLOGON', '/TR', tr, '/F'])
              if (create.error || create.status !== 0) {
                await rollbackLauncher()
                const schDetail = String(create.stderr ?? create.stdout ?? create.error?.message ?? '').trim()
                return {
                  ok: false,
                  code: 'SCHTASKS_FAILED',
                  definition: def,
                  message: psErrorDetail || schDetail || `Task Scheduler registration failed for ${def.unitName}`,
                }
              }
            }
            const verify = execCmd('schtasks', ['/Query', '/TN', def.unitName, '/FO', 'LIST'])
            if (verify.error || verify.status !== 0) {
              await rollbackLauncher()
              return {
                ok: false,
                code: 'AUTOSTART_VERIFY_FAILED',
                definition: def,
                message: `Task Scheduler read-back verification failed for ${def.unitName}.`,
              }
            }
            return { ok: true, enabled: true, verifiedLive: true, definition: def }
          }
          const preQuery = execCmd('schtasks', ['/Query', '/TN', def.unitName, '/FO', 'LIST'])
          if (!preQuery.error && preQuery.status === 0) {
            const del = execCmd('schtasks', ['/Delete', '/TN', def.unitName, '/F'])
            if (del.error || del.status !== 0) {
              const unregScript = buildWindowsUnregisterTaskPowerShellScript(def.unitName)
              const unregEncoded = Buffer.from(unregScript, 'utf16le').toString('base64')
              let unregistered = false
              for (const shellBin of ['powershell.exe', 'pwsh']) {
                const psDel = execCmd(shellBin, ['-NoProfile', '-NonInteractive', '-EncodedCommand', unregEncoded], { timeout: 15_000 })
                if (!psDel.error && psDel.status === 0) {
                  unregistered = true
                  break
                }
              }
              if (!unregistered) {
                return {
                  ok: false,
                  code: 'SCHTASKS_FAILED',
                  definition: def,
                  message: del.stderr?.trim() || del.stdout?.trim() || del.error?.message || `schtasks /Delete failed for ${def.unitName}`,
                }
              }
            }
          }
          if (def.launcherPath) {
            await rm(def.launcherPath, { force: true }).catch(() => {})
          }
          const postQuery = execCmd('schtasks', ['/Query', '/TN', def.unitName, '/FO', 'LIST'])
          if (!postQuery.error && postQuery.status === 0) {
            return { ok: false, code: 'AUTOSTART_VERIFY_FAILED', definition: def, message: `Task Scheduler entry ${def.unitName} still exists after deletion.` }
          }
          return { ok: true, enabled: false, verifiedLive: true, definition: def }
        }

        if (def.managerKind === 'windows-service') {
          if (!caps.isElevated) {
            return {
              ok: false,
              code: 'PRIVILEGE_REQUIRED',
              definition: def,
              message: `Windows Service management (${def.unitName}) requires an elevated Administrator shell.`,
            }
          }
          const wrapper = caps.autostart?.web?.windowsServiceWrapper ?? def.serviceWrapperPath
          if (enabled && !wrapper) {
            return {
              ok: false,
              code: 'SERVICE_WRAPPER_REQUIRED',
              definition: def,
              message: 'Windows boot services require a Win32 SCM service wrapper (XIAOXING_WINDOWS_SERVICE_WRAPPER pointing to WinSW/NSSM); plain Node.js/dsh.cmd cannot answer SCM directly. Use login Task Scheduler instead.',
            }
          }
          if (enabled) {
            const pre = execCmd('sc.exe', ['query', def.unitName])
            if (!pre.error && pre.status === 0) {
              const cfg = execCmd('sc.exe', ['config', def.unitName, `binPath=`, def.content, 'start=', 'auto'])
              if (cfg.error || cfg.status !== 0) {
                return { ok: false, code: 'SC_FAILED', definition: def, message: cfg.stderr?.trim() || cfg.stdout?.trim() || 'sc.exe config failed' }
              }
            } else {
              const crt = execCmd('sc.exe', ['create', def.unitName, 'binPath=', def.content, 'start=', 'auto'])
              if (crt.error || crt.status !== 0) {
                return { ok: false, code: 'SC_FAILED', definition: def, message: crt.stderr?.trim() || crt.stdout?.trim() || 'sc.exe create failed' }
              }
            }
            if (instance.autostartPolicy?.crashRecovery === 'os-managed') {
              const failCfg = execCmd('sc.exe', ['failure', def.unitName, 'reset=', '86400', 'actions=', 'restart/5000/restart/15000/restart/30000'])
              if (failCfg.error || failCfg.status !== 0) {
                return { ok: false, code: 'SC_FAILED', definition: def, message: failCfg.stderr?.trim() || failCfg.stdout?.trim() || 'sc.exe failure policy failed' }
              }
            }
            const verify = execCmd('sc.exe', ['query', def.unitName])
            if (verify.error || verify.status !== 0) {
              return { ok: false, code: 'AUTOSTART_VERIFY_FAILED', definition: def, message: `Windows Service read-back failed for ${def.unitName}.` }
            }
            return { ok: true, enabled: true, verifiedLive: true, definition: def }
          }
          const pre = execCmd('sc.exe', ['query', def.unitName])
          if (!pre.error && pre.status === 0) {
            execCmd('sc.exe', ['stop', def.unitName])
            const del = execCmd('sc.exe', ['delete', def.unitName])
            if (del.error || del.status !== 0) {
              return { ok: false, code: 'SC_FAILED', definition: def, message: del.stderr?.trim() || del.stdout?.trim() || 'sc.exe delete failed' }
            }
          }
          return { ok: true, enabled: false, verifiedLive: true, definition: def }
        }
      }

      if (platform === 'darwin') {
        const isDaemon = def.managerKind === 'launchd-daemon'
        if (isDaemon && !caps.isElevated) {
          return {
            ok: false,
            code: 'PRIVILEGE_REQUIRED',
            definition: def,
            message: `macOS system LaunchDaemon (${def.targetPath}) requires root privilege (sudo). Use scope=login for LaunchAgent instead.`,
          }
        }
        const domain = isDaemon ? 'system' : `gui/${getUid()}`
        if (enabled) {
          const plistExistedBefore = existsSync(def.targetPath)
          const prevPlist = plistExistedBefore ? await readFile(def.targetPath, 'utf8').catch(() => null) : null
          const rollbackPlist = async () => {
            try {
              if (plistExistedBefore && prevPlist !== null) {
                await writeFile(def.targetPath, prevPlist, 'utf8')
              } else if (!plistExistedBefore) {
                await rm(def.targetPath, { force: true })
              }
            } catch {}
          }
          await mkdir(dirname(def.targetPath), { recursive: true })
          await writeFile(def.targetPath, def.content, 'utf8')
          // Unload any stale registration cleanly before bootstrapping fresh plist.
          execCmd('launchctl', ['bootout', `${domain}/${def.unitName}`])
          const boot = execCmd('launchctl', ['bootstrap', domain, def.targetPath])
          if (boot.error || boot.status !== 0) {
            await rollbackPlist()
            return {
              ok: false,
              code: 'LAUNCHCTL_FAILED',
              definition: def,
              message: boot.stderr?.trim() || boot.stdout?.trim() || boot.error?.message || `launchctl bootstrap ${domain} failed`,
            }
          }
          const verify = execCmd('launchctl', ['print', `${domain}/${def.unitName}`])
          if (verify.error || verify.status !== 0) {
            execCmd('launchctl', ['bootout', `${domain}/${def.unitName}`])
            await rollbackPlist()
            return {
              ok: false,
              code: 'AUTOSTART_VERIFY_FAILED',
              definition: def,
              message: `launchctl print verification failed for ${domain}/${def.unitName}.`,
            }
          }
          return { ok: true, enabled: true, verifiedLive: true, definition: def }
        }
        const preLoaded = execCmd('launchctl', ['print', `${domain}/${def.unitName}`])
        if (!preLoaded.error && preLoaded.status === 0) {
          const out = execCmd('launchctl', ['bootout', `${domain}/${def.unitName}`])
          if (out.error || out.status !== 0) {
            return {
              ok: false,
              code: 'LAUNCHCTL_FAILED',
              definition: def,
              message: out.stderr?.trim() || out.stdout?.trim() || out.error?.message || `launchctl bootout failed for ${domain}/${def.unitName}`,
            }
          }
        }
        try {
          await rm(def.targetPath, { force: true })
        } catch (rmErr) {
          return { ok: false, code: 'AUTOSTART_REMOVE_FAILED', definition: def, message: `Failed to remove plist ${def.targetPath}: ${rmErr.message}` }
        }
        if (existsSync(def.targetPath)) {
          return { ok: false, code: 'AUTOSTART_VERIFY_FAILED', definition: def, message: `Plist still exists after removal: ${def.targetPath}` }
        }
        return { ok: true, enabled: false, verifiedLive: true, definition: def }
      }

      return {
        ok: false,
        code: 'UNSUPPORTED_PLATFORM',
        definition: def,
        message: `OS autostart (${def.managerKind}) is not supported on platform "${platform}".`,
      }
    },

    /**
     * Inspect OS process metadata for a PID safely to verify ownership.
     */
    async inspectProcess(pid) {
      if (!Number.isInteger(pid) || pid <= 0) {
        return { pid, alive: false, commandLine: '', executablePath: '' }
      }
      const alive = isPidAlive(pid)
      if (!alive) return { pid, alive: false, commandLine: '', executablePath: '' }

      if (platform === 'linux') {
        let commandLine = ''
        let executablePath = ''
        try {
          const raw = await readFile(`/proc/${pid}/cmdline`)
          commandLine = raw.toString('utf8').replace(/\0+/gu, ' ').trim()
        } catch {}
        try {
          executablePath = await readlink(`/proc/${pid}/exe`)
        } catch {}
        return { pid, alive: true, commandLine, executablePath }
      }

      if (platform === 'darwin') {
        try {
          const res = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 3000 })
          const cmd = res.status === 0 ? (res.stdout ?? '').trim() : ''
          return { pid, alive: true, commandLine: cmd, executablePath: cmd.split(/\s+/u)[0] ?? '' }
        } catch {}
      }

      if (platform === 'win32') {
        const psScript = [
          '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
          '$OutputEncoding = [Console]::OutputEncoding',
          "$ErrorActionPreference = 'SilentlyContinue'",
          "$ProgressPreference = 'SilentlyContinue'",
          `$c = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'`,
          'if ($c) { [pscustomobject]@{ pid = [int]$c.ProcessId; executablePath = [string]$c.ExecutablePath; commandLine = [string]$c.CommandLine } | ConvertTo-Json -Compress }',
          `else { $p = Get-Process -Id ${pid}; if ($p) { [pscustomobject]@{ pid = [int]$p.Id; executablePath = [string]$p.Path; commandLine = [string]$p.ProcessName } | ConvertTo-Json -Compress } }`,
        ].join('; ')
        const encoded = Buffer.from(psScript, 'utf16le').toString('base64')
        for (const shellBin of ['powershell.exe', 'pwsh']) {
          try {
            const res = spawnSync(shellBin, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
              encoding: 'utf8',
              timeout: 5000,
              windowsHide: true,
            })
            if (res.error) continue
            if (res.status === 0) {
              const parsed = parseWindowsCimProcessJson(res.stdout ?? '')
              if (parsed) {
                return {
                  pid,
                  alive: true,
                  commandLine: parsed.commandLine,
                  executablePath: parsed.executablePath,
                }
              }
              return { pid, alive: isPidAlive(pid), commandLine: '', executablePath: '' }
            }
          } catch {}
        }
      }

      return { pid, alive: true, commandLine: '', executablePath: '' }
    },

    /**
     * Discover a live owned DSH process for this instance when no valid recorded PID exists
     * (e.g. Windows Task Scheduler login launch after re-login, wrapper `.cmd` exited, or stale/recycled PID).
     * Strictly validates ownership via `verifyProcessOwnership` and skips our own CLI process & shell wrappers.
     */
    async discoverOwnedProcess(instance, installation, profile) {
      if (typeof overrides.discoverOwnedProcess === 'function') {
        return overrides.discoverOwnedProcess(instance, installation, profile)
      }
      if (platform !== 'win32') return null
      const psScript = [
        '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
        '$OutputEncoding = [Console]::OutputEncoding',
        "$ErrorActionPreference = 'SilentlyContinue'",
        "$rows = @(Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -and ($_.CommandLine -match 'dsh|deepseek|profile')) -or ($_.ExecutablePath -and ($_.ExecutablePath -match 'dsh|deepseek|node')) } | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; executablePath = [string]$_.ExecutablePath; commandLine = [string]$_.CommandLine } })",
        'if ($rows.Count -gt 0) { $rows | ConvertTo-Json -Compress } else { "[]" }',
      ].join('; ')
      const encoded = Buffer.from(psScript, 'utf16le').toString('base64')
      for (const shellExe of ['powershell.exe', 'pwsh']) {
        try {
          const res = execCmd(shellExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
            timeout: 4000,
            windowsHide: true,
          })
          if (res.error || res.status !== 0) continue
          const raw = String(res.stdout ?? '').trim()
          if (!raw) return null
          const parsed = JSON.parse(raw)
          const rows = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' ? [parsed] : [])
          const matches = []
          for (const row of rows) {
            const pid = Number(row?.pid ?? row?.ProcessId)
            if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue
            const executablePath = typeof row?.executablePath === 'string'
              ? row.executablePath
              : (typeof row?.ExecutablePath === 'string' ? row.ExecutablePath : '')
            const commandLine = typeof row?.commandLine === 'string'
              ? row.commandLine
              : (typeof row?.CommandLine === 'string' ? row.CommandLine : '')
            // F2: Never treat shell/script wrappers (cmd, pwsh, powershell, etc.) as a discovered DSH host.
            if (isShellWrapperProcess(executablePath, commandLine)) continue
            // Skip Electron renderer/GPU/utility child helpers so Desktop resolves to the main host process.
            if (instance?.mode === 'desktop' && /--type=/iu.test(commandLine)) continue
            const ownership = verifyProcessOwnership(
              { pid, executablePath, commandLine },
              { instance, installation, profile, strictDiscovery: true },
            )
            if (!ownership.owned) continue
            matches.push({
              pid,
              alive: true,
              executablePath,
              commandLine,
              reason: ownership.reason,
            })
          }
          if (matches.length === 0) return null
          return matches[0]
        } catch {}
      }
      return null
    },

    /**
     * Query OS service status across Linux systemd, macOS launchd, and Windows SCM / Task Scheduler
     * so lifecycle operations always know the ACTUAL supervising manager and live PID.
     */
    async queryServiceStatus(instance) {
      const policy = instance?.autostartPolicy
      const scope = policy?.scope ?? 'login'
      const baseUnit = policy?.unitName || `xiaoxing-dsh-${String(instance?.id || '').replace(/[^a-zA-Z0-9_-]/gu, '-')}`

      if (platform === 'linux' && instance?.mode === 'web') {
        const managerKind = scope === 'boot' ? 'systemd-system' : 'systemd-user'
        const systemdRunning = isSystemdRunningForManager(managerKind)
        if (systemdRunning && (policy?.enabled || existsSync(scope === 'boot' ? `/etc/systemd/system/${baseUnit}.service` : join(resolvedHomeDir, '.config', 'systemd', 'user', `${baseUnit}.service`)))) {
          const unitName = `${baseUnit}.service`
          const scopeArgs = scope === 'boot' ? [] : ['--user']
          try {
            const res = execCmd('systemctl', [...scopeArgs, 'show', unitName, '-p', 'LoadState,ActiveState,SubState,MainPID'], { timeout: 3000 })
            if (!res.error && res.status === 0) {
              const props = Object.fromEntries(
                String(res.stdout ?? '').split(/\r?\n/u).filter(Boolean).map(line => {
                  const idx = line.indexOf('=')
                  return [line.slice(0, idx), line.slice(idx + 1)]
                }),
              )
              if (props.LoadState === 'loaded') {
                const pid = Number(props.MainPID)
                return {
                  known: true,
                  managerKind: scope === 'boot' ? 'systemd-system' : 'systemd-user',
                  unitName,
                  scope,
                  active: props.ActiveState === 'active' || props.ActiveState === 'activating',
                  failed: props.ActiveState === 'failed',
                  pid: Number.isInteger(pid) && pid > 0 ? pid : null,
                  state: props.ActiveState,
                }
              }
            }
          } catch {}
        }
      }

      if (platform === 'darwin') {
        const label = `my.luoli.xiaoxing.dsh.${String(instance?.id || '').replace(/[^a-zA-Z0-9_-]/gu, '-')}`
        const plistPath = scope === 'boot'
          ? `/Library/LaunchDaemons/${label}.plist`
          : join(resolvedHomeDir, 'Library', 'LaunchAgents', `${label}.plist`)
        if (policy?.enabled || existsSync(plistPath)) {
          const domain = scope === 'boot' ? 'system' : `gui/${getUid()}`
          try {
            const res = execCmd('launchctl', ['print', `${domain}/${label}`], { timeout: 3000 })
            if (!res.error && res.status === 0) {
              const out = String(res.stdout ?? '')
              const stateMatch = /^\s*state\s*=\s*(\S+)/imu.exec(out)
              const pidMatch = /^\s*pid\s*=\s*(\d+)/imu.exec(out)
              const exitMatch = /^\s*last exit code\s*=\s*(-?\d+)/imu.exec(out)
              const state = stateMatch?.[1]?.toLowerCase() ?? 'unknown'
              const pid = pidMatch ? Number(pidMatch[1]) : null
              const lastExit = exitMatch ? Number(exitMatch[1]) : 0
              return {
                known: true,
                managerKind: scope === 'boot' ? 'launchd-daemon' : 'launchd-agent',
                unitName: label,
                domain,
                plistPath,
                active: state === 'running' || (Number.isInteger(pid) && pid > 0),
                failed: state !== 'running' && lastExit !== 0,
                pid: Number.isInteger(pid) && pid > 0 ? pid : null,
                state,
              }
            }
          } catch {}
        }
      }

      if (platform === 'win32' && policy?.enabled && scope === 'boot' && instance?.mode === 'web') {
        try {
          const res = execCmd('sc.exe', ['queryex', baseUnit], { timeout: 4000 })
          if (!res.error && res.status === 0) {
            const out = String(res.stdout ?? '')
            const stateMatch = /STATE\s*:\s*\d+\s+(\S+)/iu.exec(out)
            const pidMatch = /PID\s*:\s*(\d+)/iu.exec(out)
            const state = stateMatch?.[1]?.toUpperCase() ?? 'UNKNOWN'
            const pid = pidMatch ? Number(pidMatch[1]) : null
            return {
              known: true,
              managerKind: 'windows-service',
              unitName: baseUnit,
              active: state === 'RUNNING' || state === 'START_PENDING',
              failed: false,
              pid: Number.isInteger(pid) && pid > 0 ? pid : null,
              state,
            }
          }
        } catch {}
      }
      if (platform === 'win32' && policy?.enabled && scope === 'login') {
        const taskName = `\\XiaoxingBot\\${baseUnit}`
        try {
          const res = execCmd('schtasks', ['/Query', '/TN', taskName, '/FO', 'LIST'], { timeout: 4000 })
          if (!res.error && res.status === 0) {
            const out = String(res.stdout ?? '')
            const statusMatch = /^\s*Status\s*:\s*(.+)$/imu.exec(out)
            return {
              known: false,
              active: false,
              failed: false,
              pid: null,
              loginTaskRegistered: true,
              managerKind: 'windows-task-scheduler',
              unitName: taskName,
              state: statusMatch?.[1]?.trim() ?? 'Ready',
            }
          }
        } catch {}
      }
      return { known: false, active: false, failed: false, pid: null }
    },

    /**
     * Start an instance via its ACTUAL OS supervisor when supervised (systemd, launchd, Windows Service),
     * or as a detached verified direct process otherwise.
     */
    async startInstance(instance, installation, profile, { dryRun = false, logDir = null, stateDir = null, serviceStatus = null, bootNonce = null } = {}) {
      const svc = serviceStatus ?? await this.queryServiceStatus(instance)
      if (svc?.known) {
        if (svc.managerKind === 'systemd-user' || svc.managerKind === 'systemd-system') {
          const scopeArgs = svc.managerKind === 'systemd-system' ? [] : ['--user']
          if (dryRun) {
            return { ok: true, dryRun: true, managedBy: svc.managerKind, command: ['systemctl', ...scopeArgs, 'start', svc.unitName], message: `[dry-run] Would start ${svc.unitName} via ${svc.managerKind}` }
          }
          const res = execCmd('systemctl', [...scopeArgs, 'start', svc.unitName], { timeout: 15_000 })
          if (res.error || res.status !== 0) {
            return { ok: false, code: 'SERVICE_START_FAILED', managedBy: svc.managerKind, message: res.stderr?.trim() || res.error?.message || `systemctl start ${svc.unitName} failed` }
          }
          const after = await this.queryServiceStatus(instance)
          return { ok: true, managedBy: svc.managerKind, pid: after?.pid ?? null, command: ['systemctl', ...scopeArgs, 'start', svc.unitName], commandHint: `--profile ${profile.name}` }
        }
        if (svc.managerKind === 'launchd-agent' || svc.managerKind === 'launchd-daemon') {
          if (dryRun) {
            return { ok: true, dryRun: true, managedBy: svc.managerKind, command: ['launchctl', 'kickstart', '-k', `${svc.domain}/${svc.unitName}`], message: `[dry-run] Would start ${svc.unitName} via ${svc.managerKind}` }
          }
          const res = execCmd('launchctl', ['kickstart', '-k', `${svc.domain}/${svc.unitName}`], { timeout: 15_000 })
          if (res.error || res.status !== 0) {
            return { ok: false, code: 'SERVICE_START_FAILED', managedBy: svc.managerKind, message: res.stderr?.trim() || res.error?.message || `launchctl kickstart failed for ${svc.unitName}` }
          }
          const after = await this.queryServiceStatus(instance)
          return { ok: true, managedBy: svc.managerKind, pid: after?.pid ?? null, command: ['launchctl', 'kickstart', '-k', `${svc.domain}/${svc.unitName}`], commandHint: `--profile ${profile.name}` }
        }
        if (svc.managerKind === 'windows-service') {
          if (dryRun) {
            return { ok: true, dryRun: true, managedBy: 'windows-service', command: ['sc.exe', 'start', svc.unitName], message: `[dry-run] Would start Windows Service ${svc.unitName}` }
          }
          const res = execCmd('sc.exe', ['start', svc.unitName], { timeout: 15_000 })
          if (res.error || res.status !== 0) {
            return { ok: false, code: 'SERVICE_START_FAILED', managedBy: 'windows-service', message: res.stderr?.trim() || res.stdout?.trim() || `sc.exe start ${svc.unitName} failed` }
          }
          const after = await this.queryServiceStatus(instance)
          return { ok: true, managedBy: 'windows-service', pid: after?.pid ?? null, command: ['sc.exe', 'start', svc.unitName], commandHint: `--profile ${profile.name}` }
        }
      }

      // macOS launchd plist exists on disk (e.g. after user stop booted it out) -> bootstrap back into launchd so it stays supervised!
      if (platform === 'darwin' && instance?.autostartPolicy?.enabled) {
        const def = renderAutostartDefinition({ instance, installation, profile, platform, stateDir, homeDir: resolvedHomeDir })
        if (existsSync(def.targetPath)) {
          const domain = def.managerKind === 'launchd-daemon' ? 'system' : `gui/${getUid()}`
          if (dryRun) {
            return { ok: true, dryRun: true, managedBy: def.managerKind, command: ['launchctl', 'bootstrap', domain, def.targetPath], message: `[dry-run] Would bootstrap ${def.unitName} into ${def.managerKind}` }
          }
          const boot = execCmd('launchctl', ['bootstrap', domain, def.targetPath], { timeout: 15_000 })
          if (boot.error || boot.status !== 0) {
            return { ok: false, code: 'SERVICE_START_FAILED', managedBy: def.managerKind, message: boot.stderr?.trim() || boot.error?.message || `launchctl bootstrap failed for ${def.unitName}` }
          }
          const after = await this.queryServiceStatus(instance)
          return { ok: true, managedBy: def.managerKind, pid: after?.pid ?? null, command: ['launchctl', 'bootstrap', domain, def.targetPath], commandHint: `--profile ${profile.name}` }
        }
      }

      const args = buildInstanceLaunchArgs(instance, profile)
      const exe = installation?.executablePath || installation?.cliPath
      if (!exe) {
        return { ok: false, code: 'EXECUTABLE_MISSING', message: 'No executable or CLI path configured for this installation.' }
      }
      if (dryRun) {
        return { ok: true, dryRun: true, managedBy: 'direct-process', command: [exe, ...args], message: `[dry-run] Would start ${instance.id}` }
      }
      if (!(await pathExists(exe))) {
        return { ok: false, code: 'EXECUTABLE_MISSING', message: `Executable not found: ${exe}` }
      }

      let outFd = 'ignore'
      let logFile = null
      if (logDir) {
        mkdirSync(logDir, { recursive: true })
        logFile = join(logDir, `instance-${instance.id}.log`)
        outFd = openSync(logFile, 'a')
      }
      try {
        const envPath = buildRuntimePath(platform, [dirname(exe)], profile.dshHome)
        const launchSpec = platform === 'win32'
          ? resolveWindowsDirectLaunch(exe, args, profile.dshHome)
          : { command: exe, args, shell: false, resolvedEntry: null }
        const effectiveBootNonce = typeof bootNonce === 'string' && bootNonce.trim() ? bootNonce.trim() : randomUUID()
        const child = spawn(launchSpec.command, launchSpec.args, {
          detached: true,
          stdio: ['ignore', outFd, outFd],
          windowsHide: true,
          shell: false,
          ...(launchSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          env: {
            ...process.env,
            PATH: envPath,
            DSH_HOME: profile.dshHome,
            DSH_PROFILE: profile.name,
            DSH_PROFILE_DIR: profile.profileDir,
            XIAOXING_GATEWAY_INSTANCE_ID: instance.id,
            XIAOXING_GATEWAY_BOOT_NONCE: effectiveBootNonce,
            ...(stateDir ? { XIAOXING_GATEWAY_STATE_DIR: stateDir } : {}),
            ...(instance.launchConfig?.env && typeof instance.launchConfig.env === 'object' ? instance.launchConfig.env : {}),
          },
        })
        const pid = child.pid ?? null
        child.unref()
        // Wait briefly to detect immediate startup crash before declaring launch dispatched.
        await delay(300)
        if (pid && !isPidAlive(pid)) {
          return {
            ok: false,
            code: 'START_FAILED_IMMEDIATELY',
            pid,
            logFile,
            message: `Process for instance "${instance.id}" (pid=${pid}) exited immediately after launch.${logFile ? ` Inspect ${logFile}.` : ''}`,
          }
        }
        return {
          ok: true,
          managedBy: 'direct-process',
          pid,
          bootNonce: effectiveBootNonce,
          logFile,
          command: [launchSpec.command, ...launchSpec.args],
          commandHint: `--profile ${profile.name}`,
        }
      } finally {
        if (typeof outFd === 'number') {
          try { closeSync(outFd) } catch {}
        }
      }
    },

    /**
     * Stop an instance via its ACTUAL supervising OS manager when supervised (preventing crash-restart loops!),
     * or gracefully stop a verified owned direct process (`SIGTERM` / `taskkill /T`).
     */
    async stopInstance(instance, probeResult, { dryRun = false } = {}) {
      const svc = probeResult?.serviceStatus ?? await this.queryServiceStatus(instance)
      if (svc?.known && svc.active) {
        if (svc.managerKind === 'systemd-user' || svc.managerKind === 'systemd-system') {
          const scopeArgs = svc.managerKind === 'systemd-system' ? [] : ['--user']
          if (dryRun) {
            return { ok: true, dryRun: true, managedBy: svc.managerKind, message: `[dry-run] Would stop ${svc.unitName} via ${svc.managerKind}` }
          }
          const res = execCmd('systemctl', [...scopeArgs, 'stop', svc.unitName], { timeout: 15_000 })
          if (res.error || res.status !== 0) {
            return { ok: false, code: 'SERVICE_STOP_FAILED', managedBy: svc.managerKind, message: res.stderr?.trim() || res.error?.message || `systemctl stop ${svc.unitName} failed` }
          }
          const after = await this.queryServiceStatus(instance)
          return { ok: !after?.active, managedBy: svc.managerKind, stoppedPid: svc.pid ?? null, signal: 'SYSTEMCTL_STOP' }
        }
        if (svc.managerKind === 'launchd-agent' || svc.managerKind === 'launchd-daemon') {
          if (dryRun) {
            return { ok: true, dryRun: true, managedBy: svc.managerKind, message: `[dry-run] Would bootout ${svc.unitName} via ${svc.managerKind}` }
          }
          const res = execCmd('launchctl', ['bootout', `${svc.domain}/${svc.unitName}`], { timeout: 15_000 })
          if (res.error || res.status !== 0) {
            return { ok: false, code: 'SERVICE_STOP_FAILED', managedBy: svc.managerKind, message: res.stderr?.trim() || res.error?.message || `launchctl bootout failed for ${svc.unitName}` }
          }
          const after = await this.queryServiceStatus(instance)
          return { ok: !after?.active, managedBy: svc.managerKind, stoppedPid: svc.pid ?? null, signal: 'LAUNCHCTL_BOOTOUT' }
        }
        if (svc.managerKind === 'windows-service') {
          if (dryRun) {
            return { ok: true, dryRun: true, managedBy: 'windows-service', message: `[dry-run] Would stop Windows Service ${svc.unitName}` }
          }
          const res = execCmd('sc.exe', ['stop', svc.unitName], { timeout: 15_000 })
          if (res.error || res.status !== 0) {
            return { ok: false, code: 'SERVICE_STOP_FAILED', managedBy: 'windows-service', message: res.stderr?.trim() || res.stdout?.trim() || `sc.exe stop ${svc.unitName} failed` }
          }
          const deadline = Date.now() + 8000
          let after = await this.queryServiceStatus(instance)
          while (after?.active && Date.now() < deadline) {
            await delay(250)
            after = await this.queryServiceStatus(instance)
          }
          return { ok: !after?.active, managedBy: 'windows-service', stoppedPid: svc.pid ?? null, signal: 'SC_STOP' }
        }
      }

      if (dryRun) {
        return { ok: true, dryRun: true, message: `[dry-run] Would stop ${instance.id}` }
      }
      const pid = probeResult?.status?.verifiedPid ?? null
      if (!pid || !isPidAlive(pid)) {
        return { ok: true, alreadyStopped: true, stoppedPid: null }
      }
      if (platform === 'win32') {
        // F1 & F6: Enumerate process tree via Win32_Process and NEVER use blind `taskkill /T`,
        // so we strictly exclude our own runner process, its ancestors, and any other runner.mjs.
        let processRows = []
        const treePs = [
          '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
          '$OutputEncoding = [Console]::OutputEncoding',
          "$ErrorActionPreference = 'SilentlyContinue'",
          '$rows = @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; parentPid = [int]$_.ParentProcessId; executablePath = [string]$_.ExecutablePath; commandLine = [string]$_.CommandLine } })',
          'if ($rows.Count -gt 0) { $rows | ConvertTo-Json -Compress } else { "[]" }',
        ].join('; ')
        const treeEncoded = Buffer.from(treePs, 'utf16le').toString('base64')
        for (const shellBin of ['powershell.exe', 'pwsh']) {
          try {
            const treeRes = execCmd(shellBin, ['-NoProfile', '-NonInteractive', '-EncodedCommand', treeEncoded], { timeout: 4000, windowsHide: true })
            if (!treeRes.error && treeRes.status === 0 && treeRes.stdout?.trim()) {
              const parsed = JSON.parse(treeRes.stdout.trim())
              processRows = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' ? [parsed] : [])
              break
            }
          } catch {}
        }
        const stopPlan = selectWindowsStopTargets(pid, process.pid, processRows)
        if (stopPlan.refusedSelf) {
          return {
            ok: false,
            code: 'STOP_REFUSED_SELF',
            message: `Refusing to terminate PID ${pid} because it is the current manager/runner process itself (pid=${process.pid}).`,
          }
        }
        const explicitPidArgs = stopPlan.stopPids.flatMap(target => ['/PID', String(target)])
        let gracefulDispatched = false
        try {
          const graceful = execCmd('taskkill', explicitPidArgs, { timeout: 5000, windowsHide: true })
          if (!graceful.error && graceful.status === 0) gracefulDispatched = true
        } catch {}
        if (gracefulDispatched) {
          const deadline = Date.now() + 4000
          while (Date.now() < deadline) {
            if (!isPidAlive(pid)) {
              return {
                ok: true,
                stoppedPid: pid,
                signal: 'WM_CLOSE',
                graceful: true,
                excludedProtectedPids: stopPlan.hasProtectedDescendant,
              }
            }
            await delay(100)
          }
        } else if (!isPidAlive(pid)) {
          return {
            ok: true,
            stoppedPid: pid,
            signal: 'WM_CLOSE',
            graceful: true,
            excludedProtectedPids: stopPlan.hasProtectedDescendant,
          }
        }
        const remainingPids = stopPlan.stopPids.filter(p => p === pid || isPidAlive(p))
        const forcedArgs = [...remainingPids.flatMap(target => ['/PID', String(target)]), '/F']
        try {
          const forced = execCmd('taskkill', forcedArgs, { timeout: 5000, windowsHide: true })
          if (forced.error && isPidAlive(pid)) process.kill(pid, 'SIGKILL')
        } catch (error) {
          if (error?.code !== 'ESRCH' && isPidAlive(pid)) {
            try { process.kill(pid, 'SIGKILL') } catch {}
          }
        }
        const forceDeadline = Date.now() + 1200
        while (Date.now() < forceDeadline && isPidAlive(pid)) {
          await delay(100)
        }
        return {
          ok: !isPidAlive(pid),
          stoppedPid: pid,
          signal: 'TASKKILL_F',
          graceful: false,
          excludedProtectedPids: stopPlan.hasProtectedDescendant,
          forcedReason: gracefulDispatched
            ? 'Process did not exit within graceful WM_CLOSE window; terminated verified non-protected PIDs.'
            : 'Windows consoleless process does not accept WM_CLOSE or POSIX SIGTERM; terminated verified non-protected PIDs without tree-killing runner/ancestors.',
        }
      }
      try {
        process.kill(pid, 'SIGTERM')
      } catch (error) {
        if (error?.code === 'ESRCH') return { ok: true, alreadyStopped: true, stoppedPid: pid }
        return { ok: false, code: 'STOP_FAILED', message: `Failed to signal PID ${pid}: ${error.message}` }
      }
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        if (!isPidAlive(pid)) return { ok: true, stoppedPid: pid, signal: 'SIGTERM' }
        await delay(100)
      }
      try {
        process.kill(pid, 'SIGKILL')
      } catch (error) {
        if (error?.code !== 'ESRCH') {
          return { ok: false, code: 'STOP_FAILED', message: `Process ${pid} ignored SIGTERM and SIGKILL failed: ${error.message}` }
        }
      }
      await delay(150)
        return { ok: !isPidAlive(pid), stoppedPid: pid, signal: 'SIGKILL' }
    },

    /**
     * Native single-step supervised restart when actually managed by systemd or launchd
     * (keeps the restarted process inside OS supervision with zero duplicate processes).
     * Returns `null` when direct stop+start should be used instead.
     */
    async restartSupervisedInstance(instance, profile, probeResult, { dryRun = false } = {}) {
      const svc = probeResult?.serviceStatus ?? await this.queryServiceStatus(instance)
      if (!svc?.known || !svc.active) return null
      if (svc.managerKind === 'systemd-user' || svc.managerKind === 'systemd-system') {
        const scopeArgs = svc.managerKind === 'systemd-system' ? [] : ['--user']
        if (dryRun) {
          return { ok: true, dryRun: true, managedBy: svc.managerKind, command: ['systemctl', ...scopeArgs, 'restart', svc.unitName] }
        }
        const res = execCmd('systemctl', [...scopeArgs, 'restart', svc.unitName], { timeout: 15_000 })
        if (res.error || res.status !== 0) {
          return { ok: false, code: 'SERVICE_RESTART_FAILED', managedBy: svc.managerKind, message: res.stderr?.trim() || res.error?.message || `systemctl restart ${svc.unitName} failed` }
        }
        const after = await this.queryServiceStatus(instance)
        return { ok: true, managedBy: svc.managerKind, pid: after?.pid ?? null, command: ['systemctl', ...scopeArgs, 'restart', svc.unitName], commandHint: `--profile ${profile.name}` }
      }
      if (svc.managerKind === 'launchd-agent' || svc.managerKind === 'launchd-daemon') {
        if (dryRun) {
          return { ok: true, dryRun: true, managedBy: svc.managerKind, command: ['launchctl', 'kickstart', '-k', `${svc.domain}/${svc.unitName}`] }
        }
        const res = execCmd('launchctl', ['kickstart', '-k', `${svc.domain}/${svc.unitName}`], { timeout: 15_000 })
        if (res.error || res.status !== 0) {
          return { ok: false, code: 'SERVICE_RESTART_FAILED', managedBy: svc.managerKind, message: res.stderr?.trim() || res.error?.message || `launchctl kickstart -k failed for ${svc.unitName}` }
        }
        const after = await this.queryServiceStatus(instance)
        return { ok: true, managedBy: svc.managerKind, pid: after?.pid ?? null, command: ['launchctl', 'kickstart', '-k', `${svc.domain}/${svc.unitName}`], commandHint: `--profile ${profile.name}` }
      }
      return null
    },

    /**
     * Initialize a custom-named Web profile from the official `web` default template
     * (`dsh --profile <name> --from-default-profile web --dump-config`) when the profile
     * does not yet exist on disk. Without this, DSH initializes non-`web` profile names
     * with only `@deepseek-ai/dsh-base` (missing `@deepseek-ai/dsh-web-app`), causing web
     * startup to time out without an HTTP listener (BUG-02).
     */
    async initWebProfile(installation, profile, { dryRun = false } = {}) {
      if (typeof overrides.initWebProfile === 'function') {
        return overrides.initWebProfile(installation, profile, { dryRun })
      }
      if (!profile?.name || profile.name === 'web') {
        return { ok: true, skipped: true, reason: 'default_web_profile' }
      }
      if (profile.profileDir && await pathExists(join(profile.profileDir, 'package.json'))) {
        return { ok: true, skipped: true, reason: 'already_initialized' }
      }
      const cli = installation?.cliPath || installation?.executablePath
      if (!cli) {
        return { ok: false, exitCode: 127, code: 'EXECUTABLE_MISSING', message: 'No official DSH CLI path recorded for this installation.' }
      }
      const fullArgs = ['--profile', profile.name, '--from-default-profile', 'web', '--dump-config']
      if (dryRun) {
        return { ok: true, dryRun: true, exitCode: 0, command: [cli, ...fullArgs], message: `[dry-run] ${cli} ${fullArgs.join(' ')}` }
      }
      if (typeof overrides.execCmd !== 'function' && !(await pathExists(cli))) {
        return { ok: false, exitCode: 127, code: 'EXECUTABLE_MISSING', command: [cli, ...fullArgs], message: `DSH CLI executable not found: ${cli}` }
      }
      const envPath = buildRuntimePath(platform, [dirname(cli)], profile.dshHome)
      const runEnv = { ...process.env, PATH: envPath, DSH_HOME: profile.dshHome }
      let res
      if (typeof overrides.execCmd === 'function') {
        res = overrides.execCmd(cli, fullArgs, { env: runEnv, timeout: 180_000 })
      } else {
        const launchSpec = platform === 'win32'
          ? resolveWindowsDirectLaunch(cli, fullArgs, profile.dshHome)
          : { command: cli, args: fullArgs, shell: false, windowsVerbatimArguments: false }
        res = spawnSync(launchSpec.command, launchSpec.args, {
          stdio: ['ignore', 'ignore', 2],
          env: runEnv,
          shell: false,
          ...(launchSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          timeout: 180_000,
          windowsHide: true,
        })
      }
      if (res.error) {
        return { ok: false, exitCode: 1, code: 'PROFILE_INIT_FAILED', command: [cli, ...fullArgs], message: res.error.message }
      }
      if (res.status !== 0) {
        const detail = String(res.stderr ?? res.stdout ?? '').trim().slice(0, 400)
        return {
          ok: false,
          exitCode: res.status ?? 1,
          code: 'PROFILE_INIT_FAILED',
          command: [cli, ...fullArgs],
          message: detail || `dsh --profile ${profile.name} --from-default-profile web --dump-config failed (exit ${res.status ?? 1})`,
        }
      }
      if (typeof overrides.execCmd !== 'function' && profile.profileDir && !(await pathExists(join(profile.profileDir, 'package.json')))) {
        return {
          ok: false,
          exitCode: 1,
          code: 'PROFILE_INIT_FAILED',
          command: [cli, ...fullArgs],
          message: `DSH profile initialization exited 0, but ${join(profile.profileDir, 'package.json')} was not created.`,
        }
      }
      return { ok: true, initialized: true, exitCode: 0, command: [cli, ...fullArgs] }
    },

    /**
     * Run official `dsh plugin --profile <name> <args...>` CLI (offline-safe).
     */
    async runDshPluginCli(installation, profile, args, { dryRun = false } = {}) {
      const cli = installation?.cliPath || installation?.executablePath
      if (!cli) {
        return { ok: false, exitCode: 127, message: 'No official DSH CLI path recorded for this installation.' }
      }
      const fullArgs = ['plugin', '--profile', profile.name, ...args]
      if (dryRun) {
        return { ok: true, dryRun: true, exitCode: 0, command: [cli, ...fullArgs], message: `[dry-run] ${cli} ${fullArgs.join(' ')}` }
      }
      const envPath = buildRuntimePath(platform, [dirname(cli)], profile.dshHome)
      const launchSpec = platform === 'win32'
        ? resolveWindowsDirectLaunch(cli, fullArgs, profile.dshHome)
        : { command: cli, args: fullArgs, shell: false, windowsVerbatimArguments: false }
      const res = spawnSync(launchSpec.command, launchSpec.args, {
        stdio: ['inherit', 2, 2],
        env: { ...process.env, PATH: envPath, DSH_HOME: profile.dshHome },
        shell: false,
        windowsHide: true,
        ...(launchSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      })
      if (res.error) {
        return { ok: false, exitCode: 1, message: res.error.message }
      }
      return { ok: res.status === 0, exitCode: res.status ?? 1, command: [cli, ...fullArgs] }
    },

    /**
     * Install or switch `@deepseek-ai/dsh` (Web CLI mode) into a dedicated prefix directory.
     * Also ensures `pnpm` is available inside `<installDir>/node_modules/.bin` so `dsh plugin add`
     * works cleanly on fresh hosts without requiring global pnpm installation.
     */
    async installDshWeb({
      installDir,
      version = 'latest',
      packageSpec = null,
      registry = null,
      ensurePnpm = true,
      forceReinstall = false,
      dryRun = false,
      fetchImpl = globalThis.fetch,
    } = {}) {
      const targetDir = resolve(installDir)
      const binName = platform === 'win32' ? 'dsh.cmd' : 'dsh'
      const executablePath = join(targetDir, 'node_modules', '.bin', binName)
      const dshSpec = typeof packageSpec === 'string' && packageSpec.trim()
        ? packageSpec.trim()
        : `@deepseek-ai/dsh@${version || 'latest'}`
      const packages = [dshSpec]
      const isLocalArtifact = Boolean(
        typeof packageSpec === 'string'
        && packageSpec.trim()
        && (existsSync(packageSpec) || /\.(tgz|tar\.gz)$/iu.test(packageSpec.trim())),
      )
      const pnpmBin = join(targetDir, 'node_modules', '.bin', platform === 'win32' ? 'pnpm.cmd' : 'pnpm')
      if (ensurePnpm && !isLocalArtifact) {
        if (!existsSync(pnpmBin)) packages.push('pnpm@10')
      }

      // Fast reuse when the exact requested DSH Web CLI (+ pnpm) is already installed in `targetDir`
      // so re-running setup after a partial failure or plugin change skips redundant multi-minute npm installs.
      if (!dryRun && !forceReinstall && !isLocalArtifact && !packageSpec && await pathExists(executablePath)) {
        const existingPkg = await readJsonSafe(join(targetDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
        const installedVer = existingPkg.exists && !existingPkg.error && typeof existingPkg.value?.version === 'string'
          ? existingPkg.value.version.trim()
          : null
        const pnpmReady = !ensurePnpm || existsSync(pnpmBin)
        if (installedVer && pnpmReady) {
          let matchesTarget = installedVer === version
          if (!matchesTarget && (version === 'latest' || version === 'next' || version === 'alpha')) {
            const tags = await fetchNpmDshDistTags({ registry, fetchImpl }).catch(() => null)
            if (tags?.[version] && tags[version] === installedVer) {
              matchesTarget = true
            }
          }
          if (matchesTarget) {
            return {
              ok: true,
              reusedExisting: true,
              installDir: targetDir,
              executablePath,
              cliPath: executablePath,
              version: installedVer,
            }
          }
        }
      }
      const npmCmd = platform === 'win32' ? 'npm.cmd' : 'npm'
      const npmArgs = ['install', '--no-audit', '--no-fund', '--prefix', targetDir]
      if (typeof registry === 'string' && registry.trim()) {
        npmArgs.push('--registry', registry.trim())
      }
      npmArgs.push(...packages)

      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          installDir: targetDir,
          executablePath,
          cliPath: executablePath,
          version: version || 'latest',
          command: [npmCmd, ...npmArgs],
          message: `[dry-run] Would run: ${npmCmd} ${npmArgs.join(' ')}`,
        }
      }

      await mkdir(targetDir, { recursive: true })
      const npmEnvPath = buildRuntimePath(platform, [], null)
      const npmLaunchSpec = platform === 'win32'
        ? resolveWindowsNpmDirectLaunch(npmArgs, npmEnvPath, null)
        : { command: npmCmd, args: npmArgs, shell: false, windowsVerbatimArguments: false }
      const res = spawnSync(npmLaunchSpec.command, npmLaunchSpec.args, {
        stdio: ['inherit', 2, 2],
        shell: false,
        windowsHide: true,
        ...(npmLaunchSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        env: { ...process.env, PATH: npmEnvPath },
      })
      if (res.error) {
        return {
          ok: false,
          code: 'NPM_EXEC_FAILED',
          message: `Failed to execute ${npmCmd}: ${res.error.message}`,
          command: [npmCmd, ...npmArgs],
        }
      }
      if (res.status !== 0) {
        return {
          ok: false,
          code: 'DSH_INSTALL_FAILED',
          exitCode: res.status ?? 1,
          message: `${npmCmd} install exited with status ${res.status ?? 1}`,
          command: [npmCmd, ...npmArgs],
        }
      }
      if (!(await pathExists(executablePath))) {
        return {
          ok: false,
          code: 'DSH_BINARY_MISSING',
          message: `Expected DSH executable was not created at ${executablePath}`,
          command: [npmCmd, ...npmArgs],
        }
      }

      let installedVersion = version
      const pkg = await readJsonSafe(join(targetDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
      if (pkg.exists && !pkg.error && typeof pkg.value?.version === 'string') {
        installedVersion = pkg.value.version
      } else {
        const verLaunchSpec = platform === 'win32'
          ? resolveWindowsDirectLaunch(executablePath, ['--version'], null)
          : { command: executablePath, args: ['--version'], shell: false, windowsVerbatimArguments: false }
        const verRes = spawnSync(verLaunchSpec.command, verLaunchSpec.args, {
          encoding: 'utf8',
          timeout: 10_000,
          shell: false,
          windowsHide: true,
          ...(verLaunchSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        })
        if (verRes.status === 0 && verRes.stdout?.trim()) {
          installedVersion = verRes.stdout.trim()
        }
      }

      return {
        ok: true,
        installDir: targetDir,
        executablePath,
        cliPath: executablePath,
        version: installedVersion,
        command: [npmCmd, ...npmArgs],
      }
    },

    /**
     * Download, verify (SHA-512 / SHA-256), and launch the official Desktop installer.
     * Never mutates `app.asar` in place; refuses unverified Desktop platforms unless
     * an explicit `--manifest` + `--offline-dir` artifact is supplied.
     */
    async installDshDesktop({
      downloadDir,
      version = null,
      channel = 'stable',
      artifactInfo = null,
      dryRun = false,
      launchInstaller = true,
      fetchImpl = globalThis.fetch,
    } = {}) {
      const caps = describePlatformCapabilities({ platform, arch })
      const normalizedChannel = channel === 'dev' || channel === 'nightly' ? 'dev' : 'stable'
      const feedChannel = normalizedChannel === 'dev' ? 'nightly' : (caps.desktopFeed?.channel || 'stable')
      let installerPath = null
      let resolvedVersion = version
      let downloadUrl = null
      let expectedSha512 = null
      let expectedSize = null

      if (artifactInfo?.resolvedPath) {
        installerPath = artifactInfo.resolvedPath
        resolvedVersion = version || artifactInfo.version || 'custom'
      } else {
        if (!caps.desktopFeed?.verified || !caps.desktopFeed.feedUrl) {
          return {
            ok: false,
            code: 'UNSUPPORTED_PLATFORM',
            message: `No verified official Desktop feed for ${platform}-${arch}; supply --manifest and --offline-dir, or use --mode web.`,
          }
        }
        const release = await fetchDesktopFeedRelease(caps.desktopFeed.feedUrl, {
          channel: feedChannel,
          fetchImpl,
        })
        if (version && version !== 'latest' && release.version !== version) {
          return {
            ok: false,
            code: 'DESKTOP_VERSION_MISMATCH',
            message: `Official ${platform}-${arch} ${feedChannel} feed currently offers ${release.version}, not ${version}. Supply --manifest and --offline-dir to install a pinned Desktop version.`,
            feedRelease: release,
          }
        }
        resolvedVersion = release.version
        downloadUrl = release.downloadUrl
        expectedSha512 = release.sha512
        expectedSize = release.size
      }

      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          channel: normalizedChannel,
          feedChannel,
          version: resolvedVersion,
          installerPath,
          downloadUrl,
          sha512: expectedSha512,
          size: expectedSize,
          message: installerPath
            ? `[dry-run] Would launch verified local Desktop installer ${installerPath}`
            : `[dry-run] Would download and verify Desktop ${resolvedVersion} from ${downloadUrl}`,
        }
      }

      if (!installerPath) {
        const targetDownloadDir = resolve(downloadDir)
        await mkdir(targetDownloadDir, { recursive: true })
        const fileName = basename(new URL(downloadUrl).pathname) || `deepseek-harness-${resolvedVersion}.exe`
        const finalPath = join(targetDownloadDir, fileName)
        const partialPath = `${finalPath}.partial`

        // Reuse cached installer if checksum already matches.
        let reuseExisting = false
        if (await pathExists(finalPath)) {
          const check = await verifyArtifactChecksum(finalPath, {
            sha512: expectedSha512 ?? undefined,
            bytes: expectedSize ?? undefined,
          })
          reuseExisting = check.ok
        }

        if (!reuseExisting) {
          const res = await fetchImpl(downloadUrl)
          if (!res.ok || !res.body) {
            return {
              ok: false,
              code: 'DOWNLOAD_FAILED',
              message: `Failed to download Desktop installer from ${downloadUrl} (HTTP ${res.status})`,
            }
          }
          await pipeline(Readable.fromWeb(res.body), createWriteStream(partialPath))
          const check = await verifyArtifactChecksum(partialPath, {
            sha512: expectedSha512 ?? undefined,
            bytes: expectedSize ?? undefined,
          })
          if (!check.ok) {
            await rm(partialPath, { force: true }).catch(() => {})
            return {
              ok: false,
              code: check.code || 'ARTIFACT_VERIFICATION_FAILED',
              message: check.message,
            }
          }
          await rename(partialPath, finalPath)
        }
        installerPath = finalPath
      }

      if (launchInstaller) {
        const run = spawnSync(installerPath, [], {
          stdio: 'inherit',
          windowsHide: false,
        })
        if (run.error) {
          return {
            ok: false,
            code: 'INSTALLER_LAUNCH_FAILED',
            installerPath,
            message: `Failed to run Desktop installer ${installerPath}: ${run.error.message}`,
          }
        }
        if (run.status !== 0) {
          return {
            ok: false,
            code: 'INSTALLER_FAILED',
            installerPath,
            exitCode: run.status ?? 1,
            message: `Desktop installer exited with status ${run.status ?? 1}`,
          }
        }
      }

      return {
        ok: true,
        channel: normalizedChannel,
        feedChannel,
        version: resolvedVersion,
        installerPath,
        downloadUrl,
        launched: launchInstaller,
      }
    },

    ...overrides,
  }
}

function quotePosixArg(arg) {
  if (/^[A-Za-z0-9_./:=+-]+$/u.test(arg)) return arg
  return `'${String(arg).replace(/'/gu, "'\\''")}'`
}

function escapeXml(str) {
  return String(str)
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;')
}

export function parentDirectory(p) {
  return typeof p === 'string' && p ? dirname(p) : ''
}
