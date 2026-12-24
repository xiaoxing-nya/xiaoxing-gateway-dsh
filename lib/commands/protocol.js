/**
 * XiaoxingBot Command Contribution Protocol v1 constants, validators,
 * identity mapping, and provider context verification.
 *
 * Business plugins own business logic, the gateway owns native registration
 * and user configuration, and DSH owns discovery and execution.
 *
 * @module @xiaoxing/gateway/commands
 */

import { ERROR_CODES, GatewayError } from '../errors.js'

/** Protocol major version for breaking compatibility checks. */
export const PROTOCOL_VERSION = 1
/** Optional Cordis service key exposed by `@xiaoxing/gateway`. */
export const COMMANDS_SERVICE_KEY = 'xiaoxingCommands'
/** Event emitted when the gateway command registry becomes ready. */
export const COMMANDS_READY_EVENT = 'xiaoxing-commands/ready'
/** Event emitted when managed commands or their registration statuses change. */
export const COMMANDS_CHANGED_EVENT = 'xiaoxing-commands/changed'

/** Exact DSH native command name syntax (mirrors `@deepseek-ai/dsh-commands`). */
export const COMMAND_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/u
/** Stable command ID syntax within one contributing plugin. */
export const COMMAND_ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/u
/** Valid package identifier syntax for contributing plugins. */
export const PLUGIN_ID_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u
/** Valid category slug syntax. */
export const CATEGORY_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u

/** Maximum length of a command name or alias. */
export const MAX_COMMAND_NAME_LENGTH = 32
/** Maximum number of pure aliases per command. */
export const MAX_ALIASES = 8
/** Maximum length of command description text. */
export const MAX_DESCRIPTION_LENGTH = 240
/** Maximum length of input hint text. */
export const MAX_INPUT_HINT_LENGTH = 120

/** Native `definitionId` prefix owned exclusively by `@xiaoxing/gateway`. */
export const DEFINITION_ID_PREFIX = 'xiaoxing:'

/** Known fields accepted on a Protocol v1 command contribution object. */
export const KNOWN_CONTRIBUTION_FIELDS = Object.freeze([
  'id',
  'name',
  'description',
  'localizedDescription',
  'category',
  'defaultEnabled',
  'aliases',
  'input',
  'recordInput',
  'sensitive',
  'handler',
])

const KNOWN_FIELD_SET = new Set(KNOWN_CONTRIBUTION_FIELDS)

/**
 * Validate a plugin package identifier.
 * @param {unknown} pluginId
 * @returns {string}
 */
export function validatePluginId(pluginId) {
  if (typeof pluginId !== 'string' || !PLUGIN_ID_PATTERN.test(pluginId)) {
    throw new GatewayError(
      ERROR_CODES.INVALID_PROVIDER,
      `Invalid pluginId ${JSON.stringify(pluginId)}: expected a lowercase package identifier such as "@xiaoxing/example"`,
    )
  }
  return pluginId
}

/**
 * Validate a plugin-local stable command ID.
 * @param {unknown} commandId
 * @returns {string}
 */
export function validateCommandId(commandId) {
  if (typeof commandId !== 'string' || !COMMAND_ID_PATTERN.test(commandId)) {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_ID,
      `Invalid command id ${JSON.stringify(commandId)}: must match ${String(COMMAND_ID_PATTERN)}`,
    )
  }
  return commandId
}

/**
 * Validate a pure slash-command name (without leading `/`, no whitespace, no arguments).
 * @param {unknown} name
 * @param {string} [label='command name']
 * @returns {string}
 */
export function validateCommandName(name, label = 'command name') {
  const field = label === 'alias' ? 'alias' : 'name'
  if (typeof name !== 'string' || name.length === 0) {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_NAME,
      `Invalid ${label}: must be a non-empty string without leading "/"`,
      { details: { reasonKey: field === 'alias' ? 'alias_empty' : 'command_name_empty', field, value: String(name ?? '') } },
    )
  }
  if (name.startsWith('/')) {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_NAME,
      `Invalid ${label} ${JSON.stringify(name)}: omit the leading "/" when registering or renaming`,
      { details: { reasonKey: field === 'alias' ? 'alias_leading_slash' : 'command_name_leading_slash', field, value: name } },
    )
  }
  if (/\s/u.test(name)) {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_NAME,
      `Invalid ${label} ${JSON.stringify(name)}: whitespace and prefilled arguments are not allowed`,
      { details: { reasonKey: field === 'alias' ? 'alias_whitespace' : 'command_name_whitespace', field, value: name } },
    )
  }
  if (name.length > MAX_COMMAND_NAME_LENGTH) {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_NAME,
      `Invalid ${label} ${JSON.stringify(name)}: maximum length is ${MAX_COMMAND_NAME_LENGTH} characters`,
      { details: { reasonKey: field === 'alias' ? 'alias_too_long' : 'command_name_too_long', field, value: name, max: MAX_COMMAND_NAME_LENGTH } },
    )
  }
  if (!COMMAND_NAME_PATTERN.test(name)) {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_NAME,
      `Invalid ${label} ${JSON.stringify(name)}: must match ${String(COMMAND_NAME_PATTERN)} (lowercase ASCII letters, digits, "_" or "-")`,
      { details: { reasonKey: field === 'alias' ? 'alias_invalid_chars' : 'command_name_invalid_chars', field, value: name } },
    )
  }
  return name
}

