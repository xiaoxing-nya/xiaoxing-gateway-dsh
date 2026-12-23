/**
 * Profile-isolated persistent command override store.
 *
 * Persists only user overrides (`enabled`, `name`, `aliases`) keyed by stable
 * `commandKey` (`<pluginId>:<commandId>`). Never stores functions or runtime
 * handles, and preserves overrides when a contributing plugin is temporarily
 * disabled or uninstalled.
 *
 * @module @xiaoxing/gateway/lib/commands/config-store
 */

import { join, resolve } from 'node:path'
import { readJsonSafe, withFileLock, writeJsonAtomic } from '../../deploy/core/fs-atomic.mjs'
import { ERROR_CODES, GatewayError } from '../errors.js'
import { PROTOCOL_VERSION, validateAliases, validateCommandName } from './protocol.js'

export const COMMAND_CONFIG_SCHEMA_VERSION = 1

/**
 * Sanitize a DSH profile name into a safe single directory segment.
 * @param {string} profile
 * @returns {string}
 */
export function sanitizeProfileSegment(profile) {
  const raw = typeof profile === 'string' && profile.trim() ? profile.trim() : 'default'
  return raw.replace(/[^A-Za-z0-9._-]/gu, '_')
}

/**
 * Resolve the profile-isolated command config file path.
 * @param {string} dataDir
 * @param {string} profile
 * @returns {string}
 */
export function resolveCommandConfigPath(dataDir, profile) {
  return join(resolve(dataDir), 'profiles', sanitizeProfileSegment(profile), 'commands.json')
}

/**
 * Create an empty valid command config document.
 * @param {string} profile
 */
export function createEmptyCommandConfig(profile) {
  return {
    schemaVersion: COMMAND_CONFIG_SCHEMA_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    profile: sanitizeProfileSegment(profile),
    updatedAt: new Date().toISOString(),
    preferences: {
      allowPartialAliases: true,
      showImChannelDisclaimer: true,
    },
    overrides: {},
  }
}

/**
 * Validate a single persisted override record defensively.
 * @param {string} commandKey
 * @param {unknown} raw
 * @returns {{ enabled?: boolean, name?: string, aliases?: string[], updatedAt?: string }}
 */
function normalizeOverrideEntry(commandKey, raw) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new GatewayError(ERROR_CODES.INVALID_CONFIG, `Invalid command override entry for "${commandKey}"`)
  }
  const entry = {}
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      throw new GatewayError(ERROR_CODES.INVALID_CONFIG, `Override enabled for "${commandKey}" must be boolean`)
    }
    entry.enabled = raw.enabled
  }
  if (raw.name !== undefined) {
    entry.name = validateCommandName(raw.name, `override primary name for "${commandKey}"`)
  }
  if (raw.aliases !== undefined) {
    const comparePrimary = entry.name ?? '__unset_primary__'
    entry.aliases = [...validateAliases(raw.aliases, comparePrimary)]
  }
  if (typeof raw.updatedAt === 'string' && raw.updatedAt) {
    entry.updatedAt = raw.updatedAt
  }
  return entry
}

/**
 * Profile-scoped store for command user overrides and command preferences.
 */
export class CommandConfigStore {
  /**
   * @param {{ dataDir: string, profile: string }} options
   */
  constructor({ dataDir, profile }) {
    this.dataDir = resolve(dataDir)
    this.profile = sanitizeProfileSegment(profile)
    this.filePath = resolveCommandConfigPath(this.dataDir, this.profile)
    this.state = createEmptyCommandConfig(this.profile)
    this.loadError = null
  }

  /**
   * Load persisted configuration from disk. Corrupt JSON is captured in `this.loadError`
   * instead of crashing Host startup so diagnostics can offer snapshot recovery.
   */
  async load() {
    this.loadError = null
    const read = await readJsonSafe(this.filePath)
    if (!read.exists) {
      this.state = createEmptyCommandConfig(this.profile)
      return this.getSnapshot()
    }
    if (read.error) {
      this.loadError = {
        code: ERROR_CODES.INVALID_CONFIG,
        message: `Command configuration file is unreadable or corrupted: ${read.error.message}`,
        filePath: this.filePath,
      }
      this.state = createEmptyCommandConfig(this.profile)
      return this.getSnapshot()
    }
    const doc = read.value
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
      this.loadError = {
        code: ERROR_CODES.INVALID_CONFIG,
        message: 'Command configuration root must be a JSON object',
        filePath: this.filePath,
      }
      this.state = createEmptyCommandConfig(this.profile)
      return this.getSnapshot()
    }

    const base = createEmptyCommandConfig(this.profile)
    if (typeof doc.updatedAt === 'string') base.updatedAt = doc.updatedAt
    if (typeof doc.preferences === 'object' && doc.preferences !== null) {
      if (typeof doc.preferences.allowPartialAliases === 'boolean') {
        base.preferences.allowPartialAliases = doc.preferences.allowPartialAliases
      }
      if (typeof doc.preferences.showImChannelDisclaimer === 'boolean') {
        base.preferences.showImChannelDisclaimer = doc.preferences.showImChannelDisclaimer
      }
    }

