#!/usr/bin/env node
/**
 * One-shot detached external task executor for host-disrupting operations
 * (restart current host, stop current host, gateway self-update, safe repair).
 *
 * Lifecycle strictly follows handoff §1 & §4:
 * - Launched on-demand for ONE persisted task ID.
 * - Acquires task state, executes the single operation, verifies outcome,
 *   persists the redacted result, and EXITS IMMEDIATELY.
 * - Never stays resident, never runs a polling loop, never opens an IPC server.
 *
 * Usage:
 *   node deploy/core/runner.mjs --task <taskId> --state-dir <dir> [--delay-ms <ms>] [--dry-run]
 *
 * @module deploy/core/runner
 */

import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isPidAlive } from './fs-atomic.mjs'
import { GatewayManager, verifyGatewayEvidence } from './manager.mjs'
import { safeErrorMessage } from './redact.mjs'
import { parseGitHubSpec, resolveGitHubTarballSpec } from './release.mjs'

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Execute one persisted task ID and settle its final status on disk.
 * Exported so tests can invoke it directly with fake platform adapters.
 *
 * @param {{ taskId: string, stateDir?: string, delayMs?: number, dryRun?: boolean, manager?: GatewayManager }} options
 */
function stageResult(status, detail = '', extra = {}) {
  return { status, detail, at: new Date().toISOString(), ...extra }
}

function buildUnifiedResult({ ok, outcome, verificationState, stages, error = null, extra = {} }) {
  const finalOk = Boolean(ok)
  return {
    ...extra,
    ok: finalOk,
    outcome,
    verificationState,
    stages,
    ...(finalOk ? {} : { error: error ?? 'Task execution failed.' }),
  }
}

