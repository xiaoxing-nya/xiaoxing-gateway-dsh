/**
 * Release manifest resolution, SHA-256 artifact checksum verification, offline
 * artifact lookup, and SemVer `engines.dsh` compatibility checks.
 *
 * Never fabricates hardcoded release hashes or assumes sibling Xiaoxing plugins
 * are published on a public registry.
 *
 * @module deploy/core/release
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { pathExists, readJsonSafe } from './fs-atomic.mjs'

/**
 * Parse a SemVer version string including prerelease identifiers (e.g. `0.3.0-rc.4`).
 * @param {string} raw
 * @returns {{ major: number, minor: number, patch: number, prerelease: (string|number)[] } | null}
 */
export function parseSemver(raw) {
  if (typeof raw !== 'string') return null
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/u.exec(raw)
  if (!match) return null
  const prerelease = match[4]
    ? match[4].split('.').map(part => (/^\d+$/u.test(part) ? Number(part) : part))
    : []
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  }
}

/**
 * Compare two parsed SemVer values (-1, 0, 1) per SemVer 2.0.0 precedence.
 */
export function compareSemver(a, b) {
  const pa = typeof a === 'string' ? parseSemver(a) : a
  const pb = typeof b === 'string' ? parseSemver(b) : b
  if (!pa || !pb) return 0
  for (const field of ['major', 'minor', 'patch']) {
    if (pa[field] !== pb[field]) return pa[field] < pb[field] ? -1 : 1
  }
  const ap = pa.prerelease
  const bp = pb.prerelease
  if (ap.length === 0 && bp.length === 0) return 0
  if (ap.length === 0) return 1
  if (bp.length === 0) return -1
  const len = Math.max(ap.length, bp.length)
  for (let i = 0; i < len; i += 1) {
    if (i >= ap.length) return -1
    if (i >= bp.length) return 1
    const ai = ap[i]
    const bi = bp[i]
    if (ai === bi) continue
    const aNum = typeof ai === 'number'
    const bNum = typeof bi === 'number'
    if (aNum && bNum) return ai < bi ? -1 : 1
    if (aNum && !bNum) return -1
    if (!aNum && bNum) return 1
    return String(ai) < String(bi) ? -1 : 1
  }
  return 0
}

function satisfiesComparator(ver, rawComp) {
  const comp = rawComp.trim()
  if (!comp || comp === '*') return true
  if (comp.startsWith('workspace:')) return false

  if (comp.startsWith('^')) {
    const base = parseSemver(comp.slice(1))
    if (!base) return false
    if (compareSemver(ver, base) < 0) return false
    let upper
    if (base.major > 0) upper = { major: base.major + 1, minor: 0, patch: 0, prerelease: [] }
    else if (base.minor > 0) upper = { major: 0, minor: base.minor + 1, patch: 0, prerelease: [] }
    else upper = { major: 0, minor: 0, patch: base.patch + 1, prerelease: [] }
    return compareSemver(ver, upper) < 0
  }
  if (comp.startsWith('~')) {
    const base = parseSemver(comp.slice(1))
    if (!base) return false
    if (compareSemver(ver, base) < 0) return false
    const upper = { major: base.major, minor: base.minor + 1, patch: 0, prerelease: [] }
    return compareSemver(ver, upper) < 0
  }
  for (const [op, fn] of [
    ['>=', c => c >= 0],
    ['<=', c => c <= 0],
    ['>', c => c > 0],
    ['<', c => c < 0],
    ['=', c => c === 0],
  ]) {
    if (comp.startsWith(op)) {
      const target = parseSemver(comp.slice(op.length))
      if (!target) return false
      return fn(compareSemver(ver, target))
    }
  }
  const exact = parseSemver(comp)
  if (!exact) return false
  return compareSemver(ver, exact) === 0
}

/**
 * Check whether `runtimeVersion` satisfies a DSH `engines.dsh` SemVer range.
 * Mirrors DSH's rule: prereleases participate in range matching (e.g. `^0.3.0-rc.4` accepts `0.3.0-rc.4` and `0.3.0`, rejects `0.4.0`).
 * @param {string} runtimeVersion
 * @param {string} range
 * @returns {{ compatible: boolean, reason: string }}
 */
export function checkDshCompatibility(runtimeVersion, range) {
  if (range === undefined || range === null) {
    return { compatible: true, reason: 'No engines.dsh range declared; compatible with any DSH version.' }
  }
  if (typeof range !== 'string' || range.trim() === '' || range.includes('workspace:')) {
    return { compatible: false, reason: `Invalid or non-distributable engines.dsh range: ${JSON.stringify(range)}` }
  }
  const parsed = parseSemver(runtimeVersion)
  if (!parsed) {
    return { compatible: false, reason: `Unparseable runtime DSH version: ${JSON.stringify(runtimeVersion)}` }
  }
  const orGroups = range.split('||').map(s => s.trim()).filter(Boolean)
  for (const group of orGroups) {
    const parts = group.split(/\s+/u).filter(Boolean)
    if (parts.length > 0 && parts.every(part => satisfiesComparator(parsed, part))) {
      return { compatible: true, reason: `Runtime DSH ${runtimeVersion} satisfies "${range}".` }
    }
  }
  return {
    compatible: false,
    reason: `Runtime DSH ${runtimeVersion} does not satisfy required engines.dsh range "${range}".`,
  }
}

