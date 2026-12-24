/**
 * XiaoxingCommandsService — Gateway Command Contribution Registry (Protocol v1).
 *
 * Responsibilities:
 * - Accept command contributions from verified Host business plugin contexts.
 * - Register effective primary names and pure aliases into DSH native `ctx.commands`.
 * - Hold real native disposers; guarantee zero residue on provider unload, disable, or gateway reload.
 * - Never overwrite or unregister DSH built-in or third-party native commands.
 * - Distinguish contribution acceptance vs native registration activation.
 * - Detect global conflicts, live agent-scoped shadowing, and clearly surface IM local-interception opacity.
 * - Preserve existing working native definitions whenever a rename/update fails validation or conflicts.
 * - Persist per-profile overrides cleanly without ever storing handler functions.
 *
 * @module @xiaoxing/gateway/lib/commands/registry
 */

import { ERROR_CODES, GatewayError, redactText, safeErrorMessage } from '../errors.js'
import { CommandConfigStore } from './config-store.js'
import {
  COMMANDS_CHANGED_EVENT,
  PROTOCOL_VERSION,
  makeAliasDefinitionId,
  makePrimaryDefinitionId,
  normalizeContribution,
  parseGatewayDefinitionId,
  validateAliases,
  validateCommandName,
  verifyProviderContext,
} from './protocol.js'

/** Synthetic probe agent used only to query the global layer of native `ctx.commands`. */
const GLOBAL_PROBE_AGENT = Object.freeze({ id: '__xiaoxing_gateway_global_probe__' })

/**
 * Wrap a plugin's command handler to preserve native DSH invocation semantics
 * (arguments, rawInput, attachments, cancellation) while enforcing error
 * sanitization so secrets never leak into user-visible command responses.
 *
 * @param {object} normalized - normalized Protocol v1 contribution.
 * @returns {(invocation: object) => Promise<object>}
 */
function wrapCommandHandler(normalized) {
  return async function xiaoxingManagedCommandHandler(invocation) {
    if (invocation?.signal?.aborted) {
      const reason = invocation.signal.reason
      throw reason instanceof Error ? reason : new Error(typeof reason === 'string' ? reason : 'command aborted')
    }
    try {
      const raw = await normalized.handler(invocation)
      if (typeof raw !== 'object' || raw === null || (raw.kind !== 'success' && raw.kind !== 'error')) {
        return {
          kind: 'error',
          text: `Command "${normalized.commandKey}" returned an invalid result shape.`,
        }
      }
      if (raw.kind === 'error') {
        const sanitized = redactText(typeof raw.text === 'string' && raw.text.trim() ? raw.text : 'Command failed.')
        return { kind: 'error', text: sanitized }
      }
      return {
        kind: 'success',
        ...(raw.text !== undefined ? { text: redactText(String(raw.text)) } : {}),
        ...(raw.sourceEventSeq !== undefined ? { sourceEventSeq: raw.sourceEventSeq } : {}),
      }
    } catch (error) {
      if (invocation?.signal?.aborted) {
        throw error
      }
      return {
        kind: 'error',
        text: `Command failed: ${safeErrorMessage(error)}`,
      }
    }
  }
}

/**
 * Gateway-owned command coordination service (`ctx.xiaoxingCommands`).
 */
export class XiaoxingCommandsService {
  /**
   * @param {{
   *   dataDir: string,
   *   profile: string,
   *   getNativeCommands: () => object | undefined,
   *   getLiveAgents?: () => readonly object[],
   *   emitChanged?: (summary: object) => void,
   *   log?: (level: string, message: string) => void,
   * }} options
   */
  constructor({ dataDir, profile, getNativeCommands, getLiveAgents, emitChanged, log }) {
    this.protocolVersion = PROTOCOL_VERSION
    this.profile = profile
    this.store = new CommandConfigStore({ dataDir, profile })
    this.getNativeCommands = getNativeCommands
    this.getLiveAgents = typeof getLiveAgents === 'function' ? getLiveAgents : () => []
    this.emitChanged = typeof emitChanged === 'function' ? emitChanged : () => {}
    this.log = typeof log === 'function' ? log : () => {}

    /** @type {Map<string, object>} commandKey -> internal record */
    this.records = new Map()
    /** @type {Map<string, { commandKey: string, isAlias: boolean, definitionId: string, dispose: () => void }>} registeredName -> live native handle */
    this.ownedNativeNames = new Map()
    this.initialized = false
    this.disposed = false
    this.reconcilingNative = false
  }

