/**
 * Persistent state store for Installations, Profiles, Instances, Transactions,
 * One-Shot External Tasks, Snapshots, Settings, and Redacted Audit Logs.
 *
 * Strictly separates:
 * - Installation (DSH program, mode, version, paths)
 * - Profile (DSH_HOME + profile directory, plugins, config)
 * - Instance (launch target binding one Installation + one Profile + autostart & desired state)
 *
 * Zero external dependencies.
 * @module deploy/core/state-store
 */

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathExists, readJsonSafe, withFileLock, writeJsonAtomic } from './fs-atomic.mjs'
import { sanitizeValue } from './redact.mjs'

export const STATE_SCHEMA_VERSION = 1

export const DEFAULT_MANAGER_SETTINGS = Object.freeze({
  schemaVersion: 1,
  autoUpgradeHost: false,
  autoUpgradePlugins: false,
  backupRetentionCount: 10,
  logRetentionLines: 500,
  redactPathsInReports: false,
  defaultOfflineDir: '',
})

/**
 * Resolve default manager state directory when none is passed explicitly.
 * @param {string} [explicitStateDir]
 * @returns {string}
 */
export function resolveDefaultStateDir(explicitStateDir) {
  if (typeof explicitStateDir === 'string' && explicitStateDir.trim()) {
    return resolve(explicitStateDir.trim())
  }
  if (typeof process.env.XIAOXING_GATEWAY_STATE_DIR === 'string' && process.env.XIAOXING_GATEWAY_STATE_DIR.trim()) {
    return resolve(process.env.XIAOXING_GATEWAY_STATE_DIR.trim())
  }
  const dshHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()
    ? resolve(process.env.DSH_HOME.trim())
    : join(homedir(), '.dsh')
  return join(dshHome, 'xiaoxing', 'gateway', 'manager')
}

function createEmptyRegistry() {
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    defaultInstanceId: null,
    installations: {},
    profiles: {},
    instances: {},
  }
}

/**
 * Durable JSON-file-backed store for the standalone manager and Host bridge.
 */
export class StateStore {
  /**
   * @param {string} [stateDir]
   */
  constructor(stateDir) {
    this.stateDir = resolveDefaultStateDir(stateDir)
    this.registryPath = join(this.stateDir, 'registry.json')
    this.settingsPath = join(this.stateDir, 'settings.json')
    this.transactionsDir = join(this.stateDir, 'transactions')
    this.tasksDir = join(this.stateDir, 'tasks')
    this.snapshotsDir = join(this.stateDir, 'snapshots')
    this.logsDir = join(this.stateDir, 'logs')
    this.eventsLogPath = join(this.logsDir, 'events.jsonl')
  }

  async ensureLayout() {
    await Promise.all([
      mkdir(this.stateDir, { recursive: true }),
      mkdir(this.transactionsDir, { recursive: true }),
      mkdir(this.tasksDir, { recursive: true }),
      mkdir(this.snapshotsDir, { recursive: true }),
      mkdir(this.logsDir, { recursive: true }),
    ])
  }

  async isInitialized() {
    return pathExists(this.registryPath)
  }

  async readRegistry() {
    const read = await readJsonSafe(this.registryPath)
    if (!read.exists) return createEmptyRegistry()
    if (read.error || typeof read.value !== 'object' || read.value === null) {
      const err = new Error(`Registry file corrupted at ${this.registryPath}: ${read.error?.message ?? 'invalid format'}`)
      err.code = 'INVALID_CONFIG'
      throw err
    }
    return {
      ...createEmptyRegistry(),
      ...read.value,
      installations: typeof read.value.installations === 'object' && read.value.installations ? read.value.installations : {},
      profiles: typeof read.value.profiles === 'object' && read.value.profiles ? read.value.profiles : {},
      instances: typeof read.value.instances === 'object' && read.value.instances ? read.value.instances : {},
    }
  }

