/**
 * Transactional update, scoped pre-change snapshot, power-loss interruption
 * detection, and safe rollback engine.
 *
 * Strictly enforces handoff §5:
 * - Pipeline: compatibility -> checksum -> scoped snapshot -> lock & journal
 *   -> apply -> hot-apply/restart -> health verify -> commit or rollback.
 * - Detects interrupted/power-lost transactions on next run.
 * - Never overwrites user data (sessions, workspaces, personas, credentials,
 *   unrelated configs) during rollback.
 * - Blocks unsafe rollback across irreversible migrations and preserves the scene.
 *
 * @module deploy/core/transactions
 */

import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { isPidAlive, pathExists, restoreScopedFiles, snapshotScopedFiles, withFileLock } from './fs-atomic.mjs'
import { safeErrorMessage } from './redact.mjs'

/**
 * Create a scoped snapshot of allowed config/program files before a mutating operation.
 * Refuses protected user-data paths automatically.
 *
 * @param {import('./state-store.mjs').StateStore} store
 * @param {{
 *   scope: string,
 *   targetRoot: string,
 *   relativePaths: string[],
 *   reason: string,
 *   instanceId?: string | null,
 *   installationId?: string | null,
 *   irreversibleAfter?: boolean,
 *   metadata?: Record<string, unknown>,
 * }} options
 */
export async function createScopedSnapshot(store, options) {
  const snapshotId = `snap-${Date.now()}-${randomUUID().slice(0, 8)}`
  const snapDir = store.snapshotDir(snapshotId)
  const filesDir = join(snapDir, 'files')
  const copyResult = await snapshotScopedFiles(options.targetRoot, filesDir, options.relativePaths)
  const meta = await store.saveSnapshotMetadata(snapshotId, {
    scope: options.scope,
    targetRoot: options.targetRoot,
    reason: options.reason,
    instanceId: options.instanceId ?? null,
    installationId: options.installationId ?? null,
    irreversibleAfter: Boolean(options.irreversibleAfter),
    copiedFiles: copyResult.copied,
    missingFiles: copyResult.missing,
    skippedProtected: copyResult.skippedProtected,
    ...(options.metadata ? { metadata: options.metadata } : {}),
  })
  const settings = await store.readSettings()
  await store.pruneOldSnapshots(settings.backupRetentionCount)
  return meta
}

/**
 * Safely restore a scoped snapshot into its target root.
 * Blocks if marked `irreversibleAfter: true` unless force-migrated manually (we never bypass!).
 * Never deletes or overwrites protected user data or unrelated files.
 *
 * @param {import('./state-store.mjs').StateStore} store
 * @param {string} snapshotId
 * @param {{ dryRun?: boolean }} [options]
 */
export async function restoreScopedSnapshot(store, snapshotId, { dryRun = false } = {}) {
  const meta = await store.readSnapshotMetadata(snapshotId)
  if (!meta) {
    const err = new Error(`Snapshot not found: ${snapshotId}`)
    err.code = 'SNAPSHOT_NOT_FOUND'
    throw err
  }
  if (meta.irreversibleAfter) {
    const err = new Error(`Rollback blocked: snapshot "${snapshotId}" precedes an irreversible data/schema migration. Preserving current state to prevent corruption.`)
    err.code = 'IRREVERSIBLE_MIGRATION'
    throw err
  }
  const filesDir = join(store.snapshotDir(snapshotId), 'files')
  if (!(await pathExists(filesDir))) {
    const err = new Error(`Snapshot files directory missing for "${snapshotId}"; cannot safely restore.`)
    err.code = 'SNAPSHOT_CORRUPT'
    throw err
  }
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      snapshotId,
      targetRoot: meta.targetRoot,
      wouldRestore: meta.copiedFiles ?? [],
      skippedProtected: meta.skippedProtected ?? [],
    }
  }
  const res = await restoreScopedFiles(filesDir, meta.targetRoot, meta.copiedFiles ?? [])
  return {
    ok: true,
    dryRun: false,
    snapshotId,
    targetRoot: meta.targetRoot,
    restored: res.restored,
    skippedProtected: res.skippedProtected,
  }
}

/**
 * Execute one full journaled transaction with automatic rollback on apply or health-check failure.
 *
 * @param {import('./state-store.mjs').StateStore} store
 * @param {{
 *   kind: string,
 *   instanceId?: string | null,
 *   installationId?: string | null,
 *   lockKey?: string,
 *   snapshotSpec?: { scope: string, targetRoot: string, relativePaths: string[], reason: string, metadata?: Record<string, unknown> } | null,
 *   irreversibleMigration?: boolean,
 *   dryRun?: boolean,
 *   preCheck?: () => Promise<{ ok: boolean, message?: string, details?: unknown }>,
 *   apply: (tx: object) => Promise<unknown>,
 *   verify?: (applyResult: unknown, tx: object) => Promise<{ ok: boolean, message?: string, details?: unknown }>,
 *   onRollback?: (tx: object) => Promise<void>,
 * }} spec
 */
