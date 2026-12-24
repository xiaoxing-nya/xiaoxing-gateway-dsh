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

import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRedactedDiagnosticReport, isXiaoxingPackage, runDiagnostics } from './diagnostics.mjs'
import { pathExists, readJsonSafe, withFileLock, writeJsonAtomic } from './fs-atomic.mjs'
import { createPlatformAdapter, renderAutostartDefinition } from './platform.mjs'
import { checkPidAlive, evaluateInstanceStatus, probeHttpEndpoint, verifyProcessOwnership } from './process-probe.mjs'
import { safeErrorMessage } from './redact.mjs'
import {
  checkDshCompatibility,
  computePackageContentFingerprint,
  findXiaoxingCatalogEntry,
  loadReleaseManifest,
  parseGitHubSpec,
  readPnpmLockResolvedPackageSha,
  resolveDshChannelTarget,
  resolveGitHubTarballSpec,
  resolveOfflineArtifact,
  resolvePluginSelection,
} from './release.mjs'
import { StateStore } from './state-store.mjs'
import { createScopedSnapshot, detectInterruptedTransactions, recoverInterruptedTransaction, restoreScopedSnapshot, runTransaction } from './transactions.mjs'

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url))
const RUNNER_SCRIPT = join(CURRENT_DIR, 'runner.mjs')
const REPO_ROOT_CANDIDATE = resolve(CURRENT_DIR, '..', '..')
export const DEFAULT_GATEWAY_GIT_SPEC = 'https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/refs/heads/main.tar.gz'
/** Scoped non-user-data profile configuration files eligible for backups & transactional rollback. */
export const PROFILE_CONFIG_SNAPSHOT_PATHS = Object.freeze([
  'package.json',
  'cordis.yml',
  'cordis.yaml',
  'cordis.patch.yml',
  'profile.json',
])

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

function normalizePathKey(dirPath, platform = process.platform) {
  const abs = resolve(String(dirPath || ''))
  return platform === 'win32' ? abs.toLowerCase() : abs
}

function pathShortHash(dirPath, platform = process.platform) {
  return createHash('sha256').update(normalizePathKey(dirPath, platform)).digest('hex').slice(0, 8)
}

/**
 * Shared strict validation for setup/register mode, channel, and Web port across interactive wizard and CLI (S05).
 */
export function validateModeAndPort({ mode, port, channel, allowEmptyPort = false } = {}) {
  let resolvedMode = 'web'
  if (mode !== undefined && mode !== null && mode !== '') {
    const cleanMode = String(mode).trim().toLowerCase()
    if (cleanMode !== 'web' && cleanMode !== 'desktop') {
      throw makeError('INVALID_ARGUMENT', `Invalid mode "${mode}". Allowed values: web, desktop.`)
    }
    resolvedMode = cleanMode
  }
  let resolvedChannel
  if (channel !== undefined && channel !== null && channel !== '') {
    const cleanChannel = String(channel).trim().toLowerCase()
    if (cleanChannel !== 'stable' && cleanChannel !== 'dev' && cleanChannel !== 'nightly') {
      throw makeError('INVALID_ARGUMENT', `Invalid channel "${channel}". Allowed values: stable, dev.`)
    }
    resolvedChannel = cleanChannel === 'nightly' ? 'dev' : cleanChannel
  }
  let resolvedPort = null
  if (resolvedMode === 'web') {
    if (port === undefined || port === null || port === '') {
      resolvedPort = allowEmptyPort ? undefined : 3480
    } else {
      const strPort = String(port).trim()
      if (!/^\d+$/u.test(strPort)) {
        throw makeError('INVALID_ARGUMENT', `Invalid port "${port}". Port must be an integer between 1024 and 65535.`)
      }
      const numPort = Number(strPort)
      if (!Number.isInteger(numPort) || numPort < 1024 || numPort > 65535) {
        throw makeError('INVALID_ARGUMENT', `Invalid port "${port}". Port must be an integer between 1024 and 65535.`)
      }
      resolvedPort = numPort
    }
  }
  return { mode: resolvedMode, channel: resolvedChannel, port: resolvedPort }
}

function isSafeManagedInstallDir(installDir, dshHome, profileDir) {
  if (typeof installDir !== 'string' || !installDir.trim()) return false
  const target = resolve(installDir)
  const home = resolve(homedir())
  const dshRoot = dshHome ? resolve(dshHome) : null
  const prof = profileDir ? resolve(profileDir) : null
  if (target === home || target === dshRoot || target === prof) return false
  if (target.length < 6) return false
  if (prof && (prof === target || prof.startsWith(`${target}/`) || prof.startsWith(`${target}\\`))) return false
  return true
}

const OFFLINE_COMMAND_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/u

function validateOfflineCommandName(raw, label) {
  if (typeof raw !== 'string') throw makeError('INVALID_ARGUMENT', `${label} must be a string.`)
  const clean = raw.trim()
  if (!clean) throw makeError('INVALID_ARGUMENT', `${label} must not be empty.`)
  if (clean.startsWith('/')) throw makeError('INVALID_ARGUMENT', `${label} must not include a leading "/" (${clean}).`)
  if (/\s/u.test(clean)) throw makeError('INVALID_ARGUMENT', `${label} cannot contain spaces or prefilled arguments (${clean}).`)
  if (!OFFLINE_COMMAND_NAME_RE.test(clean)) {
    throw makeError('INVALID_ARGUMENT', `${label} "${clean}" must start with a lowercase letter and use only [a-z0-9_-] (max 32 chars).`)
  }
  return clean
}

function validateOfflineCommandKey(raw) {
  if (typeof raw !== 'string' || !raw.includes(':')) {
    throw makeError('INVALID_ARGUMENT', `Command key must use "<pluginId>:<commandId>" format (e.g. "@xiaoxing/gateway:status"); got "${String(raw ?? '')}".`)
  }
  const idx = raw.lastIndexOf(':')
  const pluginId = raw.slice(0, idx).trim()
  const cmdId = raw.slice(idx + 1).trim()
  if (!pluginId || !cmdId) {
    throw makeError('INVALID_ARGUMENT', `Invalid command key "${raw}".`)
  }
  return `${pluginId}:${cmdId}`
}

function normalizePluginArtifactKey(spec, sha = null) {
  const parsedSha = typeof sha === 'string' && sha.trim()
    ? sha.trim().toLowerCase()
    : (typeof spec === 'string' && spec.trim() ? (parseGitHubSpec(spec.trim())?.pinnedSha?.toLowerCase() ?? null) : null)
  return {
    sha: parsedSha,
    artifactKey: parsedSha ? `sha:${parsedSha}` : `spec:${String(spec || '').trim()}`,
  }
}

/**
 * Normalize a plugin history entry so legacy Round-1 entries (which wrote `verifiedAt` at install time
 * without a `status` or runtime verification proof) are preserved as `legacy_unverified` and NEVER
 * trusted as runtime-verified recovery candidates until re-verified (R3-06).
 */
export function classifyInstanceTasks(tasks, instanceId, { ignoreTaskId = null, isPidAliveFn = checkPidAlive } = {}) {
  const activeTasks = []
  const stalledTasks = []
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t || t.instanceId !== instanceId) continue
    if (t.status !== 'running' && t.status !== 'queued') continue
    if (ignoreTaskId && (t.taskId === ignoreTaskId || t.id === ignoreTaskId)) continue
    if (t.status === 'running' && Number.isInteger(t.holderPid) && t.holderPid > 0 && !isPidAliveFn(t.holderPid)) {
      stalledTasks.push({ ...t, holderAlive: false })
    } else {
      activeTasks.push(t.status === 'running' && Number.isInteger(t.holderPid) && t.holderPid > 0 ? { ...t, holderAlive: true } : t)
    }
  }
  return { activeTasks, stalledTasks }
}

function normalizePluginHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  if (!entry.status) {
    return {
      ...entry,
      status: 'legacy_unverified',
      legacyVerifiedAt: entry.legacyVerifiedAt ?? entry.verifiedAt ?? null,
      verifiedAt: null,
    }
  }
  return { ...entry }
}

function isPluginEntryVerified(entry) {
  if (!entry || typeof entry !== 'object') return false
  return entry.status === 'verified' && Boolean(entry.verifiedAt)
}

/**
 * Strict 4-pillar runtime verification for `@xiaoxing/gateway` (R2-02 & R3-04):
 * 1. `installRecord`: Profile `package.json` exists, is valid JSON, and records `@xiaoxing/gateway`.
 * 2. `artifactIdentity`: Installed `node_modules/@xiaoxing/gateway` exists, has valid manifest, deterministic content fingerprint, and independent commit proof (module `gitHead`/`commitSha`, `pnpm-lock.yaml` resolved tarball, or expected fingerprint — NEVER trusting Profile `package.json` alone for same-version SHA!).
 * 3. `hostReady`: Target DSH host instance reports genuine `healthy` runtime status.
 * 4. `gatewayLoaded`: One-shot startup boot receipt (`runtime/boot-receipt-<id>.json`) exists, is valid, matches this launch (PID, freshness, nonce, instance, profile, version), AND carries an independent `moduleFingerprint` matching the actual installed artifact on disk.
 *
 * Missing or unreadable evidence NEVER passes — unverified always fails cleanly.
 */
