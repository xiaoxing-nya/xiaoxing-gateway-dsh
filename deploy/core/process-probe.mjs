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
 * Accepts any valid HTTP response (including 200, 302, 401, 403) as proof the
 * DSH Web server is accepting HTTP connections on that listener.
 *
 * @param {string} url
 * @param {number} [timeoutMs=2500]
 * @returns {Promise<{ reachable: boolean, statusCode: number | null, latencyMs: number, error?: string }>}
 */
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
    return {
      reachable: true,
      statusCode: res.status,
      latencyMs: Date.now() - started,
    }
  } catch (error) {
    return {
      reachable: false,
      statusCode: null,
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
 * @param {{ instance: object, installation?: object, profile?: object }} context
 * @returns {{ owned: boolean, reason: string }}
 */
export function verifyProcessOwnership(procInfo, { instance, installation, profile }) {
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

  const expectedExe = normalizePathText(installation?.executablePath)
  const expectedInstallDir = normalizePathText(installation?.installDir)
  const expectedProfile = String(profile?.name ?? '').toLowerCase()
  const expectedHint = normalizePathText(instance?.runtimeMeta?.lastCommandHint)

  if (expectedExe && (exe === expectedExe || combined.includes(expectedExe))) {
    if (instance.mode === 'desktop') {
      return { owned: true, reason: 'Executable matches registered Desktop installation.' }
    }
    if (!expectedProfile || combined.includes(expectedProfile)) {
      return { owned: true, reason: 'Executable and profile match registered Web instance.' }
    }
  }
  if (instance.mode === 'web' && expectedInstallDir && combined.includes(expectedInstallDir) && (!expectedProfile || combined.includes(expectedProfile))) {
    return { owned: true, reason: 'Process runs inside registered Web installation directory for this profile.' }
  }
  if (expectedHint && combined.includes(expectedHint)) {
    return { owned: true, reason: 'Process command line matches recorded instance launch signature.' }
  }
  if (instance.mode === 'desktop' && (combined.includes('deepseek harness') || combined.includes('dsh-desktop'))) {
    return { owned: true, reason: 'Process matches DeepSeek Harness Desktop identity.' }
  }
  if (instance.mode === 'web' && (combined.includes('@deepseek-ai/dsh') || combined.includes('dsh')) && expectedProfile && combined.includes(expectedProfile)) {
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

  if (inMaintenance) {
    healthState = 'maintenance'
    reason = 'An active gateway maintenance transaction or one-shot task is running for this instance.'
    reasonCode = 'maintenance'
  } else if (inCurrentHostProcess) {
    healthState = hasDegradedDiagnostics ? 'degraded' : 'healthy'
    reasonCode = hasDegradedDiagnostics ? 'current_host_degraded' : 'current_host_healthy'
    reason = hasDegradedDiagnostics
      ? 'Current Host process is responding, but one or more components reported degraded diagnostics.'
      : 'Current Host process is running and responding.'
  } else if (processState === 'service_failed') {
    healthState = 'start_failed'
    reasonCode = 'service_failed'
    reason = 'OS service manager reports the managed service failed to start or crashed.'
  } else if (processState === 'running' || processState === 'service_active') {
    if (httpProbe?.attempted) {
      if (httpProbe.reachable) {
        healthState = hasDegradedDiagnostics ? 'degraded' : 'healthy'
        reasonCode = hasDegradedDiagnostics ? 'web_degraded' : 'web_healthy'
        reasonParams = { statusCode: httpProbe.statusCode }
        reason = hasDegradedDiagnostics
          ? `Endpoint reachable (HTTP ${httpProbe.statusCode}), with degraded diagnostics.`
          : `Process verified and Web endpoint responded (HTTP ${httpProbe.statusCode}).`
      } else if (withinStartingWindow) {
        healthState = 'starting'
        reasonCode = 'web_starting'
        reason = 'Process is running and within startup grace window; endpoint not yet ready.'
      } else {
        healthState = 'unresponsive'
        reasonCode = 'web_unresponsive'
        reasonParams = { error: httpProbe.error ?? 'unreachable' }
        reason = `Process is running but Web endpoint did not respond (${httpProbe.error ?? 'unreachable'}).`
      }
    } else if (instance?.mode === 'desktop') {
      healthState = hasDegradedDiagnostics ? 'degraded' : 'healthy'
      reasonCode = 'desktop_healthy'
      reason = 'Desktop process ownership verified.'
    } else {
      healthState = withinStartingWindow ? 'starting' : 'unknown'
      reasonCode = 'process_running_no_probe'
      reason = 'Process is running, but no HTTP health endpoint could be probed.'
    }
  } else if (processState === 'stopped') {
    if (desiredState === 'stopped') {
      healthState = 'stopped'
      reasonCode = instance?.lastUserStopAt ? 'stopped_by_user' : 'stopped_desired'
      if (instance?.lastUserStopAt) reasonParams = { timestamp: instance.lastUserStopAt }
      reason = instance?.lastUserStopAt
        ? `Stopped by user request at ${instance.lastUserStopAt}.`
        : 'Instance is stopped as desired.'
    } else {
      // Desired running, yet process is stopped.
      healthState = 'start_failed'
      reasonCode = 'start_failed'
      reason = 'Desired state is running, but no verified process or active service is running.'
    }
  } else {
    healthState = 'unknown'
    reasonCode = 'unverified'
    reason = processInfo?.reason ?? 'Process ownership or service state could not be verified.'
  }

  return {
    desiredState,
    processState,
    healthState,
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