/**
 * Validate an array of pure command aliases.
 * Aliases invoke the same handler as the primary command with no prefilled arguments.
 * @param {unknown} aliases
 * @param {string} primaryName
 * @returns {readonly string[]}
 */
export function validateAliases(aliases, primaryName) {
  if (aliases === undefined) return Object.freeze([])
  if (!Array.isArray(aliases)) {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_DEFINITION,
      'Command aliases must be an array of pure command names',
      { details: { reasonKey: 'aliases_not_array' } },
    )
  }
  if (aliases.length > MAX_ALIASES) {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_DEFINITION,
      `Too many aliases (${aliases.length}): maximum allowed per command is ${MAX_ALIASES}`,
      { details: { reasonKey: 'aliases_too_many', count: aliases.length, max: MAX_ALIASES } },
    )
  }
  const seen = new Set()
  const out = []
  for (const raw of aliases) {
    const alias = validateCommandName(raw, 'alias')
    if (alias === primaryName) {
      throw new GatewayError(
        ERROR_CODES.INVALID_COMMAND_DEFINITION,
        `Alias "${alias}" duplicates the command's own primary name`,
        { details: { reasonKey: 'alias_duplicates_primary', value: alias } },
      )
    }
    if (seen.has(alias)) {
      throw new GatewayError(
        ERROR_CODES.INVALID_COMMAND_DEFINITION,
        `Duplicate alias "${alias}" in command definition`,
        { details: { reasonKey: 'alias_duplicate', value: alias } },
      )
    }
    seen.add(alias)
    out.push(alias)
  }
  return Object.freeze(out)
}

/**
 * Build the stable profile configuration key (`<pluginId>:<commandId>`).
 * @param {string} pluginId
 * @param {string} commandId
 * @returns {string}
 */
export function makeCommandKey(pluginId, commandId) {
  return `${validatePluginId(pluginId)}:${validateCommandId(commandId)}`
}

/**
 * Build the native DSH `definitionId` for a gateway-managed primary command.
 * @param {string} pluginId
 * @param {string} commandId
 * @returns {string}
 */
export function makePrimaryDefinitionId(pluginId, commandId) {
  return `${DEFINITION_ID_PREFIX}${validatePluginId(pluginId)}:${validateCommandId(commandId)}`
}

/**
 * Build the native DSH `definitionId` for a gateway-managed pure alias.
 * @param {string} pluginId
 * @param {string} commandId
 * @param {string} aliasName
 * @returns {string}
 */
export function makeAliasDefinitionId(pluginId, commandId, aliasName) {
  return `${DEFINITION_ID_PREFIX}${validatePluginId(pluginId)}:${validateCommandId(commandId)}@${validateCommandName(aliasName, 'alias')}`
}

/**
 * Parse a gateway-owned native `definitionId`, or return `null` for non-gateway definitions.
 * @param {unknown} definitionId
 * @returns {{ pluginId: string, commandId: string, commandKey: string, aliasName: string | null } | null}
 */
export function parseGatewayDefinitionId(definitionId) {
  if (typeof definitionId !== 'string' || !definitionId.startsWith(DEFINITION_ID_PREFIX)) return null
  const body = definitionId.slice(DEFINITION_ID_PREFIX.length)
  const colonIdx = body.indexOf(':')
  if (colonIdx <= 0) return null
  const pluginId = body.slice(0, colonIdx)
  const rest = body.slice(colonIdx + 1)
  const atIdx = rest.indexOf('@')
  const commandId = atIdx === -1 ? rest : rest.slice(0, atIdx)
  const aliasName = atIdx === -1 ? null : rest.slice(atIdx + 1)
  if (!PLUGIN_ID_PATTERN.test(pluginId) || !COMMAND_ID_PATTERN.test(commandId)) return null
  if (aliasName !== null && !COMMAND_NAME_PATTERN.test(aliasName)) return null
  return {
    pluginId,
    commandId,
    commandKey: `${pluginId}:${commandId}`,
    aliasName,
  }
}