  /**
   * Atomically mutate the registry under cross-process file lock.
   * @param {(reg: object) => object | Promise<object>} mutator
   */
  async mutateRegistry(mutator) {
    await this.ensureLayout()
    return withFileLock(this.registryPath, async () => {
      const current = await this.readRegistry()
      const next = await mutator(structuredClone(current))
      next.schemaVersion = STATE_SCHEMA_VERSION
      next.updatedAt = new Date().toISOString()
      await writeJsonAtomic(this.registryPath, next)
      return next
    })
  }

  async readSettings() {
    const read = await readJsonSafe(this.settingsPath)
    if (!read.exists || read.error || typeof read.value !== 'object' || read.value === null) {
      return { ...DEFAULT_MANAGER_SETTINGS }
    }
    return {
      ...DEFAULT_MANAGER_SETTINGS,
      ...read.value,
      // Enforce non-auto-upgrade defaults unless explicitly boolean.
      autoUpgradeHost: read.value.autoUpgradeHost === true,
      autoUpgradePlugins: read.value.autoUpgradePlugins === true,
    }
  }

  async saveSettings(patch) {
    await this.ensureLayout()
    return withFileLock(this.settingsPath, async () => {
      const current = await this.readSettings()
      const next = { ...current }
      if (typeof patch.autoUpgradeHost === 'boolean') next.autoUpgradeHost = patch.autoUpgradeHost
      if (typeof patch.autoUpgradePlugins === 'boolean') next.autoUpgradePlugins = patch.autoUpgradePlugins
      if (Number.isInteger(patch.backupRetentionCount) && patch.backupRetentionCount >= 1 && patch.backupRetentionCount <= 100) {
        next.backupRetentionCount = patch.backupRetentionCount
      }
      if (Number.isInteger(patch.logRetentionLines) && patch.logRetentionLines >= 50 && patch.logRetentionLines <= 10000) {
        next.logRetentionLines = patch.logRetentionLines
      }
      if (typeof patch.redactPathsInReports === 'boolean') next.redactPathsInReports = patch.redactPathsInReports
      if (typeof patch.defaultOfflineDir === 'string') next.defaultOfflineDir = patch.defaultOfflineDir.trim()
      next.updatedAt = new Date().toISOString()
      await writeJsonAtomic(this.settingsPath, next)
      return next
    })
  }

  // --- Transactions ---

  transactionPath(txId) {
    return join(this.transactionsDir, `${txId}.json`)
  }

  async saveTransaction(tx) {
    await this.ensureLayout()
    const payload = sanitizeValue({
      ...tx,
      updatedAt: new Date().toISOString(),
    })
    await writeJsonAtomic(this.transactionPath(tx.id), payload)
    return payload
  }

  async readTransaction(txId) {
    const read = await readJsonSafe(this.transactionPath(txId))
    return read.exists && !read.error ? read.value : null
  }

  async listTransactions(limit = 50) {
    if (!(await pathExists(this.transactionsDir))) return []
    const files = (await readdir(this.transactionsDir)).filter(f => f.endsWith('.json'))
    const items = []
    for (const file of files) {
      const read = await readJsonSafe(join(this.transactionsDir, file))
      if (read.exists && !read.error && read.value) items.push(read.value)
    }
    items.sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')))
    return items.slice(0, limit)
  }

  // --- One-Shot External Tasks ---

  taskPath(taskId) {
    return join(this.tasksDir, `${taskId}.json`)
  }

  async createTask(spec) {
    await this.ensureLayout()
    const taskId = spec.taskId ?? `task-${Date.now()}-${randomUUID().slice(0, 8)}`
    const task = sanitizeValue({
      taskId,
      kind: spec.kind,
      instanceId: spec.instanceId ?? null,
      payload: spec.payload ?? {},
      disruptionPreview: spec.disruptionPreview ?? null,
      status: 'queued',
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      holderPid: null,
      result: null,
      error: null,
      logs: [],
    })
    await writeJsonAtomic(this.taskPath(taskId), task)
    return task
  }

