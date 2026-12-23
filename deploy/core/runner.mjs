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
    if (existing.kind === 'restart_instance') {
      result = await manager.restartInstance(existing.instanceId, { dryRun })
    } else if (existing.kind === 'stop_instance') {
      result = await manager.stopInstance(existing.instanceId, { dryRun })
    } else if (existing.kind === 'gateway_self_update') {
      result = await manager.manageXiaoxingPlugin({
        action: 'update',
        packageName: '@xiaoxing/gateway',
        spec: existing.payload?.spec,
        manifestPath: existing.payload?.manifestPath,
        offlineDir: existing.payload?.offlineDir,
        instanceId: existing.instanceId,
        dryRun,
      })
      if (result.ok && !dryRun && existing.payload?.restartAfter !== false) {
        const restartRes = await manager.restartInstance(existing.instanceId, { dryRun })
        result = { ...result, restartResult: restartRes }
      }
    } else if (existing.kind === 'repair_action') {
      result = await manager.applyDiagnosticRepair(existing.instanceId, existing.payload?.repairActionId, {
        caller: 'cli',
        dryRun,
        confirmed: true,
      })
    } else {
      throw new Error(`Unsupported one-shot task kind: ${existing.kind}`)
    }

    const succeeded = Boolean(result?.ok)
    const settled = await store.updateTask(taskId, task => {
      task.status = succeeded ? 'succeeded' : 'failed'
      task.finishedAt = new Date().toISOString()
      task.result = result
      if (!succeeded) task.error = result?.message ?? 'Task execution returned failure.'
      task.logs.push(`[${task.finishedAt}] Finished with status=${task.status}.`)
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