  /**
   * Load persisted profile configuration and reconcile any already-contributed commands.
   */
  async initialize() {
    if (this.disposed) return
    await this.store.load()
    this.initialized = true
    this.reconcileAll()
  }

  /**
   * Contribute one command definition from a verified Host business plugin context.
   *
   * Supports two signatures:
   * - `contribute(providerCtx, definition)` (infers `pluginId` from verified Cordis fiber)
   * - `contribute(providerCtx, pluginId, definition)` (verifies `pluginId` matches fiber when present)
   *
   * @param {object} providerCtx
   * @param {string | object} pluginIdOrDefinition
   * @param {object} [maybeDefinition]
   * @returns {() => void} idempotent disposer that unregisters this contribution and all its native handles.
   */
  contribute(providerCtx, pluginIdOrDefinition, maybeDefinition) {
    if (this.disposed) {
      throw new GatewayError(ERROR_CODES.OPERATION_FAILED, 'xiaoxingCommands service has been disposed')
    }
    const declaredPluginId = typeof pluginIdOrDefinition === 'string' ? pluginIdOrDefinition : undefined
    const rawDefinition = typeof pluginIdOrDefinition === 'string' ? maybeDefinition : pluginIdOrDefinition
    const verified = verifyProviderContext(providerCtx, declaredPluginId)
    const { normalized, unknownFields, warnings } = normalizeContribution(verified.pluginId, rawDefinition)

    if (this.records.has(normalized.commandKey)) {
      throw new GatewayError(
        ERROR_CODES.DUPLICATE_COMMAND_ID,
        `Command "${normalized.commandKey}" is already contributed; use updateContribution() or dispose the previous registration first`,
        { details: { commandKey: normalized.commandKey } },
      )
    }

    const record = {
      commandKey: normalized.commandKey,
      pluginId: normalized.pluginId,
      commandId: normalized.id,
      verifiedByFiber: verified.verifiedByFiber,
      providerCtx: verified.ctx,
      definition: normalized,
      unknownFields,
      warnings,
      contributionState: 'accepted',
      registrationState: 'pending',
      activePrimaryName: null,
      activeAliases: [],
      conflicts: [],
      handles: new Map(), // registeredName -> { dispose, definitionId, isAlias }
      disposed: false,
      providerEffectDispose: null,
    }

    this.records.set(record.commandKey, record)

    let released = false
    const dispose = () => {
      if (released) return
      released = true
      this._removeRecord(record)
    }

    // Bind contribution lifetime to the contributing plugin's Cordis context.
    try {
      const effectDispose = verified.ctx.effect(() => () => {
        dispose()
      }, `xiaoxing-commands:${record.commandKey}`)
      if (typeof effectDispose === 'function') {
        record.providerEffectDispose = effectDispose
      }
    } catch (error) {
      this.records.delete(record.commandKey)
      throw new GatewayError(
        ERROR_CODES.INVALID_PROVIDER,
        `Failed to bind command contribution to provider context: ${safeErrorMessage(error)}`,
        { cause: error },
      )
    }

    this._reconcileRecord(record)
    this._notifyChange('contribute', record.commandKey)
    return dispose
  }