export async function runTransaction(store, spec) {
  await store.ensureLayout()
  const txId = `tx-${Date.now()}-${randomUUID().slice(0, 8)}`
  const lockPath = join(store.transactionsDir, `${spec.lockKey ?? spec.instanceId ?? spec.installationId ?? 'global'}.txlock`)

  if (spec.dryRun) {
    const pre = spec.preCheck ? await spec.preCheck() : { ok: true }
    return {
      ok: pre.ok,
      dryRun: true,
      txId,
      kind: spec.kind,
      preCheck: pre,
      snapshotScope: spec.snapshotSpec?.relativePaths ?? [],
    }
  }

  return withFileLock(lockPath, async () => {
    const tx = {
      id: txId,
      kind: spec.kind,
      instanceId: spec.instanceId ?? null,
      installationId: spec.installationId ?? null,
      holderPid: process.pid,
      status: 'in_progress',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      snapshotId: null,
      irreversibleMigration: Boolean(spec.irreversibleMigration),
      steps: [],
      result: null,
      error: null,
    }

    const recordStep = async (step, status, detail = '') => {
      tx.steps.push({ step, status, detail, at: new Date().toISOString() })
      await store.saveTransaction(tx)
    }

    await store.saveTransaction(tx)

    // 1. Pre-check (compatibility / checksum)
    if (spec.preCheck) {
      const pre = await spec.preCheck()
      if (!pre.ok) {
        tx.status = 'failed_precheck'
        tx.error = pre.message ?? 'Pre-check failed'
        tx.finishedAt = new Date().toISOString()
        await recordStep('pre_check', 'failed', tx.error)
        return { ok: false, transaction: tx, code: pre.code ?? 'PRECHECK_FAILED', preCheck: pre, message: tx.error, details: pre.details }
      }
      await recordStep('pre_check', 'ok', pre.message ?? 'passed')
    }

    // 2. Scoped pre-change snapshot
    if (spec.snapshotSpec) {
      const snap = await createScopedSnapshot(store, {
        ...spec.snapshotSpec,
        instanceId: spec.instanceId ?? null,
        installationId: spec.installationId ?? null,
        irreversibleAfter: Boolean(spec.irreversibleMigration),
      })
      if (spec.skipEmptySnapshot && Array.isArray(snap.copiedFiles) && snap.copiedFiles.length === 0) {
        await rm(store.snapshotDir(snap.snapshotId), { recursive: true, force: true }).catch(() => {})
        tx.snapshotId = null
        await recordStep('snapshot', 'skipped', 'No existing target config files to snapshot before initial creation')
      } else {
        tx.snapshotId = snap.snapshotId
        await recordStep('snapshot', 'ok', `${snap.snapshotId} (${snap.copiedFiles.length} file(s))`)
      }
    }

    // 3. Apply mutation + health verification
    let applyResult
    try {
      await recordStep('apply', 'started')
      applyResult = await spec.apply(tx)
      await recordStep('apply', 'ok')

      if (spec.verify) {
        const verdict = await spec.verify(applyResult, tx)
        if (!verdict.ok) {
          throw Object.assign(new Error(verdict.message ?? 'Post-apply health verification failed'), {
            code: 'HEALTH_CHECK_FAILED',
            details: verdict.details,
          })
        }
        await recordStep('verify', 'ok', verdict.message ?? 'healthy')
      }

      tx.status = 'committed'
      tx.result = applyResult ?? null
      tx.finishedAt = new Date().toISOString()
      await store.saveTransaction(tx)
      await store.appendEvent({
        level: 'info',
        category: 'transaction',
        instanceId: tx.instanceId,
        action: tx.kind,
        message: `Transaction ${tx.id} committed.`,
      })
      return { ok: true, transaction: tx, result: applyResult }
    } catch (error) {
      tx.error = safeErrorMessage(error)
      await recordStep('failure', 'error', tx.error)

      // 4. Safe automatic rollback (unless irreversible migration)
      if (tx.irreversibleMigration) {
        tx.status = 'failed_recovery'
        tx.finishedAt = new Date().toISOString()
        await recordStep('rollback', 'blocked', 'Irreversible migration flagged; scene preserved without rollback.')
        await store.appendEvent({
          level: 'error',
          category: 'transaction',
          instanceId: tx.instanceId,
          action: `${tx.kind}:rollback-blocked`,
          message: `Transaction ${tx.id} failed and rollback was blocked by irreversible migration flag.`,
        })
        return {
          ok: false,
          code: 'IRREVERSIBLE_MIGRATION',
          message: `${tx.error}. Automatic rollback blocked because migration is irreversible; scene preserved.`,
          transaction: tx,
        }
      }

      try {
        // R2-07 strict rollback order:
        // 1. Stop broken version & restore program artifact (onRollbackBeforeSnapshot or legacy onRollback)
        // 2. Restore scoped config snapshot BEFORE restarting previous version (never touches user data!)
        // 3. Restart restored previous version & verify health (onRollbackAfterSnapshot)
        if (spec.onRollbackBeforeSnapshot) {
          await spec.onRollbackBeforeSnapshot(tx)
        } else if (spec.onRollback && !spec.onRollbackAfterSnapshot) {
          await spec.onRollback(tx)
        }
        if (tx.snapshotId) {
          await restoreScopedSnapshot(store, tx.snapshotId)
        }
        if (spec.onRollbackAfterSnapshot) {
          await spec.onRollbackAfterSnapshot(tx)
        }
        tx.status = 'rolled_back'
        tx.finishedAt = new Date().toISOString()
        await recordStep('rollback', 'ok', tx.snapshotId ? `Restored ${tx.snapshotId}` : 'Hook rolled back')
        await store.appendEvent({
          level: 'warn',
          category: 'transaction',
          instanceId: tx.instanceId,
          action: `${tx.kind}:rolled-back`,
          message: `Transaction ${tx.id} rolled back cleanly after error: ${tx.error}`,
        })
        return {
          ok: false,
          code: error?.code ?? 'TRANSACTION_ROLLED_BACK',
          message: `${tx.error} (rolled back to pre-change state)`,
          transaction: tx,
        }
      } catch (rollbackError) {
        tx.status = 'failed_recovery'
        tx.finishedAt = new Date().toISOString()
        const rbMsg = safeErrorMessage(rollbackError)
        await recordStep('rollback', 'failed', rbMsg)
        return {
          ok: false,
          code: 'RECOVERY_FAILED',
          message: `Operation failed (${tx.error}) and automatic rollback could not complete (${rbMsg}); scene preserved for manual inspection.`,
          transaction: tx,
        }
      }
    }
  }, { ownerTag: txId })
}

