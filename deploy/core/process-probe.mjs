/**
 * Process ownership verification and 3-axis status synthesis
 * (`desiredState`, `processState`, `healthState`).
 *
 * Rules from handoff §4:
 * - Never declare health merely from PID or directory existence.
 * - Always verify process ownership before attributing or stopping a process.
 * - Distinguish all 8 health states:
 *   `starting`, `healthy`, `degraded`, `unresponsive`, `stopped`,
 *   `maintenance`, `start_failed`, `unknown`.
 * - User-initiated stop must not be misclassified as a crash failure.
 *
 * @module deploy/core/process-probe
 */

import { isPidAlive } from './fs-atomic.mjs'

const SHELL_WRAPPER_EXECUTABLES = new Set([
  'cmd', 'cmd.exe',
  'powershell', 'powershell.exe',
  'pwsh', 'pwsh.exe',
  'sh', 'bash', 'zsh', 'fish', 'dash', 'ash', 'ksh', 'csh', 'tcsh',
  'conhost', 'conhost.exe',
  'schtasks', 'schtasks.exe',
  'wscript', 'wscript.exe',
  'cscript', 'cscript.exe',
  'wt', 'wt.exe',
  'windowsterminal', 'windowsterminal.exe',
  'openconsole', 'openconsole.exe',
  'tmux', 'screen',
])

const WEB_HOST_EXECUTABLES = new Set([
  'node', 'node.exe', 'nodejs',
  'dsh', 'dsh.exe', 'dsh.cmd',
  'bun', 'bun.exe',
  'deno', 'deno.exe',
])

function extractCommandFirstToken(commandLine) {
  const trimmed = String(commandLine ?? '').trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const q = trimmed[0]
    const end = trimmed.indexOf(q, 1)
    return end > 1 ? trimmed.slice(1, end) : trimmed.slice(1)
  }
  return trimmed.split(/\s+/u)[0] ?? ''
}

function executableBasename(pathText) {
  const norm = String(pathText ?? '').replace(/\\/gu, '/').trim().toLowerCase()
  if (!norm) return ''
  const idx = norm.lastIndexOf('/')
  return idx >= 0 ? norm.slice(idx + 1) : norm
}

/**
 * Return true when an executable path or command line represents an interactive/automation
 * shell or script wrapper that must never be attributed to or terminated as a DSH host.
 * @param {string} [executablePath]
 * @param {string} [commandLine]
 */
export function isShellWrapperProcess(executablePath = '', commandLine = '') {
  const exeBase = executableBasename(executablePath)
  if (exeBase && SHELL_WRAPPER_EXECUTABLES.has(exeBase)) return true
  const cmdFirstBase = executableBasename(extractCommandFirstToken(commandLine))
  if (cmdFirstBase && SHELL_WRAPPER_EXECUTABLES.has(cmdFirstBase)) return true
  return false
}

export const HEALTH_STATES = Object.freeze([
  'starting',
  'healthy',
  'degraded',
  'unresponsive',
  'stopped',
  'maintenance',
  'start_failed',
  'unknown',
])

/**
 * Probe a loopback Web instance's HTTP endpoint with a tight timeout.
 * Inspects HTTP status code, headers, and a bounded body snippet to distinguish
 * reachability, readiness, 5xx failures, and DSH Web identity (so unrelated
 * services sharing a port are never misclassified as healthy).
 *
 * @param {string} url
 * @param {number} [timeoutMs=2500]
 * @returns {Promise<{ reachable: boolean, statusCode: number | null, statusClass?: string, dshSignature?: boolean, expectedAuth?: boolean, contentType?: string | null, latencyMs: number, error?: string }>}
 */