export async function verifyGatewayEvidence({
  stateDir = null,
  instanceId,
  profile = null,
  postStatus = null,
  expectedSpec = null,
  expectedVersion = null,
  expectedSha = null,
  expectedFingerprint = null,
  forbiddenFingerprint = null,
  expectedBootNonce = null,
  launchStartedAt = null,
  waitTimeoutMs = 0,
} = {}) {
  const normExpectedSpec = typeof expectedSpec === 'string' && expectedSpec.trim() ? expectedSpec.trim() : null
  let normExpectedVersion = typeof expectedVersion === 'string' && expectedVersion.trim() ? expectedVersion.trim() : null
  if (!normExpectedVersion && normExpectedSpec) {
    const verMatch = /^@xiaoxing\/gateway@(\d+\.\d+\.\d+(?:[-+][^\s]+)?)$/u.exec(normExpectedSpec)
    if (verMatch) normExpectedVersion = verMatch[1]
  }
  const normExpectedSha = (
    (typeof expectedSha === 'string' && expectedSha.trim() ? expectedSha.trim() : null)
    ?? (normExpectedSpec ? parseGitHubSpec(normExpectedSpec)?.pinnedSha ?? null : null)
  )?.toLowerCase() ?? null
  const normExpectedFp = typeof expectedFingerprint === 'string' && expectedFingerprint.trim()
    ? expectedFingerprint.trim().toLowerCase()
    : null
  const normForbiddenFp = typeof forbiddenFingerprint === 'string' && forbiddenFingerprint.trim()
    ? forbiddenFingerprint.trim().toLowerCase()
    : null

  const profileDir = typeof profile?.profileDir === 'string' && profile.profileDir.trim() ? profile.profileDir.trim() : null
  let installRecord
  if (!profileDir || !(await pathExists(profileDir))) {
    installRecord = { ok: false, reason: `Profile directory missing or unavailable (${profileDir ?? 'none'}).` }
  } else {
    const pkgPath = join(profileDir, 'package.json')
    const pkgRead = await readJsonSafe(pkgPath)
    if (!pkgRead.exists) {
      installRecord = { ok: false, packageJsonPath: pkgPath, reason: `Profile package.json missing at ${pkgPath}.` }
    } else if (pkgRead.error || !pkgRead.value || typeof pkgRead.value !== 'object') {
      installRecord = { ok: false, packageJsonPath: pkgPath, reason: `Profile package.json unreadable or corrupted: ${pkgRead.error?.message ?? 'invalid JSON'}.` }
    } else {
      const deps = { ...(pkgRead.value.optionalDependencies ?? {}), ...(pkgRead.value.dependencies ?? {}) }
      const recordedSpec = typeof deps['@xiaoxing/gateway'] === 'string' && deps['@xiaoxing/gateway'].trim()
        ? deps['@xiaoxing/gateway'].trim()
        : null
      if (!recordedSpec) {
        installRecord = { ok: false, packageJsonPath: pkgPath, reason: 'Profile package.json does not record @xiaoxing/gateway.' }
      } else {
        installRecord = { ok: true, packageJsonPath: pkgPath, recordedSpec }
      }
    }
  }

  let artifactIdentity
  if (!installRecord.ok) {
    artifactIdentity = { ok: false, reason: 'Cannot verify artifact identity without a valid install record.' }
  } else {
    const modDir = join(profileDir, 'node_modules', '@xiaoxing', 'gateway')
    const modPkgPath = join(modDir, 'package.json')
    const modPkg = await readJsonSafe(modPkgPath)
    if (!modPkg.exists) {
      artifactIdentity = { ok: false, packageJsonPath: modPkgPath, reason: `Installed @xiaoxing/gateway manifest missing at ${modPkgPath}.` }
    } else if (modPkg.error || !modPkg.value || typeof modPkg.value !== 'object') {
      artifactIdentity = { ok: false, packageJsonPath: modPkgPath, reason: `Installed @xiaoxing/gateway manifest corrupted: ${modPkg.error?.message ?? 'invalid JSON'}.` }
    } else if (modPkg.value.name !== '@xiaoxing/gateway') {
      artifactIdentity = { ok: false, packageJsonPath: modPkgPath, reason: `Unexpected package name "${modPkg.value.name}" in @xiaoxing/gateway directory.` }
    } else {
      const installedVersion = typeof modPkg.value.version === 'string' && modPkg.value.version.trim()
        ? modPkg.value.version.trim()
        : null
      const recordedSpecSha = parseGitHubSpec(installRecord.recordedSpec)?.pinnedSha?.toLowerCase() ?? null
      const diskFp = await computePackageContentFingerprint(modDir)
      const moduleCommitSha = diskFp.moduleCommitSha
      const lockfileSha = await readPnpmLockResolvedPackageSha(profileDir, '@xiaoxing/gateway')
      const independentConflict = Boolean(moduleCommitSha && lockfileSha && moduleCommitSha !== lockfileSha)
      const independentSha = moduleCommitSha ?? lockfileSha ?? null
      if (!installedVersion) {
        artifactIdentity = { ok: false, packageJsonPath: modPkgPath, reason: 'Installed @xiaoxing/gateway manifest is missing a valid version.' }
      } else if (!diskFp.ok || !diskFp.fingerprint) {
        artifactIdentity = { ok: false, packageJsonPath: modPkgPath, reason: 'Unable to compute content fingerprint for installed @xiaoxing/gateway files.' }
      } else if (independentConflict) {
        artifactIdentity = {
          ok: false,
          installedVersion,
          moduleCommitSha,
          lockfileSha,
          fingerprint: diskFp.fingerprint,
          reason: `Conflicting independent commit evidence: module metadata has ${moduleCommitSha}, pnpm lockfile has ${lockfileSha}.`,
        }
      } else if (normExpectedVersion && installedVersion !== normExpectedVersion) {
        artifactIdentity = {
          ok: false,
          installedVersion,
          installedSha: independentSha,
          fingerprint: diskFp.fingerprint,
          recordedSpec: installRecord.recordedSpec,
          reason: `Target @xiaoxing/gateway version mismatch: expected ${normExpectedVersion}, found ${installedVersion}.`,
        }
      } else if (normExpectedSpec && /^https?:\/\//iu.test(normExpectedSpec) && installRecord.recordedSpec !== normExpectedSpec) {
        artifactIdentity = {
          ok: false,
          installedVersion,
          installedSha: independentSha,
          fingerprint: diskFp.fingerprint,
          recordedSpec: installRecord.recordedSpec,
          reason: `Target @xiaoxing/gateway spec mismatch: expected ${normExpectedSpec}, found ${installRecord.recordedSpec}.`,
        }
      } else if (normExpectedSha && recordedSpecSha && recordedSpecSha !== normExpectedSha) {
        artifactIdentity = {
          ok: false,
          installedVersion,
          installedSha: independentSha,
          fingerprint: diskFp.fingerprint,
          recordedSpec: installRecord.recordedSpec,
          reason: `Profile @xiaoxing/gateway commit SHA mismatch: expected ${normExpectedSha}, found ${recordedSpecSha}.`,
        }
      } else if (normExpectedFp && diskFp.fingerprint.toLowerCase() !== normExpectedFp) {
        artifactIdentity = {
          ok: false,
          installedVersion,
          installedSha: independentSha,
          fingerprint: diskFp.fingerprint,
          recordedSpec: installRecord.recordedSpec,
          reason: `Installed @xiaoxing/gateway content fingerprint mismatch: expected ${normExpectedFp}, found ${diskFp.fingerprint}.`,
        }
      } else if (normForbiddenFp && diskFp.fingerprint.toLowerCase() === normForbiddenFp) {
        artifactIdentity = {
          ok: false,
          installedVersion,
          installedSha: independentSha,
          fingerprint: diskFp.fingerprint,
          recordedSpec: installRecord.recordedSpec,
          reason: `Installed @xiaoxing/gateway content fingerprint (${diskFp.fingerprint}) did not change from previous artifact.`,
        }
      } else if (normExpectedSha && independentSha && independentSha !== normExpectedSha) {
        artifactIdentity = {
          ok: false,
          installedVersion,
          installedSha: independentSha,
          fingerprint: diskFp.fingerprint,
          recordedSpec: installRecord.recordedSpec,
          reason: `Independent @xiaoxing/gateway commit SHA mismatch: expected ${normExpectedSha}, found ${independentSha}.`,
        }
      } else if (normExpectedSha && !independentSha && !normExpectedFp) {
        artifactIdentity = {
          ok: false,
          installedVersion,
          installedSha: null,
          fingerprint: diskFp.fingerprint,
          recordedSpec: installRecord.recordedSpec,
          reason: `Insufficient independent evidence to verify commit SHA ${normExpectedSha} beyond profile package.json declaration (missing module gitHead/commitSha, pnpm lockfile resolved tarball, and expected fingerprint).`,
        }
      } else {
        const verifiedSha = independentSha ?? (normExpectedFp ? normExpectedSha : null)
        artifactIdentity = {
          ok: true,
          installedVersion,
          installedSha: verifiedSha,
          fingerprint: diskFp.fingerprint,
          moduleDir: diskFp.moduleDir,
          recordedSpec: installRecord.recordedSpec,
          artifactKey: (verifiedSha ?? recordedSpecSha) ? `sha:${verifiedSha ?? recordedSpecSha}` : `spec:${installRecord.recordedSpec}`,
        }
      }
    }
  }

  const statusObj = postStatus?.status ?? postStatus ?? null
  const effHealth = statusObj?.underlyingHealthState ?? statusObj?.healthState ?? 'unknown'
  const verifiedPid = Number.isInteger(statusObj?.verifiedPid) && statusObj.verifiedPid > 0
    ? statusObj.verifiedPid
    : (Number.isInteger(postStatus?.serviceStatus?.pid) && postStatus.serviceStatus.pid > 0 ? postStatus.serviceStatus.pid : null)
  const hostReady = effHealth === 'healthy'
    ? { ok: true, healthState: effHealth, verifiedPid }
    : {
      ok: false,
      healthState: effHealth,
      verifiedPid,
      reason: `Target host is not healthy (state=${effHealth}: ${statusObj?.reason ?? 'unverified'}).`,
    }

  const launchMs = launchStartedAt !== null && launchStartedAt !== undefined
    ? (typeof launchStartedAt === 'number' ? launchStartedAt : Date.parse(String(launchStartedAt)))
    : NaN

  const evaluateBootReceipt = async () => {
    if (!stateDir || !instanceId) {
      return { ok: false, reason: 'State directory or instanceId unavailable to verify gateway startup receipt.' }
    }
    const receiptPath = join(stateDir, 'runtime', `boot-receipt-${instanceId}.json`)
    const read = await readJsonSafe(receiptPath)
    if (!read.exists) {
      return { ok: false, receiptPath, reason: `Gateway startup boot receipt missing at ${receiptPath}; cannot prove @xiaoxing/gateway loaded in running host.` }
    }
    if (read.error || !read.value || typeof read.value !== 'object') {
      return { ok: false, receiptPath, reason: `Gateway startup boot receipt corrupted: ${read.error?.message ?? 'invalid JSON'}.` }
    }
    const r = read.value
    if (r.gatewayLoaded !== true) {
      return { ok: false, receiptPath, reason: 'Gateway startup boot receipt does not confirm gatewayLoaded=true.' }
    }
    if (r.instanceId !== instanceId) {
      return { ok: false, receiptPath, reason: `Boot receipt instanceId mismatch: expected "${instanceId}", found "${r.instanceId ?? 'none'}".` }
    }
    if (profile?.name && r.profile && r.profile !== profile.name) {
      return { ok: false, receiptPath, reason: `Boot receipt profile mismatch: expected "${profile.name}", found "${r.profile}".` }
    }
    if (profileDir && typeof r.profileDir === 'string' && r.profileDir.trim() && resolve(r.profileDir) !== resolve(profileDir)) {
      return { ok: false, receiptPath, reason: 'Boot receipt profileDir does not match target instance profile.' }
    }
    if (hostReady.verifiedPid && (!Number.isInteger(r.pid) || r.pid !== hostReady.verifiedPid)) {
      return {
        ok: false,
        receiptPath,
        reason: `Boot receipt PID (${r.pid ?? 'none'}) does not match live host PID (${hostReady.verifiedPid}); stale receipt from prior process rejected.`,
      }
    }
    const bootedMs = typeof r.bootedAt === 'string' ? Date.parse(r.bootedAt) : NaN
    if (!Number.isFinite(bootedMs)) {
      return { ok: false, receiptPath, reason: 'Boot receipt is missing a valid bootedAt timestamp.' }
    }
    if (Number.isFinite(launchMs) && bootedMs < launchMs) {
      return {
        ok: false,
        receiptPath,
        reason: `Boot receipt timestamp (${r.bootedAt}) predates this launch (${new Date(launchMs).toISOString()}); stale receipt rejected.`,
      }
    }
    if (expectedBootNonce && r.bootNonce !== expectedBootNonce) {
      return {
        ok: false,
        receiptPath,
        reason: `Boot receipt nonce (${r.bootNonce ?? 'none'}) does not match current launch nonce.`,
      }
    }
    const wantVer = normExpectedVersion ?? (artifactIdentity.ok ? artifactIdentity.installedVersion : null)
    if (wantVer && r.gatewayVersion !== wantVer) {
      return {
        ok: false,
        receiptPath,
        reason: `Loaded gateway version (${r.gatewayVersion ?? 'none'}) does not match target (${wantVer}).`,
      }
    }
    // R3-04: Bind loaded runtime artifact via independent module content fingerprint (NEVER trusting Profile dependency declaration!)
    const receiptFp = typeof r.moduleFingerprint === 'string' && /^sha256:[0-9a-f]{64}$/iu.test(r.moduleFingerprint.trim())
      ? r.moduleFingerprint.trim().toLowerCase()
      : null
    if (!receiptFp) {
      return {
        ok: false,
        receiptPath,
        reason: 'Boot receipt is missing a valid independent moduleFingerprint; cannot prove which gateway build actually loaded.',
      }
    }
    if (artifactIdentity.ok && artifactIdentity.fingerprint && receiptFp !== artifactIdentity.fingerprint.toLowerCase()) {
      return {
        ok: false,
        receiptPath,
        reason: `Loaded gateway module fingerprint (${receiptFp}) does not match installed disk artifact (${artifactIdentity.fingerprint}); stale or different commit loaded.`,
      }
    }
    if (normExpectedFp && receiptFp !== normExpectedFp) {
      return {
        ok: false,
        receiptPath,
        reason: `Loaded gateway module fingerprint (${receiptFp}) does not match expected target (${normExpectedFp}).`,
      }
    }
    if (normForbiddenFp && receiptFp === normForbiddenFp) {
      return {
        ok: false,
        receiptPath,
        reason: `Loaded gateway module fingerprint (${receiptFp}) matches previous artifact; target build did not activate.`,
      }
    }
    const wantSha = normExpectedSha ?? (artifactIdentity.ok ? artifactIdentity.installedSha : null)
    const receiptCommitSha = typeof r.moduleCommitSha === 'string' && r.moduleCommitSha.trim()
      ? r.moduleCommitSha.trim().toLowerCase()
      : (typeof r.gatewaySha === 'string' && r.gatewaySha.trim() ? r.gatewaySha.trim().toLowerCase() : null)
    if (wantSha && receiptCommitSha && receiptCommitSha !== wantSha) {
      return {
        ok: false,
        receiptPath,
        reason: `Loaded gateway commit SHA (${receiptCommitSha}) does not match target (${wantSha}).`,
      }
    }
    if (typeof r.moduleDir === 'string' && r.moduleDir.trim() && artifactIdentity.ok && artifactIdentity.moduleDir) {
      if (resolve(r.moduleDir.trim()) !== resolve(artifactIdentity.moduleDir)) {
        return {
          ok: false,
          receiptPath,
          reason: `Loaded gateway module directory (${r.moduleDir}) does not match installed profile module directory (${artifactIdentity.moduleDir}).`,
        }
      }
    }
    if (normExpectedSpec && /^https?:\/\//iu.test(normExpectedSpec) && typeof r.gatewaySpec === 'string' && r.gatewaySpec.trim() && r.gatewaySpec !== normExpectedSpec) {
      return {
        ok: false,
        receiptPath,
        reason: `Loaded gateway spec (${r.gatewaySpec}) does not match target (${normExpectedSpec}).`,
      }
    }
    return {
      ok: true,
      receiptPath,
      pid: r.pid ?? null,
      bootedAt: r.bootedAt,
      bootNonce: r.bootNonce ?? null,
      gatewayVersion: r.gatewayVersion ?? null,
      moduleDir: r.moduleDir ?? null,
      moduleFingerprint: receiptFp,
      moduleCommitSha: receiptCommitSha,
    }
  }

  let gatewayLoaded = await evaluateBootReceipt()
  if (!gatewayLoaded.ok && waitTimeoutMs > 0 && installRecord.ok && artifactIdentity.ok && hostReady.ok) {
    const deadline = Date.now() + waitTimeoutMs
    while (!gatewayLoaded.ok && Date.now() < deadline) {
      await new Promise(resolveWait => setTimeout(resolveWait, 150))
      gatewayLoaded = await evaluateBootReceipt()
    }
  }

  const checks = { installRecord, artifactIdentity, hostReady, gatewayLoaded }
  const failures = Object.entries(checks)
    .filter(([, check]) => !check.ok)
    .map(([name, check]) => `${name}: ${check.reason}`)
  const ok = failures.length === 0
  return {
    ok,
    checks,
    failures,
    message: ok
      ? 'Verified install record, exact artifact identity, host readiness, and fresh gateway boot receipt.'
      : failures.join('; '),
  }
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
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  async init({ dryRun = false } = {}) {
    if (dryRun) {
      const alreadyInitialized = await this.store.isInitialized()
      return {
        ok: true,
        dryRun: true,
        stateDir: this.store.stateDir,
        alreadyInitialized,
        wouldCreate: alreadyInitialized ? [] : [this.store.stateDir, this.store.registryPath],
        capabilities: this.platform.getCapabilities(),
      }
    }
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
    const validated = validateModeAndPort({
      mode: spec.mode,
      port: spec.port,
      channel: spec.channel,
      allowEmptyPort: true,
    })
    const mode = validated.mode
    const dryRun = spec.dryRun === true
    const profileName = String(spec.profileName || (mode === 'desktop' ? 'desktop' : 'web')).trim()
    const dshHome = resolve(spec.dshHome || process.env.DSH_HOME || join(this.store.stateDir, '..', '..', '..'))
    const profileDir = resolve(spec.profileDir || join(dshHome, 'profiles', profileName))
    const installDir = resolve(spec.installDir || join(this.store.stateDir, 'installations', mode))
    const now = new Date().toISOString()
    const instlKind = mode === 'desktop' ? 'desktop' : 'web-cli'
    const normInstallDir = normalizePathKey(installDir, this.platform.platform)

    const buildPlan = reg => {
      // S03: Identify an installation by normalized installDir (+ kind), NOT by version alone,
      // so two distinct directories holding the same DSH version never overwrite each other!
      let installationId = spec.installationId || null
      if (!installationId) {
        const matchedByPath = Object.values(reg.installations).find(item =>
          item
          && item.kind === instlKind
          && item.installDir
          && normalizePathKey(item.installDir, this.platform.platform) === normInstallDir,
        )
        installationId = matchedByPath ? matchedByPath.id : `instl-${mode}-${pathShortHash(installDir, this.platform.platform)}`
      }
      const existingInstl = reg.installations[installationId]
      const nextInstl = {
        id: installationId,
        kind: instlKind,
        source: spec.source === 'managed' ? 'managed' : 'adopted',
        channel: validated.channel ?? existingInstl?.channel ?? 'stable',
        version: String(spec.version || existingInstl?.version || 'unknown'),
        installDir,
        executablePath: spec.executablePath ? resolve(spec.executablePath) : (existingInstl?.executablePath ?? null),
        cliPath: spec.cliPath ? resolve(spec.cliPath) : (existingInstl?.cliPath ?? null),
        runtimeDir: spec.runtimeDir ? resolve(spec.runtimeDir) : (existingInstl?.runtimeDir ?? null),
        platform: this.platform.platform,
        arch: this.platform.arch,
        healthyVersions: Array.isArray(existingInstl?.healthyVersions)
          ? existingInstl.healthyVersions
          : (Array.isArray(spec.healthyVersions) ? [...spec.healthyVersions] : []),
        createdAt: existingInstl?.createdAt ?? now,
        updatedAt: now,
      }

      const profileId = spec.profileId || slugId('prof', `${profileName}-${Buffer.from(profileDir).toString('hex').slice(0, 6)}`)
      const existingProf = reg.profiles[profileId]
      const writable = spec.writable !== false
      const instanceId = spec.id || slugId('inst', `${mode}-${profileName}`)

      // Enforce handoff §4: concurrent instances must NOT share a writable Profile by default!
      if (writable && !spec.allowSharedWritableProfile) {
        const conflict = Object.values(reg.instances).find(inst =>
          inst.id !== instanceId && inst.profileId === profileId && reg.profiles[inst.profileId]?.writable !== false,
        )
        if (conflict) {
          throw makeError(
            'PROFILE_IN_USE',
            `Profile "${profileName}" (${profileDir}) is already bound as writable by instance "${conflict.id}". Use a separate profile or mark one read-only.`,
            { profileId, existingInstanceId: conflict.id },
          )
        }
      }

      const nextProf = {
        id: profileId,
        name: profileName,
        dshHome,
        profileDir,
        writable,
        isDesktopProfile: profileName.toLowerCase() === 'desktop',
        managedPlugins: existingProf?.managedPlugins && typeof existingProf.managedPlugins === 'object'
          ? existingProf.managedPlugins
          : {},
        createdAt: existingProf?.createdAt ?? now,
        updatedAt: now,
      }

      const existingInst = reg.instances[instanceId]
      const nextInst = {
        id: instanceId,
        displayName: String(spec.displayName || existingInst?.displayName || `${mode === 'desktop' ? 'DSH Desktop' : 'DSH Web'} (${profileName})`),
        mode,
        installationId,
        profileId,
        launchConfig: {
          host: mode === 'web' ? String(spec.host || existingInst?.launchConfig?.host || '127.0.0.1') : null,
          port: mode === 'web' ? (validated.port ?? existingInst?.launchConfig?.port ?? 3080) : null,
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

      const sharedWithInstances = Object.values(reg.instances)
        .filter(i => i.id !== instanceId && i.installationId === installationId)
        .map(i => i.id)
      return { installationId, profileId, instanceId, nextInstl, nextProf, nextInst, sharedWithInstances }
    }

    if (dryRun) {
      const currentReg = await this.store.readRegistry()
      const plan = buildPlan(currentReg)
      return {
        ok: true,
        dryRun: true,
        instance: plan.nextInst,
        installation: plan.nextInstl,
        profile: plan.nextProf,
        sharedWithInstances: plan.sharedWithInstances,
      }
    }

    let plannedId = null
    return this.store.mutateRegistry(reg => {
      const plan = buildPlan(reg)
      plannedId = plan.instanceId
      reg.installations[plan.installationId] = plan.nextInstl
      reg.profiles[plan.profileId] = plan.nextProf
      reg.instances[plan.instanceId] = plan.nextInst
      if (!reg.defaultInstanceId || Object.keys(reg.instances).length === 1) {
        reg.defaultInstanceId = plan.instanceId
      }
      return reg
    }).then(reg => {
      const id = plannedId || spec.id || Object.keys(reg.instances).find(k => reg.instances[k].profileId && reg.profiles[reg.instances[k].profileId]?.profileDir === profileDir)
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

  async selectDefaultInstance(instanceId, { dryRun = false } = {}) {
    if (dryRun) {
      const reg = await this.store.readRegistry()
      if (!reg.instances[instanceId]) {
        throw makeError('INSTANCE_NOT_FOUND', `Instance "${instanceId}" does not exist`)
      }
      return {
        ok: true,
        dryRun: true,
        wouldSelect: instanceId,
        defaultInstanceId: reg.defaultInstanceId,
      }
    }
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
      throw makeError(
        'INSTANCE_NOT_FOUND',
        'No DSH instances are registered yet. New setup: run "xiaoxing setup --interactive" (or "xiaoxing setup --mode web --start"). Existing DSH: run "xiaoxing discover", then "xiaoxing instance adopt --mode web --profile <name> --install-dir <dir> --executable <path>".',
      )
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
   * Unified live inspection for any instance: combines OS service manager state
   * (systemd / launchd / Windows Service / Task Scheduler) with verified PID ownership
   * and live Windows owned-process discovery so re-login, exited `.cmd` launchers, or
   * stale/recycled PIDs never cause duplicate launches, missed upgrade blocks, or foreign kills.
   */
  async _inspectInstanceLive(instance, installation, profile) {
    const serviceStatus = await this.platform.queryServiceStatus(instance)
    if (serviceStatus?.known && serviceStatus.active) {
      return {
        running: true,
        managedBy: serviceStatus.managerKind ?? 'os-service',
        pid: serviceStatus.pid ?? null,
        owned: true,
        serviceStatus,
        processInfo: {
          alive: true,
          owned: true,
          pid: serviceStatus.pid ?? null,
          reason: `Supervised by ${serviceStatus.managerKind ?? 'OS service manager'} (${serviceStatus.unitName ?? instance.id}).`,
        },
        unverifiedAlivePid: null,
      }
    }
    let unverifiedAlivePid = null
    let unverifiedReason = null
    let deadCandidatePid = null
    const candidatePid = serviceStatus?.pid ?? instance.runtimeMeta?.lastPid ?? null
    if (Number.isInteger(candidatePid) && candidatePid > 0) {
      const inspected = await this.platform.inspectProcess(candidatePid)
      const alive = Boolean(inspected?.alive) || checkPidAlive(candidatePid)
      if (alive) {
        const ownership = verifyProcessOwnership(
          { pid: candidatePid, commandLine: inspected?.commandLine, executablePath: inspected?.executablePath },
          { instance, installation, profile },
        )
        if (ownership.owned) {
          return {
            running: true,
            managedBy: serviceStatus?.loginTaskRegistered ? 'windows-task-scheduler' : 'direct-process',
            pid: candidatePid,
            owned: true,
            serviceStatus,
            processInfo: { alive: true, owned: true, pid: candidatePid, reason: ownership.reason },
            unverifiedAlivePid: null,
          }
        }
        unverifiedAlivePid = candidatePid
        unverifiedReason = ownership.reason
      } else {
        deadCandidatePid = candidatePid
      }
    }
    // R2-06: When recorded PID is absent, dead, or recycled by a foreign process (e.g. after Windows re-login
    // or Task Scheduler `.cmd` wrapper exit), discover a live owned DSH process by verified ownership!
    if (typeof this.platform.discoverOwnedProcess === 'function') {
      const discovered = await this.platform.discoverOwnedProcess(instance, installation, profile)
      if (discovered && Number.isInteger(discovered.pid) && discovered.pid > 0) {
        const ownership = verifyProcessOwnership(
          { pid: discovered.pid, commandLine: discovered.commandLine, executablePath: discovered.executablePath },
          { instance, installation, profile },
        )
        if (ownership.owned) {
          const managedBy = serviceStatus?.loginTaskRegistered ? 'windows-task-scheduler' : 'direct-process'
          return {
            running: true,
            managedBy,
            pid: discovered.pid,
            owned: true,
            discoveredLive: true,
            serviceStatus,
            processInfo: {
              alive: true,
              owned: true,
              pid: discovered.pid,
              reason: discovered.reason || ownership.reason,
            },
            unverifiedAlivePid: null,
          }
        }
      }
    }
    if (unverifiedAlivePid) {
      return {
        running: false,
        managedBy: 'unknown',
        pid: null,
        owned: false,
        serviceStatus,
        processInfo: { alive: true, owned: false, pid: unverifiedAlivePid, reason: unverifiedReason },
        unverifiedAlivePid,
      }
    }
    if (deadCandidatePid) {
      return {
        running: false,
        managedBy: serviceStatus?.known ? (serviceStatus.managerKind ?? 'os-service') : 'none',
        pid: null,
        owned: false,
        serviceStatus,
        processInfo: { alive: false, owned: false, pid: deadCandidatePid, reason: 'Recorded process is no longer running.' },
        unverifiedAlivePid: null,
      }
    }
    return {
      running: false,
      managedBy: serviceStatus?.known ? (serviceStatus.managerKind ?? 'os-service') : 'none',
      pid: null,
      owned: false,
      serviceStatus,
      processInfo: serviceStatus?.known ? null : { alive: false, owned: false, pid: null, reason: 'No active PID recorded.' },
      unverifiedAlivePid: null,
    }
  }

  /**
   * Unified healthy-version commit rule shared by `setup --start`, `dsh upgrade`, and verified `start` (R2-05 & R3-07).
   * Never promotes an unverified version before runtime health succeeds, and binds `pendingVerification`
   * clearing to the target instance and verified target version.
   */
  async _commitHealthyVersion(installationId, version, { instanceId = null, lastHealthyAt = null, clearPending = true } = {}) {
    if (!installationId || !version || version === 'unknown') return
    await this.store.mutateRegistry(reg => {
      if (instanceId && lastHealthyAt && reg.instances[instanceId]) {
        reg.instances[instanceId].runtimeMeta = {
          ...reg.instances[instanceId].runtimeMeta,
          lastHealthyAt,
        }
      }
      const instl = reg.installations[installationId]
      if (instl) {
        if (!Array.isArray(instl.healthyVersions)) instl.healthyVersions = []
        if (!instl.healthyVersions.includes(version)) instl.healthyVersions.push(version)
        if (
          clearPending
          && instl.pendingVerification?.targetVersion === version
          && (!instl.pendingVerification.instanceId || !instanceId || instl.pendingVerification.instanceId === instanceId)
        ) {
          instl.pendingVerification = null
        }
      }
      return reg
    })
  }

  /**
   * Strict 4-pillar runtime evidence verification for `@xiaoxing/gateway` on a managed instance (R2-02).
   */
  async verifyGatewayRuntimeEvidence(instanceId, options = {}) {
    const postStatus = options.postStatus ?? await this.getStatus(instanceId, { ignoreTaskId: options.ignoreTaskId ?? null })
    return verifyGatewayEvidence({
      stateDir: this.store.stateDir,
      instanceId: postStatus.instance.id,
      profile: postStatus.profile,
      postStatus,
      expectedSpec: options.expectedSpec ?? null,
      expectedVersion: options.expectedVersion ?? null,
      expectedSha: options.expectedSha ?? null,
      expectedFingerprint: options.expectedFingerprint ?? null,
      forbiddenFingerprint: options.forbiddenFingerprint ?? null,
      expectedBootNonce: options.expectedBootNonce ?? null,
      launchStartedAt: options.launchStartedAt ?? null,
      waitTimeoutMs: options.waitTimeoutMs ?? 0,
    })
  }

  /**
   * Independently read the ACTUAL installed DSH version on disk without trusting registry metadata (R3-01 / R3-02 / R3-07).
   */
  async _readActualDshVersion(installation) {
    if (!installation || typeof installation !== 'object') return null
    if (typeof this.platform?.readInstalledDshVersion === 'function') {
      const ver = await this.platform.readInstalledDshVersion(installation)
      return typeof ver === 'string' && ver.trim() && ver.trim() !== 'unknown' ? ver.trim() : null
    }
    if (installation.kind === 'web-cli' && installation.installDir) {
      const pkg = await readJsonSafe(join(installation.installDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
      if (pkg.exists && !pkg.error && typeof pkg.value?.version === 'string' && pkg.value.version.trim() && pkg.value.version.trim() !== 'unknown') {
        return pkg.value.version.trim()
      }
      return null
    }
    if (installation.kind === 'desktop' && typeof this.platform?.detectExistingInstallations === 'function') {
      const detected = (await this.platform.detectExistingInstallations()).find(item => item.kind === 'desktop')
      if (detected && typeof detected.version === 'string' && detected.version.trim() && detected.version.trim() !== 'unknown') {
        return detected.version.trim()
      }
    }
    return null
  }

  /**
   * Unified bounded startup readiness waiter for BOTH Web and Desktop instances (R3-01).
   * Only polls during an active start/upgrade/rollback operation (zero resident daemon).
   * Rejects crashed/stopped/starting/unknown/degraded states and verifies actual Desktop disk version.
   */
  async _waitForInstanceReady(instanceId, {
    mode = 'web',
    installation = null,
    expectedVersion = null,
    healthTimeoutMs = 8000,
    ignoreTaskId = null,
    preStartPluginUpdate = null,
    startMeta = {},
  } = {}) {
    let liveStatus = await this.getStatus(instanceId, { ignoreTaskId })
    const deadline = Date.now() + healthTimeoutMs
    while (true) {
      const effHealth = liveStatus?.status?.underlyingHealthState ?? liveStatus?.status?.healthState ?? 'unknown'
      const procState = liveStatus?.status?.processState
      const hardFailed = (
        procState === 'stopped'
        || procState === 'service_failed'
        || effHealth === 'start_failed'
        || effHealth === 'crashed'
        || effHealth === 'stopped'
        || effHealth === 'failed'
      )
      if (hardFailed) {
        await this.store.appendEvent({
          level: 'error',
          category: 'lifecycle',
          instanceId,
          action: 'start_failed',
          message: `Instance "${instanceId}" failed during startup (${effHealth}): ${liveStatus?.status?.reason ?? 'process exited'}.`,
        })
        return {
          ok: false,
          response: {
            ok: false,
            code: 'START_FAILED',
            message: `Instance "${instanceId}" failed during startup (${effHealth}): ${liveStatus?.status?.reason ?? 'process stopped'}.`,
            instanceId,
            pid: startMeta.pid ?? null,
            managedBy: startMeta.managedBy ?? null,
            logFile: startMeta.logFile ?? null,
            ...(preStartPluginUpdate ? { preStartPluginUpdate } : {}),
            status: liveStatus?.status ?? null,
          },
        }
      }
      const ownershipOk = !procState || procState === 'running' || procState === 'service_active'
      if (effHealth === 'healthy' && ownershipOk) {
        const effectiveInstl = installation ?? liveStatus?.installation ?? null
        const concreteExpected = expectedVersion && expectedVersion !== 'unknown' && expectedVersion !== 'latest' && expectedVersion !== 'next'
          ? expectedVersion
          : null
        if (mode === 'desktop' && concreteExpected) {
          const actualDiskVer = await this._readActualDshVersion(effectiveInstl)
          if (!actualDiskVer) {
            return {
              ok: false,
              response: {
                ok: false,
                code: 'VERSION_UNVERIFIED',
                message: `Desktop instance "${instanceId}" process appeared healthy, but actual installed version on disk could not be verified (expected ${concreteExpected}).`,
                instanceId,
                pid: startMeta.pid ?? null,
                managedBy: startMeta.managedBy ?? null,
                ...(preStartPluginUpdate ? { preStartPluginUpdate } : {}),
                status: liveStatus?.status ?? null,
              },
            }
          }
          if (actualDiskVer !== concreteExpected) {
            return {
              ok: false,
              response: {
                ok: false,
                code: 'VERSION_MISMATCH',
                message: `Desktop instance "${instanceId}" actual version on disk (${actualDiskVer}) does not match expected target (${concreteExpected}).`,
                instanceId,
                pid: startMeta.pid ?? null,
                managedBy: startMeta.managedBy ?? null,
                ...(preStartPluginUpdate ? { preStartPluginUpdate } : {}),
                status: liveStatus?.status ?? null,
              },
            }
          }
        } else if (mode === 'web' && concreteExpected && effectiveInstl) {
          const actualDiskVer = await this._readActualDshVersion(effectiveInstl)
          if (actualDiskVer && actualDiskVer !== concreteExpected) {
            return {
              ok: false,
              response: {
                ok: false,
                code: 'VERSION_MISMATCH',
                message: `Web instance "${instanceId}" actual version on disk (${actualDiskVer}) does not match expected target (${concreteExpected}).`,
                instanceId,
                pid: startMeta.pid ?? null,
                managedBy: startMeta.managedBy ?? null,
                ...(preStartPluginUpdate ? { preStartPluginUpdate } : {}),
                status: liveStatus?.status ?? null,
              },
            }
          }
        }
        return { ok: true, liveStatus }
      }
      if (Date.now() >= deadline) {
        await this.store.appendEvent({
          level: 'warn',
          category: 'lifecycle',
          instanceId,
          action: 'start_timeout',
          message: `Instance "${instanceId}" did not reach healthy state within ${healthTimeoutMs}ms (state=${effHealth}).`,
        })
        return {
          ok: false,
          response: {
            ok: false,
            code: 'START_TIMEOUT',
            message: `Instance "${instanceId}" did not become healthy within ${healthTimeoutMs}ms (last state: ${effHealth} — ${liveStatus?.status?.reason ?? 'unverified'}).`,
            instanceId,
            pid: startMeta.pid ?? null,
            managedBy: startMeta.managedBy ?? null,
            logFile: startMeta.logFile ?? null,
            ...(preStartPluginUpdate ? { preStartPluginUpdate } : {}),
            status: liveStatus?.status ?? null,
          },
        }
      }
      await new Promise(resolveWait => setTimeout(resolveWait, Math.min(200, Math.max(25, deadline - Date.now()))))
      liveStatus = await this.getStatus(instanceId, { ignoreTaskId })
    }
  }

  async _waitForWebInstanceReady(instanceId, opts = {}) {
    return this._waitForInstanceReady(instanceId, { mode: 'web', ...opts })
  }

  /**
   * Shared strict previous-program restoration helper used by BOTH online upgrade rollback
   * and stopped first-start recovery (R3-02).
   * 1. Ensures broken process is actually stopped.
   * 2. Reinstalls fixed old artifact A (`web-cli` OR `desktop`).
   * 3. Independently verifies actual on-disk version === `prevVersion` (NEVER trusts registry!).
   * Throws on any inability to restore or verify so callers preserve the scene and NEVER forge registry or recovery success.
   */
  async _restorePreviousDshProgram({
    instance,
    installation,
    profile = null,
    prevVersion,
    prevPaths,
    registry = undefined,
    channel = undefined,
    previousArtifactInfo = null,
    ignoreTaskId = null,
  }) {
    // 1. Confirm broken process is actually stopped before restoring previous binary
    const liveBroken = await this._inspectInstanceLive(instance, installation, profile)
    if (liveBroken.running) {
      const probeB = await this.getStatus(instance.id, { ignoreTaskId }).catch(() => null)
      if (typeof this.platform?.stopInstance === 'function') {
        await this.platform.stopInstance(instance, probeB, { dryRun: false }).catch(() => {})
      }
      const afterStop = await this._inspectInstanceLive(instance, installation, profile)
      if (afterStop.running) {
        throw makeError(
          'ROLLBACK_STOP_FAILED',
          `Cannot restore previous DSH version ${prevVersion}: faulty instance "${instance.id}" is still running after stop attempt.`,
        )
      }
    }

    if (!prevVersion || prevVersion === 'unknown' || prevVersion === 'latest' || prevVersion === 'next') {
      throw makeError(
        'ROLLBACK_ARTIFACT_UNAVAILABLE',
        `Cannot automatically restore previous DSH program for "${instance.id}": concrete previous version is unknown; manual recovery required.`,
      )
    }

    const effectivePaths = prevPaths ?? {
      installDir: installation.installDir,
      executablePath: installation.executablePath,
      cliPath: installation.cliPath,
    }

    if (installation.kind === 'web-cli') {
      const rbInstall = await this.platform.installDshWeb({
        installDir: effectivePaths.installDir,
        version: prevVersion,
        registry,
        dryRun: false,
        fetchImpl: this.fetchImpl,
      })
      if (!rbInstall?.ok) {
        throw makeError(
          'ROLLBACK_INSTALL_FAILED',
          `Failed to reinstall previous DSH version ${prevVersion}: ${rbInstall?.message ?? 'install failed'}. Manual recovery: run "xiaoxing dsh set-version --instance ${instance.id} --version ${prevVersion}".`,
        )
      }
      const diskVer = await this._readActualDshVersion({ ...installation, ...effectivePaths })
      if (diskVer && diskVer !== prevVersion) {
        throw makeError(
          'ROLLBACK_VERSION_MISMATCH',
          `Reinstalled Web CLI reported success, but actual on-disk version is ${diskVer} instead of ${prevVersion}; scene preserved.`,
        )
      }
      return { ok: true, kind: 'web-cli', version: prevVersion, installResult: rbInstall }
    }

    if (installation.kind === 'desktop') {
      if (typeof this.platform?.installDshDesktop !== 'function') {
        throw makeError(
          'ROLLBACK_UNSUPPORTED',
          `Platform adapter cannot reinstall Desktop version ${prevVersion}; manual recovery required and scene preserved.`,
        )
      }
      const rbInstall = await this.platform.installDshDesktop({
        downloadDir: join(this.store.stateDir, 'downloads'),
        version: prevVersion,
        channel: channel || installation.channel || 'stable',
        artifactInfo: previousArtifactInfo ?? null,
        dryRun: false,
      })
      if (!rbInstall?.ok) {
        throw makeError(
          'ROLLBACK_INSTALL_FAILED',
          `Failed to restore Desktop version ${prevVersion}: ${rbInstall?.message ?? rbInstall?.code ?? 'installer unavailable or failed'}. Scene preserved for manual recovery.`,
        )
      }
      // Independently verify ACTUAL Desktop version on disk (NEVER trust registry or installer exit code alone!)
      const diskVer = await this._readActualDshVersion({ ...installation, ...effectivePaths })
      if (!diskVer) {
        throw makeError(
          'ROLLBACK_VERSION_UNVERIFIED',
          `Desktop rollback installer completed, but actual installed version on disk could not be verified (expected ${prevVersion}); refusing to forge recovery success.`,
        )
      }
      if (diskVer !== prevVersion) {
        throw makeError(
          'ROLLBACK_VERSION_MISMATCH',
          `Desktop rollback expected ${prevVersion} on disk, but independent inspection found ${diskVer}; refusing to forge registry or recovery success.`,
        )
      }
      return { ok: true, kind: 'desktop', version: diskVer, installResult: rbInstall }
    }

    throw makeError(
      'ROLLBACK_UNSUPPORTED',
      `Automatic program rollback is not supported for installation kind "${installation.kind}"; manual recovery required.`,
    )
  }

  /**
   * Compute full 3-axis status (desired, process/service, health) with real ownership verification.
   */
  async getStatus(instanceId, { inCurrentHostProcess = false, ignoreTaskId = null } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: false })
    const { instance, installation, profile } = target

    const interrupted = await detectInterruptedTransactions(this.store)
    const { activeTasks, stalledTasks } = classifyInstanceTasks(
      await this.store.listTasks(20),
      instance.id,
      { ignoreTaskId },
    )
    const inMaintenance = activeTasks.length > 0

    const live = inCurrentHostProcess
      ? { serviceStatus: { known: false, active: false, failed: false, pid: null }, processInfo: null, managedBy: 'current-host' }
      : await this._inspectInstanceLive(instance, installation, profile)
    const { serviceStatus, processInfo } = live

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
      hasDegradedDiagnostics: interrupted.length > 0 || stalledTasks.length > 0,
      inCurrentHostProcess,
    })

    // R3-07: Passive status observation ONLY updates `lastHealthyAt` for this instance.
    // NEVER promote unverified registry `installation.version` into `healthyVersions` or clear `pendingVerification`
    // from an ordinary `getStatus()` call (an older A process or shared-installation sibling may be what is healthy!).
    const effectiveHealth = status.underlyingHealthState ?? status.healthState
    if (effectiveHealth === 'healthy') {
      const prevTs = instance.runtimeMeta?.lastHealthyAt ? Date.parse(instance.runtimeMeta.lastHealthyAt) : 0
      const nowMs = Date.now()
      if (!prevTs || (nowMs - prevTs) >= 15_000) {
        const nowIso = new Date(nowMs).toISOString()
        instance.runtimeMeta = { ...instance.runtimeMeta, lastHealthyAt: nowIso }
        try {
          await this.store.mutateRegistry(reg => {
            if (reg.instances[instance.id]) {
              reg.instances[instance.id].runtimeMeta = {
                ...reg.instances[instance.id].runtimeMeta,
                lastHealthyAt: nowIso,
              }
            }
            return reg
          })
        } catch {}
      }
    }

    const autostart = installation && profile
      ? await this.platform.queryAutostart(instance, installation, profile, { stateDir: this.store.stateDir })
      : null

    return {
      ok: true,
      instance,
      installation,
      profile,
      status,
      serviceStatus,
      managedBy: live.managedBy,
      autostart,
      interruptedTransactions: interrupted.length,
      activeTasks,
      stalledTasks,
      offlineMode: !inCurrentHostProcess,
    }
  }

  /**
   * Start an instance idempotently via its actual supervising manager (or direct process),
   * under a cross-process profile lock with live service-aware writable-profile mutual exclusion.
   * When an installation has a persisted `pendingVerification` checkpoint (from an offline/stopped upgrade),
   * first start verifies runtime health and automatically rolls back (strict R2-07 order) on failure.
   */
  async startInstance(instanceId, { dryRun = false, waitForHealthy = true, healthTimeoutMs = 8000, skipPluginAutoUpdate = false, ignoreTaskId = null, bootNonce = null } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    const { instance, profile } = target

    const executeStart = async () => {
      const freshTarget = await this.resolveTargetInstance(instance.id, { requireExplicitWhenMultiple: false })
      const curInst = freshTarget.instance
      const curInstl = freshTarget.installation
      const curProf = freshTarget.profile
      const reg = freshTarget.registry

      // 1. Live service + verified PID mutual exclusion across all sibling instances sharing this writable profile.
      if (curProf?.writable !== false) {
        for (const other of freshTarget.allInstances) {
          if (other.id === curInst.id || other.profileId !== curInst.profileId) continue
          const otherLive = await this._inspectInstanceLive(other, reg.installations[other.installationId] ?? null, curProf)
          if (otherLive.running) {
            throw makeError(
              'PROFILE_IN_USE',
              `Cannot start "${curInst.id}": another running instance ("${other.id}", managedBy=${otherLive.managedBy}${otherLive.pid ? `, pid=${otherLive.pid}` : ''}) is using the same writable profile "${curProf.name}".`,
            )
          }
        }
      }

      // 2. Idempotent check: if this instance is already running under its verified supervisor/process, do not spawn a duplicate!
      const liveSelf = await this._inspectInstanceLive(curInst, curInstl, curProf)
      if (!dryRun && liveSelf.running) {
        const currentStatus = await this.getStatus(curInst.id, { ignoreTaskId })
        return {
          ok: true,
          alreadyRunning: true,
          instanceId: curInst.id,
          managedBy: liveSelf.managedBy,
          pid: liveSelf.pid,
          status: currentStatus.status,
          ...(currentStatus.instance?.runtimeMeta?.lastHealthyAt ? { lastHealthyAt: currentStatus.instance.runtimeMeta.lastHealthyAt } : {}),
        }
      }

      // Optional pre-start plugin auto-update (only when explicitly enabled in settings).
      // Runs once before launching DSH (zero resident daemon); transient errors never block startup.
      const pending = !dryRun && curInstl?.pendingVerification && curInstl.pendingVerification.targetVersion === curInstl.version
        ? curInstl.pendingVerification
        : null
      let preStartPluginUpdate = null
      if (!skipPluginAutoUpdate && !pending) {
        const settings = await this.store.readSettings()
        if (settings.autoUpgradePlugins === true) {
          try {
            preStartPluginUpdate = await this.updateInstalledXiaoxingPlugins(curInst.id, {
              dryRun,
              continueOnError: true,
              reason: 'pre-start auto-update',
            })
          } catch (error) {
            preStartPluginUpdate = {
              ok: false,
              skipped: false,
              error: safeErrorMessage(error),
              updated: [],
              failed: [],
            }
            if (!dryRun) {
              await this.store.appendEvent({
                level: 'warn',
                category: 'plugin',
                instanceId: curInst.id,
                action: 'pre_start_auto_update_failed',
                message: `Pre-start plugin auto-update failed (continuing startup): ${safeErrorMessage(error)}`,
              }).catch(() => {})
            }
          }
        }
      }

      const effectiveBootNonce = typeof bootNonce === 'string' && bootNonce.trim() ? bootNonce.trim() : randomUUID()
      if (!dryRun && curInst.mode === 'web') {
        const initProfRes = await this._ensureWebProfileTemplate(curInst, curInstl, curProf, { dryRun: false })
        if (!initProfRes.ok) {
          return {
            ok: false,
            code: initProfRes.code || 'PROFILE_INIT_FAILED',
            instanceId: curInst.id,
            message: initProfRes.message || `Failed to initialize custom web profile "${curProf?.name ?? ''}".`,
            profileInitResult: initProfRes,
          }
        }
      }
      const launchStartedAt = new Date().toISOString()
      const startRes = await this.platform.startInstance(curInst, curInstl, curProf, {
        dryRun,
        logDir: this.store.logsDir,
        stateDir: this.store.stateDir,
        serviceStatus: liveSelf.serviceStatus,
        bootNonce: effectiveBootNonce,
      })
      const launchBootNonce = startRes?.ok
        ? (startRes.bootNonce ?? (startRes.managedBy === 'direct-process' ? effectiveBootNonce : null))
        : null
      let liveStatus = null
      let startFailureResponse = null
      if (!dryRun && startRes.ok) {
        await this.store.mutateRegistry(reg2 => {
          const row = reg2.instances[curInst.id]
          row.desiredState = 'running'
          row.runtimeMeta.lastStartedAt = new Date().toISOString()
          if (Number.isInteger(startRes.pid)) row.runtimeMeta.lastPid = startRes.pid
          if (typeof startRes.commandHint === 'string') row.runtimeMeta.lastCommandHint = startRes.commandHint
          if (typeof startRes.managedBy === 'string') row.runtimeMeta.lastManagedBy = startRes.managedBy
          return reg2
        })
        if (waitForHealthy || pending) {
          const ready = await this._waitForInstanceReady(curInst.id, {
            mode: curInst.mode,
            installation: curInstl,
            expectedVersion: curInstl?.version ?? null,
            healthTimeoutMs,
            ignoreTaskId,
            preStartPluginUpdate,
            startMeta: startRes,
          })
          if (!ready.ok) {
            startFailureResponse = ready.response
          } else {
            liveStatus = ready.liveStatus
          }
        }
      } else if (!dryRun && !startRes.ok) {
        startFailureResponse = {
          ...startRes,
          ok: false,
          instanceId: curInst.id,
          ...(preStartPluginUpdate ? { preStartPluginUpdate } : {}),
        }
      }

      // R2-03: Pending first-start verification after an offline/stopped DSH upgrade!
      if (pending) {
        if (startFailureResponse) {
          return this._recoverFailedFirstStart(curInst, curInstl, curProf, pending, startFailureResponse, {
            healthTimeoutMs,
            ignoreTaskId,
          })
        }
        await this._commitHealthyVersion(curInstl.id, curInstl.version, {
          instanceId: curInst.id,
          lastHealthyAt: new Date().toISOString(),
          clearPending: true,
        })
        await this.store.appendEvent({
          level: 'info',
          category: 'lifecycle',
          instanceId: curInst.id,
          action: 'first_start_verified',
          message: `First start verified healthy for upgraded DSH ${curInstl.version} on "${curInst.id}".`,
        })
        return {
          ...startRes,
          bootNonce: launchBootNonce,
          instanceId: curInst.id,
          firstStartVerified: true,
          verificationState: 'verified_running',
          ...(preStartPluginUpdate ? { preStartPluginUpdate } : {}),
          ...(liveStatus?.status ? { status: liveStatus.status } : {}),
          ...(liveStatus?.instance?.runtimeMeta?.lastHealthyAt ? { lastHealthyAt: liveStatus.instance.runtimeMeta.lastHealthyAt } : {}),
        }
      }

      if (startFailureResponse) {
        return startFailureResponse
      }

      if (!dryRun && startRes.ok) {
        const effHealth = liveStatus?.status?.underlyingHealthState ?? liveStatus?.status?.healthState
        if (curInstl?.version && curInstl.version !== 'unknown') {
          if (effHealth === 'healthy') {
            await this._commitHealthyVersion(curInstl.id, curInstl.version, {
              instanceId: curInst.id,
              lastHealthyAt: new Date().toISOString(),
              clearPending: true,
            })
          }
        }
        // OBS-04: On ordinary healthy startup (outside an active external task), opportunistically wait briefly
        // for the fresh gateway boot-receipt and promote pending `@xiaoxing/gateway` ONLY when all 4 pillars pass.
        const gwEntry = curProf?.managedPlugins?.['@xiaoxing/gateway']
        if (!ignoreTaskId && effHealth === 'healthy' && gwEntry && gwEntry.status !== 'verified' && gwEntry.status !== 'failed') {
          try {
            const gwEvidence = await this.verifyGatewayRuntimeEvidence(curInst.id, {
              postStatus: liveStatus,
              expectedSpec: gwEntry.spec ?? null,
              expectedVersion: gwEntry.version ?? null,
              expectedSha: gwEntry.sha ?? null,
              expectedFingerprint: gwEntry.fingerprint ?? null,
              expectedBootNonce: launchBootNonce,
              launchStartedAt,
              waitTimeoutMs: Math.min(2500, Math.max(0, healthTimeoutMs)),
              ignoreTaskId,
            })
            if (gwEvidence?.ok) {
              const idCheck = gwEvidence.checks.artifactIdentity
              await this.markPluginArtifactVerification(curInst.id, '@xiaoxing/gateway', {
                spec: gwEntry.spec ?? idCheck.recordedSpec ?? null,
                sha: idCheck.installedSha ?? gwEntry.sha ?? null,
                version: idCheck.installedVersion ?? gwEntry.version ?? null,
                fingerprint: idCheck.fingerprint ?? gwEntry.fingerprint ?? null,
                status: 'verified',
              })
            }
          } catch {}
        }
        await this.store.appendEvent({
          level: 'info',
          category: 'lifecycle',
          instanceId: curInst.id,
          action: 'start',
          message: `Started instance "${curInst.id}" (managedBy=${startRes.managedBy ?? 'direct-process'}).`,
        })
      }
      return {
        ...startRes,
        ...(!dryRun && startRes.ok ? { bootNonce: launchBootNonce } : {}),
        instanceId: curInst.id,
        ...(preStartPluginUpdate ? { preStartPluginUpdate } : {}),
        ...(liveStatus?.status ? { status: liveStatus.status } : {}),
        ...(liveStatus?.instance?.runtimeMeta?.lastHealthyAt ? { lastHealthyAt: liveStatus.instance.runtimeMeta.lastHealthyAt } : {}),
      }
    }

    if (dryRun) return executeStart()
    await this.store.ensureLayout()
    const lockPath = join(this.store.stateDir, `profile-${profile?.id ?? instance.id}.startlock`)
    return withFileLock(lockPath, executeStart, { ownerTag: `start:${instance.id}` })
  }

  /**
   * R2-03 & R2-07: Automatic recovery when first start of a stopped-upgraded DSH version fails.
   * Enforces strict order: stop broken B -> restore program A -> restore scoped config snapshot -> start A -> verify A.
   * Caps automatic rollback attempts to prevent infinite loops.
   */
  async _recoverFailedFirstStart(curInst, curInstl, curProf, pending, failureResponse, { healthTimeoutMs = 8000, ignoreTaskId = null } = {}) {
    const maxAttempts = Number.isInteger(pending.maxAttempts) && pending.maxAttempts > 0 ? pending.maxAttempts : 1
    const prevAttempts = Number.isInteger(pending.attempts) ? pending.attempts : 0
    const prevVersion = pending.previousVersion
    const failMsg = failureResponse?.message ?? `First start of DSH ${pending.targetVersion} failed.`

    if (!prevVersion || prevVersion === 'unknown') {
      return {
        ...failureResponse,
        ok: false,
        outcome: 'no_recovery_point',
        verificationState: 'no_recovery_point',
        message: `${failMsg} No previous verified DSH version recorded for automatic rollback.`,
      }
    }
    if (prevAttempts >= maxAttempts) {
      return {
        ...failureResponse,
        ok: false,
        code: 'FIRST_START_RECOVERY_FAILED',
        outcome: 'recovery_failed',
        verificationState: 'failed_recovery',
        message: `${failMsg} Automatic first-start rollback limit (${maxAttempts}) already reached; scene preserved for manual inspection.`,
      }
    }

    // Persist attempt increment BEFORE mutating disk so a crash cannot trigger infinite rollbacks.
    await this.store.mutateRegistry(reg => {
      const instl = reg.installations[curInstl.id]
      if (instl?.pendingVerification) {
        instl.pendingVerification.attempts = prevAttempts + 1
      }
      return reg
    })

    try {
      // 1 & 2. Confirm broken B is stopped, restore fixed old program A (Web OR Desktop), and verify actual disk version === A!
      //        If restoration or disk verification fails, throws BEFORE touching registry so broken state is never forged as A!
      const prevPaths = pending.previousPaths ?? {
        installDir: curInstl.installDir,
        executablePath: curInstl.executablePath,
        cliPath: curInstl.cliPath,
      }
      await this._restorePreviousDshProgram({
        instance: curInst,
        installation: curInstl,
        profile: curProf,
        prevVersion,
        prevPaths,
        registry: pending.registry ?? undefined,
        channel: pending.channel ?? curInstl.channel,
        previousArtifactInfo: pending.previousArtifactInfo ?? null,
        ignoreTaskId,
      })

      // 3. Restore scoped profile configuration snapshot BEFORE starting old version A (never touches user data!)
      if (pending.snapshotId) {
        await restoreScopedSnapshot(this.store, pending.snapshotId)
      }

      // 4. Restore installation registry metadata & clear pendingVerification
      await this.store.mutateRegistry(reg => {
        const instl = reg.installations[curInstl.id]
        if (instl) {
          instl.version = prevVersion
          instl.installDir = prevPaths.installDir
          instl.executablePath = prevPaths.executablePath
          instl.cliPath = prevPaths.cliPath
          instl.healthyVersions = Array.isArray(pending.previousHealthyVersions) ? [...pending.previousHealthyVersions] : []
          instl.pendingVerification = null
        }
        for (const aff of Object.values(reg.instances)) {
          if (aff.installationId === curInstl.id) {
            aff.runtimeMeta.lastKnownVersion = prevVersion
          }
        }
        return reg
      })

      // 5. Start restored version A and verify runtime health
      const freshA = await this.resolveTargetInstance(curInst.id, { requireExplicitWhenMultiple: false })
      const liveA = await this._inspectInstanceLive(freshA.instance, freshA.installation, freshA.profile)
      const rbNonce = randomUUID()
      const rbStart = await this.platform.startInstance(freshA.instance, freshA.installation, freshA.profile, {
        dryRun: false,
        logDir: this.store.logsDir,
        stateDir: this.store.stateDir,
        serviceStatus: liveA.serviceStatus,
        bootNonce: rbNonce,
      })
      if (!rbStart?.ok) {
        throw makeError('ROLLBACK_VERIFY_FAILED', rbStart?.message ?? `Restored DSH ${prevVersion} failed to start.`)
      }
      await this.store.mutateRegistry(reg => {
        const row = reg.instances[curInst.id]
        row.desiredState = 'running'
        row.runtimeMeta.lastStartedAt = new Date().toISOString()
        if (Number.isInteger(rbStart.pid)) row.runtimeMeta.lastPid = rbStart.pid
        if (typeof rbStart.commandHint === 'string') row.runtimeMeta.lastCommandHint = rbStart.commandHint
        if (typeof rbStart.managedBy === 'string') row.runtimeMeta.lastManagedBy = rbStart.managedBy
        return reg
      })
      // 6. Verify restored A reaches genuine healthy readiness & matches actual version on disk for BOTH Web and Desktop!
      const rbReady = await this._waitForInstanceReady(curInst.id, {
        mode: curInst.mode,
        installation: freshA.installation,
        expectedVersion: prevVersion,
        healthTimeoutMs,
        ignoreTaskId,
        startMeta: rbStart,
      })
      if (!rbReady.ok) {
        throw makeError('ROLLBACK_VERIFY_FAILED', rbReady.response?.message ?? `Restored DSH ${prevVersion} did not become healthy.`)
      }
      const rbLiveStatus = rbReady.liveStatus
      await this.store.appendEvent({
        level: 'warn',
        category: 'lifecycle',
        instanceId: curInst.id,
        action: 'first_start_rolled_back',
        message: `First start of DSH ${pending.targetVersion} failed (${failMsg}); automatically restored and verified DSH ${prevVersion}.`,
      })
      return {
        ok: false,
        code: 'FIRST_START_ROLLED_BACK',
        outcome: 'rolled_back_recovered',
        verificationState: 'rolled_back',
        instanceId: curInst.id,
        failedVersion: pending.targetVersion,
        rolledBackTo: prevVersion,
        pid: rbStart.pid ?? null,
        managedBy: rbStart.managedBy ?? null,
        status: rbLiveStatus?.status ?? null,
        message: `First start of DSH ${pending.targetVersion} failed (${failMsg}); automatically restored DSH ${prevVersion} (binary + scoped config) and verified healthy startup.`,
      }
    } catch (rbErr) {
      const rbMsg = safeErrorMessage(rbErr)
      await this.store.appendEvent({
        level: 'error',
        category: 'lifecycle',
        instanceId: curInst.id,
        action: 'first_start_recovery_failed',
        message: `First start of DSH ${pending.targetVersion} failed (${failMsg}) and automatic recovery to ${prevVersion} failed (${rbMsg}).`,
      }).catch(() => {})
      return {
        ok: false,
        code: 'FIRST_START_RECOVERY_FAILED',
        outcome: 'recovery_failed',
        verificationState: 'failed_recovery',
        instanceId: curInst.id,
        failedVersion: pending.targetVersion,
        attemptedRollbackTo: prevVersion,
        message: `First start of DSH ${pending.targetVersion} failed (${failMsg}) and automatic recovery to DSH ${prevVersion} also failed (${rbMsg}); scene preserved for manual inspection.`,
      }
    }
  }

  /**
   * Stop an instance explicitly on user request (or maintenance stop preserving `desiredState`).
   * Records `desiredState: 'stopped'` & `lastUserStopAt` on user stop so OS/recovery never misclassifies it as a crash.
   * Refuses to kill a PID whose ownership is not verified.
   */
  async stopInstance(instanceId, { dryRun = false, maintenance = false } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    const { instance, installation, profile } = target

    const probe = await this.getStatus(instance.id)
    const managedByService = Boolean(probe.serviceStatus?.known && probe.serviceStatus.active)
    const verifiedPid = probe.status?.verifiedPid ?? null
    const pid = instance.runtimeMeta?.lastPid
    if (!managedByService && !verifiedPid && Number.isInteger(pid) && pid > 0 && !dryRun) {
      const inspected = await this.platform.inspectProcess(pid)
      const alive = Boolean(inspected?.alive) || checkPidAlive(pid)
      if (alive) {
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
    }

    const stopRes = await this.platform.stopInstance(instance, probe, { dryRun })
    if (!dryRun && stopRes.ok) {
      const now = new Date().toISOString()
      await this.store.mutateRegistry(reg => {
        const row = reg.instances[instance.id]
        if (!maintenance) {
          row.desiredState = 'stopped'
          row.lastUserStopAt = now
        }
        row.runtimeMeta.lastPid = null
        return reg
      })
      await this.store.appendEvent({
        level: 'info',
        category: 'lifecycle',
        instanceId: instance.id,
        action: maintenance ? 'maintenance_stop' : 'stop',
        message: maintenance
          ? `Maintenance-stopped instance "${instance.id}" (preserving desiredState=${instance.desiredState}).`
          : `User stopped instance "${instance.id}".`,
      })
    }
    return {
      ...stopRes,
      instanceId: instance.id,
      maintenance,
      reconnectGuidance: instance.mode === 'web'
        ? 'Stopping the Web instance disconnects the browser page. Start it again with xiaoxing.ps1 / xiaoxing.sh start.'
        : 'Desktop instance stopped.',
    }
  }

  async restartInstance(instanceId, { dryRun = false, waitForHealthy = true, healthTimeoutMs = 8000, skipPluginAutoUpdate = false, ignoreTaskId = null, bootNonce = null } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    const { instance, profile } = target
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
    if (typeof this.platform.restartSupervisedInstance === 'function') {
      const probe = await this.getStatus(instance.id, { ignoreTaskId })
      const supervised = await this.platform.restartSupervisedInstance(instance, profile, probe, { dryRun: false })
      if (supervised !== null) {
        if (!supervised.ok) return { ...supervised, instanceId: instance.id }
        await this.store.mutateRegistry(reg => {
          const row = reg.instances[instance.id]
          row.desiredState = 'running'
          row.runtimeMeta.lastStartedAt = new Date().toISOString()
          if (Number.isInteger(supervised.pid)) row.runtimeMeta.lastPid = supervised.pid
          if (typeof supervised.managedBy === 'string') row.runtimeMeta.lastManagedBy = supervised.managedBy
          return reg
        })
        let liveStatus = null
        if (waitForHealthy && instance.mode === 'web') {
          const ready = await this._waitForWebInstanceReady(instance.id, {
            healthTimeoutMs,
            ignoreTaskId,
            startMeta: supervised,
          })
          if (!ready.ok) return ready.response
          liveStatus = ready.liveStatus
        }
        await this.store.appendEvent({
          level: 'info',
          category: 'lifecycle',
          instanceId: instance.id,
          action: 'restart',
          message: `Restarted instance "${instance.id}" via ${supervised.managedBy}.`,
        })
        return {
          ...supervised,
          bootNonce: null,
          instanceId: instance.id,
          ...(liveStatus?.status ? { status: liveStatus.status } : {}),
        }
      }
    }
    const stopRes = await this.stopInstance(target.instance.id, { dryRun: false })
    if (!stopRes.ok) return stopRes
    return this.startInstance(target.instance.id, {
      dryRun: false,
      waitForHealthy,
      healthTimeoutMs,
      skipPluginAutoUpdate,
      ignoreTaskId,
      bootNonce,
    })
  }

  // --- Autostart ---

  async getAutostartStatus(instanceId) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: false })
    const caps = this.platform.getCapabilities()
    const modeCaps = caps.autostart[target.instance.mode] ?? caps.autostart.web
    const live = await this.platform.queryAutostart(target.instance, target.installation, target.profile, {
      stateDir: this.store.stateDir,
    })
    const preview = renderAutostartDefinition({
      instance: target.instance,
      installation: target.installation,
      profile: target.profile,
      platform: this.platform.platform,
      stateDir: this.store.stateDir,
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
      // F4: Give explicit machine-readable privilege / SCM wrapper errors for Windows Web boot scope
      // instead of a bare `UNSUPPORTED_PLATFORM (Supported: login)`.
      if (nextScope === 'boot' && instance.mode === 'web' && caps.platform === 'win32') {
        if (!caps.isElevated && modeCaps.bootRequiresPrivilege) {
          throw makeError(
            'PRIVILEGE_REQUIRED',
            `Windows boot-level service requires Administrator privileges${modeCaps.bootRequiresServiceWrapper && !modeCaps.windowsServiceWrapper ? ' and a Win32 SCM service wrapper (XIAOXING_WINDOWS_SERVICE_WRAPPER pointing to WinSW/NSSM)' : ''}. ${modeCaps.bootUnavailableReason ?? 'Use --scope login for Task Scheduler logon autostart instead.'}`,
          )
        }
        if (modeCaps.bootRequiresServiceWrapper && !modeCaps.windowsServiceWrapper) {
          throw makeError(
            'SERVICE_WRAPPER_REQUIRED',
            modeCaps.bootUnavailableReason ?? 'Windows boot services require a Win32 SCM service wrapper (XIAOXING_WINDOWS_SERVICE_WRAPPER pointing to WinSW/NSSM); plain Node.js/dsh.cmd cannot answer Windows SCM directly. Use --scope login instead.',
          )
        }
      }
      const extraReason = nextScope === 'boot' && modeCaps.bootUnavailableReason ? ` Reason: ${modeCaps.bootUnavailableReason}` : ''
      throw makeError(
        'UNSUPPORTED_PLATFORM',
        `Autostart scope "${nextScope}" is not supported for ${instance.mode} on ${caps.platform}. Supported: ${modeCaps.supportedScopes.join(', ') || 'none'}.${extraReason}`,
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
      stateDir: this.store.stateDir,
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

    const effectivePolicy = (dryRun || applyRes.ok)
      ? previewInstance.autostartPolicy
      : instance.autostartPolicy
    return {
      ...applyRes,
      instanceId: instance.id,
      policy: effectivePolicy,
      ...(!dryRun && !applyRes.ok ? { requestedPolicy: previewInstance.autostartPolicy } : {}),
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
   * Detach (stop managing) an instance cleanly WITHOUT uninstalling or deleting DSH program files or user data.
   * Works on both adopted external installations and managed installations.
   */
  async detachInstance(instanceId, { dryRun = false, confirmed = false } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    const { instance, installation, profile } = target
    const impact = await this.previewInstallationImpact(installation.id)
    const otherInstances = impact.affectedInstances.filter(a => a.id !== instance.id)
    const autostartConfigured = Boolean(instance.autostartPolicy?.enabled)

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        action: 'detach',
        instanceId: instance.id,
        installationId: installation.id,
        source: installation.source,
        willRemoveProgramFiles: false,
        willPreserveUserData: true,
        willCleanupAutostart: autostartConfigured,
        remainingSharedInstances: otherInstances.map(i => i.id),
        message: `[dry-run] Would detach instance "${instance.id}" from Gateway management (DSH files and user data remain untouched).`,
      }
    }
    if (!confirmed) {
      throw makeError(
        'CONFIRMATION_REQUIRED',
        `Detaching "${instance.id}" requires explicit confirmation (--yes / confirmed: true). Preview first with --dry-run.`,
      )
    }

    let autostartCleanup = null
    if (autostartConfigured) {
      autostartCleanup = await this.platform.applyAutostart(instance, installation, profile, {
        enabled: false,
        dryRun: false,
        stateDir: this.store.stateDir,
      })
    }

    await this.store.mutateRegistry(reg => {
      delete reg.instances[instance.id]
      const remaining = Object.values(reg.instances).filter(i => i.installationId === installation.id)
      if (remaining.length === 0) delete reg.installations[installation.id]
      if (reg.defaultInstanceId === instance.id) {
        reg.defaultInstanceId = Object.keys(reg.instances)[0] ?? null
      }
      return reg
    })
    await this.store.appendEvent({
      level: 'info',
      category: 'lifecycle',
      instanceId: instance.id,
      action: 'detach',
      message: `Detached instance "${instance.id}" from Gateway management (program files and user data preserved).`,
    })
    return {
      ok: true,
      detached: true,
      uninstalledProgram: false,
      preservedUserData: true,
      instanceId: instance.id,
      autostartCleanup,
      remainingSharedInstances: otherInstances.map(i => i.id),
    }
  }

  /**
   * Real managed program uninstallation (distinct from `detachInstance`).
   * - Strictly refuses adopted/external installations (`ADOPTED_UNINSTALL_FORBIDDEN`).
   * - Refuses raw rm of Desktop apps (guides to OS uninstaller / `detach`).
   * - Previews impact, requires explicit confirmation, stops running instance, removes
   *   owned OS autostart, respects shared installation references, deletes managed prefix
   *   and verifies removal on disk, while preserving all user profiles and user data.
   */
  async uninstallManagedInstance(instanceId, { dryRun = false, confirmed = false } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    const { instance, installation, profile } = target
    const impact = await this.previewInstallationImpact(installation.id)
    const otherInstances = impact.affectedInstances.filter(a => a.id !== instance.id)

    if (installation.source !== 'managed') {
      throw makeError(
        'ADOPTED_UNINSTALL_FORBIDDEN',
        `Refusing to uninstall adopted/external installation "${installation.id}" (${installation.installDir}). Adopting an external installation does not grant uninstall rights; run "xiaoxing instance detach --instance ${instance.id} --yes" to stop managing it safely.`,
      )
    }
    if (installation.kind === 'desktop') {
      throw makeError(
        'DESKTOP_UNINSTALL_REQUIRES_OS_UNINSTALLER',
        `DSH Desktop ("${installation.installDir}") must be uninstalled via your OS Applications / Apps & Features uninstaller. Run "xiaoxing instance detach --instance ${instance.id} --yes" to detach Gateway management cleanly.`,
      )
    }

    const live = await this._inspectInstanceLive(instance, installation, profile)
    const shared = otherInstances.length > 0
    const safeToDeleteDir = !shared && isSafeManagedInstallDir(installation.installDir, profile?.dshHome, profile?.profileDir)
    const dirExists = installation.installDir ? await pathExists(installation.installDir) : false

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        action: 'uninstall',
        instanceId: instance.id,
        installationId: installation.id,
        currentlyRunning: live.running,
        managedBy: live.managedBy,
        willStopInstance: live.running,
        willCleanupAutostart: Boolean(instance.autostartPolicy?.enabled),
        sharedInstallation: shared,
        remainingSharedInstances: otherInstances.map(i => i.id),
        willDeleteInstallDir: safeToDeleteDir && dirExists,
        installDir: installation.installDir,
        preservedUserData: true,
        preservedProfileDir: profile?.profileDir ?? null,
        message: shared
          ? `[dry-run] Installation "${installation.id}" is shared with [${otherInstances.map(i => i.id).join(', ')}]; would stop/clean "${instance.id}" and keep shared program directory intact.`
          : `[dry-run] Would stop "${instance.id}", remove autostart, delete managed DSH directory ${installation.installDir}, and preserve all user data in ${profile?.profileDir ?? 'profile'}.`,
      }
    }

    if (!confirmed) {
      throw makeError(
        'CONFIRMATION_REQUIRED',
        `Uninstalling managed instance "${instance.id}" requires explicit confirmation (--yes / confirmed: true). Preview impact first with --dry-run.`,
      )
    }

    let stopResult = null
    if (live.running) {
      stopResult = await this.stopInstance(instance.id, { dryRun: false })
      if (!stopResult?.ok) {
        throw makeError('UNINSTALL_STOP_FAILED', `Cannot uninstall "${instance.id}": failed to stop running instance (${stopResult?.message ?? 'stop failed'}).`)
      }
      const afterStop = await this._inspectInstanceLive(instance, installation, profile)
      if (afterStop.running) {
        throw makeError('UNINSTALL_STOP_FAILED', `Instance "${instance.id}" is still running after stop; aborting uninstall.`)
      }
    }

    let autostartCleanup = null
    if (instance.autostartPolicy?.enabled) {
      autostartCleanup = await this.platform.applyAutostart(instance, installation, profile, {
        enabled: false,
        dryRun: false,
        stateDir: this.store.stateDir,
      })
      if (!autostartCleanup?.ok && autostartCleanup?.code !== 'SYSTEMD_OFFLINE') {
        throw makeError('UNINSTALL_AUTOSTART_FAILED', `Failed to remove autostart entry before uninstall: ${autostartCleanup?.message ?? 'autostart cleanup failed'}`)
      }
    }

    let deletedInstallDir = false
    if (safeToDeleteDir && dirExists) {
      await rm(installation.installDir, { recursive: true, force: true })
      if (await pathExists(installation.installDir)) {
        throw makeError('UNINSTALL_DELETE_FAILED', `Managed installation directory still exists after removal: ${installation.installDir}`)
      }
      deletedInstallDir = true
    }

    await this.store.mutateRegistry(reg => {
      delete reg.instances[instance.id]
      const remaining = Object.values(reg.instances).filter(i => i.installationId === installation.id)
      if (remaining.length === 0) delete reg.installations[installation.id]
      if (reg.defaultInstanceId === instance.id) {
        reg.defaultInstanceId = Object.keys(reg.instances)[0] ?? null
      }
      return reg
    })

    await this.store.appendEvent({
      level: 'info',
      category: 'lifecycle',
      instanceId: instance.id,
      action: 'uninstall',
      message: deletedInstallDir
        ? `Uninstalled managed instance "${instance.id}" and removed ${installation.installDir} (user data preserved).`
        : `Removed instance "${instance.id}" (shared installation "${installation.id}" preserved for remaining instances; user data preserved).`,
    })

    return {
      ok: true,
      uninstalled: true,
      deletedInstallDir,
      sharedInstallationPreserved: shared,
      remainingSharedInstances: otherInstances.map(i => i.id),
      preservedUserData: true,
      preservedProfileDir: profile?.profileDir ?? null,
      stopResult,
      autostartCleanup,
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
    channel,
    manifestPath,
    offlineDir,
    registry,
    dryRun = false,
    confirmed = false,
    irreversibleMigration = false,
    healthTimeoutMs = 8000,
    forceReinstall = false,
    applyHook,
    verifyHook,
  }) {
    if (operation === 'uninstall' && !applyHook) {
      return this.uninstallManagedInstance(instanceId, { dryRun, confirmed })
    }
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    const { instance, installation, profile } = target
    const impact = await this.previewInstallationImpact(installation.id)
    const effectiveChannel = channel === 'dev'
      ? 'dev'
      : (channel === 'stable' ? 'stable' : (installation.channel === 'dev' ? 'dev' : 'stable'))
    const prevVersion = installation.version
    const prevHealthyVersions = Array.isArray(installation.healthyVersions) ? [...installation.healthyVersions] : []
    const prevPaths = {
      installDir: installation.installDir,
      executablePath: installation.executablePath,
      cliPath: installation.cliPath,
    }
    const prevDesiredState = instance.desiredState === 'running' ? 'running' : 'stopped'
    const regBefore = await this.store.readRegistry()
    const affectedLive = []
    for (const aff of Object.values(regBefore.instances)) {
      if (aff.installationId !== installation.id) continue
      const affLive = await this._inspectInstanceLive(aff, installation, regBefore.profiles[aff.profileId] ?? null)
      affectedLive.push({
        id: aff.id,
        displayName: aff.displayName,
        mode: aff.mode,
        profileId: aff.profileId,
        desiredState: aff.desiredState === 'running' ? 'running' : 'stopped',
        wasRunning: affLive.running,
        managedBy: affLive.managedBy,
        pid: affLive.pid,
      })
    }
    impact.affectedInstances = affectedLive
    const targetLiveInfo = affectedLive.find(a => a.id === instance.id)
    const targetWasRunning = Boolean(targetLiveInfo?.wasRunning)
    const otherRunning = affectedLive.filter(a => a.id !== instance.id && a.wasRunning)
    const shouldRunAfter = targetWasRunning || prevDesiredState === 'running'
    let appliedMutation = false
    let didMaintenanceStop = false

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
        relativePaths: [...PROFILE_CONFIG_SNAPSHOT_PATHS],
        reason: `Pre-${operation} snapshot for DSH ${installation.version} -> ${targetVersion ?? 'reinstall'}`,
        metadata: { previousVersion: installation.version, targetVersion: targetVersion ?? installation.version },
      },
      skipEmptySnapshot: operation === 'install',
      preCheck: async () => {
        if (installation.kind === 'desktop' && !artifactInfo && operation !== 'rollback' && operation !== 'uninstall' && !applyHook) {
          const feed = target.installation.platform ? createPlatformAdapter({ platform: installation.platform, arch: installation.arch }).getCapabilities().desktopFeed : null
          if (!feed?.verified) {
            return {
              ok: false,
              message: `No verified official Desktop artifact feed for ${installation.platform}-${installation.arch}; provide --manifest / --offline-dir.`,
            }
          }
        }
        if (installation.kind === 'web-cli' && installation.source === 'adopted' && operation !== 'uninstall' && !applyHook) {
          const hasPrefixPkg = await pathExists(join(installation.installDir, 'node_modules', '@deepseek-ai', 'dsh'))
          if (!hasPrefixPkg) {
            return {
              ok: false,
              message: `Adopted Web CLI installation "${installation.id}" (${installation.installDir}) is not a managed npm prefix. Create a managed installation with "xiaoxing setup --mode web" instead of mutating a system binary directory.`,
            }
          }
        }
        if (operation !== 'uninstall' && !applyHook) {
          // R2-03: Shared installation guard — NEVER silently stop sibling instances!
          if (otherRunning.length > 0) {
            const siblingList = otherRunning.map(a => `${a.id} (${a.managedBy}${a.pid ? ` pid=${a.pid}` : ''})`).join(', ')
            const allList = affectedLive.map(a => `${a.id}[desired=${a.desiredState}, running=${a.wasRunning}]`).join(', ')
            return {
              ok: false,
              code: 'SHARED_INSTANCES_RUNNING',
              message: `Cannot ${operation} shared DSH installation "${installation.id}" while sibling instance(s) are running: ${siblingList}. Affected instances: ${allList}. Refusing to stop other instances automatically; stop them explicitly first.`,
              affectedInstances: affectedLive,
            }
          }
          // R2-03: Running target instance requires explicit confirmation (--yes) for managed maintenance stop/restart/verify,
          // or manual stop before upgrade (which then persists pendingVerification for first start).
          if (targetWasRunning && !confirmed) {
            const targetDesc = `${targetLiveInfo.id} (${targetLiveInfo.managedBy}${targetLiveInfo.pid ? ` pid=${targetLiveInfo.pid}` : ''})`
            return {
              ok: false,
              code: 'RUNNING_INSTANCES_CONFIRMATION_REQUIRED',
              message: `Cannot ${operation} DSH while affected instance(s) are still running: ${targetDesc}. Re-run with --yes for managed maintenance stop, upgrade, restart & verification, or stop it first (e.g. xiaoxing stop --instance ${targetLiveInfo.id}).`,
              affectedInstances: affectedLive,
            }
          }
        }
        return { ok: true, message: `Impact checked (${impact.affectedCount} instance(s))` }
      },
      apply: async tx => {
        if (targetWasRunning && confirmed && !applyHook && operation !== 'uninstall') {
          const mStop = await this.stopInstance(instance.id, { dryRun: false, maintenance: true })
          if (!mStop?.ok) {
            throw makeError('MAINTENANCE_STOP_FAILED', `Failed to maintenance-stop running instance "${instance.id}" before ${operation}: ${mStop?.message ?? 'stop failed'}`)
          }
          const afterStop = await this._inspectInstanceLive(instance, installation, profile)
          if (afterStop.running) {
            throw makeError('MAINTENANCE_STOP_FAILED', `Instance "${instance.id}" is still running after maintenance stop; aborting ${operation}.`)
          }
          didMaintenanceStop = true
        }
        let resolvedVersion = targetVersion || installation.version
        let updatedPaths = null
        let installOutcome = null
        if (typeof applyHook === 'function') {
          await applyHook({ installation, profile, targetVersion, artifactInfo, tx })
        } else if (operation === 'uninstall') {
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
        } else if (installation.kind === 'web-cli') {
          const defaultUpgradeTag = effectiveChannel === 'dev' ? 'next' : 'latest'
          const wantedVersion = targetVersion || (operation === 'upgrade' ? defaultUpgradeTag : installation.version)
          const res = await this.platform.installDshWeb({
            installDir: installation.installDir,
            version: wantedVersion,
            packageSpec: artifactInfo?.resolvedPath ?? artifactInfo?.package ?? null,
            registry,
            forceReinstall,
            dryRun: false,
            fetchImpl: this.fetchImpl,
          })
          if (!res?.ok) {
            throw makeError(res?.code || 'DSH_INSTALL_FAILED', res?.message || `Failed to ${operation} DSH Web CLI`)
          }
          installOutcome = res
          resolvedVersion = res.version || resolvedVersion
          updatedPaths = { executablePath: res.executablePath, cliPath: res.cliPath }
          appliedMutation = true
        } else if (installation.kind === 'desktop') {
          const res = await this.platform.installDshDesktop({
            downloadDir: join(this.store.stateDir, 'downloads'),
            version: targetVersion || null,
            channel: effectiveChannel,
            artifactInfo,
            dryRun: false,
          })
          if (!res?.ok) {
            throw makeError(res?.code || 'DSH_INSTALL_FAILED', res?.message || `Failed to ${operation} DSH Desktop`)
          }
          installOutcome = res
          resolvedVersion = res.version || resolvedVersion
          appliedMutation = true
          const detected = (await this.platform.detectExistingInstallations()).find(item => item.kind === 'desktop')
          if (detected) {
            updatedPaths = {
              installDir: detected.installDir,
              executablePath: detected.executablePath,
              cliPath: detected.cliPath,
            }
          }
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
        const nextVersion = resolvedVersion || installation.version
        await this.store.mutateRegistry(reg => {
          const instl = reg.installations[installation.id]
          instl.version = nextVersion
          if (channel === 'stable' || channel === 'dev') instl.channel = effectiveChannel
          if (updatedPaths?.installDir) instl.installDir = updatedPaths.installDir
          if (updatedPaths?.executablePath) instl.executablePath = updatedPaths.executablePath
          if (updatedPaths?.cliPath) instl.cliPath = updatedPaths.cliPath
          for (const aff of Object.values(reg.instances)) {
            if (aff.installationId === installation.id) {
              aff.runtimeMeta.lastKnownVersion = nextVersion
            }
          }
          return reg
        })
        return {
          previousVersion: installation.version,
          version: nextVersion,
          affectedInstances: impact.affectedInstances,
          ...(installOutcome ? { installOutcome } : {}),
        }
      },
      verify: async (applyResult, tx) => {
        if (operation === 'uninstall') return { ok: true, message: 'Uninstall verified.' }
        if (typeof verifyHook === 'function') {
          const custom = await verifyHook(applyResult, tx)
          if (!custom?.ok) return custom
        } else if (!applyHook) {
          // Default production health & version verification (no test hook required!).
          const targetVer = applyResult?.version
          const latestReg = await this.store.readRegistry()
          const currentInstl = latestReg.installations[installation.id]
          if (installation.kind === 'web-cli' && currentInstl?.executablePath) {
            const exeOk = await this.platform.checkExecutableExists(currentInstl.executablePath)
            if (!exeOk) {
              return { ok: false, message: `Installed DSH executable missing after ${operation}: ${currentInstl.executablePath}` }
            }
            const onDiskPkg = await readJsonSafe(join(currentInstl.installDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
            if (onDiskPkg.exists && !onDiskPkg.error && typeof onDiskPkg.value?.version === 'string' && targetVer && targetVer !== 'latest' && targetVer !== 'next') {
              if (onDiskPkg.value.version !== targetVer) {
                return {
                  ok: false,
                  message: `On-disk DSH version mismatch after ${operation}: expected ${targetVer}, found ${onDiskPkg.value.version}.`,
                }
              }
            }
          } else if (installation.kind === 'desktop') {
            if (currentInstl?.executablePath) {
              const exeOk = await this.platform.checkExecutableExists(currentInstl.executablePath)
              if (!exeOk) {
                return { ok: false, message: `Installed DSH Desktop executable missing after ${operation}: ${currentInstl.executablePath}` }
              }
            }
            const concreteTarget = targetVer && targetVer !== 'unknown' && targetVer !== 'latest' && targetVer !== 'next' ? targetVer : null
            const actualDiskVer = await this._readActualDshVersion(currentInstl)
            if (!actualDiskVer) {
              return {
                ok: false,
                message: `Cannot verify actual Desktop version on disk after ${operation} (expected ${targetVer ?? 'concrete version'}).`,
              }
            }
            if (concreteTarget && actualDiskVer !== concreteTarget) {
              return {
                ok: false,
                message: `On-disk Desktop version mismatch after ${operation}: expected ${concreteTarget}, found ${actualDiskVer}.`,
              }
            }
          }
          if (!shouldRunAfter) {
            // Preserve stopped state: do not force-start; persist pendingVerification checkpoint & defer healthyVersions promotion until first verified start!
            await this.store.mutateRegistry(reg => {
              const instl = reg.installations[installation.id]
              if (instl) {
                instl.pendingVerification = {
                  operation,
                  targetVersion: targetVer,
                  previousVersion: prevVersion,
                  previousPaths: prevPaths,
                  previousHealthyVersions: [...prevHealthyVersions],
                  channel: effectiveChannel,
                  snapshotId: tx.snapshotId ?? null,
                  registry: registry ?? null,
                  instanceId: instance.id,
                  createdAt: new Date().toISOString(),
                  attempts: 0,
                  maxAttempts: 1,
                }
              }
              return reg
            })
            applyResult.verificationState = 'installed_pending_first_start'
            return {
              ok: true,
              message: `DSH ${targetVer} installed; instance remains stopped (pending verification on first start).`,
            }
          }
          // Previously desired running -> start and verify actual runtime health!
          const startCheck = await this.startInstance(instance.id, {
            dryRun: false,
            waitForHealthy: true,
            healthTimeoutMs,
            skipPluginAutoUpdate: true,
          })
          const effHealth = startCheck?.status?.underlyingHealthState ?? startCheck?.status?.healthState
          if (!startCheck?.ok || effHealth !== 'healthy') {
            return {
              ok: false,
              message: `Post-${operation} runtime health verification failed for DSH ${targetVer}: ${startCheck?.message ?? startCheck?.status?.reason ?? effHealth ?? 'unhealthy'}`,
              details: startCheck,
            }
          }
          applyResult.verificationState = 'verified_running'
          applyResult.startResult = startCheck
        }

        // Only commit new version into healthyVersions AFTER verification passes (unified rule, R2-05)!
        const verifiedVer = applyResult?.version
        if (verifiedVer && verifiedVer !== 'unknown' && applyResult?.verificationState !== 'installed_pending_first_start') {
          await this._commitHealthyVersion(installation.id, verifiedVer, { instanceId: instance.id, clearPending: true })
        }
        return { ok: true, message: `Verified DSH ${verifiedVer}` }
      },
      // R2-07 STRICT ROLLBACK ORDER:
      // Phase 1 (before scoped config snapshot restore): stop broken version -> restore old program -> restore registry metadata
      onRollbackBeforeSnapshot: async () => {
        if (operation === 'uninstall') return
        if (!applyHook && appliedMutation) {
          // R3-02: Confirm broken process stopped, reinstall fixed old program A (Web OR Desktop),
          // and independently verify disk version === A BEFORE mutating registry!
          await this._restorePreviousDshProgram({
            instance,
            installation,
            profile,
            prevVersion,
            prevPaths,
            registry,
            channel: effectiveChannel,
          })
        }
        await this.store.mutateRegistry(reg => {
          const instl = reg.installations[installation.id]
          if (instl) {
            instl.version = prevVersion
            instl.installDir = prevPaths.installDir
            instl.executablePath = prevPaths.executablePath
            instl.cliPath = prevPaths.cliPath
            instl.healthyVersions = [...prevHealthyVersions]
            instl.pendingVerification = null
          }
          for (const aff of Object.values(reg.instances)) {
            if (aff.installationId === installation.id) {
              aff.runtimeMeta.lastKnownVersion = prevVersion
              const orig = affectedLive.find(a => a.id === aff.id)
              if (orig) aff.desiredState = orig.desiredState
            }
          }
          if (reg.instances[instance.id]) {
            reg.instances[instance.id].desiredState = prevDesiredState
          }
          return reg
        })
      },
      // Phase 2 (AFTER scoped config snapshot is restored by runTransaction): start old version & verify final state!
      onRollbackAfterSnapshot: async () => {
        if (operation === 'uninstall') return
        if (!applyHook && (appliedMutation || didMaintenanceStop) && shouldRunAfter) {
          const rbStart = await this.startInstance(instance.id, {
            dryRun: false,
            waitForHealthy: true,
            healthTimeoutMs,
            skipPluginAutoUpdate: true,
          })
          const effHealth = rbStart?.status?.underlyingHealthState ?? rbStart?.status?.healthState
          if (!rbStart?.ok || effHealth !== 'healthy') {
            throw makeError(
              'ROLLBACK_VERIFY_FAILED',
              `Restored DSH ${prevVersion}, but health verification failed: ${rbStart?.message ?? rbStart?.status?.reason ?? effHealth ?? 'unhealthy'}. Scene preserved for manual inspection.`,
            )
          }
        }
      },
    })

    return { ...txRes, impact }
  }

  /**
   * Resolve default `@xiaoxing/gateway` install spec:
   * - Explicit `--gateway-spec` always wins.
   * - If running inside a full `@xiaoxing/gateway` package checkout, defaults to that local directory.
   * - Otherwise (e.g. remote bootstrapper under `~/.dsh/xiaoxing/cli`), defaults to GitHub repo spec.
   */
  async resolveDefaultGatewaySpec(explicitSpec) {
    if (typeof explicitSpec === 'string' && explicitSpec.trim()) {
      return explicitSpec.trim()
    }
    if (existsSync(join(REPO_ROOT_CANDIDATE, 'index.js'))) {
      const pkg = await readJsonSafe(join(REPO_ROOT_CANDIDATE, 'package.json'))
      if (pkg.exists && !pkg.error && pkg.value?.name === '@xiaoxing/gateway') {
        return REPO_ROOT_CANDIDATE
      }
    }
    return DEFAULT_GATEWAY_GIT_SPEC
  }

  /**
   * Resolve install/update spec for any `@xiaoxing/*` suite plugin.
   * Never relies on sibling workspace directories.
   */
  async resolveSuitePluginSpec(packageName, { gatewaySpec, pluginSpecs = {} } = {}) {
    if (pluginSpecs && typeof pluginSpecs[packageName] === 'string' && pluginSpecs[packageName].trim()) {
      return pluginSpecs[packageName].trim()
    }
    if (packageName === '@xiaoxing/gateway') {
      return this.resolveDefaultGatewaySpec(gatewaySpec)
    }
    const entry = findXiaoxingCatalogEntry(packageName)
    return entry?.defaultSpec ?? packageName
  }

  /**
   * One-command from-scratch setup (`xiaoxing setup`):
   * 1. Initialize standalone manager state store.
   * 2. Install (or reuse) real DSH Web CLI or verified official Desktop installer (stable or dev channel).
   * 3. Register / adopt the local instance (loopback-only default `127.0.0.1` for Web).
   * 4. Install selected `@xiaoxing/*` suite plugins into the target profile via official `dsh plugin add`.
   * 5. Optionally persist `autoUpgradePlugins` (pre-start check policy).
   * 6. Optionally start the instance (`start: true`) and return verified live status.
   */
  async bootstrapSetup({
    mode = 'web',
    channel,
    version,
    instanceId,
    displayName,
    profileName,
    dshHome,
    installDir,
    host = '127.0.0.1',
    port = 3480,
    plugins,
    pluginSpecs = {},
    gatewaySpec,
    skipGateway = false,
    autoUpdatePlugins,
    start = false,
    manifestPath,
    offlineDir,
    registry,
    dryRun = false,
  } = {}) {
    const validatedSetup = validateModeAndPort({ mode, port, channel })
    const resolvedMode = validatedSetup.mode
    const resolvedPort = resolvedMode === 'web' ? validatedSetup.port : null
    const resolvedDshHome = resolve(dshHome || process.env.DSH_HOME || join(homedir(), '.dsh'))
    const resolvedId = instanceId || (resolvedMode === 'desktop' ? 'desktop-main' : 'web-main')
    const wasInitialized = await this.store.isInitialized()
    const preReg = wasInitialized ? await this.store.readRegistry() : null
    const existingInstance = preReg?.instances?.[resolvedId] ?? null
    const existingProfile = existingInstance ? (preReg?.profiles?.[existingInstance.profileId] ?? null) : null
    const existingInstl = existingInstance ? (preReg?.installations?.[existingInstance.installationId] ?? null) : null

    // S03: Preview and real execution share the exact same existing-instance policy.
    // Reject unsupported in-place profile migration BEFORE previewing or installing!
    const explicitProfile = typeof profileName === 'string' && profileName.trim() ? profileName.trim() : null
    if (existingInstance && existingProfile && explicitProfile && explicitProfile !== existingProfile.name) {
      throw makeError(
        'PROFILE_MIGRATION_UNSUPPORTED',
        `Instance "${resolvedId}" already uses profile "${existingProfile.name}" and cannot switch in-place to "${explicitProfile}". Keep "--profile ${existingProfile.name}" to maintain "${resolvedId}", or specify a new "--id <new-id>" for an independent instance.`,
        {
          instanceId: resolvedId,
          currentProfile: existingProfile.name,
          requestedProfile: explicitProfile,
        },
      )
    }
    const resolvedProfile = explicitProfile || existingProfile?.name || (resolvedMode === 'desktop' ? 'desktop' : 'web')
    const resolvedDisplayName = displayName || (resolvedMode === 'desktop' ? 'Xiaoxing DSH Desktop' : 'Xiaoxing DSH Web')
    const resolvedInstallDir = resolve(installDir || join(resolvedDshHome, 'xiaoxing', resolvedMode === 'desktop' ? 'dsh-desktop' : 'dsh-web'))
    const dshTarget = resolveDshChannelTarget({ channel: validatedSetup.channel, version, mode: resolvedMode })
    const selectedPlugins = resolvePluginSelection(plugins, { skipGateway })
    const resolvedPluginPlan = []
    for (const pkgName of selectedPlugins) {
      const spec = await this.resolveSuitePluginSpec(pkgName, { gatewaySpec, pluginSpecs })
      resolvedPluginPlan.push({ packageName: pkgName, spec })
    }
    const gatewayPlan = resolvedPluginPlan.find(p => p.packageName === '@xiaoxing/gateway') ?? null

    const steps = []
    const compatibilityWarnings = []
    let manifestArtifact = null
    let requestedVersion = dshTarget.requestedVersion
    let manifestPlugins = {}

    if (manifestPath) {
      const loaded = await loadReleaseManifest(manifestPath)
      manifestPlugins = loaded.manifest.plugins && typeof loaded.manifest.plugins === 'object' ? loaded.manifest.plugins : {}
      const artifactKey = resolvedMode === 'desktop'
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
        manifestArtifact = { ...entry, ...verified }
      } else {
        manifestArtifact = entry
      }
      if (!requestedVersion || requestedVersion === 'latest') {
        requestedVersion = loaded.manifest.dsh?.version || requestedVersion
      }
    }

    // S05: Surface engines.dsh compatibility warnings consistently in CLI preview and setup!
    if (requestedVersion && /^\d+\.\d+\.\d+/u.test(requestedVersion) && resolvedPluginPlan.length > 0) {
      const compat = checkDshCompatibility(requestedVersion, '^0.3.0-rc.4')
      if (!compat.compatible) {
        compatibilityWarnings.push({
          code: 'DSH_PLUGIN_INCOMPATIBLE',
          targetVersion: requestedVersion,
          requiredRange: '^0.3.0-rc.4',
          plugins: resolvedPluginPlan.map(p => p.packageName),
          message: `DSH ${requestedVersion} does not satisfy Xiaoxing plugin engines.dsh (^0.3.0-rc.4); plugin installation or loading may be blocked (${compat.reason}).`,
        })
      }
    }

    // Step 1: Initialize standalone state store (skip disk writes on dry-run if uninitialized)
    if (!dryRun) {
      await this.init()
    }
    steps.push({ step: 'init', status: dryRun ? 'preview' : 'ok', stateDir: this.store.stateDir, alreadyInitialized: wasInitialized })

    // Step 2: Install or verify DSH host
    let dshResult
    if (resolvedMode === 'web') {
      dshResult = await this.platform.installDshWeb({
        installDir: resolvedInstallDir,
        version: requestedVersion || 'latest',
        packageSpec: manifestArtifact?.resolvedPath ?? manifestArtifact?.package ?? null,
        registry,
        dryRun,
        fetchImpl: this.fetchImpl,
      })
    } else {
      const existingDesktop = (await this.platform.detectExistingInstallations()).find(i => i.kind === 'desktop')
      if (existingDesktop && !dshTarget.explicitVersion && dshTarget.channel === 'stable') {
        dshResult = {
          ok: true,
          reusedExisting: true,
          channel: dshTarget.channel,
          installDir: existingDesktop.installDir,
          executablePath: existingDesktop.executablePath,
          cliPath: existingDesktop.cliPath,
          version: existingDesktop.version,
        }
      } else {
        dshResult = await this.platform.installDshDesktop({
          downloadDir: join(this.store.stateDir, 'downloads'),
          version: !dshTarget.explicitVersion || requestedVersion === 'latest' ? null : requestedVersion,
          channel: dshTarget.channel,
          artifactInfo: manifestArtifact,
          dryRun,
        })
        if (dshResult.ok && !dryRun) {
          const detected = (await this.platform.detectExistingInstallations()).find(i => i.kind === 'desktop')
          if (detected) {
            dshResult = {
              ...dshResult,
              installDir: detected.installDir,
              executablePath: detected.executablePath,
              cliPath: detected.cliPath,
              version: detected.version !== 'unknown' ? detected.version : dshResult.version,
            }
          }
        }
      }
    }

    if (!dshResult?.ok) {
      return {
        ok: false,
        code: dshResult?.code || 'DSH_INSTALL_FAILED',
        message: dshResult?.message || `Failed to install DSH (${resolvedMode})`,
        steps,
        dshResult,
      }
    }
    steps.push({ step: 'install_dsh', status: dryRun ? 'preview' : 'ok', mode: resolvedMode, channel: dshTarget.channel, ...dshResult })

    if (dryRun) {
      const existingInstanceDiff = existingInstance
        ? {
          instanceId: resolvedId,
          updatingExisting: true,
          before: {
            version: existingInstl?.version ?? existingInstance.runtimeMeta?.lastKnownVersion ?? 'unknown',
            installDir: existingInstl?.installDir ?? null,
            profileName: existingProfile?.name ?? null,
            port: existingInstance.launchConfig?.port ?? null,
          },
          after: {
            version: dshResult.version,
            installDir: dshResult.installDir ?? resolvedInstallDir,
            profileName: resolvedProfile,
            port: resolvedPort,
          },
        }
        : null
      steps.push({
        step: 'register_instance',
        status: 'preview',
        instanceId: resolvedId,
        mode: resolvedMode,
        channel: dshTarget.channel,
        profileName: resolvedProfile,
        dshHome: resolvedDshHome,
        host,
        port: resolvedPort,
        updatingExisting: Boolean(existingInstance),
      })
      if (resolvedMode === 'web' && resolvedProfile !== 'web' && !(await pathExists(join(resolvedDshHome, 'profiles', resolvedProfile, 'package.json')))) {
        steps.push({
          step: 'init_web_profile',
          status: 'preview',
          profileName: resolvedProfile,
          template: 'web',
        })
      }
      for (const item of resolvedPluginPlan) {
        steps.push({
          step: item.packageName === '@xiaoxing/gateway' ? 'install_gateway' : 'install_plugin',
          status: 'preview',
          packageName: item.packageName,
          spec: item.spec,
          profileName: resolvedProfile,
        })
      }
      if (typeof autoUpdatePlugins === 'boolean') {
        steps.push({
          step: 'configure_auto_update',
          status: 'preview',
          autoUpgradePlugins: autoUpdatePlugins,
          trigger: 'pre-start',
        })
      }
      if (start) {
        steps.push({ step: 'start_instance', status: 'preview', instanceId: resolvedId })
      }
      return {
        ok: true,
        dryRun: true,
        mode: resolvedMode,
        channel: dshTarget.channel,
        steps,
        compatibilityWarnings,
        ...(existingInstanceDiff ? { existingInstanceDiff } : {}),
        plannedInstance: {
          id: resolvedId,
          displayName: resolvedDisplayName,
          mode: resolvedMode,
          channel: dshTarget.channel,
          profileName: resolvedProfile,
          dshHome: resolvedDshHome,
          installDir: dshResult.installDir ?? resolvedInstallDir,
          version: dshResult.version,
          host,
          port: resolvedPort,
        },
        plannedPlugins: resolvedPluginPlan,
        autoUpgradePlugins: typeof autoUpdatePlugins === 'boolean' ? autoUpdatePlugins : undefined,
        gatewaySpec: gatewayPlan ? gatewayPlan.spec : null,
      }
    }

    // Step 3: Register or update instance cleanly (idempotent on re-run)
    let registered
    const currentReg = await this.store.readRegistry()
    if (currentReg.instances[resolvedId]) {
      await this.store.mutateRegistry(reg => {
        const inst = reg.instances[resolvedId]
        const instl = reg.installations[inst.installationId]
        if (instl) {
          instl.channel = dshTarget.channel
          if (dshResult.installDir) instl.installDir = dshResult.installDir
          if (dshResult.executablePath) instl.executablePath = dshResult.executablePath
          if (dshResult.cliPath) instl.cliPath = dshResult.cliPath
          if (dshResult.version) {
            instl.version = dshResult.version
            // R2-05: Never promote an unverified version into healthyVersions before verified startup!
          }
        }
        if (resolvedMode === 'web') {
          inst.launchConfig.host = host
          inst.launchConfig.port = resolvedPort
        }
        inst.runtimeMeta.lastKnownVersion = dshResult.version || inst.runtimeMeta.lastKnownVersion
        return reg
      })
      const resolved = await this.resolveTargetInstance(resolvedId, { requireExplicitWhenMultiple: false })
      registered = { ok: true, instance: resolved.instance, installation: resolved.installation, profile: resolved.profile, updatedExisting: true }
    } else {
      registered = await this.registerInstance({
        id: resolvedId,
        displayName: resolvedDisplayName,
        mode: resolvedMode,
        channel: dshTarget.channel,
        source: dshResult.reusedExisting ? 'adopted' : 'managed',
        profileName: resolvedProfile,
        dshHome: resolvedDshHome,
        installDir: dshResult.installDir ?? resolvedInstallDir,
        executablePath: dshResult.executablePath ?? null,
        cliPath: dshResult.cliPath ?? dshResult.executablePath ?? null,
        version: dshResult.version || 'unknown',
        host,
        port: resolvedPort,
      })
    }
    steps.push({ step: 'register_instance', status: 'ok', instanceId: registered.instance.id, updatedExisting: Boolean(registered.updatedExisting) })

    // Step 3b (BUG-02): Initialize custom-named Web profiles from official `web` template before installing plugins or starting.
    if (resolvedMode === 'web') {
      const initProfRes = await this._ensureWebProfileTemplate(registered.instance, registered.installation, registered.profile, { dryRun: false })
      if (!initProfRes.ok) {
        steps.push({
          step: 'init_web_profile',
          status: 'error',
          profileName: resolvedProfile,
          template: 'web',
          result: initProfRes,
        })
        return {
          ok: false,
          code: initProfRes.code || 'PROFILE_INIT_FAILED',
          message: initProfRes.message || `Failed to initialize custom web profile "${resolvedProfile}" from official web template.`,
          mode: resolvedMode,
          channel: dshTarget.channel,
          steps,
          instance: registered.instance,
          installation: registered.installation,
          profile: registered.profile,
        }
      }
      if (initProfRes.initialized) {
        steps.push({
          step: 'init_web_profile',
          status: 'ok',
          profileName: resolvedProfile,
          template: 'web',
          command: initProfRes.command,
        })
      }
    }

    // Step 4: Install selected @xiaoxing/* suite plugins into the profile via official DSH plugin CLI
    let gatewayResult = null
    const pluginResults = []
    for (const item of resolvedPluginPlan) {
      const hasManifestEntry = Boolean(manifestPlugins[item.packageName])
      const hasExplicitSpec = Boolean(
        (item.packageName === '@xiaoxing/gateway' && gatewaySpec)
        || (pluginSpecs && pluginSpecs[item.packageName]),
      )
      const pluginManifestPath = manifestPath && (hasManifestEntry || !hasExplicitSpec) ? manifestPath : undefined
      const res = await this.manageXiaoxingPlugin({
        action: 'install',
        packageName: item.packageName,
        spec: item.spec,
        instanceId: registered.instance.id,
        manifestPath: pluginManifestPath,
        offlineDir,
        dryRun: false,
      })
      if (item.packageName === '@xiaoxing/gateway') gatewayResult = res
      pluginResults.push({ packageName: item.packageName, spec: item.spec, ok: Boolean(res.ok), result: res })
      steps.push({
        step: item.packageName === '@xiaoxing/gateway' ? 'install_gateway' : 'install_plugin',
        status: res.ok ? 'ok' : 'error',
        packageName: item.packageName,
        spec: item.spec,
        result: res,
      })
    }

    // Step 4b: Persist plugin auto-update preference (pre-start check policy) when specified
    let savedSettings = null
    if (typeof autoUpdatePlugins === 'boolean') {
      savedSettings = await this.store.saveSettings({ autoUpgradePlugins: autoUpdatePlugins })
      steps.push({
        step: 'configure_auto_update',
        status: 'ok',
        autoUpgradePlugins: savedSettings.autoUpgradePlugins,
        trigger: 'pre-start',
      })
      await this.store.appendEvent({
        level: 'info',
        category: 'settings',
        instanceId: registered.instance.id,
        action: 'configure_plugin_auto_update',
        message: `Plugin pre-start auto-update set to ${savedSettings.autoUpgradePlugins ? 'enabled' : 'disabled'}.`,
      })
    }

    // Create an initial non-empty baseline config snapshot once profile files actually exist on disk.
    try {
      const existingFiles = []
      for (const rel of PROFILE_CONFIG_SNAPSHOT_PATHS) {
        if (existsSync(join(registered.profile.profileDir, rel))) existingFiles.push(rel)
      }
      if (existingFiles.length > 0) {
        const existingSnaps = await this.store.listSnapshots(20)
        const hasBaseline = existingSnaps.some(s => s.instanceId === registered.instance.id && Array.isArray(s.copiedFiles) && s.copiedFiles.length > 0)
        if (!hasBaseline) {
          const snap = await createScopedSnapshot(this.store, {
            scope: 'instance-config',
            targetRoot: registered.profile.profileDir,
            relativePaths: existingFiles,
            reason: 'Initial post-setup profile baseline',
            instanceId: registered.instance.id,
            installationId: registered.installation.id,
          })
          steps.push({ step: 'baseline_snapshot', status: 'ok', snapshotId: snap.snapshotId, files: snap.copiedFiles })
        }
      }
    } catch {}

    const failedPlugins = pluginResults.filter(p => !p.ok)
    if (failedPlugins.length > 0) {
      const primaryFail = failedPlugins[0]
      const isGatewayOnly = failedPlugins.length === 1 && primaryFail.packageName === '@xiaoxing/gateway'
      return {
        ok: false,
        code: primaryFail.result?.code || (isGatewayOnly ? 'GATEWAY_INSTALL_FAILED' : 'PLUGIN_INSTALL_FAILED'),
        message: primaryFail.result?.message || `DSH installed, but installing ${failedPlugins.map(f => f.packageName).join(', ')} failed.`,
        mode: resolvedMode,
        channel: dshTarget.channel,
        steps,
        instance: registered.instance,
        installation: registered.installation,
        profile: registered.profile,
        gateway: gatewayResult,
        plugins: pluginResults,
        ...(savedSettings ? { settings: savedSettings } : {}),
      }
    }

    // Step 5: Optional immediate start
    let startResult = null
    let liveStatus = null
    if (start) {
      startResult = await this.startInstance(registered.instance.id, { dryRun: false, skipPluginAutoUpdate: true })
      steps.push({ step: 'start_instance', status: startResult.ok ? 'ok' : 'error', pid: startResult.pid ?? null, logFile: startResult.logFile ?? null })
      if (!startResult.ok) {
        return {
          ok: false,
          code: startResult.code || 'START_FAILED',
          message: startResult.message || 'Setup finished, but starting the instance failed.',
          steps,
          instance: registered.instance,
          installation: registered.installation,
          profile: registered.profile,
          gateway: gatewayResult,
          started: startResult,
        }
      }
      liveStatus = await this.getStatus(registered.instance.id)
      if (resolvedMode === 'web' && startResult?.pid) {
        const deadline = Date.now() + 8000
        while (
          Date.now() < deadline
          && liveStatus?.status?.processState === 'running'
          && liveStatus?.status?.healthState !== 'healthy'
        ) {
          await new Promise(resolveWait => setTimeout(resolveWait, 400))
          liveStatus = await this.getStatus(registered.instance.id)
        }
      }
    }

    const nextSteps = []
    if (!start) {
      nextSteps.push(`Start instance: xiaoxing start --instance ${registered.instance.id}`)
    } else if (startResult?.logFile) {
      nextSteps.push(`Inspect launch URL & token in log: ${startResult.logFile}`)
    }
    nextSteps.push(`Check health: xiaoxing status --instance ${registered.instance.id}`)
    nextSteps.push(`Run diagnostics: xiaoxing doctor check --full --instance ${registered.instance.id}`)

    return {
      ok: true,
      dryRun: false,
      mode: resolvedMode,
      channel: dshTarget.channel,
      steps,
      instance: liveStatus?.instance ?? registered.instance,
      installation: registered.installation,
      profile: registered.profile,
      gateway: gatewayResult,
      plugins: pluginResults,
      ...(savedSettings ? { settings: savedSettings } : {}),
      started: startResult,
      status: liveStatus?.status ?? null,
      nextSteps,
    }
  }

  // --- Xiaoxing Suite Plugin Operations (Strictly `@xiaoxing/*` via official DSH CLI) ---

  /**
   * Ensure a custom-named Web profile (`mode === 'web'` and `profile.name !== 'web'`)
   * is initialized from DSH's official `web` template (`@deepseek-ai/dsh-web-app`) when
   * `<profileDir>/package.json` does not yet exist on disk (BUG-02).
   */
  async _ensureWebProfileTemplate(instance, installation, profile, { dryRun = false } = {}) {
    if (instance?.mode !== 'web') return { ok: true, skipped: true, reason: 'non_web_mode' }
    if (!profile?.name || profile.name === 'web') return { ok: true, skipped: true, reason: 'default_web_profile' }
    if (profile.profileDir && await pathExists(join(profile.profileDir, 'package.json'))) {
      return { ok: true, skipped: true, reason: 'already_initialized' }
    }
    if (typeof this.platform?.initWebProfile !== 'function') {
      return { ok: true, skipped: true, reason: 'adapter_unsupported' }
    }
    return this.platform.initWebProfile(installation, profile, { dryRun })
  }

  async _readInstalledPluginArtifact(profileDir, packageName, spec) {
    const modDir = join(profileDir, 'node_modules', ...packageName.split('/'))
    const pkgPath = join(modDir, 'package.json')
    const pkgRead = await readJsonSafe(pkgPath)
    const version = pkgRead.exists && !pkgRead.error && typeof pkgRead.value?.version === 'string'
      ? pkgRead.value.version
      : null
    const enginesDsh = pkgRead.exists && !pkgRead.error && typeof pkgRead.value?.engines?.dsh === 'string'
      ? pkgRead.value.engines.dsh
      : null
    const { sha, artifactKey } = normalizePluginArtifactKey(spec)
    const fp = await computePackageContentFingerprint(modDir)
    return { spec, version, enginesDsh, sha, artifactKey, fingerprint: fp.ok ? fp.fingerprint : null }
  }

  /**
   * Find the most recent runtime-verified plugin artifact eligible for rollback/recovery (R2-01, R2-04 & R3-06).
   * Strictly skips `failed`, `pending_verification`, and `legacy_unverified` (old `verifiedAt`-only) entries,
   * and verifies local paths still exist.
   */
  async getVerifiedPluginRecoveryPoint(instanceId, packageName, { excludeArtifactKeys = [] } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: false })
    const meta = target.profile?.managedPlugins?.[packageName] ?? null
    if (!meta) return null
    const excluded = new Set(excludeArtifactKeys.filter(Boolean))
    const history = Array.isArray(meta.history)
      ? meta.history.map(normalizePluginHistoryEntry).filter(Boolean)
      : []
    if (meta.spec && history.length === 0) {
      const norm = normalizePluginArtifactKey(meta.spec, meta.sha)
      history.push(normalizePluginHistoryEntry({
        spec: meta.spec,
        version: meta.version ?? null,
        sha: norm.sha,
        fingerprint: meta.fingerprint ?? null,
        artifactKey: meta.artifactKey ?? norm.artifactKey,
        status: meta.status,
        verifiedAt: meta.verifiedAt ?? null,
        installedAt: meta.installedAt ?? meta.updatedAt ?? null,
      }))
    }
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const entry = history[i]
      if (!entry?.spec || !isPluginEntryVerified(entry)) continue
      const norm = normalizePluginArtifactKey(entry.spec, entry.sha)
      const key = entry.artifactKey ?? norm.artifactKey
      if (excluded.has(key)) continue
      const isLocal = !/^(?:https?:|github:|git\+|@)/iu.test(entry.spec)
      if (isLocal && !existsSync(entry.spec)) continue
      return {
        spec: entry.spec,
        version: entry.version ?? null,
        sha: norm.sha,
        fingerprint: entry.fingerprint ?? null,
        artifactKey: key,
        verifiedAt: entry.verifiedAt ?? null,
      }
    }
    return null
  }

  /**
   * Persist explicit runtime verification state (`verified` | `failed` | `pending_verification`)
   * for a plugin artifact without swallowing registry write failures (R2-04 & R3-06).
   */
  async markPluginArtifactVerification(instanceId, packageName, { spec = null, sha = null, version = null, fingerprint = null, status, reason = null } = {}) {
    if (!isXiaoxingPackage(packageName)) {
      throw makeError('NON_XIAOXING_PLUGIN_FORBIDDEN', `Refusing to track non-Xiaoxing package "${packageName}".`)
    }
    if (!['verified', 'failed', 'pending_verification'].includes(status)) {
      throw makeError('INVALID_ARGUMENT', `Invalid plugin verification status "${String(status)}".`)
    }
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: false })
    const { profile } = target
    const nowIso = new Date().toISOString()
    let resolvedFp = typeof fingerprint === 'string' && fingerprint.trim() ? fingerprint.trim().toLowerCase() : null
    if (!resolvedFp && profile?.profileDir) {
      const fpInfo = await computePackageContentFingerprint(join(profile.profileDir, 'node_modules', ...packageName.split('/')))
      if (fpInfo.ok && fpInfo.fingerprint) resolvedFp = fpInfo.fingerprint
    }
    let updatedEntry = null
    await this.store.mutateRegistry(reg => {
      const prof = reg.profiles[profile.id]
      if (!prof) {
        throw makeError('PROFILE_NOT_FOUND', `Profile "${profile.id}" missing while updating plugin verification state.`)
      }
      if (!prof.managedPlugins || typeof prof.managedPlugins !== 'object') prof.managedPlugins = {}
      const cur = prof.managedPlugins[packageName] && typeof prof.managedPlugins[packageName] === 'object'
        ? prof.managedPlugins[packageName]
        : { history: [] }
      const history = Array.isArray(cur.history)
        ? cur.history.map(normalizePluginHistoryEntry).filter(Boolean)
        : []
      if (cur.spec && history.length === 0) {
        const legacyNorm = normalizePluginArtifactKey(cur.spec, cur.sha)
        history.push(normalizePluginHistoryEntry({
          spec: cur.spec,
          version: cur.version ?? null,
          sha: legacyNorm.sha,
          fingerprint: cur.fingerprint ?? null,
          artifactKey: cur.artifactKey ?? legacyNorm.artifactKey,
          status: cur.status,
          verifiedAt: cur.verifiedAt ?? null,
          installedAt: cur.installedAt ?? cur.updatedAt ?? null,
        }))
      }
      const targetSpec = spec ?? cur.spec ?? null
      const norm = normalizePluginArtifactKey(targetSpec, sha ?? cur.sha ?? null)
      const key = norm.artifactKey
      const idx = history.findIndex(h => {
        const hNorm = normalizePluginArtifactKey(h?.spec, h?.sha)
        return (h?.artifactKey ?? hNorm.artifactKey) === key
      })
      const existing = idx >= 0 ? { ...history[idx] } : {
        spec: targetSpec,
        version: version ?? cur.version ?? null,
        sha: norm.sha,
        fingerprint: resolvedFp ?? cur.fingerprint ?? null,
        artifactKey: key,
        installedAt: nowIso,
      }
      existing.spec = targetSpec ?? existing.spec
      existing.version = version ?? existing.version ?? null
      existing.sha = norm.sha ?? existing.sha ?? null
      if (resolvedFp) existing.fingerprint = resolvedFp
      existing.artifactKey = key
      existing.status = status
      if (status === 'verified') {
        existing.verifiedAt = nowIso
        existing.verificationSource = 'runtime'
        existing.failedAt = null
        existing.failureReason = null
      } else if (status === 'failed') {
        existing.verifiedAt = null
        existing.failedAt = nowIso
        existing.failureReason = reason ?? 'Runtime verification failed'
      } else {
        existing.verifiedAt = null
        existing.failedAt = null
        existing.failureReason = null
      }
      if (idx >= 0) history[idx] = existing
      else history.push(existing)
      if (history.length > 15) history.splice(0, history.length - 15)

      const curKey = cur.artifactKey ?? (cur.spec ? normalizePluginArtifactKey(cur.spec, cur.sha).artifactKey : null)
      const matchesCurrent = !curKey || curKey === key
      prof.managedPlugins[packageName] = {
        ...cur,
        ...(matchesCurrent ? {
          spec: existing.spec,
          version: existing.version,
          sha: existing.sha,
          fingerprint: existing.fingerprint ?? null,
          artifactKey: existing.artifactKey,
          status: existing.status,
          ...(existing.verificationSource ? { verificationSource: existing.verificationSource } : {}),
          verifiedAt: existing.verifiedAt,
          failedAt: existing.failedAt,
          failureReason: existing.failureReason,
        } : {}),
        updatedAt: nowIso,
        history,
      }
      updatedEntry = existing
      return reg
    })
    return { ok: true, entry: updatedEntry }
  }

  async manageXiaoxingPlugin({
    action,
    packageName,
    spec,
    version,
    instanceId,
    manifestPath,
    offlineDir,
    dryRun = false,
    allowRefreshPinned = false,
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
    const prevPluginMeta = profile?.managedPlugins?.[packageName] ?? null
    const prevHistory = Array.isArray(prevPluginMeta?.history)
      ? prevPluginMeta.history.map(normalizePluginHistoryEntry).filter(Boolean)
      : []
    if (prevPluginMeta?.spec && prevHistory.length === 0) {
      const legacyNorm = normalizePluginArtifactKey(prevPluginMeta.spec, prevPluginMeta.sha)
      prevHistory.push(normalizePluginHistoryEntry({
        spec: prevPluginMeta.spec,
        version: prevPluginMeta.version ?? null,
        sha: legacyNorm.sha,
        fingerprint: prevPluginMeta.fingerprint ?? null,
        artifactKey: prevPluginMeta.artifactKey ?? legacyNorm.artifactKey,
        status: prevPluginMeta.status,
        verifiedAt: prevPluginMeta.verifiedAt ?? null,
        installedAt: prevPluginMeta.updatedAt ?? null,
      }))
    }

    let resolvedSpec = spec ?? (version ? `${packageName}@${version}` : null)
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
    if (action === 'rollback' && !resolvedSpec) {
      const currentKey = prevPluginMeta?.artifactKey
        ?? (prevPluginMeta?.spec ? normalizePluginArtifactKey(prevPluginMeta.spec, prevPluginMeta.sha).artifactKey : null)
      const candidate = await this.getVerifiedPluginRecoveryPoint(instance.id, packageName, {
        excludeArtifactKeys: currentKey ? [currentKey] : [],
      })
      if (!candidate) {
        throw makeError(
          'NO_ROLLBACK_ARTIFACT',
          `No previous distinct verified artifact is recorded for "${packageName}" in profile "${profile.name}". Supply --spec <immutable-url-or-tgz> explicitly.`,
        )
      }
      resolvedSpec = candidate.spec
    }
    if (!resolvedSpec) {
      resolvedSpec = packageName
    }

    let appliedPluginCli = false

    return runTransaction(this.store, {
      kind: `plugin_${action}`,
      instanceId: instance.id,
      installationId: installation.id,
      lockKey: `profile-${profile.id}`,
      dryRun,
      snapshotSpec: {
        scope: 'profile-plugin-manifest',
        targetRoot: profile.profileDir,
        relativePaths: [...PROFILE_CONFIG_SNAPSHOT_PATHS],
        reason: `Pre-${action} snapshot for ${packageName}`,
      },
      skipEmptySnapshot: action === 'install',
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
          let installSpec = resolvedSpec
          if (!dryRun) {
            if (instance.mode === 'web' && (action === 'install' || action === 'update')) {
              const initProfRes = await this._ensureWebProfileTemplate(instance, installation, profile, { dryRun: false })
              if (!initProfRes.ok) {
                throw makeError(
                  initProfRes.code || 'PROFILE_INIT_FAILED',
                  initProfRes.message || `Failed to initialize custom web profile "${profile.name}" from official web template.`,
                )
              }
            }
            // Rollback NEVER refreshes a pinned SHA or falls back to a mutable branch!
            // Update only refreshes mutable branch specs (or when caller explicitly sets allowRefreshPinned).
            const isRollback = action === 'rollback'
            const resolvedGh = await resolveGitHubTarballSpec(resolvedSpec, {
              fetchImpl: this.fetchImpl,
              resolveLatestSha: !isRollback,
              refreshPinned: !isRollback && Boolean(allowRefreshPinned),
              strictRefresh: !isRollback && Boolean(allowRefreshPinned),
            })
            installSpec = resolvedGh.spec
          }
          const cliRes = await this.platform.runDshPluginCli(installation, profile, ['add', installSpec], { dryRun })
          if (!cliRes.ok) throw makeError('PLUGIN_CLI_FAILED', cliRes.message ?? `dsh plugin add failed (exit ${cliRes.exitCode})`)
          appliedPluginCli = true
          return { action, packageName, spec: installSpec, cliResult: cliRes }
        }
        if (action === 'uninstall') {
          const cliRes = await this.platform.runDshPluginCli(installation, profile, ['remove', packageName], { dryRun })
          if (!cliRes.ok) throw makeError('PLUGIN_CLI_FAILED', cliRes.message ?? `dsh plugin remove failed (exit ${cliRes.exitCode})`)
          appliedPluginCli = true
          if (!dryRun) {
            await this.store.mutateRegistry(reg => {
              const prof = reg.profiles[profile.id]
              if (prof?.managedPlugins && typeof prof.managedPlugins === 'object') {
                delete prof.managedPlugins[packageName]
              }
              return reg
            })
          }
          return { action, packageName, cliResult: cliRes }
        }
        throw makeError('INVALID_ARGUMENT', `Unsupported offline plugin action "${action}". Enable/disable uses live DSH Plugin Manager or profile selection.`)
      },
      verify: async (applyResult, tx) => {
        if (typeof verifyHook === 'function') {
          const custom = await verifyHook(applyResult, tx)
          if (!custom?.ok) return custom
        } else if (!applyHook && action !== 'uninstall') {
          const pkgRead = await readJsonSafe(join(profile.profileDir, 'package.json'))
          if (pkgRead.exists && !pkgRead.error && pkgRead.value && typeof pkgRead.value === 'object') {
            const deps = { ...(pkgRead.value.optionalDependencies ?? {}), ...(pkgRead.value.dependencies ?? {}) }
            if (!(packageName in deps)) {
              return {
                ok: false,
                message: `Profile package.json does not record "${packageName}" after ${action}.`,
              }
            }
          }
        }
        // R2-04: Record installed artifact as `pending_verification` (NOT verified!) until runtime verification confirms it.
        // Never swallow registry write errors — persistence failure must fail and roll back the transaction.
        if (!dryRun && action !== 'uninstall' && applyResult?.spec) {
          const meta = await this._readInstalledPluginArtifact(profile.profileDir, packageName, applyResult.spec)
          const nowIso = new Date().toISOString()
          const nextEntry = {
            spec: meta.spec,
            version: meta.version,
            sha: meta.sha,
            fingerprint: meta.fingerprint ?? null,
            artifactKey: meta.artifactKey,
            action,
            status: 'pending_verification',
            verifiedAt: null,
            failedAt: null,
            failureReason: null,
            installedAt: nowIso,
          }
          const nextHistory = prevHistory.filter(h => {
            const hNorm = normalizePluginArtifactKey(h?.spec, h?.sha)
            return (h?.artifactKey ?? hNorm.artifactKey) !== meta.artifactKey
          })
          nextHistory.push(nextEntry)
          if (nextHistory.length > 15) nextHistory.splice(0, nextHistory.length - 15)
          await this.store.mutateRegistry(reg => {
            const prof = reg.profiles[profile.id]
            if (!prof) {
              throw makeError('PROFILE_NOT_FOUND', `Profile "${profile.id}" missing while persisting plugin history.`)
            }
            if (!prof.managedPlugins || typeof prof.managedPlugins !== 'object') prof.managedPlugins = {}
            prof.managedPlugins[packageName] = {
              spec: meta.spec,
              version: meta.version,
              sha: meta.sha,
              fingerprint: meta.fingerprint ?? null,
              artifactKey: meta.artifactKey,
              status: 'pending_verification',
              verifiedAt: null,
              failedAt: null,
              failureReason: null,
              installedAt: nowIso,
              updatedAt: nowIso,
              history: nextHistory,
            }
            return reg
          })
          applyResult.artifact = nextEntry
        }
        return { ok: true, message: `Verified plugin ${action} for ${packageName}` }
      },
      onRollback: async () => {
        if (!applyHook && appliedPluginCli && action !== 'uninstall' && prevPluginMeta?.spec) {
          const rbRes = await this.platform.runDshPluginCli(installation, profile, ['add', prevPluginMeta.spec], { dryRun: false })
          if (!rbRes?.ok) {
            throw makeError(
              'ROLLBACK_PLUGIN_FAILED',
              `Failed to restore previous artifact for ${packageName} (${prevPluginMeta.spec}): ${rbRes?.message ?? `exit ${rbRes?.exitCode}`}`,
            )
          }
        }
      },
    })
  }

  /**
   * Discover and update all installed `@xiaoxing/*` suite plugins for an instance.
   * Strictly ignores non-`@xiaoxing/*` packages. Used both by `xiaoxing plugin update-all`
   * and by the optional pre-start auto-update hook when `settings.autoUpgradePlugins === true`.
   */
  async updateInstalledXiaoxingPlugins(instanceId, {
    ifEnabledOnly = false,
    dryRun = false,
    continueOnError = true,
    manifestPath,
    offlineDir,
    pluginSpecs = {},
    reason = 'manual update-all',
  } = {}) {
    if (ifEnabledOnly) {
      const settings = await this.store.readSettings()
      if (settings.autoUpgradePlugins !== true) {
        return {
          ok: true,
          skipped: true,
          reason: 'autoUpgradePlugins is disabled',
          updated: [],
          failed: [],
        }
      }
    }

    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    const { instance, profile } = target

    const discovered = new Map()
    const pkgJson = await readJsonSafe(join(profile.profileDir, 'package.json'))
    if (pkgJson.exists && !pkgJson.error && pkgJson.value && typeof pkgJson.value === 'object') {
      for (const field of ['dependencies', 'optionalDependencies']) {
        const deps = pkgJson.value[field]
        if (!deps || typeof deps !== 'object') continue
        for (const [name, depVal] of Object.entries(deps)) {
          if (!isXiaoxingPackage(name)) continue
          discovered.set(name, typeof depVal === 'string' ? depVal : null)
        }
      }
    }
    if (profile.managedPlugins && typeof profile.managedPlugins === 'object') {
      for (const [name, meta] of Object.entries(profile.managedPlugins)) {
        if (!isXiaoxingPackage(name)) continue
        if (!discovered.has(name)) {
          discovered.set(name, typeof meta?.spec === 'string' ? meta.spec : null)
        }
      }
    }

    if (discovered.size === 0) {
      return {
        ok: true,
        skipped: true,
        instanceId: instance.id,
        reason: 'No installed @xiaoxing/* plugins found in profile',
        updated: [],
        failed: [],
      }
    }

    const updated = []
    const upToDate = []
    const failed = []
    for (const [pkgName, depSpec] of discovered.entries()) {
      let spec = pluginSpecs?.[pkgName]
      if (!spec) {
        const recorded = profile.managedPlugins?.[pkgName]?.spec
        if (typeof recorded === 'string' && recorded.trim()) {
          const isLocalDir = !/^(?:github:|https?:|git\+|@)/iu.test(recorded.trim())
          if (!isLocalDir || existsSync(recorded.trim())) {
            spec = recorded.trim()
          }
        }
      }
      if (!spec && typeof depSpec === 'string' && /^(?:github:|https?:|git\+)/iu.test(depSpec.trim())) {
        spec = depSpec.trim()
      }
      if (!spec) {
        spec = await this.resolveSuitePluginSpec(pkgName)
      }

      // Resolve GitHub specs to immutable HTTPS commit tarballs over pure HTTPS (no git binary).
      // If the exact immutable commit tarball is already installed in package.json, skip reinstall instantly!
      if (!manifestPath) {
        const ghResolved = await resolveGitHubTarballSpec(spec, {
          fetchImpl: this.fetchImpl,
          refreshPinned: true,
        })
        spec = ghResolved.spec
        if (ghResolved.immutable && typeof depSpec === 'string' && depSpec.trim() === ghResolved.spec) {
          upToDate.push({ packageName: pkgName, spec: ghResolved.spec, sha: ghResolved.sha })
          continue
        }
      }

      try {
        const txRes = await this.manageXiaoxingPlugin({
          action: 'update',
          packageName: pkgName,
          spec,
          instanceId: instance.id,
          manifestPath,
          offlineDir,
          dryRun,
        })
        if (txRes.ok) {
          updated.push({ packageName: pkgName, spec: txRes.result?.spec ?? spec, dryRun, txId: txRes.txId ?? null })
        } else {
          const failItem = { packageName: pkgName, spec, code: txRes.code ?? 'PLUGIN_UPDATE_FAILED', message: txRes.message ?? 'Update failed' }
          failed.push(failItem)
          if (!continueOnError) break
        }
      } catch (error) {
        const failItem = {
          packageName: pkgName,
          spec,
          code: typeof error?.code === 'string' ? error.code : 'PLUGIN_UPDATE_FAILED',
          message: safeErrorMessage(error),
        }
        failed.push(failItem)
        if (!continueOnError) break
      }
    }

    if (!dryRun) {
      await this.store.appendEvent({
        level: failed.length > 0 ? 'warn' : 'info',
        category: 'plugin',
        instanceId: instance.id,
        action: 'update_all_plugins',
        message: `Xiaoxing plugin update (${reason}): ${updated.length} updated, ${upToDate.length} up-to-date, ${failed.length} failed.`,
      }).catch(() => {})
    }

    return {
      ok: failed.length === 0,
      skipped: false,
      dryRun,
      instanceId: instance.id,
      reason,
      updated,
      upToDate,
      failed,
    }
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

  /**
   * Edit persisted profile command overrides offline (enable, disable, rename, aliases, reset, prune).
   * Always marks `offline: true`, `liveRegistrationStatus: 'unknown'`, and takes effect on next Host start/reload.
   */
  async editOfflineCommand(instanceId, { action, commandKey, name, aliases, dryRun = false }) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    const key = validateOfflineCommandKey(commandKey)
    const filePath = this.resolveProfileCommandConfigPath(target.profile)

    if (!['enable', 'disable', 'rename', 'aliases', 'reset', 'prune'].includes(action)) {
      throw makeError('INVALID_ARGUMENT', `Unsupported offline command action "${action}". Allowed: enable, disable, rename, aliases, reset, prune.`)
    }

    const read = await readJsonSafe(filePath)
    if (read.exists && read.error) {
      throw makeError('INVALID_CONFIG', `Command configuration is corrupted at ${filePath}: ${read.error.message}`)
    }
    const doc = (read.exists && read.value && typeof read.value === 'object')
      ? structuredClone(read.value)
      : {
        schemaVersion: 1,
        protocolVersion: 1,
        profile: String(target.profile?.name || 'default').replace(/[^A-Za-z0-9._-]/gu, '_'),
        updatedAt: new Date().toISOString(),
        preferences: { allowPartialAliases: true, showImChannelDisclaimer: true },
        overrides: {},
      }
    if (!doc.overrides || typeof doc.overrides !== 'object') doc.overrides = {}
    const cur = doc.overrides[key] && typeof doc.overrides[key] === 'object' ? { ...doc.overrides[key] } : {}
    const now = new Date().toISOString()

    if (action === 'enable') {
      cur.enabled = true
      cur.updatedAt = now
      doc.overrides[key] = cur
    } else if (action === 'disable') {
      cur.enabled = false
      cur.updatedAt = now
      doc.overrides[key] = cur
    } else if (action === 'rename') {
      const cleanName = validateOfflineCommandName(name, `primary name for "${key}"`)
      cur.name = cleanName
      if (Array.isArray(cur.aliases)) {
        cur.aliases = cur.aliases.filter(a => a !== cleanName)
      }
      cur.updatedAt = now
      doc.overrides[key] = cur
    } else if (action === 'aliases') {
      const rawList = Array.isArray(aliases)
        ? aliases
        : (typeof aliases === 'string' && aliases.trim().toLowerCase() === 'clear'
          ? []
          : String(aliases ?? '').split(',').map(s => s.trim()).filter(Boolean))
      if (rawList.length > 8) {
        throw makeError('INVALID_ARGUMENT', `At most 8 aliases are allowed per command (got ${rawList.length}).`)
      }
      const seen = new Set()
      const cleanAliases = []
      for (const item of rawList) {
        const valid = validateOfflineCommandName(item, `alias for "${key}"`)
        if (cur.name && valid === cur.name) {
          throw makeError('INVALID_ARGUMENT', `Alias "${valid}" duplicates primary name "${cur.name}".`)
        }
        if (seen.has(valid)) continue
        seen.add(valid)
        cleanAliases.push(valid)
      }
      cur.aliases = cleanAliases
      cur.updatedAt = now
      doc.overrides[key] = cur
    } else if (action === 'reset' || action === 'prune') {
      delete doc.overrides[key]
    }

    doc.updatedAt = now
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        offline: true,
        liveRegistrationStatus: 'unknown',
        takesEffectOn: 'next_restart_or_reload',
        action,
        commandKey: key,
        filePath,
        plannedOverride: doc.overrides[key] ?? null,
      }
    }

    await mkdir(dirname(filePath), { recursive: true })
    await withFileLock(filePath, async () => {
      await writeJsonAtomic(filePath, doc)
    }, { ownerTag: `offline-cmd:${key}` })

    await this.store.appendEvent({
      level: 'info',
      category: 'commands',
      instanceId: target.instance.id,
      action: `offline_${action}`,
      message: `Updated offline command config for "${key}" (${action}); takes effect on next Host start/reload.`,
    }).catch(() => {})

    return {
      ok: true,
      offline: true,
      liveRegistrationStatus: 'unknown',
      takesEffectOn: 'next_restart_or_reload',
      action,
      commandKey: key,
      filePath,
      override: doc.overrides[key] ?? null,
      note: 'Persisted offline to profile commands.json. Live native registration status remains unknown until DSH starts or reloads.',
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
    if (repairActionId.startsWith('recover_task:')) {
      const taskId = repairActionId.slice('recover_task:'.length)
      return this.resumeStalledTask(taskId, {
        dryRun: false,
        executeInline: caller === 'cli',
      })
    }
    if (repairActionId === 'repair_web_profile_template') {
      const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: false })
      const res = await this.platform.runDshPluginCli(target.installation, target.profile, ['add', '@deepseek-ai/dsh-web-app'], { dryRun: false })
      return { ok: Boolean(res?.ok), repairActionId, result: res, ...(res?.ok ? {} : { message: res?.message ?? 'Failed to install @deepseek-ai/dsh-web-app' }) }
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
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: false }).catch(() => null)
    const diag = await this.runDiagnosticsForInstance(instanceId, { mode: 'full', caller: extra.caller ?? 'cli', liveContext: extra.liveContext ?? {} })
    const transactions = await this.store.listTransactions(15)
    const tasks = await this.store.listTasks(15)
    const events = await this.store.readEvents({ limit: 50, instanceId: diag.instanceId })
    const settings = await this.store.readSettings()
    const shouldRedactPaths = typeof extra.redactPaths === 'boolean'
      ? extra.redactPaths
      : Boolean(settings.redactPathsInReports)
    const redactPathCandidates = shouldRedactPaths
      ? [
        this.store.stateDir,
        target?.profile?.profileDir,
        target?.profile?.dshHome,
        target?.installation?.installDir,
        target?.installation?.executablePath,
        target?.installation?.cliPath,
        homedir(),
        tmpdir(),
        process.env.USERPROFILE,
        process.env.HOME,
        process.env.LOCALAPPDATA,
        process.env.APPDATA,
      ].filter(p => typeof p === 'string' && p.trim().length > 0)
      : []
    return buildRedactedDiagnosticReport({
      diagnostics: diag,
      recentTransactions: transactions,
      recentTasks: tasks,
      recentEvents: events,
    }, {
      redactPaths: redactPathCandidates,
      redactUserPaths: shouldRedactPaths,
    })
  }

  // --- Backups ---

  async createBackup(instanceId, { reason = 'manual backup', dryRun = false } = {}) {
    const target = await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: true })
    if (dryRun) {
      const wouldCopy = []
      for (const rel of PROFILE_CONFIG_SNAPSHOT_PATHS) {
        if (await pathExists(join(target.profile.profileDir, rel))) {
          wouldCopy.push(rel)
        }
      }
      return {
        ok: true,
        dryRun: true,
        instanceId: target.instance.id,
        targetRoot: target.profile.profileDir,
        reason,
        wouldCopy,
        protectedExcluded: ['sessions/', 'workspaces/', 'personas/', 'memory/', '.credentials.yaml'],
      }
    }
    const snap = await createScopedSnapshot(this.store, {
      scope: 'instance-config',
      targetRoot: target.profile.profileDir,
      relativePaths: [...PROFILE_CONFIG_SNAPSHOT_PATHS],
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

  async listBackups({ instanceId = null } = {}) {
    const snapshots = await this.store.listSnapshots(50)
    if (instanceId) {
      const reg = await this.store.readRegistry()
      if (Object.keys(reg.instances).length > 0 && !reg.instances[instanceId]) {
        throw makeError('INSTANCE_NOT_FOUND', `Unknown instance "${instanceId}". Available: ${Object.keys(reg.instances).join(', ')}`)
      }
      return { ok: true, instanceId, snapshots: snapshots.filter(s => s.instanceId === instanceId) }
    }
    return { ok: true, snapshots }
  }

  async restoreBackup(snapshotId, { dryRun = false, instanceId = null, confirmed = false, requireConfirmation = false } = {}) {
    const meta = await this.store.readSnapshotMetadata(snapshotId)
    if (!meta) {
      throw makeError('SNAPSHOT_NOT_FOUND', `Snapshot "${snapshotId}" not found`)
    }
    // S02: Strictly verify target instance matches snapshot ownership in BOTH preview and execution!
    if (instanceId) {
      await this.resolveTargetInstance(instanceId, { requireExplicitWhenMultiple: false })
      if (meta.instanceId && meta.instanceId !== instanceId) {
        throw makeError(
          'SNAPSHOT_INSTANCE_MISMATCH',
          `Snapshot "${snapshotId}" belongs to instance "${meta.instanceId}", not "${instanceId}". Refusing to restore across instances.`,
          { snapshotId, snapshotInstanceId: meta.instanceId, requestedInstanceId: instanceId },
        )
      }
    } else {
      const reg = await this.store.readRegistry()
      const allIds = Object.keys(reg.instances)
      if (allIds.length > 1 && !meta.instanceId) {
        throw makeError(
          'INSTANCE_REQUIRED',
          `Snapshot "${snapshotId}" has no recorded instance owner and multiple instances exist (${allIds.join(', ')}). Pass --instance <id> explicitly.`,
          { availableInstances: allIds },
        )
      }
    }
    if (!dryRun && requireConfirmation && !confirmed) {
      const preview = await restoreScopedSnapshot(this.store, snapshotId, { dryRun: true })
      throw makeError(
        'CONFIRMATION_REQUIRED',
        `Restoring snapshot "${snapshotId}" will overwrite scoped config files for instance "${meta.instanceId ?? instanceId ?? 'unknown'}" (${(preview.wouldRestore ?? []).join(', ') || 'none'}) while preserving user data. Re-run with --yes to confirm.`,
        {
          snapshotId,
          instanceId: meta.instanceId ?? instanceId ?? null,
          wouldRestore: preview.wouldRestore ?? [],
          requiresRestart: true,
        },
      )
    }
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

  /**
   * Dispatch an already-queued task ID via the one-shot detached runner (used after `waitForIdle` settles).
   */
  dispatchQueuedTask(taskId, { delayMs = 300 } = {}) {
    if (!existsSync(RUNNER_SCRIPT)) {
      return { dispatched: false, runnerPid: null }
    }
    const spawned = this.spawnRunner(
      RUNNER_SCRIPT,
      ['--task', taskId, '--state-dir', this.store.stateDir, '--delay-ms', String(delayMs)],
      { cwd: this.store.stateDir },
    )
    return { dispatched: true, runnerPid: spawned?.pid ?? null }
  }

  async getTask(taskId) {
    const task = await this.store.getTask(taskId)
    if (!task) throw makeError('TASK_NOT_FOUND', `Task "${taskId}" not found`)
    const annotated = task.status === 'running' && Number.isInteger(task.holderPid) && task.holderPid > 0
      ? { ...task, holderAlive: checkPidAlive(task.holderPid) }
      : task
    return { ok: true, task: annotated }
  }

  async listTasks(limit = 20) {
    const rows = await this.store.listTasks(limit)
    const tasks = rows.map(t => (
      t.status === 'running' && Number.isInteger(t.holderPid) && t.holderPid > 0
        ? { ...t, holderAlive: checkPidAlive(t.holderPid) }
        : t
    ))
    return { ok: true, tasks }
  }

  /**
   * Resume a queued or dead-holder running external task safely via one-shot runner reentry.
   */
  async resumeStalledTask(taskId, { instanceId = null, dryRun = false, executeInline = false } = {}) {
    const task = await this.store.getTask(taskId)
    if (!task) throw makeError('TASK_NOT_FOUND', `Task "${taskId}" not found`)
    if (instanceId && task.instanceId && task.instanceId !== instanceId) {
      throw makeError(
        'TASK_INSTANCE_MISMATCH',
        `Task "${taskId}" belongs to instance "${task.instanceId}", not "${instanceId}". Refusing to resume across instances.`,
        { taskId, taskInstanceId: task.instanceId, requestedInstanceId: instanceId },
      )
    }
    if (task.status === 'succeeded' || task.status === 'failed') {
      return { ok: task.status === 'succeeded', alreadyFinished: true, taskId, task }
    }
    if (task.status === 'running' && Number.isInteger(task.holderPid) && task.holderPid > 0 && checkPidAlive(task.holderPid)) {
      throw makeError('TASK_ALREADY_RUNNING', `Task "${taskId}" is still actively running under PID ${task.holderPid}.`)
    }
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        taskId,
        kind: task.kind,
        instanceId: task.instanceId ?? null,
        previousHolderPid: task.holderPid ?? null,
        message: `[dry-run] Would resume task ${taskId} (${task.kind}) via one-shot runner reentry.`,
      }
    }
    if (executeInline) {
      const { executeOneShotTask } = await import('./runner.mjs')
      return executeOneShotTask({ taskId, manager: this, delayMs: 0, dryRun: false })
    }
    const dispatched = this.dispatchQueuedTask(taskId, { delayMs: 250 })
    return {
      ok: dispatched.dispatched,
      taskId,
      kind: task.kind,
      instanceId: task.instanceId ?? null,
      dispatched: dispatched.dispatched,
      runnerPid: dispatched.runnerPid,
    }
  }

  async readLogs({ limit = 100, instanceId = null, category = null } = {}) {
    return { ok: true, events: await this.store.readEvents({ limit, instanceId, category }) }
  }
}

function defaultSpawnDetachedRunner(runnerPath, args, opts = {}) {
  // F1: On Windows, double-fork via `--reparent` so the intermediate process exits immediately
  // and the real detached `runner.mjs` grandchild has a dead ParentProcessId, completely severing
  // it from the DSH host's process tree before any stop/restart runs.
  if (process.platform === 'win32') {
    try {
      const res = spawnSync(process.execPath, [runnerPath, '--reparent', ...args], {
        cwd: opts.cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        timeout: 5000,
      })
      if (!res.error && res.status === 0) {
        const parsedPid = Number(String(res.stdout ?? '').trim())
        return { pid: Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : null }
      }
    } catch {}
    const fallback = spawn(process.execPath, [runnerPath, '--reparent', ...args], {
      cwd: opts.cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    fallback.unref()
    return { pid: fallback.pid ?? null }
  }
  const child = spawn(process.execPath, [runnerPath, ...args], {
    cwd: opts.cwd,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.unref()
  return { pid: child.pid ?? null }
}