/**
 * Detect transactions left in `in_progress` by a dead process (power loss / crash).
 * @param {import('./state-store.mjs').StateStore} store
 */
export async function detectInterruptedTransactions(store) {
  const all = await store.listTransactions(100)
  const interrupted = []
  for (const tx of all) {
    if (tx.status !== 'in_progress') continue
    // A transaction held by this live process is actively running, never a dead/power-lost interruption!
    if (tx.holderPid === process.pid) continue
    const alive = Number.isInteger(tx.holderPid) && isPidAlive(tx.holderPid)
    if (!alive) {
      interrupted.push(tx)
    }
  }
  return interrupted
}

/**
 * Recover one interrupted transaction by restoring its pre-change scoped snapshot,
 * or safely preserving the scene if the snapshot is missing or the migration was irreversible.
 *
 * @param {import('./state-store.mjs').StateStore} store
 * @param {string} txId
 * @param {{ dryRun?: boolean }} [options]
 */
export async function recoverInterruptedTransaction(store, txId, { dryRun = false } = {}) {
  const tx = await store.readTransaction(txId)
  if (!tx) {
    const err = new Error(`Transaction not found: ${txId}`)
    err.code = 'TRANSACTION_NOT_FOUND'
    throw err
  }
  if (tx.status !== 'in_progress' && tx.status !== 'failed_recovery') {
    return { ok: true, alreadySettled: true, transaction: tx }
  }
  if (tx.irreversibleMigration) {
    return {
      ok: false,
      code: 'IRREVERSIBLE_MIGRATION',
      message: `Interrupted transaction ${tx.id} involved an irreversible migration; scene preserved for manual recovery.`,
      transaction: tx,
    }
  }
  if (!tx.snapshotId) {
    if (!dryRun) {
      tx.status = 'failed_recovery'
      tx.finishedAt = new Date().toISOString()
      tx.steps.push({ step: 'recover', status: 'preserved', detail: 'No pre-change snapshot recorded; scene preserved.', at: tx.finishedAt })
      await store.saveTransaction(tx)
    }
    return {
      ok: false,
      code: 'NO_SNAPSHOT',
      message: `Interrupted transaction ${tx.id} has no pre-change snapshot; preserving current files instead of guessing.`,
      transaction: tx,
    }
  }

  const restoreRes = await restoreScopedSnapshot(store, tx.snapshotId, { dryRun })
  if (dryRun) {
    return { ok: true, dryRun: true, transaction: tx, preview: restoreRes }
  }
  tx.status = 'rolled_back'
  tx.finishedAt = new Date().toISOString()
  tx.steps.push({ step: 'recover', status: 'ok', detail: `Recovered from interruption using ${tx.snapshotId}`, at: tx.finishedAt })
  await store.saveTransaction(tx)
  await store.appendEvent({
    level: 'warn',
    category: 'transaction',
    instanceId: tx.instanceId,
    action: 'recover-interrupted',
    message: `Recovered interrupted transaction ${tx.id} using snapshot ${tx.snapshotId}.`,
  })
  return { ok: true, transaction: tx, restore: restoreRes }
}