    const overrides = {}
    if (typeof doc.overrides === 'object' && doc.overrides !== null && !Array.isArray(doc.overrides)) {
      for (const [key, value] of Object.entries(doc.overrides)) {
        try {
          const normalized = normalizeOverrideEntry(key, value)
          if (normalized.enabled !== undefined || normalized.name !== undefined || normalized.aliases !== undefined) {
            overrides[key] = normalized
          }
        } catch (err) {
          this.loadError = {
            code: ERROR_CODES.INVALID_CONFIG,
            message: `Skipped invalid override "${key}": ${err.message}`,
            filePath: this.filePath,
          }
        }
      }
    }
    base.overrides = overrides
    this.state = base
    return this.getSnapshot()
  }

  /**
   * Return a detached copy of current state.
   */
  getSnapshot() {
    return structuredClone(this.state)
  }

  /**
   * Read the explicit override for one commandKey, or `undefined` if following plugin defaults.
   * @param {string} commandKey
   */
  getOverride(commandKey) {
    const raw = this.state.overrides[commandKey]
    return raw ? structuredClone(raw) : undefined
  }

  /**
   * List all persisted override keys (including disabled/uninstalled plugins' saved overrides).
   * @returns {Record<string, { enabled?: boolean, name?: string, aliases?: string[], updatedAt?: string }>}
   */
  getAllOverrides() {
    return structuredClone(this.state.overrides)
  }

  /**
   * Read preferences.
   */
  getPreferences() {
    return structuredClone(this.state.preferences)
  }

  /**
   * Atomically update and persist preferences.
   * @param {{ allowPartialAliases?: boolean, showImChannelDisclaimer?: boolean }} patch
   */
  async savePreferences(patch) {
    return withFileLock(this.filePath, async () => {
      const next = structuredClone(this.state)
      if (patch.allowPartialAliases !== undefined) {
        if (typeof patch.allowPartialAliases !== 'boolean') {
          throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, 'allowPartialAliases must be boolean')
        }
        next.preferences.allowPartialAliases = patch.allowPartialAliases
      }
      if (patch.showImChannelDisclaimer !== undefined) {
        if (typeof patch.showImChannelDisclaimer !== 'boolean') {
          throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, 'showImChannelDisclaimer must be boolean')
        }
        next.preferences.showImChannelDisclaimer = patch.showImChannelDisclaimer
      }
      next.updatedAt = new Date().toISOString()
      await writeJsonAtomic(this.filePath, next)
      this.state = next
      this.loadError = null
      return this.getPreferences()
    })
  }

  /**
   * Persist one command's override entry (or delete it if empty).
   * @param {string} commandKey
   * @param {{ enabled?: boolean, name?: string, aliases?: string[] } | null} nextOverride
   */
  async setOverride(commandKey, nextOverride) {
    return withFileLock(this.filePath, async () => {
      const next = structuredClone(this.state)
      if (nextOverride === null || nextOverride === undefined) {
        delete next.overrides[commandKey]
      } else {
        const cleaned = {}
        if (nextOverride.enabled !== undefined) cleaned.enabled = nextOverride.enabled
        if (nextOverride.name !== undefined) cleaned.name = nextOverride.name
        if (nextOverride.aliases !== undefined) cleaned.aliases = [...nextOverride.aliases]
        if (Object.keys(cleaned).length === 0) {
          delete next.overrides[commandKey]
        } else {
          cleaned.updatedAt = new Date().toISOString()
          next.overrides[commandKey] = cleaned
        }
      }
      next.updatedAt = new Date().toISOString()
      await writeJsonAtomic(this.filePath, next)
      this.state = next
      this.loadError = null
      return this.getOverride(commandKey)
    })
  }

  /**
   * Persist multiple override mutations in one atomic write.
   * @param {Record<string, { enabled?: boolean, name?: string, aliases?: string[] } | null>} entries
   */
  async setOverridesBatch(entries) {
    return withFileLock(this.filePath, async () => {
      const next = structuredClone(this.state)
      const now = new Date().toISOString()
      for (const [commandKey, nextOverride] of Object.entries(entries)) {
        if (nextOverride === null || nextOverride === undefined) {
          delete next.overrides[commandKey]
        } else {
          const cleaned = {}
          if (nextOverride.enabled !== undefined) cleaned.enabled = nextOverride.enabled
          if (nextOverride.name !== undefined) cleaned.name = nextOverride.name
          if (nextOverride.aliases !== undefined) cleaned.aliases = [...nextOverride.aliases]
          if (Object.keys(cleaned).length === 0) {
            delete next.overrides[commandKey]
          } else {
            cleaned.updatedAt = now
            next.overrides[commandKey] = cleaned
          }
        }
      }
      next.updatedAt = now
      await writeJsonAtomic(this.filePath, next)
      this.state = next
      this.loadError = null
      return this.getSnapshot()
    })
  }
}
