/**
 * Structured error model and redaction facade for `@xiaoxing/gateway`.
 * @module @xiaoxing/gateway/lib/errors
 */

import { redactText, safeErrorMessage, sanitizeValue } from '../deploy/core/redact.mjs'

export { redactText, safeErrorMessage, sanitizeValue }

/** Stable machine-readable error codes shared across commands, Host RPC, and deploy core. */
export const ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  INVALID_CONFIG: 'INVALID_CONFIG',
  INVALID_PROVIDER: 'INVALID_PROVIDER',
  IMPERSONATION_DENIED: 'IMPERSONATION_DENIED',
  INVALID_COMMAND_ID: 'INVALID_COMMAND_ID',
  INVALID_COMMAND_NAME: 'INVALID_COMMAND_NAME',
  INVALID_COMMAND_DEFINITION: 'INVALID_COMMAND_DEFINITION',
  DUPLICATE_COMMAND_ID: 'DUPLICATE_COMMAND_ID',
  COMMAND_NOT_FOUND: 'COMMAND_NOT_FOUND',
  NAME_CONFLICT: 'NAME_CONFLICT',
  NATIVE_COMMANDS_UNAVAILABLE: 'NATIVE_COMMANDS_UNAVAILABLE',
  FRONTEND_FORBIDDEN: 'FRONTEND_FORBIDDEN',
  HOST_MUTATION_FORBIDDEN: 'HOST_MUTATION_FORBIDDEN',
  MULTI_INSTANCE_FORBIDDEN: 'MULTI_INSTANCE_FORBIDDEN',
  NON_XIAOXING_PLUGIN_FORBIDDEN: 'NON_XIAOXING_PLUGIN_FORBIDDEN',
  INSTANCE_REQUIRED: 'INSTANCE_REQUIRED',
  INSTANCE_NOT_FOUND: 'INSTANCE_NOT_FOUND',
  PROFILE_IN_USE: 'PROFILE_IN_USE',
  MANAGER_UNAVAILABLE: 'MANAGER_UNAVAILABLE',
  PRIVILEGE_REQUIRED: 'PRIVILEGE_REQUIRED',
  ARTIFACT_VERIFICATION_FAILED: 'ARTIFACT_VERIFICATION_FAILED',
  INCOMPATIBLE_VERSION: 'INCOMPATIBLE_VERSION',
  IRREVERSIBLE_MIGRATION: 'IRREVERSIBLE_MIGRATION',
  TRANSACTION_FAILED: 'TRANSACTION_FAILED',
  LOCK_TIMEOUT: 'LOCK_TIMEOUT',
  UNSUPPORTED_PLATFORM: 'UNSUPPORTED_PLATFORM',
  OPERATION_FAILED: 'OPERATION_FAILED',
})

/**
 * Structured error class for gateway operations.
 */
export class GatewayError extends Error {
  /**
   * @param {string} code - stable code from {@link ERROR_CODES}.
   * @param {string} message - concise human-readable description (redacted automatically).
   * @param {{ details?: Record<string, unknown>, retryable?: boolean, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(redactText(message), options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'GatewayError'
    this.code = code
    this.retryable = Boolean(options.retryable)
    this.details = options.details !== undefined ? sanitizeValue(options.details) : undefined
  }

  /**
   * Serialize as a safe Remote / CLI failure envelope.
   */
  toEnvelope() {
    return {
      ok: false,
      code: this.code,
      message: redactText(this.message),
      retryable: this.retryable,
      ...(this.details !== undefined ? { details: this.details } : {}),
    }
  }
}

/**
 * Convert any thrown error into a safe failure envelope.
 * @param {unknown} error
 * @param {string} [fallbackCode]
 */
export function toFailureEnvelope(error, fallbackCode = ERROR_CODES.OPERATION_FAILED) {
  if (error instanceof GatewayError) return error.toEnvelope()
  const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : fallbackCode
  return {
    ok: false,
    code,
    message: safeErrorMessage(error),
    retryable: false,
  }
}
