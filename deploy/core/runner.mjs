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
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readJsonSafe } from './fs-atomic.mjs'
import { GatewayManager } from './manager.mjs'
import { safeErrorMessage } from './redact.mjs'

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

export async function executeOneShotTask(options) {
  const { taskId, stateDir, delayMs = 0, dryRun = false } = options
  const manager = options.manager ?? new GatewayManager({ stateDir })
  const { store } = manager

  const existing = await store.getTask(taskId)
  if (!existing) {
    return { ok: false, code: 'TASK_NOT_FOUND', message: `Task "${taskId}" not found` }
  }
  if (existing.status === 'succeeded' || existing.status === 'failed') {
    return { ok: true, alreadyFinished: true, task: existing }
  }

  if (delayMs > 0) {
    await delay(delayMs)
  }

  await store.updateTask(taskId, task => {
    task.status = 'running'
    task.startedAt = new Date().toISOString()
    task.holderPid = process.pid
    task.logs.push(`[${task.startedAt}] One-shot runner started (pid=${process.pid}) for ${task.kind}.`)
    return task
  })

  try {
    let result
    let overallOk = false
    let verificationState = 'verified'
    let errorMessage = null
    const stages = {}

    if (existing.kind === 'restart_instance') {
      result = await manager.restartInstance(existing.instanceId, {
        dryRun,
        waitForHealthy: true,
        ignoreTaskId: taskId,
      })
      overallOk = Boolean(result?.ok)
      stages.restart = stageResult(overallOk ? 'ok' : 'failed', result?.message ?? (overallOk ? 'Restarted and healthy' : 'Restart failed'))
      if (!overallOk) {
        verificationState = 'failed'
        errorMessage = result?.message ?? 'Instance restart failed.'
      } else {
        verificationState = dryRun ? 'preview' : 'verified_running'
      }
    } else if (existing.kind === 'stop_instance') {
      result = await manager.stopInstance(existing.instanceId, { dryRun })
      overallOk = Boolean(result?.ok)
      stages.stop = stageResult(overallOk ? 'ok' : 'failed', result?.message ?? (overallOk ? 'Stopped cleanly' : 'Stop failed'))
      verificationState = overallOk ? 'stopped' : 'failed'
      if (!overallOk) errorMessage = result?.message ?? 'Instance stop failed.'
    } else if (existing.kind === 'gateway_self_update') {
      const pluginAction = existing.payload?.action === 'rollback' ? 'rollback' : 'update'
      const installRes = await manager.manageXiaoxingPlugin({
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
      stages.install = stageResult(
        installRes?.ok ? 'ok' : 'failed',
        installRes?.message ?? (installRes?.ok ? `${pluginAction} applied` : `${pluginAction} failed`),
        { action: pluginAction, spec: installRes?.result?.spec ?? existing.payload?.spec ?? null },
      )
      result = { ...installRes, action: pluginAction }
      if (!installRes?.ok) {
        overallOk = false
        verificationState = installRes?.transaction?.status === 'rolled_back'
          ? 'rolled_back'
          : (installRes?.transaction?.status === 'failed_recovery' ? 'failed_recovery' : 'failed')
        errorMessage = installRes?.message ?? `Gateway ${pluginAction} failed.`
      } else if (dryRun) {
        overallOk = true
        verificationState = 'preview'
      } else if (existing.payload?.restartAfter === false) {
        stages.restart = stageResult('skipped', 'Restart disabled by caller (restartAfter=false)')
        stages.verify = stageResult('skipped', 'Pending restart for new gateway code to activate')
        overallOk = true
        verificationState = 'installed_pending_restart'
        result = {
          ...result,
          pendingRestart: true,
          verificationState,
          message: `Gateway ${pluginAction} installed; restart required before runtime verification can complete.`,
        }
      } else {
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
        result = { ...result, restartResult: restartRes }
        if (!restartRes?.ok) {
          stages.restart = stageResult('failed', restartRes?.message ?? 'Instance restart returned failure', { code: restartRes?.code ?? 'RESTART_FAILED' })
          stages.verify = stageResult('skipped', 'Skipped because restart failed')
          overallOk = false
          verificationState = 'failed'
          errorMessage = `Gateway ${pluginAction} installed, but restarting instance failed: ${restartRes?.message ?? 'unknown error'}`
        } else {
          stages.restart = stageResult('ok', 'Instance restarted')
          const postStatus = await manager.getStatus(existing.instanceId, { ignoreTaskId: taskId })
          const effHealth = postStatus?.status?.underlyingHealthState ?? postStatus?.status?.healthState
          const healthy = effHealth === 'healthy'
          result = { ...result, postStatus: postStatus?.status ?? null }
          let versionCheckError = null
          if (healthy && postStatus?.profile?.profileDir) {
            const pkgRead = await readJsonSafe(join(postStatus.profile.profileDir, 'package.json'))
            if (pkgRead.exists && !pkgRead.error && pkgRead.value && typeof pkgRead.value === 'object') {
              const deps = { ...(pkgRead.value.optionalDependencies ?? {}), ...(pkgRead.value.dependencies ?? {}) }
              if (!('@xiaoxing/gateway' in deps)) {
                versionCheckError = 'Profile package.json is missing @xiaoxing/gateway after restart.'
              } else if (installRes?.result?.spec && typeof deps['@xiaoxing/gateway'] === 'string' && installRes.result.spec.includes('/archive/') && deps['@xiaoxing/gateway'] !== installRes.result.spec) {
                versionCheckError = `Installed @xiaoxing/gateway spec mismatch: expected ${installRes.result.spec}, found ${deps['@xiaoxing/gateway']}.`
              }
            }
            if (!versionCheckError && existing.payload?.version) {
              const modPkg = await readJsonSafe(join(postStatus.profile.profileDir, 'node_modules', '@xiaoxing', 'gateway', 'package.json'))
              if (modPkg.exists && !modPkg.error && modPkg.value?.version && modPkg.value.version !== existing.payload.version) {
                versionCheckError = `Target @xiaoxing/gateway version ${existing.payload.version} did not activate (found ${modPkg.value.version}).`
              }
            }
          }
          if (!healthy || versionCheckError) {
            const failMsg = versionCheckError ?? `Instance health after restart is "${effHealth}": ${postStatus?.status?.reason ?? 'unhealthy'}`
            stages.verify = stageResult('failed', failMsg)
            overallOk = false
            verificationState = 'failed'
            errorMessage = `Gateway ${pluginAction} restarted, but post-restart verification failed: ${failMsg}`
          } else {
            stages.verify = stageResult('ok', `Instance verified healthy after ${pluginAction}`)
            overallOk = true
            verificationState = 'verified_running'
          }
        }
      }
    } else if (existing.kind === 'repair_action') {
      result = await manager.applyDiagnosticRepair(existing.instanceId, existing.payload?.repairActionId, {
        caller: 'cli',
        dryRun,
        confirmed: true,
      })
      overallOk = Boolean(result?.ok)
      stages.repair = stageResult(overallOk ? 'ok' : 'failed', result?.message ?? '')
      verificationState = overallOk ? 'verified' : 'failed'
      if (!overallOk) errorMessage = result?.message ?? 'Repair action failed.'
    } else {
      throw new Error(`Unsupported one-shot task kind: ${existing.kind}`)
    }

    const succeeded = overallOk
    const settled = await store.updateTask(taskId, task => {
      task.status = succeeded ? 'succeeded' : 'failed'
      task.finishedAt = new Date().toISOString()
      task.stages = stages
      task.verificationState = verificationState
      task.result = result
      if (!succeeded) task.error = errorMessage ?? result?.message ?? 'Task execution returned failure.'
      task.logs.push(`[${task.finishedAt}] Finished with status=${task.status} (${verificationState}).`)
      return task
    })

    await store.appendEvent({
      level: succeeded ? 'info' : 'error',
      category: 'task',
      instanceId: existing.instanceId,
      action: `finish:${existing.kind}`,
      message: `One-shot task ${taskId} settled as ${settled.status}.`,
    })
    return { ok: succeeded, task: settled }
  } catch (error) {
    const errMsg = safeErrorMessage(error)
    const settled = await store.updateTask(taskId, task => {
      task.status = 'failed'
      task.finishedAt = new Date().toISOString()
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
  const res = await executeOneShotTask(opts)
  process.exit(res.ok ? 0 : 1)
}
