/**
 * Secret redaction and sanitization helpers for logs, command errors, and
 * diagnostic reports. Zero external dependencies so `deploy/` stays standalone.
 * @module deploy/core/redact
 */

const SENSITIVE_KEY_PATTERN = /(?:api[-_]?key|secret|token|password|passwd|credential|authorization|cookie|private[-_]?key|session[-_]?id)/iu

const TEXT_SECRET_PATTERNS = [
  // Bearer / Basic auth headers
  [/(\b(?:Authorization|Proxy-Authorization)\s*[:=]\s*)(?:Bearer|Basic)\s+[^\s,'";]+/giu, '$1[REDACTED]'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gu, '$1[REDACTED]'],
  // URL query tokens / launch tokens (e.g. ?token=..., &api_key=...)
  [/([?&](?:token|access_token|launch_token|api_key|apikey|key|secret|password|auth)=)(?!\[REDACTED(?:_[A-Z_]+)?\])[^&#\s]+/giu, '$1[REDACTED]'],
  // Common provider key prefixes (OpenAI, Anthropic, GitHub, DeepSeek, generic sk-/ghp_/pat_)
  [/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/gu, '[REDACTED_KEY]'],
  // Key=value or "key":"value" patterns for secrets
  [/(\b(?:api[-_]?key|secret|token|password|passwd|cookie|set-cookie|client_secret)\b["']?\s*[:=]\s*["']?)(?!\[REDACTED(?:_[A-Z_]+)?\])([^\s"',;}\]]{4,})/giu, '$1[REDACTED]'],
  // PEM private key blocks
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, '[REDACTED_PRIVATE_KEY]'],
  // Credentials inside URLs: https://user:pass@host
  [/(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/giu, '$1[REDACTED]$3'],
]

/**
 * Redact known secret patterns from an arbitrary string.
 * @param {unknown} input - text to sanitize.
 * @returns {string} redacted text.
 */
export function redactText(input) {
  let text
  if (typeof input === 'string') text = input
  else if (input instanceof Error) text = input.message || String(input)
  else {
    try {
      text = String(input)
    } catch {
      return '<unrenderable>'
    }
  }
  for (const [pattern, replacement] of TEXT_SECRET_PATTERNS) {
    text = text.replace(pattern, replacement)
  }
  return text
}

/**
 * Recursively sanitize an arbitrary JSON-like structure for logs or diagnostic
 * exports without mutating the input object.
 * @param {unknown} value - value to sanitize.
 * @param {object} [options]
 * @param {number} [options.maxDepth=8] - recursion depth cap.
 * @param {string[]} [options.redactPaths] - optional path prefixes to replace with `<path>`.
 * @param {boolean} [options.redactUserPaths=false] - also redact generic Windows/macOS/Linux user-home segments.
 * @returns {unknown} sanitized plain JSON value.
 */
export function sanitizeValue(value, options = {}) {
  const maxDepth = typeof options.maxDepth === 'number' && options.maxDepth > 0 ? options.maxDepth : 8
  const redactUserPaths = options.redactUserPaths === true
  const rawPaths = Array.isArray(options.redactPaths)
    ? options.redactPaths
      .filter(p => typeof p === 'string' && p.trim().length > 0)
      .map(p => p.trim().replace(/[\\/]+$/u, ''))
      .filter(p => p.length > 2)
    : []
  // Sort longest first so nested directories (stateDir / profileDir / tmpdir) collapse before parent home prefixes.
  const uniquePaths = [...new Set(rawPaths)].sort((a, b) => b.length - a.length)
  const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const pathMatchers = []
  for (const prefix of uniquePaths) {
    const isWinDrive = /^[A-Za-z]:[\\/]/u.test(prefix)
    const flags = isWinDrive ? 'giu' : 'gu'
    const forward = prefix.replace(/\\/gu, '/')
    const backslash = prefix.replace(/\//gu, '\\')
    const doubleBackslash = backslash.replace(/\\/gu, '\\\\')
    const variants = [...new Set([prefix, forward, backslash, doubleBackslash])]
    for (const v of variants) {
      pathMatchers.push(new RegExp(escapeRegex(v), flags))
    }
  }
  const seen = new WeakSet()

  function maskPaths(str) {
    let out = redactText(str)
    for (const rx of pathMatchers) {
      out = out.replace(rx, '<redacted-path>')
    }
    if (redactUserPaths) {
      // Redact any remaining local username segments across Windows (`C:\Users\name`), macOS (`/Users/name`), and Linux (`/home/name`).
      out = out.replace(/([A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/))(?!<redacted-user>)([^\\/\s"',;}\]]+)/giu, '$1<redacted-user>')
      out = out.replace(/((?:^|[\s"'(=:,\[])\/(?:Users|home)\/)(?!<redacted-user>)([^\\/\s"',;}\]]+)/gu, '$1<redacted-user>')
    }
    return out
  }

  function walk(node, depth) {
    if (node === null || node === undefined) return node
    if (typeof node === 'string') return maskPaths(node)
    if (typeof node === 'number' || typeof node === 'boolean') return node
    if (typeof node === 'bigint') return node.toString()
    if (typeof node === 'function' || typeof node === 'symbol') return undefined
    if (depth >= maxDepth) return '[TRUNCATED]'
    if (node instanceof Error) {
      return {
        name: node.name,
        ...(typeof node.code === 'string' ? { code: node.code } : {}),
        message: maskPaths(node.message),
      }
    }
    if (node instanceof Date) return node.toISOString()
    if (typeof node === 'object') {
      if (seen.has(node)) return '[CIRCULAR]'
      seen.add(node)
      try {
        if (Array.isArray(node)) {
          return node.map(item => walk(item, depth + 1))
        }
        const out = {}
        for (const [key, val] of Object.entries(node)) {
          if (SENSITIVE_KEY_PATTERN.test(key)) {
            out[key] = val === undefined || val === null || val === '' ? val : '[REDACTED]'
          } else {
            const walked = walk(val, depth + 1)
            if (walked !== undefined) out[key] = walked
          }
        }
        return out
      } finally {
        seen.delete(node)
      }
    }
    return undefined
  }

  return walk(value, 0)
}

/**
 * Safely extract a redacted human-readable error message from any thrown value.
 * @param {unknown} error - thrown value.
 * @returns {string} redacted message.
 */
export function safeErrorMessage(error) {
  if (error instanceof Error) {
    return redactText(error.message || error.name || 'Error')
  }
  return redactText(error)
}
