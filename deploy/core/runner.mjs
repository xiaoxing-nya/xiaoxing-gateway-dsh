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

import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isPidAlive } from './fs-atomic.mjs'
import { GatewayManager, verifyGatewayEvidence } from './manager.mjs'
import { safeErrorMessage } from './redact.mjs'
import { parseGitHubSpec } from './release.mjs'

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
          installApplied: Boolean(existing.checkpoint.installApplied),
          installedSpec: existing.checkpoint.installedSpec ?? null,
          installedVersion: existing.checkpoint.installedVersion ?? null,
          installedSha: existing.checkpoint.installedSha ?? null,
          recoveryAttempts: Number.isInteger(existing.checkpoint.recoveryAttempts) ? existing.checkpoint.recoveryAttempts : 0,
          maxRecoveryAttempts: Number.isInteger(existing.checkpoint.maxRecoveryAttempts) && existing.checkpoint.maxRecoveryAttempts > 0
            ? existing.checkpoint.maxRecoveryAttempts
            : 1,
        }
        : {
          phase: 'pending',
          recoveryPoint: null,
          previousRunningState: null,
          installApplied: false,
          installedSpec: null,
          installedVersion: null,
          installedSha: null,
          recoveryAttempts: 0,
          maxRecoveryAttempts: 1,
        }

      const persistCheckpoint = async () => {
        await store.updateTask(taskId, task => {
          task.checkpoint = { ...checkpoint }
          task.stages = { ...stages }
          return task
        })
      }

      const runVerify = async ({ expectedSpec, expectedVersion, expectedSha, expectedBootNonce, launchStartedAt, postStatus }) => {
        if (typeof manager.verifyGatewayRuntimeEvidence === 'function') {
          return manager.verifyGatewayRuntimeEvidence(existing.instanceId, {
            postStatus,
            expectedSpec,
            expectedVersion,
            expectedSha,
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
          expectedBootNonce,
          launchStartedAt,
          waitTimeoutMs: effectiveVerifyTimeoutMs,
        })
      }

      const runRestartAndVerify = async ({ expectedSpec, expectedVersion, expectedSha }) => {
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
        const verifyRes = await runVerify({
          expectedSpec,
          expectedVersion,
          expectedSha,
          expectedBootNonce: restartRes?.bootNonce ?? null,
          launchStartedAt,
          postStatus,
        })
        return {
          restartOk: true,
          verifyOk: Boolean(verifyRes?.ok),
          restartRes,
          postStatus,
          verifyRes,
          reason: verifyRes?.ok ? null : (verifyRes?.message ?? 'Post-restart gateway runtime verification failed.'),
        }
      }

      // R2-01 Crash re-entry guard: if recovery was already attempted during an interrupted run, never loop infinitely!
      if (isReentryAfterInterrupt && checkpoint.recoveryAttempts >= checkpoint.maxRecoveryAttempts) {
        stages.recovery = stageResult('failed', 'Recovery attempt limit already exhausted during interrupted run; refusing infinite rollback loop.')
        overallOk = false
        verificationState = 'failed_recovery'
        outcome = 'recovery_failed'
        errorMessage = 'Previous recovery attempt was interrupted and attempt limit was reached; scene preserved for manual inspection.'
        resultExtra = { action: pluginAction, checkpoint }
      } else {
        let installRes = null
        if (!checkpoint.installApplied) {
          // R2-01: Persist verified recovery artifact A & original running state BEFORE mutating @xiaoxing/gateway!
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
                    artifactKey: idCheck.artifactKey,
                    verifiedAt: new Date().toISOString(),
                  }
                  if (typeof manager.markPluginArtifactVerification === 'function') {
                    await manager.markPluginArtifactVerification(existing.instanceId, '@xiaoxing/gateway', {
                      spec: promoted.spec,
                      sha: promoted.sha,
                      version: promoted.version,
                      status: 'verified',
                    }).catch(() => {})
                  }
                  checkpoint.recoveryPoint = promoted
                }
              } catch {}
            }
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

          try {
            installRes = await manager.manageXiaoxingPlugin({
              action: pluginAction,
              packageName: '@xiaoxing/gateway',
              spec: existing.payload?.spec,
              version: existing.payload?.version,
              manifestPath: existing.payload?.manifestPath,
              offlineDir: existing.payload?.offlineDir,
              instanceId: existing.instanceId,
              allowRefreshPinned: false,
              dryRun,
            })
          } catch (installErr) {
            installRes = { ok: false, code: installErr?.code ?? 'PLUGIN_INSTALL_THREW', message: safeErrorMessage(installErr) }
          }

          const appliedSpec = installRes?.result?.spec ?? existing.payload?.spec ?? null
          const appliedVersion = installRes?.result?.artifact?.version ?? existing.payload?.version ?? null
          const appliedSha = installRes?.result?.artifact?.sha ?? (appliedSpec ? parseGitHubSpec(appliedSpec)?.pinnedSha ?? null : null)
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
            await persistCheckpoint()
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

        if (!installRes?.ok) {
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

          const targetSpec = checkpoint.installedSpec ?? existing.payload?.spec ?? null
          const targetVersion = existing.payload?.version ?? checkpoint.installedVersion ?? null
          const targetSha = checkpoint.installedSha ?? (targetSpec ? parseGitHubSpec(targetSpec)?.pinnedSha ?? null : null)

          const attempt = await runRestartAndVerify({
            expectedSpec: targetSpec,
            expectedVersion: targetVersion,
            expectedSha: targetSha,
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

            if (typeof manager.markPluginArtifactVerification === 'function' && (targetSpec || targetSha)) {
              await manager.markPluginArtifactVerification(existing.instanceId, '@xiaoxing/gateway', {
                spec: targetSpec,
                sha: targetSha,
                version: targetVersion,
                status: 'failed',
                reason: attempt.reason,
              }).catch(() => {})
            }

            const rp = checkpoint.recoveryPoint
            const failedKey = targetSha ? `sha:${String(targetSha).toLowerCase()}` : (targetSpec ? `spec:${targetSpec}` : null)
            const rpKey = rp?.artifactKey ?? (rp?.sha ? `sha:${String(rp.sha).toLowerCase()}` : (rp?.spec ? `spec:${rp.spec}` : null))
            const hasDistinctRecoveryPoint = Boolean(rp?.spec && (!failedKey || rpKey !== failedKey))

            if (!hasDistinctRecoveryPoint) {
              stages.recovery = stageResult('skipped', 'No verified prior gateway artifact recorded; manual intervention required.')
              overallOk = false
              verificationState = 'no_recovery_point'
              outcome = 'no_recovery_point'
              errorMessage = `Gateway ${pluginAction} failed (${attempt.reason}) and no verified recovery artifact exists; manual intervention required.`
              resultExtra = {
                action: pluginAction,
                restartResult: attempt.restartRes,
                postStatus: attempt.postStatus?.status ?? null,
                verification: attempt.verifyRes,
                recovery: { ok: false, reason: 'no_recovery_point' },
              }
            } else if (checkpoint.recoveryAttempts >= checkpoint.maxRecoveryAttempts) {
              stages.recovery = stageResult('failed', `Automatic recovery limit (${checkpoint.maxRecoveryAttempts}) reached.`)
              overallOk = false
              verificationState = 'failed_recovery'
              outcome = 'recovery_failed'
              errorMessage = `Gateway ${pluginAction} failed (${attempt.reason}) and automatic recovery attempt limit was reached; scene preserved.`
              resultExtra = {
                action: pluginAction,
                restartResult: attempt.restartRes,
                verification: attempt.verifyRes,
                recovery: { ok: false, artifact: rp, error: 'recovery_limit_reached' },
              }
            } else {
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
                      status: 'verified',
                    }).catch(() => {})
                  }
                } else {
                  recoveryError = `Restored artifact (${rp.spec}) failed post-recovery verification: ${rbAttempt.reason}`
                }
              } else {
                // Instance was originally stopped: verify disk installRecord & artifactIdentity without starting
                if (typeof manager.stopInstance === 'function') {
                  await manager.stopInstance(existing.instanceId, { dryRun: false, maintenance: true }).catch(() => {})
                }
                const diskStatus = await manager.getStatus(existing.instanceId, { ignoreTaskId: taskId }).catch(() => null)
                const diskCheck = await verifyGatewayEvidence({
                  stateDir: manager.store?.stateDir ?? stateDir ?? null,
                  instanceId: existing.instanceId,
                  profile: diskStatus?.profile ?? null,
                  postStatus: diskStatus,
                  expectedSpec: rp.spec,
                  expectedVersion: rp.version ?? null,
                  expectedSha: rp.sha ?? null,
                })
                rbVerifyRes = diskCheck
                if (diskCheck.checks.installRecord.ok && diskCheck.checks.artifactIdentity.ok) {
                  recoveryOk = true
                  if (typeof manager.markPluginArtifactVerification === 'function') {
                    await manager.markPluginArtifactVerification(existing.instanceId, '@xiaoxing/gateway', {
                      spec: rp.spec,
                      sha: rp.sha,
                      version: diskCheck.checks.artifactIdentity.installedVersion ?? rp.version ?? null,
                      status: 'verified',
                    }).catch(() => {})
                  }
                } else {
                  recoveryError = `Restored stopped artifact (${rp.spec}) failed on-disk identity verification.`
                }
              }

              // CRITICAL (R2-01): Even when recovery to A succeeds, original update task MUST settle as failed!
              overallOk = false
              if (recoveryOk) {
                verificationState = 'rolled_back'
                outcome = 'rolled_back_recovered'
                stages.recovery = stageResult(
                  'ok',
                  `Automatically restored and verified previous gateway artifact (${rp.sha ? rp.sha.slice(0, 8) : rp.spec}).`,
                  { artifact: rp, verification: rbVerifyRes },
                )
                errorMessage = `Gateway ${pluginAction} failed (${attempt.reason}); automatically rolled back and verified previous artifact.`
              } else {
                verificationState = 'failed_recovery'
                outcome = 'recovery_failed'
                stages.recovery = stageResult('failed', recoveryError, { targetArtifact: rp, verification: rbVerifyRes })
                errorMessage = `Gateway ${pluginAction} failed (${attempt.reason}) and automatic recovery to previous artifact also failed (${recoveryError}); scene preserved for manual inspection.`
              }
              resultExtra = {
                action: pluginAction,
                restartResult: attempt.restartRes,
                postStatus: rbPostStatus?.status ?? attempt.postStatus?.status ?? null,
                verification: attempt.verifyRes,
                recovery: {
                  ok: recoveryOk,
                  artifact: rp,
                  verification: rbVerifyRes,
                  ...(recoveryOk ? {} : { error: recoveryError }),
                },
              }
            }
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
  const opts = parseRunnerArgs(process.argv.slice(2))
  if (!opts.taskId) {
    console.error('Usage: runner.mjs --task <taskId> [--state-dir <dir>] [--delay-ms <ms>] [--dry-run]')
    process.exit(2)
  }
  const res = await executeOneShotTask({ verifyTimeoutMs: 5000, ...opts })
  process.exit(res.ok ? 0 : 1)
}
