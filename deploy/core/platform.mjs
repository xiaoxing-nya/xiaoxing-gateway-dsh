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
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { mkdir, open, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { isPidAlive, pathExists, readJsonSafe } from './fs-atomic.mjs'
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
 * Detect whether Linux systemd is actually active as PID 1 (false inside Docker/CNB containers).
 */
function detectSystemdRunning(platform) {
  if (platform !== 'linux') return false
  try {
    const res = spawnSync('systemctl', ['is-system-running'], { encoding: 'utf8', timeout: 3000 })
    const out = `${res.stdout ?? ''} ${res.stderr ?? ''}`.trim().toLowerCase()
    return out.includes('running') || out.includes('degraded') || out.includes('starting')
  } catch {
    return false
  }
}

/**
 * Build platform capability matrix honestly for the current OS & mode.
 * @param {{ platform?: string, arch?: string, isElevated?: boolean, hasGraphicalSession?: boolean, systemdRunning?: boolean }} [env]
 */
export function describePlatformCapabilities(env = {}) {
  const platform = env.platform ?? process.platform
  const arch = env.arch ?? process.arch
  const isElevated = typeof env.isElevated === 'boolean' ? env.isElevated : detectElevation(platform)
  const hasGraphicalSession = typeof env.hasGraphicalSession === 'boolean'
    ? env.hasGraphicalSession
    : detectGraphicalSession(platform)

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
          supportedScopes: ['login', 'boot'],
          loginManager: 'windows-task-scheduler',
          bootManager: 'windows-service',
          bootRequiresPrivilege: true,
          crashRecoveryByScope: {
            login: { supported: false, mechanism: 'none', noteKey: 'win32_web_login', note: 'Windows Task Scheduler logon tasks launch at sign-in without continuous crash-restart supervision.' },
            boot: { supported: true, mechanism: 'windows-service-recovery', noteKey: 'win32_web_boot', note: 'Windows Service Control Manager supports native failure restart actions (sc failure).' },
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
    const systemdRunning = typeof env.systemdRunning === 'boolean'
      ? env.systemdRunning
      : (platform === process.platform ? detectSystemdRunning(platform) : true)
    return {
      platform,
      arch,
      isElevated,
      hasGraphicalSession,
      systemdRunning,
      desktopFeed,
      autostart: {
        web: {
          supportedScopes: ['login', 'boot'],
          loginManager: 'systemd-user',
          bootManager: 'systemd-system',
          bootRequiresPrivilege: true,
          systemdRunning,
          crashRecoveryByScope: {
            login: {
              supported: systemdRunning,
              mechanism: systemdRunning ? 'systemd-restart-on-failure' : 'none',
              noteKey: systemdRunning ? 'linux_web_login_systemd' : 'linux_web_login_offline',
              note: systemdRunning
                ? 'systemd --user unit uses Restart=on-failure (user stop via systemctl stop is not treated as failure).'
                : 'systemd is offline in this environment (for example, inside a container without PID 1 systemd); unit files can be rendered for preview, but live systemd supervision is unavailable.',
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
  return false
}

function detectGraphicalSession(platform) {
  if (platform === 'win32' || platform === 'darwin') return true
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
}

/**
 * Generate the native OS autostart unit/task definition for an instance (pure, testable, previewable).
 * @param {{ instance: object, installation: object, profile: object, platform?: string }} params
 */
export function renderAutostartDefinition({ instance, installation, profile, platform = process.platform }) {
  const scope = instance.autostartPolicy?.scope ?? 'login'
  const unitName = instance.autostartPolicy?.unitName || `xiaoxing-dsh-${instance.id.replace(/[^a-zA-Z0-9_-]/gu, '-')}`
  const crashRecovery = instance.autostartPolicy?.crashRecovery === 'os-managed'
  const launchArgs = buildInstanceLaunchArgs(instance, profile)
  const exe = installation.executablePath || installation.cliPath || 'dsh'

  if (platform === 'linux') {
    const isBoot = scope === 'boot'
    const execStart = [exe, ...launchArgs].map(quotePosixArg).join(' ')
    const managedNodeBin = join(profile.dshHome, 'xiaoxing', 'runtime', 'node', 'bin')
    const pathEntries = [dirname(exe), managedNodeBin, '/usr/local/bin', '/usr/bin', '/bin']
      .filter((v, idx, arr) => v && arr.indexOf(v) === idx)
    const unitText = [
      '[Unit]',
      `Description=Xiaoxing Managed DSH Instance (${instance.displayName})`,
      'After=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `Environment="DSH_HOME=${profile.dshHome}"`,
      `Environment="PATH=${pathEntries.join(':')}"`,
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
      : join(homedir(), '.config', 'systemd', 'user', `${unitName}.service`)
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
    const pathEntries = [dirname(exe), managedNodeBin, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
      .filter((v, idx, arr) => v && arr.indexOf(v) === idx)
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
      '    <key>DSH_HOME</key>',
      `    <string>${escapeXml(profile.dshHome)}</string>`,
      '    <key>PATH</key>',
      `    <string>${escapeXml(pathEntries.join(':'))}</string>`,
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
      : join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`)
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
    const binPath = `"${exe}" ${launchArgs.map(a => `"${a}"`).join(' ')}`.trim()
    return {
      managerKind: 'windows-service',
      unitName,
      targetPath: `Service:${unitName}`,
      requiresPrivilege: true,
      content: binPath,
      commandPreview: crashRecovery
        ? `sc.exe create "${unitName}" binPath= "${binPath}" start= auto && sc.exe failure "${unitName}" reset= 86400 actions= restart/5000/restart/15000/restart/30000`
        : `sc.exe create "${unitName}" binPath= "${binPath}" start= auto`,
    }
  }
  const taskName = `\\XiaoxingBot\\${unitName}`
  const taskArgs = launchArgs.join(' ')
  return {
    managerKind: 'windows-task-scheduler',
    unitName: taskName,
    targetPath: `TaskScheduler:${taskName}`,
    requiresPrivilege: false,
    content: JSON.stringify({ taskName, executable: exe, arguments: taskArgs, dshHome: profile.dshHome }, null, 2),
    commandPreview: `schtasks /Create /TN "${taskName}" /SC ONLOGON /TR "\\"${exe}\\" ${taskArgs}" /F`,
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
    return { command: exe, args, shell: true, resolvedEntry: null }
  }

  const resolvedHome = dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const managedNode = join(resolvedHome, 'xiaoxing', 'runtime', 'node', 'node.exe')
  let nodeExe = 'node.exe'
  if (typeof process.env.XIAOXING_NODE === 'string' && process.env.XIAOXING_NODE.trim() && existsSync(process.env.XIAOXING_NODE.trim())) {
    nodeExe = process.env.XIAOXING_NODE.trim()
  } else if (existsSync(managedNode)) {
    nodeExe = managedNode
  } else if (process.execPath && /^node(?:\.exe)?$/iu.test(basename(process.execPath))) {
    nodeExe = process.execPath
  }

  return {
    command: nodeExe,
    args: [jsEntry, ...args],
    shell: false,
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

    async checkExecutableExists(targetPath) {
      if (!targetPath) return false
      return pathExists(targetPath)
    },

    /**
     * Query OS autostart registration status honestly (including container systemd-offline detection).
     */
    async queryAutostart(instance, installation, profile) {
      const def = renderAutostartDefinition({ instance, installation, profile, platform })
      const exeExists = await pathExists(installation?.executablePath || installation?.cliPath || '')
      const targetExists = def.targetPath.startsWith('Service:') || def.targetPath.startsWith('TaskScheduler:')
        ? null
        : existsSync(def.targetPath)

      if (platform === 'linux') {
        const systemdRunning = detectSystemdRunning(platform)
        let enabledLive = null
        if (systemdRunning && targetExists) {
          const scopeArgs = def.managerKind === 'systemd-system' ? [] : ['--user']
          const res = spawnSync('systemctl', [...scopeArgs, 'is-enabled', def.unitName], { encoding: 'utf8', timeout: 3000 })
          enabledLive = res.status === 0
        }
        return {
          configured: Boolean(instance.autostartPolicy?.enabled),
          managerKind: def.managerKind,
          unitName: def.unitName,
          targetPath: def.targetPath,
          targetPathExists: targetExists,
          executableExists: exeExists,
          systemdRunning,
          verifiedLive: systemdRunning,
          enabledLive,
          note: systemdRunning
            ? 'Verified against live Linux systemd.'
            : 'systemd is offline in this environment (container without PID 1 systemd); unit files cannot be activated live.',
        }
      }

      return {
        configured: Boolean(instance.autostartPolicy?.enabled),
        managerKind: def.managerKind,
        unitName: def.unitName,
        targetPath: def.targetPath,
        targetPathExists: targetExists,
        executableExists: exeExists,
        verifiedLive: false,
        note: 'OS-level query uses target host native service tools when executed directly.',
      }
    },

    /**
     * Apply or preview OS autostart registration.
     */
    async applyAutostart(instance, installation, profile, { enabled, dryRun = true }) {
      const def = renderAutostartDefinition({ instance, installation, profile, platform })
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
        const systemdRunning = detectSystemdRunning(platform)
        if (!systemdRunning) {
          return {
            ok: false,
            code: 'SYSTEMD_OFFLINE',
            definition: def,
            message: `Cannot activate ${def.managerKind} (${def.unitName}): systemd is offline in this container/host (PID 1 is not systemd). Unit preview: ${def.targetPath}`,
          }
        }
        const scopeArgs = def.managerKind === 'systemd-system' ? [] : ['--user']
        if (enabled) {
          await mkdir(dirname(def.targetPath), { recursive: true })
          await writeFile(def.targetPath, def.content, 'utf8')
          const reload = spawnSync('systemctl', [...scopeArgs, 'daemon-reload'], { encoding: 'utf8', timeout: 10_000 })
          if (reload.status !== 0) {
            return { ok: false, code: 'SYSTEMCTL_FAILED', message: reload.stderr?.trim() || 'systemctl daemon-reload failed' }
          }
          const enable = spawnSync('systemctl', [...scopeArgs, 'enable', def.unitName], { encoding: 'utf8', timeout: 10_000 })
          if (enable.status !== 0) {
            return { ok: false, code: 'SYSTEMCTL_FAILED', message: enable.stderr?.trim() || 'systemctl enable failed' }
          }
          return { ok: true, enabled: true, definition: def }
        }
        spawnSync('systemctl', [...scopeArgs, 'disable', def.unitName], { encoding: 'utf8', timeout: 10_000 })
        await rm(def.targetPath, { force: true }).catch(() => {})
        spawnSync('systemctl', [...scopeArgs, 'daemon-reload'], { encoding: 'utf8', timeout: 10_000 })
        return { ok: true, enabled: false, definition: def }
      }

      return {
        ok: false,
        code: 'REQUIRES_LIVE_HOST_CONFIRMATION',
        definition: def,
        message: `Live OS autostart mutation (${def.managerKind}) must be executed directly via standalone script on the target host with user authorization: ${def.commandPreview}`,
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
     * Query OS service status if instance is managed by a live native service manager.
     */
    async queryServiceStatus(instance) {
      if (platform === 'linux' && instance?.autostartPolicy?.enabled && detectSystemdRunning(platform)) {
        const unitName = `${instance.autostartPolicy.unitName || `xiaoxing-dsh-${instance.id}`}.service`
        const scopeArgs = instance.autostartPolicy.scope === 'boot' ? [] : ['--user']
        try {
          const res = spawnSync('systemctl', [...scopeArgs, 'show', unitName, '-p', 'ActiveState,SubState,MainPID'], { encoding: 'utf8', timeout: 3000 })
          if (res.status === 0) {
            const props = Object.fromEntries(
              res.stdout.split(/\r?\n/u).filter(Boolean).map(line => {
                const idx = line.indexOf('=')
                return [line.slice(0, idx), line.slice(idx + 1)]
              }),
            )
            const pid = Number(props.MainPID)
            return {
              known: true,
              active: props.ActiveState === 'active' || props.ActiveState === 'activating',
              failed: props.ActiveState === 'failed',
              pid: Number.isInteger(pid) && pid > 0 ? pid : null,
              state: props.ActiveState,
            }
          }
        } catch {}
      }
      return { known: false, active: false, failed: false, pid: null }
    },

    /**
     * Start an instance directly (detached with stdout/stderr log redirection on Linux/macOS/Windows).
     */
    async startInstance(instance, installation, profile, { dryRun = false, logDir = null, stateDir = null } = {}) {
      const args = buildInstanceLaunchArgs(instance, profile)
      const exe = installation?.executablePath || installation?.cliPath
      if (!exe) {
        return { ok: false, code: 'EXECUTABLE_MISSING', message: 'No executable or CLI path configured for this installation.' }
      }
      if (dryRun) {
        return { ok: true, dryRun: true, command: [exe, ...args], message: `[dry-run] Would start ${instance.id}` }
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
        const child = spawn(launchSpec.command, launchSpec.args, {
          detached: true,
          stdio: ['ignore', outFd, outFd],
          windowsHide: true,
          shell: launchSpec.shell,
          env: {
            ...process.env,
            PATH: envPath,
            DSH_HOME: profile.dshHome,
            DSH_PROFILE: profile.name,
            DSH_PROFILE_DIR: profile.profileDir,
            XIAOXING_GATEWAY_INSTANCE_ID: instance.id,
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
          pid,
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
     * Gracefully stop a verified owned process (`SIGTERM` -> wait up to 5s -> bounded `SIGKILL`).
     * On Windows, uses `taskkill /PID <pid> /T` (then `/F`) to terminate the verified process tree cleanly
     * so child `node.exe` workers never stay orphaned on the listener port.
     */
    async stopInstance(instance, probeResult, { dryRun = false } = {}) {
      if (dryRun) {
        return { ok: true, dryRun: true, message: `[dry-run] Would stop ${instance.id}` }
      }
      const pid = probeResult?.status?.verifiedPid ?? null
      if (!pid || !isPidAlive(pid)) {
        return { ok: true, alreadyStopped: true, stoppedPid: null }
      }
      if (platform === 'win32') {
        let taskkillOk = false
        try {
          const graceful = spawnSync('taskkill', ['/PID', String(pid), '/T'], { timeout: 5000, windowsHide: true })
          if (!graceful.error) taskkillOk = true
        } catch {}
        if (!taskkillOk) {
          try {
            process.kill(pid, 'SIGTERM')
          } catch (error) {
            if (error?.code === 'ESRCH') return { ok: true, alreadyStopped: true, stoppedPid: pid }
            return { ok: false, code: 'STOP_FAILED', message: `Failed to signal PID ${pid}: ${error.message}` }
          }
        }
        const deadline = Date.now() + 3500
        while (Date.now() < deadline) {
          if (!isPidAlive(pid)) return { ok: true, stoppedPid: pid, signal: taskkillOk ? 'TASKKILL_T' : 'SIGTERM' }
          await delay(100)
        }
        try {
          const forced = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 5000, windowsHide: true })
          if (forced.error) process.kill(pid, 'SIGKILL')
        } catch (error) {
          if (error?.code !== 'ESRCH') {
            try { process.kill(pid, 'SIGKILL') } catch {}
          }
        }
        await delay(200)
        return { ok: !isPidAlive(pid), stoppedPid: pid, signal: 'TASKKILL_TF' }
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
      const res = spawnSync(cli, fullArgs, {
        stdio: ['inherit', 2, 2],
        env: { ...process.env, PATH: envPath, DSH_HOME: profile.dshHome },
        shell: platform === 'win32' && cli.toLowerCase().endsWith('.cmd'),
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
      const res = spawnSync(npmCmd, npmArgs, {
        stdio: ['inherit', 2, 2],
        shell: platform === 'win32',
        env: { ...process.env, PATH: buildRuntimePath(platform, [], null) },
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
        const verRes = spawnSync(executablePath, ['--version'], {
          encoding: 'utf8',
          timeout: 10_000,
          shell: platform === 'win32',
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