export async function executeOneShotTask(options) {
  const { taskId, stateDir, delayMs = 0, dryRun = false, verifyTimeoutMs = 0 } = options
  const manager = options.manager ?? new GatewayManager({ stateDir })
  const { store } = manager

  const existing = await store.getTask(taskId)
  if (!existing) {
    return { ok: false, code: 'TASK_NOT_FOUND', message: `Task "${taskId}" not found` }
  }
  if (existing.status === 'succeeded' || existing.status === 'failed') {
    return { ok: existing.status === 'succeeded', alreadyFinished: true, task: existing }
  }
  if (
    existing.status === 'running'
    && Number.isInteger(existing.holderPid)
    && existing.holderPid !== process.pid
    && isPidAlive(existing.holderPid)
  ) {
    return {
      ok: false,
      code: 'TASK_ALREADY_RUNNING',
      message: `Task "${taskId}" is already running under PID ${existing.holderPid}.`,
      task: existing,
    }
  }

  if (delayMs > 0) {
    await delay(delayMs)
  }

  const isReentryAfterInterrupt = existing.status === 'running'
  await store.updateTask(taskId, task => {
    task.status = 'running'
    task.startedAt = task.startedAt ?? new Date().toISOString()
    task.holderPid = process.pid
    task.logs.push(`[${new Date().toISOString()}] One-shot runner ${isReentryAfterInterrupt ? 'resumed after interruption' : 'started'} (pid=${process.pid}) for ${task.kind}.`)
    return task
  })

  const stages = existing.stages && typeof existing.stages === 'object' ? { ...existing.stages } : {}

  try {
    let overallOk = false
    let verificationState = 'verified'
    let outcome = 'failed'
    let errorMessage = null
    let resultExtra = {}

    if (existing.kind === 'restart_instance') {
      const restartRes = await manager.restartInstance(existing.instanceId, {
        dryRun,
        waitForHealthy: true,
        ignoreTaskId: taskId,
      })
      overallOk = Boolean(restartRes?.ok)
      stages.restart = stageResult(overallOk ? 'ok' : 'failed', restartRes?.message ?? (overallOk ? 'Restarted and healthy' : 'Restart failed'))
      if (!overallOk) {
        verificationState = 'failed'
        outcome = 'failed'
        errorMessage = restartRes?.message ?? 'Instance restart failed.'
      } else {
        verificationState = dryRun ? 'preview' : 'verified_running'
        outcome = dryRun ? 'preview' : 'succeeded'
      }
      resultExtra = { restartResult: restartRes }
    } else if (existing.kind === 'stop_instance') {
      const stopRes = await manager.stopInstance(existing.instanceId, { dryRun })
      overallOk = Boolean(stopRes?.ok)
      stages.stop = stageResult(overallOk ? 'ok' : 'failed', stopRes?.message ?? (overallOk ? 'Stopped cleanly' : 'Stop failed'))
      verificationState = overallOk ? 'stopped' : 'failed'
      outcome = overallOk ? (dryRun ? 'preview' : 'stopped') : 'failed'
      if (!overallOk) errorMessage = stopRes?.message ?? 'Instance stop failed.'
      resultExtra = { stopResult: stopRes }
    } else if (existing.kind === 'gateway_self_update') {
      const pluginAction = existing.payload?.action === 'rollback' ? 'rollback' : 'update'
      const effectiveVerifyTimeoutMs = Number.isInteger(existing.payload?.verifyTimeoutMs)
        ? existing.payload.verifyTimeoutMs
        : verifyTimeoutMs

      const checkpoint = existing.checkpoint && typeof existing.checkpoint === 'object'
        ? {
          phase: existing.checkpoint.phase ?? 'pending',
          recoveryPoint: existing.checkpoint.recoveryPoint ?? null,
          previousRunningState: existing.checkpoint.previousRunningState ?? null,
          targetSpec: existing.checkpoint.targetSpec ?? null,
          targetVersion: existing.checkpoint.targetVersion ?? null,
          targetSha: existing.checkpoint.targetSha ?? null,
          installApplied: Boolean(existing.checkpoint.installApplied),
          installedSpec: existing.checkpoint.installedSpec ?? null,
          installedVersion: existing.checkpoint.installedVersion ?? null,
          installedSha: existing.checkpoint.installedSha ?? null,
          installedFingerprint: existing.checkpoint.installedFingerprint ?? null,
          recoveryAttempts: Number.isInteger(existing.checkpoint.recoveryAttempts) ? existing.checkpoint.recoveryAttempts : 0,
          maxRecoveryAttempts: Number.isInteger(existing.checkpoint.maxRecoveryAttempts) && existing.checkpoint.maxRecoveryAttempts > 0
            ? existing.checkpoint.maxRecoveryAttempts
            : 1,
          reentryCount: Number.isInteger(existing.checkpoint.reentryCount) ? existing.checkpoint.reentryCount : 0,
          maxReentries: Number.isInteger(existing.checkpoint.maxReentries) && existing.checkpoint.maxReentries > 0
            ? existing.checkpoint.maxReentries
            : 2,
        }
        : {
          phase: 'pending',
          recoveryPoint: null,
          previousRunningState: null,
          targetSpec: null,
          targetVersion: null,
          targetSha: null,
          installApplied: false,
          installedSpec: null,
          installedVersion: null,
          installedSha: null,
          installedFingerprint: null,
          recoveryAttempts: 0,
          maxRecoveryAttempts: 1,
          reentryCount: 0,
          maxReentries: 2,
        }

      const persistCheckpoint = async () => {
        await store.updateTask(taskId, task => {
          task.checkpoint = { ...checkpoint }
          task.stages = { ...stages }
          return task
        })
      }

      const runVerify = async ({ expectedSpec, expectedVersion, expectedSha, expectedFingerprint = null, forbiddenFingerprint = null, expectedBootNonce, launchStartedAt, postStatus }) => {
        if (typeof manager.verifyGatewayRuntimeEvidence === 'function') {
          return manager.verifyGatewayRuntimeEvidence(existing.instanceId, {
            postStatus,
            expectedSpec,
            expectedVersion,
            expectedSha,
            expectedFingerprint,
            forbiddenFingerprint,
            expectedBootNonce,
            launchStartedAt,
            ignoreTaskId: taskId,
            waitTimeoutMs: effectiveVerifyTimeoutMs,
          })
        }
        const st = postStatus ?? await manager.getStatus(existing.instanceId, { ignoreTaskId: taskId })
        return verifyGatewayEvidence({
          stateDir: manager.store?.stateDir ?? stateDir ?? null,
          instanceId: existing.instanceId,
          profile: st?.profile ?? null,
          postStatus: st,
          expectedSpec,
          expectedVersion,
          expectedSha,
          expectedFingerprint,
          forbiddenFingerprint,
          expectedBootNonce,
          launchStartedAt,
          waitTimeoutMs: effectiveVerifyTimeoutMs,
        })
      }

      const runRestartAndVerify = async ({ expectedSpec, expectedVersion, expectedSha, expectedFingerprint = null, forbiddenFingerprint = null }) => {
        const launchStartedAt = new Date().toISOString()
        let restartRes
        try {
          restartRes = await manager.restartInstance(existing.instanceId, {
            dryRun: false,
            waitForHealthy: true,
            ignoreTaskId: taskId,
            skipPluginAutoUpdate: true,
          })
        } catch (restartErr) {
          restartRes = { ok: false, code: restartErr?.code ?? 'RESTART_THREW', message: safeErrorMessage(restartErr) }
        }
        if (!restartRes?.ok) {
          return {
            restartOk: false,
            verifyOk: false,
            restartRes,
            postStatus: null,
            verifyRes: null,
            reason: restartRes?.message ?? 'Instance restart returned failure.',
          }
        }
        let postStatus = null
        try {
          postStatus = await manager.getStatus(existing.instanceId, { ignoreTaskId: taskId })
        } catch (statusErr) {
          return {
            restartOk: true,
            verifyOk: false,
            restartRes,
            postStatus: null,
            verifyRes: null,
            reason: `Post-restart status inspection failed: ${safeErrorMessage(statusErr)}`,
          }
        }
        let verifyRes = null
        try {
          verifyRes = await runVerify({
            expectedSpec,
            expectedVersion,
            expectedSha,
            expectedFingerprint,
            forbiddenFingerprint,
            expectedBootNonce: restartRes?.bootNonce ?? null,
            launchStartedAt,
            postStatus,
          })
        } catch (verifyErr) {
          const errText = safeErrorMessage(verifyErr)
          return {
            restartOk: true,
            verifyOk: false,
            restartRes,
            postStatus,
            verifyRes: {
              ok: false,
              threw: true,
              code: verifyErr?.code ?? 'VERIFY_THREW',
              message: errText,
            },
            reason: `Post-restart gateway runtime verification threw: ${errText}`,
          }
        }
        return {
          restartOk: true,
          verifyOk: Boolean(verifyRes?.ok),
          restartRes,
          postStatus,
          verifyRes,
          reason: verifyRes?.ok ? null : (verifyRes?.message ?? 'Post-restart gateway runtime verification failed.'),
        }
      }

      // Unified single-attempt recovery to verified artifact A (shared by R2-01, R3-03 & R3-05!)
      const executeSingleAttemptRecovery = async ({ failureReason, failedSpec, failedSha, failedVersion, attempt = null, extra = {} }) => {
        if (typeof manager.markPluginArtifactVerification === 'function' && (failedSpec || failedSha)) {
          await manager.markPluginArtifactVerification(existing.instanceId, '@xiaoxing/gateway', {
            spec: failedSpec,
            sha: failedSha,
            version: failedVersion,
            status: 'failed',
            reason: failureReason,
          }).catch(() => {})
        }

        const rp = checkpoint.recoveryPoint
        const failedKey = failedSha ? `sha:${String(failedSha).toLowerCase()}` : (failedSpec ? `spec:${failedSpec}` : null)
        const rpKey = rp?.artifactKey ?? (rp?.sha ? `sha:${String(rp.sha).toLowerCase()}` : (rp?.spec ? `spec:${rp.spec}` : null))
        const hasDistinctRecoveryPoint = Boolean(rp?.spec && (!failedKey || rpKey !== failedKey))

        if (!hasDistinctRecoveryPoint) {
          stages.recovery = stageResult('skipped', 'No verified prior gateway artifact recorded; manual intervention required.')
          overallOk = false
          verificationState = 'no_recovery_point'
          outcome = 'no_recovery_point'
          errorMessage = `Gateway ${pluginAction} failed (${failureReason}) and no verified recovery artifact exists; manual intervention required.`
          resultExtra = {
            action: pluginAction,
            ...(attempt ? { restartResult: attempt.restartRes, postStatus: attempt.postStatus?.status ?? null, verification: attempt.verifyRes } : {}),
            ...extra,
            recovery: { ok: false, reason: 'no_recovery_point' },
          }
          return
        }
        if (checkpoint.recoveryAttempts >= checkpoint.maxRecoveryAttempts) {
          stages.recovery = stageResult('failed', `Automatic recovery limit (${checkpoint.maxRecoveryAttempts}) reached.`)
          overallOk = false
          verificationState = 'failed_recovery'
          outcome = 'recovery_failed'
          errorMessage = `Gateway ${pluginAction} failed (${failureReason}) and automatic recovery attempt limit was reached; scene preserved.`
          resultExtra = {
            action: pluginAction,
            ...(attempt ? { restartResult: attempt.restartRes, verification: attempt.verifyRes } : {}),
            ...extra,
            recovery: { ok: false, artifact: rp, error: 'recovery_limit_reached' },
          }
          return
        }

        // Fixed single-attempt recovery to verified artifact A (no SHA refresh, no pre-start auto-update!)
        checkpoint.recoveryAttempts += 1
        checkpoint.phase = 'recovering'
        await persistCheckpoint()

        let rbInstallRes
        try {
          rbInstallRes = await manager.manageXiaoxingPlugin({
            action: 'rollback',
            packageName: '@xiaoxing/gateway',
            spec: rp.spec,
            instanceId: existing.instanceId,
            allowRefreshPinned: false,
            dryRun: false,
          })
        } catch (rbInstallErr) {
          rbInstallRes = { ok: false, code: rbInstallErr?.code ?? 'ROLLBACK_INSTALL_THREW', message: safeErrorMessage(rbInstallErr) }
        }

        let recoveryOk = false
        let recoveryError = null
        let rbVerifyRes = null
        let rbPostStatus = null

        if (!rbInstallRes?.ok) {
          recoveryError = `Failed to reinstall previous verified artifact (${rp.spec}): ${rbInstallRes?.message ?? 'unknown error'}`
        } else if (checkpoint.previousRunningState?.wasRunning !== false || checkpoint.previousRunningState?.desiredState === 'running') {
          const rbAttempt = await runRestartAndVerify({
            expectedSpec: rp.spec,
            expectedVersion: rp.version ?? null,
            expectedSha: rp.sha ?? null,
            expectedFingerprint: rp.fingerprint ?? null,
          })
          rbVerifyRes = rbAttempt.verifyRes
          rbPostStatus = rbAttempt.postStatus
          if (rbAttempt.restartOk && rbAttempt.verifyOk) {
            recoveryOk = true
            if (typeof manager.markPluginArtifactVerification === 'function') {
              await manager.markPluginArtifactVerification(existing.instanceId, '@xiaoxing/gateway', {
                spec: rp.spec,
                sha: rp.sha,
                version: rbAttempt.verifyRes?.checks?.artifactIdentity?.installedVersion ?? rp.version ?? null,
                fingerprint: rbAttempt.verifyRes?.checks?.artifactIdentity?.fingerprint ?? rp.fingerprint ?? null,
                status: 'verified',
              }).catch(() => {})
            }
          } else {
            recoveryError = `Restored artifact (${rp.spec}) failed post-recovery verification: ${rbAttempt.reason}`
          }
        } else {
          if (typeof manager.stopInstance === 'function') {
            await manager.stopInstance(existing.instanceId, { dryRun: false, maintenance: true }).catch(() => {})
          }
          const diskStatus = await manager.getStatus(existing.instanceId, { ignoreTaskId: taskId }).catch(() => null)
          let diskCheck = null
          try {
            diskCheck = await verifyGatewayEvidence({
              stateDir: manager.store?.stateDir ?? stateDir ?? null,
              instanceId: existing.instanceId,
              profile: diskStatus?.profile ?? null,
              postStatus: diskStatus,
              expectedSpec: rp.spec,
              expectedVersion: rp.version ?? null,
              expectedSha: rp.sha ?? null,
              expectedFingerprint: rp.fingerprint ?? null,
            })
          } catch (diskVerifyErr) {
            diskCheck = {
              ok: false,
              threw: true,
              checks: { installRecord: { ok: false }, artifactIdentity: { ok: false } },
              message: safeErrorMessage(diskVerifyErr),
            }
          }
          rbVerifyRes = diskCheck
          if (diskCheck?.checks?.installRecord?.ok && diskCheck?.checks?.artifactIdentity?.ok) {
            recoveryOk = true
            if (typeof manager.markPluginArtifactVerification === 'function') {
              await manager.markPluginArtifactVerification(existing.instanceId, '@xiaoxing/gateway', {
                spec: rp.spec,
                sha: rp.sha,
                version: diskCheck.checks.artifactIdentity.installedVersion ?? rp.version ?? null,
                fingerprint: diskCheck.checks.artifactIdentity.fingerprint ?? rp.fingerprint ?? null,
                status: 'verified',
              }).catch(() => {})
            }
          } else {
            recoveryError = `Restored stopped artifact (${rp.spec}) failed on-disk identity verification.`
          }
        }

        // CRITICAL (R2-01 / R3-03): Even when recovery to A succeeds, original update task MUST settle as failed!
        overallOk = false
        if (recoveryOk) {
          verificationState = 'rolled_back'
          outcome = 'rolled_back_recovered'
          stages.recovery = stageResult(
            'ok',
            `Automatically restored and verified previous gateway artifact (${rp.sha ? rp.sha.slice(0, 8) : rp.spec}).`,
            { artifact: rp, verification: rbVerifyRes },
          )
          errorMessage = `Gateway ${pluginAction} failed (${failureReason}); automatically rolled back and verified previous artifact.`
        } else {
          verificationState = 'failed_recovery'
          outcome = 'recovery_failed'
          stages.recovery = stageResult('failed', recoveryError, { targetArtifact: rp, verification: rbVerifyRes })
          errorMessage = `Gateway ${pluginAction} failed (${failureReason}) and automatic recovery to previous artifact also failed (${recoveryError}); scene preserved for manual inspection.`
        }
        resultExtra = {
          action: pluginAction,
          ...(attempt ? { restartResult: attempt.restartRes, verification: attempt.verifyRes } : {}),
          postStatus: rbPostStatus?.status ?? attempt?.postStatus?.status ?? null,
          ...extra,
          recovery: {
            ok: recoveryOk,
            artifact: rp,
            verification: rbVerifyRes,
            ...(recoveryOk ? {} : { error: recoveryError }),
          },
        }
      }

      if (isReentryAfterInterrupt) {
        checkpoint.reentryCount += 1
        await persistCheckpoint()
      }

      // R2-01 & R3-05 Crash re-entry guards: cap reentry count and never loop interrupted recovery!
      if (
        isReentryAfterInterrupt
        && (
          checkpoint.phase === 'recovering'
          || checkpoint.recoveryAttempts >= checkpoint.maxRecoveryAttempts
          || checkpoint.reentryCount > checkpoint.maxReentries
        )
      ) {
        const capReason = checkpoint.reentryCount > checkpoint.maxReentries
          ? `Task re-entry limit (${checkpoint.maxReentries}) exceeded; refusing repeated retries.`
          : 'Recovery attempt was interrupted or attempt limit was exhausted; refusing infinite rollback loop.'
        stages.recovery = stageResult('failed', capReason)
        overallOk = false
        verificationState = 'failed_recovery'
        outcome = 'recovery_failed'
        errorMessage = `${capReason} Scene preserved for manual inspection.`
        resultExtra = { action: pluginAction, checkpoint }
      } else {
        let installRes = null
        let abortedDueToAmbiguousDisk = false
        if (!checkpoint.installApplied) {
          // R2-01 & R3-05: Pre-resolve fixed target + persist verified recovery artifact A & original running state BEFORE mutating!
          if (!dryRun && checkpoint.phase === 'pending') {
            if (typeof manager.getVerifiedPluginRecoveryPoint === 'function') {
              try {
                checkpoint.recoveryPoint = await manager.getVerifiedPluginRecoveryPoint(existing.instanceId, '@xiaoxing/gateway')
              } catch {
                checkpoint.recoveryPoint = null
              }
            }
            // If no prior verified history entry was recorded yet (e.g. first self-update right after `setup --start`),
            // check strict 4-pillar live evidence for the currently running gateway A before mutating anything.
            if (!checkpoint.recoveryPoint && typeof manager.verifyGatewayRuntimeEvidence === 'function') {
              try {
                const liveA = await manager.verifyGatewayRuntimeEvidence(existing.instanceId, { ignoreTaskId: taskId })
                if (liveA?.ok && liveA.checks?.artifactIdentity?.recordedSpec) {
                  const idCheck = liveA.checks.artifactIdentity
                  const promoted = {
                    spec: idCheck.recordedSpec,
                    version: idCheck.installedVersion ?? null,
                    sha: idCheck.installedSha ?? null,
                    fingerprint: idCheck.fingerprint ?? null,
                    artifactKey: idCheck.artifactKey,
                    verifiedAt: new Date().toISOString(),
                  }
                  if (typeof manager.markPluginArtifactVerification === 'function') {
                    await manager.markPluginArtifactVerification(existing.instanceId, '@xiaoxing/gateway', {
                      spec: promoted.spec,
                      sha: promoted.sha,
                      version: promoted.version,
                      fingerprint: promoted.fingerprint,
                      status: 'verified',
                    }).catch(() => {})
                  }
                  checkpoint.recoveryPoint = promoted
                }
              } catch {}
            }
            // R3-05: Resolve mutable branch specs to a FIXED immutable target BEFORE saving `installing`!
            let fixedTargetSpec = existing.payload?.spec ?? null
            let fixedTargetSha = fixedTargetSpec ? (parseGitHubSpec(fixedTargetSpec)?.pinnedSha?.toLowerCase() ?? null) : null
            if (fixedTargetSpec && pluginAction === 'update' && !fixedTargetSha) {
              try {
                const resolvedTarget = await resolveGitHubTarballSpec(fixedTargetSpec, {
                  fetchImpl: manager.fetchImpl ?? globalThis.fetch,
                  resolveLatestSha: true,
                  refreshPinned: false,
                })
                fixedTargetSpec = resolvedTarget.spec
                fixedTargetSha = resolvedTarget.sha ?? null
              } catch {}
            }
            checkpoint.targetSpec = fixedTargetSpec
            checkpoint.targetSha = fixedTargetSha
            checkpoint.targetVersion = existing.payload?.version ?? null
            try {
              const preStatus = await manager.getStatus(existing.instanceId, { ignoreTaskId: taskId })
              const procState = preStatus?.status?.processState
              const effHealth = preStatus?.status?.underlyingHealthState ?? preStatus?.status?.healthState
              checkpoint.previousRunningState = {
                wasRunning: procState === 'running' || procState === 'service_active' || effHealth === 'healthy',
                desiredState: preStatus?.instance?.desiredState ?? preStatus?.status?.desiredState ?? 'running',
              }
            } catch {
              checkpoint.previousRunningState = { wasRunning: true, desiredState: 'running' }
            }
            checkpoint.phase = 'installing'
            await persistCheckpoint()
          }

          // R3-05: On crash re-entry while `phase === 'installing'`, inspect ACTUAL disk state FIRST before deciding!
          let shouldRunInstall = true
          if (!dryRun && isReentryAfterInterrupt && checkpoint.phase === 'installing') {
            const targetSpecCheck = checkpoint.targetSpec ?? existing.payload?.spec ?? null
            const targetShaCheck = checkpoint.targetSha ?? (targetSpecCheck ? parseGitHubSpec(targetSpecCheck)?.pinnedSha?.toLowerCase() ?? null : null)
            const targetVerCheck = checkpoint.targetVersion ?? existing.payload?.version ?? null
            const rp = checkpoint.recoveryPoint
            let diskProfile = null
            try {
              const st = await manager.getStatus(existing.instanceId, { ignoreTaskId: taskId })
              diskProfile = st?.profile ?? null
            } catch {}

            if (!diskProfile?.profileDir) {
              shouldRunInstall = false
              abortedDueToAmbiguousDisk = true
              stages.install = stageResult('failed', 'Interrupted during install and profile directory could not be inspected; refusing blind duplicate install.', { diskState: 'unknown' })
              await executeSingleAttemptRecovery({
                failureReason: 'Interrupted installation left disk state unverifiable (profile directory unavailable); refusing duplicate install.',
                failedSpec: targetSpecCheck,
                failedSha: targetShaCheck,
                failedVersion: targetVerCheck,
                extra: { diskState: 'unknown' },
              })
            } else {
              const forbidFp = rp?.fingerprint && (!rp.sha || !targetShaCheck || rp.sha !== targetShaCheck)
                ? rp.fingerprint
                : null
              const checkB = await verifyGatewayEvidence({
                stateDir: manager.store?.stateDir ?? stateDir ?? null,
                instanceId: existing.instanceId,
                profile: diskProfile,
                postStatus: null,
                expectedSpec: targetSpecCheck,
                expectedVersion: targetVerCheck,
                expectedSha: targetShaCheck,
                forbiddenFingerprint: forbidFp,
              })
              if (checkB.checks.installRecord.ok && checkB.checks.artifactIdentity.ok) {
                // Disk ALREADY cleanly holds target B -> skip duplicate install and continue to restart + verification!
                shouldRunInstall = false
                checkpoint.installApplied = true
                checkpoint.phase = 'installed'
                checkpoint.installedSpec = targetSpecCheck ?? checkB.checks.artifactIdentity.recordedSpec
                checkpoint.installedVersion = checkB.checks.artifactIdentity.installedVersion ?? targetVerCheck
                checkpoint.installedSha = checkB.checks.artifactIdentity.installedSha ?? targetShaCheck
                checkpoint.installedFingerprint = checkB.checks.artifactIdentity.fingerprint ?? null
                installRes = { ok: true, reusedFromDiskVerification: true, result: { spec: checkpoint.installedSpec } }
                stages.install = stageResult(
                  'skipped',
                  'Verified target artifact is already cleanly installed on disk after interruption (duplicate install skipped).',
                  { action: pluginAction, spec: checkpoint.installedSpec, version: checkpoint.installedVersion, sha: checkpoint.installedSha, diskState: 'target_installed' },
                )
                await persistCheckpoint()
              } else {
                const checkA = rp?.spec
                  ? await verifyGatewayEvidence({
                    stateDir: manager.store?.stateDir ?? stateDir ?? null,
                    instanceId: existing.instanceId,
                    profile: diskProfile,
                    postStatus: null,
                    expectedSpec: rp.spec,
                    expectedVersion: rp.version ?? null,
                    expectedSha: rp.sha ?? null,
                    expectedFingerprint: rp.fingerprint ?? null,
                  })
                  : null
                if (checkA?.checks?.installRecord?.ok && checkA?.checks?.artifactIdentity?.ok) {
                  // Disk is STILL cleanly intact A -> safe to install the pre-pinned targetSpec B!
                  shouldRunInstall = true
                } else {
                  // Partial write, corrupt JSON, or unidentifiable artifact -> refuse duplicate install and enter recovery!
                  shouldRunInstall = false
                  abortedDueToAmbiguousDisk = true
                  stages.install = stageResult(
                    'failed',
                    'Interrupted installation left disk in partial, corrupted, or unidentifiable state; refusing duplicate install.',
                    { diskState: 'corrupt_or_unknown', checkTarget: checkB.checks, checkPrevious: checkA?.checks ?? null },
                  )
                  await executeSingleAttemptRecovery({
                    failureReason: 'Interrupted installation left disk in partial or unidentifiable state; refusing duplicate install.',
                    failedSpec: targetSpecCheck,
                    failedSha: targetShaCheck,
                    failedVersion: targetVerCheck,
                    extra: { diskState: 'corrupt_or_unknown', checkTarget: checkB.checks, checkPrevious: checkA?.checks ?? null },
                  })
                }
              }
            }
          }

          if (shouldRunInstall) {
            const installSpecArg = checkpoint.targetSpec ?? existing.payload?.spec
            try {
              installRes = await manager.manageXiaoxingPlugin({
                action: pluginAction,
                packageName: '@xiaoxing/gateway',
                spec: installSpecArg,
                version: checkpoint.targetVersion ?? existing.payload?.version,
                manifestPath: existing.payload?.manifestPath,
                offlineDir: existing.payload?.offlineDir,
                instanceId: existing.instanceId,
                allowRefreshPinned: false,
                dryRun,
              })
            } catch (installErr) {
              installRes = { ok: false, code: installErr?.code ?? 'PLUGIN_INSTALL_THREW', message: safeErrorMessage(installErr) }
            }

            const appliedSpec = installRes?.result?.spec ?? installSpecArg ?? null
            const appliedVersion = installRes?.result?.artifact?.version ?? checkpoint.targetVersion ?? existing.payload?.version ?? null
            const appliedSha = installRes?.result?.artifact?.sha ?? (appliedSpec ? parseGitHubSpec(appliedSpec)?.pinnedSha?.toLowerCase() ?? null : null)
            const appliedFingerprint = installRes?.result?.artifact?.fingerprint ?? null
            stages.install = stageResult(
              installRes?.ok ? 'ok' : 'failed',
              installRes?.message ?? (installRes?.ok ? `${pluginAction} applied` : `${pluginAction} failed`),
              { action: pluginAction, spec: appliedSpec, version: appliedVersion, sha: appliedSha },
            )
            if (installRes?.ok && !dryRun) {
              checkpoint.installApplied = true
              checkpoint.phase = 'installed'
              checkpoint.installedSpec = appliedSpec
              checkpoint.installedVersion = appliedVersion
              checkpoint.installedSha = appliedSha
              checkpoint.installedFingerprint = appliedFingerprint
              await persistCheckpoint()
            }
          }
        } else {
          // Crash re-entry after install already succeeded -> DO NOT reinstall B!
          installRes = { ok: true, reusedFromCheckpoint: true, result: { spec: checkpoint.installedSpec } }
          stages.install = stageResult(
            'skipped',
            'Reusing already-installed artifact from pre-interruption checkpoint (duplicate install prevented).',
            { action: pluginAction, spec: checkpoint.installedSpec, version: checkpoint.installedVersion, sha: checkpoint.installedSha },
          )
        }

        if (abortedDueToAmbiguousDisk) {
          // Already handled and settled via `executeSingleAttemptRecovery` above.
        } else if (!installRes?.ok) {
          overallOk = false
          const txStatus = installRes?.transaction?.status
          verificationState = txStatus === 'rolled_back'
            ? 'rolled_back'
            : (txStatus === 'failed_recovery' ? 'failed_recovery' : 'failed')
          outcome = txStatus === 'rolled_back'
            ? 'rolled_back_recovered'
            : (txStatus === 'failed_recovery' ? 'recovery_failed' : 'failed')
          errorMessage = installRes?.message ?? `Gateway ${pluginAction} failed.`
          resultExtra = { action: pluginAction, installResult: installRes }
        } else if (dryRun) {
          overallOk = true
          verificationState = 'preview'
          outcome = 'preview'
          resultExtra = { action: pluginAction, installResult: installRes }
        } else if (existing.payload?.restartAfter === false) {
          stages.restart = stageResult('skipped', 'Restart disabled by caller (restartAfter=false)')
          stages.verify = stageResult('skipped', 'Pending restart for new gateway code to activate')
          overallOk = true
          verificationState = 'installed_pending_restart'
          outcome = 'installed_pending_restart'
          resultExtra = {
            action: pluginAction,
            pendingRestart: true,
            installResult: installRes,
            message: `Gateway ${pluginAction} installed; restart required before runtime verification can complete.`,
          }
        } else {
          checkpoint.phase = 'restarting'
          await persistCheckpoint()

          const targetSpec = checkpoint.installedSpec ?? checkpoint.targetSpec ?? existing.payload?.spec ?? null
          const targetVersion = existing.payload?.version ?? checkpoint.installedVersion ?? checkpoint.targetVersion ?? null
          const targetSha = checkpoint.installedSha ?? checkpoint.targetSha ?? (targetSpec ? parseGitHubSpec(targetSpec)?.pinnedSha?.toLowerCase() ?? null : null)
          const rp = checkpoint.recoveryPoint
          const forbidFp = (
            pluginAction === 'update'
            && rp?.fingerprint
            && rp?.sha
            && targetSha
            && rp.sha.toLowerCase() !== targetSha.toLowerCase()
          ) ? rp.fingerprint : null

          const attempt = await runRestartAndVerify({
            expectedSpec: targetSpec,
            expectedVersion: targetVersion,
            expectedSha: targetSha,
            forbiddenFingerprint: forbidFp,
          })

          if (attempt.restartOk && attempt.verifyOk) {
            stages.restart = stageResult('ok', 'Instance restarted')
            stages.verify = stageResult('ok', `Instance verified healthy after ${pluginAction}`, {
              checks: attempt.verifyRes?.checks ?? null,
            })
            if (typeof manager.markPluginArtifactVerification === 'function') {
              await manager.markPluginArtifactVerification(existing.instanceId, '@xiaoxing/gateway', {
                spec: targetSpec,
                sha: targetSha,
                version: attempt.verifyRes?.checks?.artifactIdentity?.installedVersion ?? targetVersion,
                fingerprint: attempt.verifyRes?.checks?.artifactIdentity?.fingerprint ?? checkpoint.installedFingerprint ?? null,
                status: 'verified',
              })
            }
            overallOk = true
            verificationState = 'verified_running'
            outcome = 'succeeded'
            resultExtra = {
              action: pluginAction,
              postStatus: attempt.postStatus?.status ?? null,
              verification: attempt.verifyRes,
            }
          } else {
            // Restart failed, threw, timed out, or 4-pillar runtime verification failed -> mark B failed & enter R2-01 recovery!
            if (!attempt.restartOk) {
              stages.restart = stageResult('failed', attempt.reason, { code: attempt.restartRes?.code ?? 'RESTART_FAILED' })
              stages.verify = stageResult('skipped', 'Skipped because restart failed')
            } else {
              stages.restart = stageResult('ok', 'Instance restarted')
              stages.verify = stageResult('failed', attempt.reason, { checks: attempt.verifyRes?.checks ?? null })
            }
            await executeSingleAttemptRecovery({
              failureReason: attempt.reason,
              failedSpec: targetSpec,
              failedSha: targetSha,
              failedVersion: targetVersion,
              attempt,
            })
          }
        }
      }
    } else if (existing.kind === 'repair_action') {
      const repairRes = await manager.applyDiagnosticRepair(existing.instanceId, existing.payload?.repairActionId, {
        caller: 'cli',
        dryRun,
        confirmed: true,
      })
      overallOk = Boolean(repairRes?.ok)
      stages.repair = stageResult(overallOk ? 'ok' : 'failed', repairRes?.message ?? '')
      verificationState = overallOk ? 'verified' : 'failed'
      outcome = overallOk ? (dryRun ? 'preview' : 'succeeded') : 'failed'
      if (!overallOk) errorMessage = repairRes?.message ?? 'Repair action failed.'
      resultExtra = { repairResult: repairRes }
    } else {
      throw new Error(`Unsupported one-shot task kind: ${existing.kind}`)
    }

    const succeeded = overallOk
    const unifiedResult = buildUnifiedResult({
      ok: succeeded,
      outcome,
      verificationState,
      stages,
      error: errorMessage,
      extra: resultExtra,
    })
    const settled = await store.updateTask(taskId, task => {
      task.status = succeeded ? 'succeeded' : 'failed'
      task.finishedAt = new Date().toISOString()
      task.stages = stages
      task.verificationState = verificationState
      task.result = unifiedResult
      if (task.checkpoint) task.checkpoint.phase = 'settled'
      if (!succeeded) task.error = errorMessage ?? unifiedResult.error ?? 'Task execution returned failure.'
      task.logs.push(`[${task.finishedAt}] Finished with status=${task.status} (outcome=${outcome}, verification=${verificationState}).`)
      return task
    })

    await store.appendEvent({
      level: succeeded ? 'info' : 'error',
      category: 'task',
      instanceId: existing.instanceId,
      action: `finish:${existing.kind}`,
      message: `One-shot task ${taskId} settled as ${settled.status} (outcome=${outcome}).`,
    })
    return { ok: succeeded, task: settled }
  } catch (error) {
    const errMsg = safeErrorMessage(error)
    const unifiedFailure = buildUnifiedResult({
      ok: false,
      outcome: 'failed',
      verificationState: 'failed',
      stages,
      error: errMsg,
    })
    const settled = await store.updateTask(taskId, task => {
      task.status = 'failed'
      task.finishedAt = new Date().toISOString()
      task.stages = stages
      task.verificationState = 'failed'
      task.result = unifiedFailure
      task.error = errMsg
      task.logs.push(`[${task.finishedAt}] Failed: ${errMsg}`)
      return task
    })
    await store.appendEvent({
      level: 'error',
      category: 'task',
      instanceId: existing.instanceId,
      action: `error:${existing.kind}`,
      message: `One-shot task ${taskId} threw: ${errMsg}`,
    })
    return { ok: false, task: settled, error: errMsg }
  }
}