/**
 * Compute streaming SHA-256 hex digest of a file on disk.
 * @param {string} filePath
 * @returns {Promise<{ sha256: string, bytes: number }>}
 */
export async function computeFileSha256(filePath) {
  const info = await stat(filePath)
  const hash = createHash('sha256')
  await new Promise((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', rejectPromise)
    stream.on('end', resolvePromise)
  })
  return {
    sha256: hash.digest('hex').toLowerCase(),
    bytes: info.size,
  }
}

/**
 * Verify a local artifact against an expected SHA-256 digest (and optional byte length).
 * @param {string} filePath
 * @param {{ sha256?: string, bytes?: number }} expected
 */
export async function verifyArtifactChecksum(filePath, expected = {}) {
  if (!(await pathExists(filePath))) {
    return {
      ok: false,
      code: 'ARTIFACT_MISSING',
      message: `Artifact file does not exist: ${filePath}`,
    }
  }
  const actual = await computeFileSha256(filePath)
  if (typeof expected.sha256 === 'string' && expected.sha256.trim()) {
    const want = expected.sha256.trim().toLowerCase()
    if (actual.sha256 !== want) {
      return {
        ok: false,
        code: 'SHA256_MISMATCH',
        message: `SHA-256 mismatch for ${basename(filePath)}: expected ${want}, got ${actual.sha256}`,
        actual,
        expected: want,
      }
    }
  }
  if (Number.isInteger(expected.bytes) && expected.bytes >= 0 && actual.bytes !== expected.bytes) {
    return {
      ok: false,
      code: 'SIZE_MISMATCH',
      message: `Size mismatch for ${basename(filePath)}: expected ${expected.bytes} bytes, got ${actual.bytes}`,
      actual,
    }
  }
  return {
    ok: true,
    verifiedSha256: Boolean(expected.sha256),
    sha256: actual.sha256,
    bytes: actual.bytes,
  }
}

/**
 * Load and validate a release manifest JSON file (used for offline/pinned installations).
 *
 * Expected manifest shape:
 * ```json
 * {
 *   "schemaVersion": 1,
 *   "dsh": { "version": "0.3.0-rc.4", "artifacts": { "win32-x64-desktop": { "file": "...", "sha256": "..." }, "web-cli": { "package": "@deepseek-ai/dsh@0.3.0-rc.4" } } },
 *   "plugins": { "@xiaoxing/gateway": { "version": "0.1.0", "enginesDsh": "^0.3.0-rc.4", "file": "...", "sha256": "..." } }
 * }
 * ```
 * @param {string} manifestPath
 */
export async function loadReleaseManifest(manifestPath) {
  const fullPath = resolve(manifestPath)
  const read = await readJsonSafe(fullPath)
  if (!read.exists) {
    const err = new Error(`Release manifest not found: ${fullPath}`)
    err.code = 'MANIFEST_NOT_FOUND'
    throw err
  }
  if (read.error || typeof read.value !== 'object' || read.value === null) {
    const err = new Error(`Release manifest is invalid JSON: ${read.error?.message ?? 'not an object'}`)
    err.code = 'INVALID_MANIFEST'
    throw err
  }
  const doc = read.value
  if (doc.schemaVersion !== 1) {
    const err = new Error(`Unsupported release manifest schemaVersion: ${JSON.stringify(doc.schemaVersion)}`)
    err.code = 'INVALID_MANIFEST'
    throw err
  }
  return {
    path: fullPath,
    baseDir: resolve(fullPath, '..'),
    manifest: doc,
  }
}

/**
 * Resolve an artifact path against an offline directory or manifest directory and verify checksum.
 * @param {{ file?: string, path?: string, sha256?: string, bytes?: number }} artifactSpec
 * @param {string} [offlineDir]
 */
export async function resolveOfflineArtifact(artifactSpec, offlineDir) {
  const raw = artifactSpec?.path ?? artifactSpec?.file
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, code: 'ARTIFACT_SPEC_MISSING', message: 'Artifact spec has no local file path' }
  }
  const resolvedPath = isAbsolute(raw) ? raw : (offlineDir ? join(resolve(offlineDir), raw) : resolve(raw))
  const verification = await verifyArtifactChecksum(resolvedPath, {
    sha256: artifactSpec.sha256,
    bytes: artifactSpec.bytes,
  })
  return {
    ...verification,
    resolvedPath,
  }
}