function detectDshHttpSignature(statusCode, headers, bodySnippet) {
  const body = String(bodySnippet ?? '')
  if (
    body.includes('__DSH_BOOT__')
    || body.includes('--dsw-')
    || body.includes('Connect to this Host')
    || body.includes('dsh-auth-')
    || /deepseek[\s-]harness/iu.test(body)
  ) {
    return true
  }
  const csp = String(headers?.get?.('content-security-policy') ?? '')
  const cacheControl = String(headers?.get?.('cache-control') ?? '')
  const nosniff = String(headers?.get?.('x-content-type-options') ?? '')
  if (statusCode === 401 && body.trim().toLowerCase() === 'unauthorized' && cacheControl.includes('no-store')) {
    return true
  }
  if (statusCode === 401 && csp.includes("frame-ancestors 'none'") && nosniff.toLowerCase() === 'nosniff') {
    return true
  }
  return false
}

export async function probeHttpEndpoint(url, timeoutMs = 2500) {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
    })
    let snippet = ''
    try {
      snippet = (await res.text()).slice(0, 2048)
    } catch {}
    const statusCode = res.status
    const statusClass = statusCode >= 500
      ? '5xx'
      : (statusCode >= 400 ? '4xx' : (statusCode >= 300 ? '3xx' : (statusCode >= 200 ? '2xx' : '1xx')))
    const dshSignature = detectDshHttpSignature(statusCode, res.headers, snippet)
    return {
      reachable: true,
      statusCode,
      statusClass,
      dshSignature,
      expectedAuth: statusCode === 401 || statusCode === 403,
      contentType: res.headers?.get?.('content-type') ?? null,
      latencyMs: Date.now() - started,
    }
  } catch (error) {
    return {
      reachable: false,
      statusCode: null,
      statusClass: 'none',
      dshSignature: false,
      expectedAuth: false,
      latencyMs: Date.now() - started,
      error: error?.name === 'AbortError' ? 'timeout' : String(error?.message ?? error),
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Verify whether an observed OS process truly belongs to this DSH instance
 * (so we never confuse a recycled PID or kill an unrelated process).
 *
 * @param {{ pid: number, commandLine?: string, executablePath?: string }} procInfo
 * @param {{ instance: object, installation?: object, profile?: object, strictDiscovery?: boolean }} context
 * @returns {{ owned: boolean, reason: string }}
 */
export function verifyProcessOwnership(procInfo, { instance, installation, profile, strictDiscovery = false }) {
  if (!procInfo || !Number.isInteger(procInfo.pid) || procInfo.pid <= 0) {
    return { owned: false, reason: 'No valid PID recorded.' }
  }
  const normalizePathText = value => String(value ?? '').replace(/\\/gu, '/').toLowerCase()
  const cmd = normalizePathText(procInfo.commandLine)
  const exe = normalizePathText(procInfo.executablePath)
  const combined = `${exe} ${cmd}`.trim()

  if (!combined) {
    return { owned: false, reason: 'Process command line/executable could not be inspected; refusing to assume ownership.' }
  }

  // Never claim or terminate shell wrappers (pwsh, powershell, cmd, bash, sh, etc.) or gateway manager scripts,
  // even when their command strings mention `dsh --profile <name>` (Windows acceptance F2).
  const exeBase = executableBasename(exe)
  const cmdFirstBase = executableBasename(extractCommandFirstToken(cmd))
  const effectiveBase = exeBase || cmdFirstBase
  if (isShellWrapperProcess(exe, cmd)) {
    return {
      owned: false,
      reason: `PID ${procInfo.pid} is a shell/wrapper process (${effectiveBase || 'shell'}); refusing to claim or terminate it as instance "${instance.id}".`,
    }
  }
  if (/(?:^|[\s/"'])(?:xiaoxing\.(?:ps1|sh)|install\.(?:ps1|sh)|deploy\/core\/(?:cli|runner)\.mjs)(?:[\s"']|$)/iu.test(cmd)) {
    return {
      owned: false,
      reason: `PID ${procInfo.pid} is a Xiaoxing CLI/runner process; refusing to claim it as DSH instance "${instance.id}".`,
    }
  }

  const expectedExe = normalizePathText(installation?.executablePath)
  const expectedExeBase = executableBasename(expectedExe)
  const expectedInstallDir = normalizePathText(installation?.installDir)
  const expectedProfile = String(profile?.name ?? '').toLowerCase()
  const expectedPort = instance?.mode === 'web' && Number.isInteger(instance?.launchConfig?.port) ? instance.launchConfig.port : null

  if (expectedPort) {
    const portMatch = /--port["']?(?:=|\s+)["']?(\d+)["']?/iu.exec(cmd)
    if (portMatch && Number(portMatch[1]) !== expectedPort) {
      return {
        owned: false,
        reason: `PID ${procInfo.pid} targets port ${portMatch[1]} instead of instance "${instance.id}" port ${expectedPort}.`,
      }
    }
    if (strictDiscovery && (!portMatch || Number(portMatch[1]) !== expectedPort)) {
      return {
        owned: false,
        reason: `Discovered PID ${procInfo.pid} does not declare expected port ${expectedPort} for Web instance "${instance.id}".`,
      }
    }
  }

  if (instance.mode === 'web' && effectiveBase) {
    const exeAllowed = WEB_HOST_EXECUTABLES.has(effectiveBase)
      || (Boolean(expectedExeBase) && effectiveBase === expectedExeBase)
    if (!exeAllowed) {
      return {
        owned: false,
        reason: `PID ${procInfo.pid} executable (${effectiveBase}) is neither Node.js nor the registered DSH executable for Web instance "${instance.id}".`,
      }
    }
  }

  const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const matchesProfileToken = expectedProfile
    ? (
      new RegExp(`--profile["']?(?:=|\\s+)["']?${escapeRegex(expectedProfile)}["']?(?:\\s|$)`, 'iu').test(combined)
      || new RegExp(`/profiles/${escapeRegex(expectedProfile)}(?:/|\\s|"|'|$)`, 'iu').test(combined)
    )
    : true
  const matchesProfileLoose = !expectedProfile || matchesProfileToken || combined.includes(expectedProfile)

  if (expectedExe && (exe === expectedExe || combined.includes(expectedExe))) {
    if (instance.mode === 'desktop') {
      return { owned: true, reason: 'Executable matches registered Desktop installation.' }
    }
    if (matchesProfileToken || (!cmd.includes('--profile') && matchesProfileLoose)) {
      return { owned: true, reason: 'Executable and profile match registered Web instance.' }
    }
  }
  if (instance.mode === 'web' && expectedInstallDir && combined.includes(expectedInstallDir) && (matchesProfileToken || (!cmd.includes('--profile') && matchesProfileLoose))) {
    return { owned: true, reason: 'Process runs inside registered Web installation directory for this profile.' }
  }
  if (instance.mode === 'desktop' && (combined.includes('deepseek harness') || combined.includes('dsh-desktop'))) {
    return { owned: true, reason: 'Process matches DeepSeek Harness Desktop identity.' }
  }
  // Fallback for genuine DSH CLI invocations (e.g. PATH-resolved `dsh --profile <name>` on macOS/Linux)
  // when verifying a recorded PID (never during broad process discovery when `installDir` is known).
  // Shell wrappers, non-Node/non-DSH executables, wrong ports, and inline eval scripts are already blocked above.
  const isInlineEval = /(?:^|\s)(?:-e|--eval|-p|--print)(?:\s|$)/iu.test(cmd)
  const directDshBinary = effectiveBase === 'dsh' || effectiveBase === 'dsh.exe'
  const dshNodeEntry = (effectiveBase === 'node' || effectiveBase === 'node.exe' || effectiveBase === 'nodejs') && combined.includes('@deepseek-ai/dsh')
  if (
    instance.mode === 'web'
    && (!strictDiscovery || !expectedInstallDir)
    && !isInlineEval
    && (directDshBinary || dshNodeEntry)
    && expectedProfile
    && matchesProfileToken
  ) {
    return { owned: true, reason: 'Process matches DSH Web CLI invocation for this profile.' }
  }
  return {
    owned: false,
    reason: `PID ${procInfo.pid} command signature does not match instance "${instance.id}"; refusing to claim or terminate it.`,
  }
}

/**
 * Synthesize the 3-axis status (`desiredState`, `processState`, `healthState`)
 * from verified evidence without overclaiming.
 *
 * @param {{
 *   instance: object,
 *   installation: object | null,
 *   profile: object | null,
 *   serviceStatus?: { known: boolean, active: boolean, failed?: boolean, pid?: number | null, state?: string } | null,
 *   processInfo?: { alive: boolean, owned: boolean, pid?: number | null, reason?: string } | null,
 *   httpProbe?: { attempted: boolean, reachable: boolean, statusCode?: number | null, error?: string } | null,
 *   inMaintenance?: boolean,
 *   hasDegradedDiagnostics?: boolean,
 *   inCurrentHostProcess?: boolean,
 *   startingGraceMs?: number,
 * }} evidence
 */
export function evaluateInstanceStatus(evidence) {
  const {
    instance,
    serviceStatus = null,
    processInfo = null,
    httpProbe = null,
    inMaintenance = false,
    hasDegradedDiagnostics = false,
    inCurrentHostProcess = false,
    startingGraceMs = 20_000,
  } = evidence

  const desiredState = instance?.desiredState === 'running' ? 'running' : 'stopped'
  const lastStartedAt = instance?.runtimeMeta?.lastStartedAt ? Date.parse(instance.runtimeMeta.lastStartedAt) : 0
  const withinStartingWindow = lastStartedAt > 0 && (Date.now() - lastStartedAt) < startingGraceMs

  let processState = 'unknown'
  if (inCurrentHostProcess) {
    processState = 'running'
  } else if (serviceStatus?.known) {
    if (serviceStatus.failed) processState = 'service_failed'
    else if (serviceStatus.active) processState = 'service_active'
    else processState = 'stopped'
  } else if (processInfo) {
    if (processInfo.alive && processInfo.owned) processState = 'running'
    else if (!processInfo.alive) processState = 'stopped'
    else processState = 'unknown'
  }

  let healthState = 'unknown'
  let reason = 'Unable to verify runtime health.'
  let reasonCode = 'unverified'
  let reasonParams = {}
  let readiness = 'unverified'

  // Compute underlying runtime health & readiness BEFORE applying the maintenance overlay
  // so callers (such as a self-restart task) can still verify real readiness!
  if (inCurrentHostProcess) {
    healthState = hasDegradedDiagnostics ? 'degraded' : 'healthy'
    readiness = hasDegradedDiagnostics ? 'degraded' : 'ready'
    reasonCode = hasDegradedDiagnostics ? 'current_host_degraded' : 'current_host_healthy'
    reason = hasDegradedDiagnostics
      ? 'Current Host process is responding, but one or more components reported degraded diagnostics.'
      : 'Current Host process is running and responding.'
  } else if (processState === 'service_failed') {
    healthState = 'start_failed'
    readiness = 'unavailable'
    reasonCode = 'service_failed'
    reason = 'OS service manager reports the managed service failed to start or crashed.'
  } else if (processState === 'running' || processState === 'service_active') {
    if (httpProbe?.attempted) {
      if (httpProbe.reachable) {
        const code = typeof httpProbe.statusCode === 'number' ? httpProbe.statusCode : null
        reasonParams = { statusCode: code }
        if (code !== null && code >= 500) {
          // 5xx responses are NEVER healthy: distinguish transient startup 503 vs server failure.
          if (code === 503 && withinStartingWindow) {
            healthState = 'starting'
            readiness = 'starting'
            reasonCode = 'web_starting_503'
            reason = `Web endpoint returned HTTP 503 during startup grace window; still initializing.`
          } else if (code === 502 || code === 503 || code === 504) {
            healthState = 'unresponsive'
            readiness = 'unavailable'
            reasonCode = 'web_http_5xx'
            reason = `Web endpoint returned HTTP ${code}; service is unavailable.`
          } else {
            healthState = 'degraded'
            readiness = 'degraded'
            reasonCode = 'web_http_5xx'
            reason = `Web endpoint returned server error HTTP ${code}.`
          }
        } else if (code !== null && code >= 400 && code !== 401 && code !== 403) {
          healthState = 'degraded'
          readiness = 'degraded'
          reasonCode = 'web_unexpected_status'
          reason = `Web endpoint returned unexpected HTTP ${code}; readiness could not be confirmed.`
        } else if (httpProbe.dshSignature === false) {
          // An explicitly non-DSH service responded on this port -> refuse to declare healthy!
          healthState = 'unknown'
          readiness = 'unverified'
          reasonCode = 'web_foreign_service'
          reason = `Endpoint responded (HTTP ${code ?? 'unknown'}) without recognizable DeepSeek Harness identity; refusing to mark healthy.`
        } else {
          // Verified owned process/service + valid 2xx/3xx or expected DSH 401/403 auth response.
          healthState = hasDegradedDiagnostics ? 'degraded' : 'healthy'
          readiness = hasDegradedDiagnostics ? 'degraded' : 'ready'
          reasonCode = hasDegradedDiagnostics ? 'web_degraded' : 'web_healthy'
          reason = hasDegradedDiagnostics
            ? `Endpoint reachable (HTTP ${code}), with degraded diagnostics.`
            : `Process verified and DSH Web endpoint ready (HTTP ${code}).`
        }
      } else if (withinStartingWindow) {
        healthState = 'starting'
        readiness = 'starting'
        reasonCode = 'web_starting'
        reason = 'Process is running and within startup grace window; endpoint not yet ready.'
      } else {
        healthState = 'unresponsive'
        readiness = 'unavailable'
        reasonCode = 'web_unresponsive'
        reasonParams = { error: httpProbe.error ?? 'unreachable' }
        reason = `Process is running but Web endpoint did not respond (${httpProbe.error ?? 'unreachable'}).`
      }
    } else if (instance?.mode === 'desktop') {
      healthState = hasDegradedDiagnostics ? 'degraded' : 'healthy'
      readiness = hasDegradedDiagnostics ? 'degraded' : 'ready'
      reasonCode = 'desktop_healthy'
      reason = 'Desktop process ownership verified.'
    } else {
      healthState = withinStartingWindow ? 'starting' : 'unknown'
      readiness = withinStartingWindow ? 'starting' : 'unverified'
      reasonCode = 'process_running_no_probe'
      reason = 'Process is running, but no HTTP health endpoint could be probed.'
    }
  } else if (processState === 'stopped') {
    if (desiredState === 'stopped') {
      healthState = 'stopped'
      readiness = 'stopped'
      reasonCode = instance?.lastUserStopAt ? 'stopped_by_user' : 'stopped_desired'
      if (instance?.lastUserStopAt) reasonParams = { timestamp: instance.lastUserStopAt }
      reason = instance?.lastUserStopAt
        ? `Stopped by user request at ${instance.lastUserStopAt}.`
        : 'Instance is stopped as desired.'
    } else {
      // Desired running, yet process is stopped.
      healthState = 'start_failed'
      readiness = 'unavailable'
      reasonCode = 'start_failed'
      reason = 'Desired state is running, but no verified process or active service is running.'
    }
  } else {
    healthState = 'unknown'
    readiness = 'unverified'
    reasonCode = 'unverified'
    reason = processInfo?.reason ?? 'Process ownership or service state could not be verified.'
  }

  const underlyingHealthState = healthState
  const underlyingReasonCode = reasonCode
  if (inMaintenance) {
    healthState = 'maintenance'
    reason = 'An active gateway maintenance transaction or one-shot task is running for this instance.'
    reasonCode = 'maintenance'
  }

  return {
    desiredState,
    processState,
    healthState,
    underlyingHealthState,
    underlyingReasonCode,
    readiness,
    reason,
    reasonCode,
    reasonParams,
    verifiedPid: processInfo?.owned ? processInfo.pid : (inCurrentHostProcess ? process.pid : null),
    httpProbe,
  }
}

/**
 * Simple helper checking whether a recorded PID is alive right now.
 */
export function checkPidAlive(pid) {
  return isPidAlive(pid)
}