function parseRunnerArgs(argv) {
  const opts = { taskId: '', stateDir: undefined, delayMs: 500, dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--task' && argv[i + 1]) opts.taskId = argv[++i]
    else if (arg === '--state-dir' && argv[i + 1]) opts.stateDir = argv[++i]
    else if (arg === '--delay-ms' && argv[i + 1]) opts.delayMs = Number(argv[++i]) || 0
    else if (arg === '--dry-run') opts.dryRun = true
  }
  return opts
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const rawArgs = process.argv.slice(2)
  // F1: On Windows, `--reparent` acts as a fast intermediate trampoline that spawns the real
  // detached runner and immediately exits so the grandchild runner's parent PID is dead and
  // completely severed from the DSH host's process tree.
  const reparentIdx = rawArgs.indexOf('--reparent')
  if (reparentIdx >= 0) {
    const forwarded = rawArgs.filter((_, idx) => idx !== reparentIdx)
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...forwarded], {
      cwd: process.cwd(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
    if (child.pid) process.stdout.write(`${child.pid}\n`)
    process.exit(0)
  }
  const opts = parseRunnerArgs(rawArgs)
  if (!opts.taskId) {
    console.error('Usage: runner.mjs --task <taskId> [--state-dir <dir>] [--delay-ms <ms>] [--dry-run]')
    process.exit(2)
  }
  const res = await executeOneShotTask({ verifyTimeoutMs: 5000, ...opts })
  process.exit(res.ok ? 0 : 1)
}