  async updateTask(taskId, mutator) {
    const path = this.taskPath(taskId)
    return withFileLock(path, async () => {
      const read = await readJsonSafe(path)
      if (!read.exists || read.error || !read.value) {
        const err = new Error(`Task not found: ${taskId}`)
        err.code = 'TASK_NOT_FOUND'
        throw err
      }
      const next = await mutator(structuredClone(read.value))
      const sanitized = sanitizeValue(next)
      await writeJsonAtomic(path, sanitized)
      return sanitized
    })
  }

  async getTask(taskId) {
    const read = await readJsonSafe(this.taskPath(taskId))
    return read.exists && !read.error ? read.value : null
  }

  async listTasks(limit = 30) {
    if (!(await pathExists(this.tasksDir))) return []
    const files = (await readdir(this.tasksDir)).filter(f => f.endsWith('.json'))
    const items = []
    for (const file of files) {
      const read = await readJsonSafe(join(this.tasksDir, file))
      if (read.exists && !read.error && read.value) items.push(read.value)
    }
    items.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
    return items.slice(0, limit)
  }

  // --- Snapshots ---

  snapshotDir(snapshotId) {
    return join(this.snapshotsDir, snapshotId)
  }

  async saveSnapshotMetadata(snapshotId, metadata) {
    const dir = this.snapshotDir(snapshotId)
    await mkdir(dir, { recursive: true })
    const payload = sanitizeValue({
      snapshotId,
      ...metadata,
      createdAt: metadata.createdAt ?? new Date().toISOString(),
    })
    await writeJsonAtomic(join(dir, 'metadata.json'), payload)
    return payload
  }

  async readSnapshotMetadata(snapshotId) {
    const read = await readJsonSafe(join(this.snapshotDir(snapshotId), 'metadata.json'))
    return read.exists && !read.error ? read.value : null
  }

  async listSnapshots(limit = 50) {
    if (!(await pathExists(this.snapshotsDir))) return []
    const entries = await readdir(this.snapshotsDir, { withFileTypes: true })
    const items = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const meta = await this.readSnapshotMetadata(entry.name)
      if (meta) items.push(meta)
    }
    items.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
    return items.slice(0, limit)
  }

  async pruneOldSnapshots(keepCount = 10) {
    const all = await this.listSnapshots(1000)
    if (all.length <= keepCount) return []
    const removed = []
    for (const old of all.slice(keepCount)) {
      await rm(this.snapshotDir(old.snapshotId), { recursive: true, force: true }).catch(() => {})
      removed.push(old.snapshotId)
    }
    return removed
  }

  // --- Redacted Audit Events ---

  async appendEvent(event) {
    await this.ensureLayout()
    const entry = sanitizeValue({
      id: `evt-${Date.now()}-${randomUUID().slice(0, 6)}`,
      timestamp: new Date().toISOString(),
      level: event.level ?? 'info',
      category: event.category ?? 'gateway',
      instanceId: event.instanceId ?? null,
      action: event.action ?? 'event',
      message: event.message ?? '',
      ...(event.details !== undefined ? { details: event.details } : {}),
    })
    await appendFile(this.eventsLogPath, `${JSON.stringify(entry)}\n`, 'utf8')
    return entry
  }

  async readEvents({ limit = 100, instanceId = null, category = null } = {}) {
    if (!(await pathExists(this.eventsLogPath))) return []
    const raw = await readFile(this.eventsLogPath, 'utf8')
    const lines = raw.split(/\r?\n/u).filter(Boolean)
    const parsed = []
    for (const line of lines) {
      try {
        const obj = JSON.parse(line)
        if (instanceId && obj.instanceId && obj.instanceId !== instanceId) continue
        if (category && obj.category !== category) continue
        parsed.push(obj)
      } catch {}
    }
    return parsed.slice(-limit).reverse()
  }
}