/**
 * Verify a contributing business plugin's Cordis context and prevent cross-plugin impersonation.
 * Frontend / JSON RPC callers can never supply a real Cordis context with an `effect()` handle.
 *
 * @param {unknown} providerCtx - Cordis context owned by the contributing plugin.
 * @param {string} [declaredPluginId] - Optional explicit plugin package ID; must match verified fiber identity when present.
 * @returns {{ pluginId: string, verifiedByFiber: boolean, ctx: object }}
 */
export function verifyProviderContext(providerCtx, declaredPluginId) {
  if (typeof providerCtx !== 'object' || providerCtx === null || typeof providerCtx.effect !== 'function') {
    throw new GatewayError(
      ERROR_CODES.INVALID_PROVIDER,
      'Command contribution requires a live Host Cordis context with ctx.effect(); frontend or unverified payloads are rejected',
    )
  }

  // Extract authoritative package identity from Cordis fiber/runtime without
  // reading unknown top-level Context properties (Cordis 4.2 Context Proxies
  // throw on un-injected property access).
  let fiber
  try {
    fiber = providerCtx.fiber
  } catch {
    fiber = undefined
  }
  const fiberEntryName = typeof fiber?.entry?.name === 'string' && fiber.entry.name.trim()
    ? fiber.entry.name.trim()
    : undefined
  const fiberRuntimeName = typeof fiber?.runtime?.name === 'string' && fiber.runtime.name.trim()
    ? fiber.runtime.name.trim()
    : undefined
  const verifiedIdentity = fiberEntryName ?? fiberRuntimeName

  if (verifiedIdentity !== undefined && PLUGIN_ID_PATTERN.test(verifiedIdentity)) {
    if (declaredPluginId !== undefined) {
      const normalizedDeclared = validatePluginId(declaredPluginId)
      if (normalizedDeclared !== verifiedIdentity) {
        throw new GatewayError(
          ERROR_CODES.IMPERSONATION_DENIED,
          `Provider context belongs to "${verifiedIdentity}" and cannot contribute commands as "${normalizedDeclared}"`,
          { details: { verifiedIdentity, declaredPluginId: normalizedDeclared } },
        )
      }
    }
    return { pluginId: verifiedIdentity, verifiedByFiber: true, ctx: providerCtx }
  }

  if (declaredPluginId === undefined) {
    throw new GatewayError(
      ERROR_CODES.INVALID_PROVIDER,
      'Unable to infer pluginId from providerCtx; pass the contributing package name explicitly when fiber metadata is absent',
    )
  }
  return {
    pluginId: validatePluginId(declaredPluginId),
    verifiedByFiber: false,
    ctx: providerCtx,
  }
}

/**
 * Validate and normalize a Protocol v1 command contribution object.
 * Unknown extra fields are recorded in `unknownFields` and omitted for forward compatibility.
 *
 * @param {string} pluginId
 * @param {unknown} rawDefinition
 * @returns {{ normalized: Readonly<object>, unknownFields: readonly string[], warnings: readonly string[] }}
 */