  /**
   * Contribute multiple commands atomically for one provider: if any definition fails validation
   * or duplicates an ID, none of the batch are left behind.
   *
   * @param {object} providerCtx
   * @param {string | readonly object[]} pluginIdOrDefinitions
   * @param {readonly object[]} [maybeDefinitions]
   * @returns {() => void} idempotent disposer for the entire batch.
   */
  contributeMany(providerCtx, pluginIdOrDefinitions, maybeDefinitions) {
    const declaredPluginId = typeof pluginIdOrDefinitions === 'string' ? pluginIdOrDefinitions : undefined
    const definitions = typeof pluginIdOrDefinitions === 'string' ? maybeDefinitions : pluginIdOrDefinitions
    if (!Array.isArray(definitions)) {
      throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, 'contributeMany expects an array of command definitions')
    }
    const disposers = []
    try {
      for (const def of definitions) {
        const d = declaredPluginId !== undefined
          ? this.contribute(providerCtx, declaredPluginId, def)
          : this.contribute(providerCtx, def)
        disposers.push(d)
      }
    } catch (error) {
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        try { disposers[i]() } catch {}
      }
      throw error
    }
    let released = false
    return () => {
      if (released) return
      released = true
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        try { disposers[i]() } catch {}
      }
    }
  }

  /**
   * Update an already-contributed command definition atomically without losing the previous
   * working registration if the candidate definition is invalid.
   *
   * @param {object} providerCtx
   * @param {string | object} pluginIdOrDefinition
   * @param {object} [maybeDefinition]
   */
  updateContribution(providerCtx, pluginIdOrDefinition, maybeDefinition) {
    if (this.disposed) {
      throw new GatewayError(ERROR_CODES.OPERATION_FAILED, 'xiaoxingCommands service has been disposed')
    }
    const declaredPluginId = typeof pluginIdOrDefinition === 'string' ? pluginIdOrDefinition : undefined
    const rawDefinition = typeof pluginIdOrDefinition === 'string' ? maybeDefinition : pluginIdOrDefinition
    const verified = verifyProviderContext(providerCtx, declaredPluginId)
    const { normalized, unknownFields, warnings } = normalizeContribution(verified.pluginId, rawDefinition)

    const existing = this.records.get(normalized.commandKey)
    if (!existing) {
      throw new GatewayError(
        ERROR_CODES.COMMAND_NOT_FOUND,
        `Cannot update unknown command contribution "${normalized.commandKey}"`,
      )
    }
    if (existing.providerCtx !== verified.ctx) {
      throw new GatewayError(
        ERROR_CODES.IMPERSONATION_DENIED,
        `Command "${normalized.commandKey}" can only be updated by the context that contributed it`,
      )
    }

    existing.definition = normalized
    existing.unknownFields = unknownFields
    existing.warnings = warnings
    this._reconcileRecord(existing)
    this._notifyChange('update', existing.commandKey)
    return this.getCommandView(existing.commandKey)
  }

  /**
   * Handle an external native `commands/change` notification safely without re-entrancy loops.
   * Refreshes conflict/shadow visibility and retries pending conflicted definitions if names freed up.
   */
  handleNativeCommandsChanged() {
    if (this.disposed || this.reconcilingNative) return
    for (const record of this.records.values()) {
      if (record.registrationState === 'conflict' || record.registrationState === 'partially_active' || record.registrationState === 'native_unavailable') {
        this._reconcileRecord(record)
      }
    }
    this._notifyChange('native-change', null)
  }

  /**
   * Rebuild ONLY gateway-managed native command definitions from current contributions and persisted config.
   * Never touches DSH built-in or third-party native commands.
   */
  rebuildManagedRegistrations() {
    if (this.disposed) return { rebuilt: 0, active: 0, conflicts: 0 }
    this.reconcilingNative = true
    try {
      for (const record of this.records.values()) {
        this._disposeRecordNativeHandles(record)
      }
      for (const record of this.records.values()) {
        this._reconcileRecord(record)
      }
    } finally {
      this.reconcilingNative = false
    }
    this._notifyChange('rebuild', null)
    const views = this.listCommands()
    return {
      rebuilt: views.filter(v => v.contributionState === 'accepted').length,
      active: views.filter(v => v.registrationState === 'active' || v.registrationState === 'partially_active').length,
      conflicts: views.filter(v => v.conflicts.length > 0).length,
    }
  }

  /**
   * Reconcile every accepted contribution against current config and native registry.
   */
  reconcileAll() {
    if (this.disposed) return
    this.reconcilingNative = true
    try {
      for (const record of this.records.values()) {
        this._reconcileRecord(record)
      }
    } finally {
      this.reconcilingNative = false
    }
  }

  /**
   * Configure user overrides (`enabled`, `name`, `aliases`) for one command.
   *
   * Guarantees:
   * - Validates name/aliases syntax strictly (no leading `/`, no arguments).
   * - Rejects primary rename conflicts BEFORE tearing down the existing working command.
   * - On partial alias conflict (when `allowPartialAliases` is true), keeps primary + valid aliases
   *   and returns exact `aliasConflicts` metadata; when `allowPartialAliases` is false, rejects atomically.
   * - Persists overrides cleanly per profile; works even for orphaned persisted overrides when configured carefully.
   *
   * @param {string} commandKey
   * @param {{ enabled?: boolean, name?: string | null, aliases?: string[] | null, allowPartialAliases?: boolean }} patch
   */
  async configureCommand(commandKey, patch) {
    if (typeof commandKey !== 'string' || !commandKey.includes(':')) {
      throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, `Invalid commandKey ${JSON.stringify(commandKey)}`)
    }
    if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
      throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, 'Command configuration patch must be an object')
    }

    const record = this.records.get(commandKey)
    const existingOverride = this.store.getOverride(commandKey)
    if (!record && !existingOverride) {
      throw new GatewayError(ERROR_CODES.COMMAND_NOT_FOUND, `Command "${commandKey}" is not registered and has no saved configuration`)
    }

    const prevOverride = existingOverride ? structuredClone(existingOverride) : null
    const nextOverride = existingOverride ? structuredClone(existingOverride) : {}

    if (patch.enabled !== undefined) {
      if (patch.enabled === null) delete nextOverride.enabled
      else if (typeof patch.enabled === 'boolean') nextOverride.enabled = patch.enabled
      else throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, 'enabled must be boolean or null')
    }

    const defaultPrimary = record ? record.definition.name : undefined
    const defaultAliases = record ? [...record.definition.aliases] : []

    if (patch.name !== undefined) {
      if (patch.name === null || patch.name === '') {
        delete nextOverride.name
      } else {
        const validatedPrimary = validateCommandName(patch.name, 'primary command name')
        if (defaultPrimary !== undefined && validatedPrimary === defaultPrimary) {
          delete nextOverride.name
        } else {
          nextOverride.name = validatedPrimary
        }
      }
    }

    const candidatePrimary = nextOverride.name ?? defaultPrimary

    if (patch.aliases !== undefined) {
      if (patch.aliases === null) {
        delete nextOverride.aliases
      } else {
        const validatedAliases = [...validateAliases(patch.aliases, candidatePrimary ?? '__unset__')]
        if (record && arraysEqual(validatedAliases, defaultAliases)) {
          delete nextOverride.aliases
        } else {
          nextOverride.aliases = validatedAliases
        }
      }
    } else if (candidatePrimary !== undefined && Array.isArray(nextOverride.aliases) && nextOverride.aliases.includes(candidatePrimary)) {
      // Remove the new primary name from explicit aliases if the user promoted an alias to primary.
      nextOverride.aliases = nextOverride.aliases.filter(a => a !== candidatePrimary)
    }

    const effectiveEnabled = nextOverride.enabled !== undefined ? nextOverride.enabled : (record ? record.definition.defaultEnabled : false)
    const effectivePrimary = candidatePrimary
    const effectiveAliases = nextOverride.aliases !== undefined
      ? nextOverride.aliases.filter(a => a !== effectivePrimary)
      : defaultAliases.filter(a => a !== effectivePrimary)

    const allowPartialAliases = typeof patch.allowPartialAliases === 'boolean'
      ? patch.allowPartialAliases
      : this.store.getPreferences().allowPartialAliases

    // Pre-flight conflict check BEFORE disposing any currently active handles!
    if (record && effectiveEnabled) {
      const nativeCommands = this.getNativeCommands()
      if (nativeCommands !== undefined) {
        const primaryConflict = this._checkNameConflict(effectivePrimary, record.commandKey, nativeCommands)
        if (primaryConflict) {
          throw new GatewayError(
            ERROR_CODES.NAME_CONFLICT,
            `Cannot use "/${effectivePrimary}" for "${commandKey}": ${primaryConflict.reason}`,
            { details: { commandKey, conflict: primaryConflict } },
          )
        }
        const aliasConflicts = []
        for (const alias of effectiveAliases) {
          const c = this._checkNameConflict(alias, record.commandKey, nativeCommands)
          if (c) aliasConflicts.push(c)
        }
        if (aliasConflicts.length > 0 && !allowPartialAliases) {
          throw new GatewayError(
            ERROR_CODES.NAME_CONFLICT,
            `Alias conflict(s) for "${commandKey}": ${aliasConflicts.map(c => `/${c.name}`).join(', ')}`,
            { details: { commandKey, aliasConflicts } },
          )
        }
      }
    }

    const toPersist = (nextOverride.enabled === undefined && nextOverride.name === undefined && nextOverride.aliases === undefined)
      ? null
      : nextOverride

    // Persist override, then apply to native registry with atomic rollback on unexpected native throw.
    await this.store.setOverride(commandKey, toPersist)

    if (record) {
      const applyResult = this._reconcileRecord(record, { rollbackOnPrimaryFailure: true })
      if (!applyResult.primaryOk && effectiveEnabled && this.getNativeCommands() !== undefined) {
        // Restore prior override and previous working registration!
        await this.store.setOverride(commandKey, prevOverride)
        this._reconcileRecord(record)
        throw new GatewayError(
          ERROR_CODES.NAME_CONFLICT,
          `Failed to activate "/${effectivePrimary}" for "${commandKey}"; previous registration preserved.`,
          { details: { commandKey, conflicts: applyResult.conflicts } },
        )
      }
    }

    this._notifyChange('configure', commandKey)
    const view = this.getCommandView(commandKey)
    return {
      ok: true,
      command: view,
      conflicts: view?.conflicts ?? [],
    }
  }

  /**
   * Apply a batch of command configuration updates and return detailed per-item results.
   * @param {Array<{ commandKey: string, enabled?: boolean, name?: string | null, aliases?: string[] | null, allowPartialAliases?: boolean }>} items
   */
  async configureCommandsBatch(items) {
    if (!Array.isArray(items)) {
      throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, 'Batch update expects an array of command updates')
    }
    const results = []
    let succeeded = 0
    let failed = 0
    for (const item of items) {
      const commandKey = item?.commandKey
      try {
        const res = await this.configureCommand(commandKey, item)
        succeeded += 1
        results.push({
          commandKey,
          ok: true,
          command: res.command,
          conflicts: res.conflicts,
        })
      } catch (error) {
        failed += 1
        results.push({
          commandKey: typeof commandKey === 'string' ? commandKey : '<unknown>',
          ok: false,
          code: error instanceof GatewayError ? error.code : ERROR_CODES.OPERATION_FAILED,
          message: safeErrorMessage(error),
          ...(error instanceof GatewayError && error.details ? { details: error.details } : {}),
        })
      }
    }
    return { ok: failed === 0, succeeded, failed, results }
  }

  /**
   * Clear explicit user overrides for one command so it follows its plugin declaration again.
   * @param {string} commandKey
   */
  async resetCommandConfig(commandKey) {
    if (typeof commandKey !== 'string' || !commandKey.includes(':')) {
      throw new GatewayError(ERROR_CODES.INVALID_ARGUMENT, `Invalid commandKey ${JSON.stringify(commandKey)}`)
    }
    const record = this.records.get(commandKey)
    const existing = this.store.getOverride(commandKey)
    if (!record && !existing) {
      throw new GatewayError(ERROR_CODES.COMMAND_NOT_FOUND, `Command "${commandKey}" not found`)
    }
    await this.store.setOverride(commandKey, null)
    if (record) {
      this._reconcileRecord(record)
    }
    this._notifyChange('reset', commandKey)
    return {
      ok: true,
      command: this.getCommandView(commandKey),
    }
  }

  /**
   * Explicitly prune a persisted override belonging to an unloaded/uninstalled plugin.
   * Never invoked automatically on unload so user preferences survive plugin restarts.
   * @param {string} commandKey
   */
  async pruneOrphanOverride(commandKey) {
    if (this.records.has(commandKey)) {
      throw new GatewayError(
        ERROR_CODES.INVALID_ARGUMENT,
        `Command "${commandKey}" is currently loaded; use resetCommandConfig() instead`,
      )
    }
    const existing = this.store.getOverride(commandKey)
    if (!existing) {
      throw new GatewayError(ERROR_CODES.COMMAND_NOT_FOUND, `No orphan override found for "${commandKey}"`)
    }
    await this.store.setOverride(commandKey, null)
    this._notifyChange('prune', commandKey)
    return { ok: true, pruned: commandKey }
  }

  /**
   * Inspect live command conflicts, agent-scoped shadows, and IM channel opacity notices.
   */
  inspectConflicts() {
    const commands = this.listCommands()
    const globalConflicts = []
    const agentShadows = []
    for (const cmd of commands) {
      for (const c of cmd.conflicts) {
        globalConflicts.push({ commandKey: cmd.commandKey, pluginId: cmd.pluginId, ...c })
      }
      for (const s of cmd.agentShadows) {
        agentShadows.push({ commandKey: cmd.commandKey, pluginId: cmd.pluginId, ...s })
      }
    }
    return {
      profile: this.profile,
      nativeCommandsAvailable: this.getNativeCommands() !== undefined,
      globalConflicts,
      agentShadows,
      imChannelOpacity: {
        status: 'unobservable',
        note: 'Third-party IM adapters may intercept built-in IM command names locally before delegating to DSH native commands. Gateway cannot inspect IM-private command tables.',
      },
    }
  }

  /**
   * Return the complete view of one managed command (or orphan persisted override), or `null`.
   * @param {string} commandKey
   */
  getCommandView(commandKey) {
    const record = this.records.get(commandKey)
    const override = this.store.getOverride(commandKey)
    if (!record && !override) return null
    return this._buildCommandView(commandKey, record, override)
  }

  /**
   * List all managed commands plus preserved overrides for currently unloaded plugins.
   * @param {{ pluginId?: string, status?: string, search?: string }} [filter]
   */
  listCommands(filter = {}) {
    const overrides = this.store.getAllOverrides()
    const keys = new Set([...this.records.keys(), ...Object.keys(overrides)])
    const list = []
    for (const key of keys) {
      const view = this._buildCommandView(key, this.records.get(key), overrides[key])
      if (filter.pluginId && view.pluginId !== filter.pluginId) continue
      if (filter.status && filter.status !== 'all') {
        if (filter.status === 'conflict') {
          if (view.conflicts.length === 0 && view.agentShadows.length === 0) continue
        } else if (view.registrationState !== filter.status) {
          continue
        }
      }
      if (filter.search) {
        const needle = filter.search.trim().replace(/^\/+/u, '').toLowerCase()
        if (needle) {
          const hay = [
            view.commandKey,
            view.pluginId,
            view.effectiveName ?? '',
            view.defaultName ?? '',
            ...(view.effectiveAliases ?? []),
            view.description ?? '',
            ...Object.values(view.localizedDescription ?? {}),
            view.category ?? '',
          ].join(' ').toLowerCase()
          if (!hay.includes(needle)) continue
        }
      }
      list.push(view)
    }
    list.sort((a, b) => a.commandKey.localeCompare(b.commandKey))
    return list
  }

  /**
   * Dispose the entire gateway command service and every native DSH command handle it owns.
   */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.reconcilingNative = true
    try {
      for (const record of [...this.records.values()]) {
        this._disposeRecordNativeHandles(record)
        record.disposed = true
        record.contributionState = 'unloaded'
        record.registrationState = 'disabled'
        if (typeof record.providerEffectDispose === 'function') {
          try { record.providerEffectDispose() } catch {}
          record.providerEffectDispose = null
        }
      }
      this.records.clear()
      for (const handle of this.ownedNativeNames.values()) {
        try { handle.dispose() } catch {}
      }
      this.ownedNativeNames.clear()
    } finally {
      this.reconcilingNative = false
    }
  }

  /**
   * Remove one contributed record and immediately dispose all of its native handles.
   * Preserves any persisted user override in the profile store.
   */
  _removeRecord(record) {
    if (record.disposed) return
    record.disposed = true
    record.contributionState = 'unloaded'
    this.reconcilingNative = true
    try {
      this._disposeRecordNativeHandles(record)
    } finally {
      this.reconcilingNative = false
    }
    if (this.records.get(record.commandKey) === record) {
      this.records.delete(record.commandKey)
    }
    record.providerEffectDispose = null
    if (!this.disposed) {
      // Re-check any other record that was previously blocked by this command's names.
      for (const other of this.records.values()) {
        if (other.registrationState === 'conflict' || other.registrationState === 'partially_active') {
          this._reconcileRecord(other)
        }
      }
      this._notifyChange('dispose', record.commandKey)
    }
  }

  /**
   * Check whether a candidate slash-command name conflicts with an already-active command
   * (either another gateway-owned command or a DSH built-in / third-party native command).
   */
  _checkNameConflict(name, selfCommandKey, nativeCommands) {
    const owned = this.ownedNativeNames.get(name)
    if (owned && owned.commandKey !== selfCommandKey) {
      return {
        kind: 'gateway_conflict',
        name,
        owner: owned.commandKey,
        ownerType: owned.isAlias ? 'gateway_alias' : 'gateway_primary',
        reason: `Already used by gateway-managed command "${owned.commandKey}" (${owned.isAlias ? 'alias' : 'primary'})`,
      }
    }
    if (!owned && nativeCommands && typeof nativeCommands.find === 'function') {
      const existingNative = nativeCommands.find(GLOBAL_PROBE_AGENT, name)
      if (existingNative !== undefined) {
        const parsed = parseGatewayDefinitionId(existingNative.definitionId)
        if (!parsed || parsed.commandKey !== selfCommandKey) {
          const isDshBuiltin = typeof existingNative.definitionId === 'string' && existingNative.definitionId.startsWith('@deepseek-ai/')
          return {
            kind: isDshBuiltin ? 'dsh_builtin_conflict' : 'third_party_native_conflict',
            name,
            owner: existingNative.definitionId ?? 'native-command',
            ownerType: isDshBuiltin ? 'dsh_builtin' : 'third_party_native',
            reason: isDshBuiltin
              ? `Reserved by DSH built-in command (${existingNative.definitionId}); gateway never overwrites built-in commands`
              : `Already registered in native DSH commands (${existingNative.definitionId ?? 'external'}); gateway never overwrites third-party commands`,
          }
        }
      }
    }
    return null
  }

  /**
   * Detect agent-scoped shadows for the currently active names of one command.
   */
  _detectAgentShadows(record) {
    const nativeCommands = this.getNativeCommands()
    if (!nativeCommands || typeof nativeCommands.find !== 'function') return []
    const agents = this.getLiveAgents()
    if (!Array.isArray(agents) || agents.length === 0) return []

    const shadows = []
    for (const [registeredName, handle] of record.handles.entries()) {
      for (const agent of agents) {
        if (!agent || typeof agent !== 'object') continue
        let effective
        try {
          effective = nativeCommands.find(agent, registeredName)
        } catch {
          continue
        }
        if (effective && effective.definitionId !== handle.definitionId) {
          shadows.push({
            kind: 'agent_shadow',
            name: registeredName,
            isAlias: handle.isAlias,
            agentId: String(agent.id ?? 'unknown'),
            shadowedBy: effective.definitionId ?? effective.name ?? 'agent-scoped-command',
            reason: `Agent "${String(agent.id ?? 'unknown')}" defines a scoped /${registeredName} that shadows the global gateway registration`,
          })
        }
      }
    }
    return shadows
  }

  /**
   * Reconcile one contribution record against persisted overrides and native `ctx.commands`.
   */
  _reconcileRecord(record, options = {}) {
    const prevRec = this.reconcilingNative
    this.reconcilingNative = true
    try {
      const override = this.store.getOverride(record.commandKey)
      const effectiveEnabled = override?.enabled !== undefined ? override.enabled : record.definition.defaultEnabled
      const effectivePrimary = override?.name ?? record.definition.name
      const rawEffectiveAliases = override?.aliases !== undefined ? override.aliases : [...record.definition.aliases]
      const effectiveAliases = rawEffectiveAliases.filter(a => a !== effectivePrimary)

      const nativeCommands = this.getNativeCommands()

      // Tear down previous native handles owned by this record before applying new state.
      this._disposeRecordNativeHandles(record)

      record.conflicts = []
      record.activePrimaryName = null
      record.activeAliases = []

      if (!effectiveEnabled) {
        record.registrationState = 'disabled'
        return { primaryOk: true, conflicts: [] }
      }

      if (!nativeCommands || typeof nativeCommands.register !== 'function') {
        record.registrationState = 'native_unavailable'
        return { primaryOk: false, conflicts: [] }
      }

      const wrappedHandler = wrapCommandHandler(record.definition)

      // 1. Register primary command.
      const primaryConflict = this._checkNameConflict(effectivePrimary, record.commandKey, nativeCommands)
      if (primaryConflict) {
        record.conflicts.push({ ...primaryConflict, target: 'primary' })
        record.registrationState = 'conflict'
        return { primaryOk: false, conflicts: record.conflicts }
      }

      const primaryDefId = makePrimaryDefinitionId(record.pluginId, record.commandId)
      try {
        const dispose = nativeCommands.register({
          definitionId: primaryDefId,
          name: effectivePrimary,
          description: record.definition.description,
          ...(record.definition.input !== undefined ? { input: record.definition.input } : {}),
          recordInput: record.definition.recordInput,
          handler: wrappedHandler,
        })
        const handle = { commandKey: record.commandKey, isAlias: false, definitionId: primaryDefId, dispose }
        record.handles.set(effectivePrimary, handle)
        this.ownedNativeNames.set(effectivePrimary, handle)
        record.activePrimaryName = effectivePrimary
      } catch (error) {
        record.conflicts.push({
          kind: 'native_register_failed',
          target: 'primary',
          name: effectivePrimary,
          owner: 'native-command',
          ownerType: 'external',
          reason: safeErrorMessage(error),
        })
        record.registrationState = 'conflict'
        return { primaryOk: false, conflicts: record.conflicts }
      }

      // 2. Register pure aliases (each invokes the exact same wrapped handler, no prefilled args).
      for (const aliasName of effectiveAliases) {
        const aliasConflict = this._checkNameConflict(aliasName, record.commandKey, nativeCommands)
        if (aliasConflict) {
          record.conflicts.push({ ...aliasConflict, target: 'alias' })
          continue
        }
        const aliasDefId = makeAliasDefinitionId(record.pluginId, record.commandId, aliasName)
        try {
          const dispose = nativeCommands.register({
            definitionId: aliasDefId,
            name: aliasName,
            description: `${record.definition.description} (alias for /${effectivePrimary})`,
            ...(record.definition.input !== undefined ? { input: record.definition.input } : {}),
            recordInput: record.definition.recordInput,
            handler: wrappedHandler,
          })
          const handle = { commandKey: record.commandKey, isAlias: true, definitionId: aliasDefId, dispose }
          record.handles.set(aliasName, handle)
          this.ownedNativeNames.set(aliasName, handle)
          record.activeAliases.push(aliasName)
        } catch (error) {
          record.conflicts.push({
            kind: 'native_register_failed',
            target: 'alias',
            name: aliasName,
            owner: 'native-command',
            ownerType: 'external',
            reason: safeErrorMessage(error),
          })
        }
      }

      record.registrationState = record.conflicts.length > 0 ? 'partially_active' : 'active'
      return { primaryOk: true, conflicts: record.conflicts }
    } finally {
      this.reconcilingNative = prevRec
    }
  }

  /**
   * Dispose all native handles currently held by one record.
   */
  _disposeRecordNativeHandles(record) {
    for (const [registeredName, handle] of record.handles.entries()) {
      try {
        handle.dispose()
      } catch (error) {
        this.log('warn', `Failed disposing native command "/${registeredName}": ${safeErrorMessage(error)}`)
      }
      if (this.ownedNativeNames.get(registeredName) === handle) {
        this.ownedNativeNames.delete(registeredName)
      }
    }
    record.handles.clear()
    record.activePrimaryName = null
    record.activeAliases = []
  }

  /**
   * Build the serializable command view exposed to Remote/UI/CLI and `/xcommands`.
   */
  _buildCommandView(commandKey, record, override) {
    if (!record) {
      const colonIdx = commandKey.indexOf(':')
      const pluginId = colonIdx > 0 ? commandKey.slice(0, colonIdx) : 'unknown'
      const commandId = colonIdx > 0 ? commandKey.slice(colonIdx + 1) : commandKey
      return {
        commandKey,
        pluginId,
        commandId,
        contributionState: 'unloaded',
        registrationState: 'disabled',
        description: '',
        localizedDescription: null,
        category: 'general',
        defaultEnabled: null,
        defaultName: null,
        defaultAliases: [],
        effectiveEnabled: override?.enabled ?? false,
        effectiveName: override?.name ?? null,
        effectiveAliases: override?.aliases ?? [],
        activePrimaryName: null,
        activeAliases: [],
        hasOverride: Boolean(override),
        override: override ? structuredClone(override) : null,
        input: null,
        recordInput: null,
        sensitive: false,
        conflicts: [],
        agentShadows: [],
        warnings: ['Contributing plugin is not currently loaded; saved user overrides are preserved.'],
      }
    }

    const effectiveEnabled = override?.enabled !== undefined ? override.enabled : record.definition.defaultEnabled
    const effectiveName = override?.name ?? record.definition.name
    const rawAliases = override?.aliases !== undefined ? override.aliases : [...record.definition.aliases]
    const effectiveAliases = rawAliases.filter(a => a !== effectiveName)
    const agentShadows = this._detectAgentShadows(record)

    return {
      commandKey: record.commandKey,
      pluginId: record.pluginId,
      commandId: record.commandId,
      definitionId: makePrimaryDefinitionId(record.pluginId, record.commandId),
      verifiedByFiber: record.verifiedByFiber,
      contributionState: record.contributionState,
      registrationState: record.registrationState,
      description: record.definition.description,
      localizedDescription: record.definition.localizedDescription ? { ...record.definition.localizedDescription } : null,
      category: record.definition.category,
      defaultEnabled: record.definition.defaultEnabled,
      defaultName: record.definition.name,
      defaultAliases: [...record.definition.aliases],
      effectiveEnabled,
      effectiveName,
      effectiveAliases,
      activePrimaryName: record.activePrimaryName,
      activeAliases: [...record.activeAliases],
      hasOverride: Boolean(override),
      override: override ? structuredClone(override) : null,
      input: record.definition.input ? { ...record.definition.input } : null,
      recordInput: record.definition.recordInput,
      sensitive: record.definition.sensitive,
      conflicts: structuredClone(record.conflicts),
      agentShadows,
      warnings: [...record.warnings],
    }
  }

  _notifyChange(reason, commandKey) {
    try {
      this.emitChanged({
        event: COMMANDS_CHANGED_EVENT,
        reason,
        commandKey,
        timestamp: new Date().toISOString(),
      })
    } catch {}
  }
}

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}