export function normalizeContribution(pluginId, rawDefinition) {
  const safePluginId = validatePluginId(pluginId)
  if (typeof rawDefinition !== 'object' || rawDefinition === null || Array.isArray(rawDefinition)) {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_DEFINITION,
      'Command definition must be a plain object',
    )
  }

  const unknownFields = []
  for (const key of Object.keys(rawDefinition)) {
    if (!KNOWN_FIELD_SET.has(key)) unknownFields.push(key)
  }

  const id = validateCommandId(rawDefinition.id)
  const name = validateCommandName(rawDefinition.name, 'command name')

  if (typeof rawDefinition.description !== 'string' || rawDefinition.description.trim().length === 0) {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_DEFINITION,
      `Command "${id}" description must be a non-empty string`,
    )
  }
  const description = rawDefinition.description.trim()
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_DEFINITION,
      `Command "${id}" description exceeds ${MAX_DESCRIPTION_LENGTH} characters`,
    )
  }

  let localizedDescription
  if (rawDefinition.localizedDescription !== undefined) {
    if (typeof rawDefinition.localizedDescription !== 'object' || rawDefinition.localizedDescription === null || Array.isArray(rawDefinition.localizedDescription)) {
      throw new GatewayError(
        ERROR_CODES.INVALID_COMMAND_DEFINITION,
        `Command "${id}" localizedDescription must be a plain object mapping locale tags to strings`,
      )
    }
    const cleaned = {}
    for (const [lang, text] of Object.entries(rawDefinition.localizedDescription)) {
      if (typeof text !== 'string' || text.trim().length === 0) continue
      const trimmed = text.trim()
      if (trimmed.length > MAX_DESCRIPTION_LENGTH) {
        throw new GatewayError(
          ERROR_CODES.INVALID_COMMAND_DEFINITION,
          `Command "${id}" localizedDescription[${lang}] exceeds ${MAX_DESCRIPTION_LENGTH} characters`,
        )
      }
      cleaned[lang] = trimmed
    }
    if (Object.keys(cleaned).length > 0) localizedDescription = Object.freeze(cleaned)
  }

  const category = rawDefinition.category === undefined ? 'general' : rawDefinition.category
  if (typeof category !== 'string' || !CATEGORY_PATTERN.test(category)) {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_DEFINITION,
      `Command "${id}" category ${JSON.stringify(category)} must match ${String(CATEGORY_PATTERN)}`,
    )
  }

  const defaultEnabled = rawDefinition.defaultEnabled === undefined ? true : rawDefinition.defaultEnabled
  if (typeof defaultEnabled !== 'boolean') {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_DEFINITION,
      `Command "${id}" defaultEnabled must be a boolean`,
    )
  }

  const aliases = validateAliases(rawDefinition.aliases, name)

  let input
  if (rawDefinition.input !== undefined) {
    if (typeof rawDefinition.input !== 'object' || rawDefinition.input === null || Array.isArray(rawDefinition.input)) {
      throw new GatewayError(
        ERROR_CODES.INVALID_COMMAND_DEFINITION,
        `Command "${id}" input descriptor must be an object`,
      )
    }
    if (typeof rawDefinition.input.hint !== 'string' || rawDefinition.input.hint.trim().length === 0) {
      throw new GatewayError(
        ERROR_CODES.INVALID_COMMAND_DEFINITION,
        `Command "${id}" input.hint must be a non-empty string`,
      )
    }
    const hint = rawDefinition.input.hint.trim()
    if (hint.length > MAX_INPUT_HINT_LENGTH) {
      throw new GatewayError(
        ERROR_CODES.INVALID_COMMAND_DEFINITION,
        `Command "${id}" input.hint exceeds ${MAX_INPUT_HINT_LENGTH} characters`,
      )
    }
    if (rawDefinition.input.attachments !== undefined && typeof rawDefinition.input.attachments !== 'boolean') {
      throw new GatewayError(
        ERROR_CODES.INVALID_COMMAND_DEFINITION,
        `Command "${id}" input.attachments must be a boolean when provided`,
      )
    }
    input = Object.freeze({
      hint,
      ...(rawDefinition.input.attachments === true ? { attachments: true } : {}),
    })
  }

  const sensitive = rawDefinition.sensitive === undefined ? false : rawDefinition.sensitive
  if (typeof sensitive !== 'boolean') {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_DEFINITION,
      `Command "${id}" sensitive flag must be a boolean`,
    )
  }

  if (rawDefinition.recordInput !== undefined && typeof rawDefinition.recordInput !== 'boolean') {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_DEFINITION,
      `Command "${id}" recordInput must be a boolean when provided`,
    )
  }

  const warnings = []
  let recordInput = rawDefinition.recordInput === undefined ? !sensitive : rawDefinition.recordInput
  if (sensitive && recordInput !== false) {
    recordInput = false
    warnings.push(`Command "${id}" is marked sensitive; recordInput was forced to false to avoid logging sensitive arguments.`)
  }
  if (unknownFields.length > 0) {
    warnings.push(`Ignored unknown Protocol v${PROTOCOL_VERSION} fields on command "${id}": ${unknownFields.join(', ')}`)
  }

  if (typeof rawDefinition.handler !== 'function') {
    throw new GatewayError(
      ERROR_CODES.INVALID_COMMAND_DEFINITION,
      `Command "${id}" handler must be a function`,
    )
  }

  const commandKey = makeCommandKey(safePluginId, id)
  const normalized = Object.freeze({
    protocolVersion: PROTOCOL_VERSION,
    pluginId: safePluginId,
    id,
    commandKey,
    name,
    description,
    ...(localizedDescription !== undefined ? { localizedDescription } : {}),
    category,
    defaultEnabled,
    aliases,
    ...(input !== undefined ? { input } : {}),
    recordInput,
    sensitive,
    handler: rawDefinition.handler,
  })

  return {
    normalized,
    unknownFields: Object.freeze(unknownFields),
    warnings: Object.freeze(warnings),
  }
}
