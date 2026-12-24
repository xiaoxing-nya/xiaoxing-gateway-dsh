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
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { pathExists, readJsonSafe } from './fs-atomic.mjs'

/** Required Node.js runtime engine range matching `@deepseek-ai/dsh` and `@xiaoxing/gateway`. */
export const REQUIRED_NODE_ENGINE = '^24.22.3 || >=26.13.1'

/**
 * Canonical DSH release channels offered by the setup wizard & CLI:
 * - `stable`: official stable channel (Web CLI npm `@latest` / Windows Desktop `stable.yml`)
 * - `dev`: development preview channel (Web CLI npm `@next` / Windows Desktop `nightly.yml`)
 */
export const DSH_RELEASE_CHANNELS = Object.freeze({
  stable: Object.freeze({
    id: 'stable',
    label: 'Stable (正式版)',
    npmTag: 'latest',
    desktopFeedChannel: 'stable',
    description: 'Recommended stable channel (Web: npm @latest / Desktop: stable.yml)',
  }),
  dev: Object.freeze({
    id: 'dev',
    label: 'Dev / Next (开发版)',
    npmTag: 'next',
    desktopFeedChannel: 'nightly',
    description: 'Development preview channel (Web: npm @next / Desktop: nightly.yml; compatible with ^0.3.0-rc.4 plugins)',
  }),
})

/**
 * Canonical XiaoxingBot suite plugin catalog (strictly `@xiaoxing/*`).
 * Never depends on sibling workspace paths; defaults point to public GitHub repos
 * and can be overridden via `--manifest`, `--offline-dir`, or `--gateway-spec`.
 */
export const XIAOXING_SUITE_CATALOG = Object.freeze([
  Object.freeze({
    id: 'gateway',
    packageName: '@xiaoxing/gateway',
    githubRepo: 'xiaoxing-nya/xiaoxing-gateway-dsh',
    defaultBranch: 'main',
    defaultSpec: 'https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/refs/heads/main.tar.gz',
    enginesDsh: '^0.3.0-rc.4',
    title: Object.freeze({ en: 'Xiaoxing Gateway', zh: '小星网关' }),
    description: Object.freeze({
      en: 'Local suite management, on-demand diagnostics & repair, and native slash-command hub',
      zh: '本机套件管理、按需诊断修复与原生命令协调核心',
    }),
  }),
  Object.freeze({
    id: 'persona-manager',
    packageName: '@xiaoxing/persona-manager',
    githubRepo: 'xiaoxing-nya/persona-manager',
    defaultBranch: 'main',
    defaultSpec: 'https://github.com/xiaoxing-nya/persona-manager/archive/refs/heads/main.tar.gz',
    enginesDsh: '^0.3.0-rc.4',
    title: Object.freeze({ en: 'Xiaoxing Persona Manager', zh: '小星人格管理' }),
    description: Object.freeze({
      en: 'Manage persona groups/files and apply them as same-named DSH Agent presets',
      zh: '管理多人设分组与人设文件，并一键应用为同名 DSH Agent 预设',
    }),
  }),
  Object.freeze({
    id: 'api-provider-manager',
    packageName: '@xiaoxing/api-provider-manager',
    githubRepo: 'xiaoxing-nya/api-provider-manager',
    defaultBranch: 'main',
    defaultSpec: 'https://github.com/xiaoxing-nya/api-provider-manager/archive/refs/heads/main.tar.gz',
    enginesDsh: '^0.3.0-rc.4',
    title: Object.freeze({ en: 'Xiaoxing API Provider Manager', zh: '小星第三方 API 管理' }),
    description: Object.freeze({
      en: 'Onboard custom third-party API providers with model metadata enrichment & live sync',
      zh: '第三方自定义模型供应商接入、元数据补全与实时模型同步',
    }),
  }),
])

export const XIAOXING_PLUGIN_PRESETS = Object.freeze({
  full: Object.freeze(['@xiaoxing/gateway', '@xiaoxing/persona-manager', '@xiaoxing/api-provider-manager']),
  core: Object.freeze(['@xiaoxing/gateway']),
  none: Object.freeze([]),
})

const CATALOG_BY_ALIAS = new Map()
for (const entry of XIAOXING_SUITE_CATALOG) {
  CATALOG_BY_ALIAS.set(entry.packageName.toLowerCase(), entry)
  CATALOG_BY_ALIAS.set(entry.id.toLowerCase(), entry)
}
CATALOG_BY_ALIAS.set('persona', XIAOXING_SUITE_CATALOG[1])
CATALOG_BY_ALIAS.set('api', XIAOXING_SUITE_CATALOG[2])
CATALOG_BY_ALIAS.set('api-manager', XIAOXING_SUITE_CATALOG[2])

/**
 * Look up one Xiaoxing suite plugin entry by package name or short alias.
 * @param {string} nameOrAlias
 */
export function findXiaoxingCatalogEntry(nameOrAlias) {
  if (typeof nameOrAlias !== 'string') return null
  return CATALOG_BY_ALIAS.get(nameOrAlias.trim().toLowerCase()) ?? null
}

/**
 * Resolve a channel (`stable` | `dev`) and optional explicit version into concrete Web/Desktop targets.
 * @param {{ channel?: string, version?: string, mode?: 'web' | 'desktop' }} [options]
 */
export function resolveDshChannelTarget({ channel, version, mode = 'web' } = {}) {
  const cleanChannel = typeof channel === 'string' && channel.trim()
    ? channel.trim().toLowerCase()
    : undefined
  const cleanVersion = typeof version === 'string' && version.trim()
    ? version.trim()
    : undefined

  if (cleanChannel && cleanChannel !== 'stable' && cleanChannel !== 'dev') {
    const err = new Error(`Unsupported DSH release channel "${channel}". Use "stable" or "dev".`)
    err.code = 'INVALID_ARGUMENT'
    throw err
  }

  // If user gave an explicit pinned version or dist-tag (e.g. `0.3.0-rc.5` or `alpha`), preserve it.
  if (cleanVersion && cleanVersion !== 'latest' && cleanVersion !== 'stable' && cleanVersion !== 'dev' && cleanVersion !== 'next' && cleanVersion !== 'nightly') {
    const resolvedChannel = cleanChannel ?? (cleanVersion.includes('alpha') || cleanVersion.includes('nightly') ? 'dev' : 'stable')
    const chMeta = DSH_RELEASE_CHANNELS[resolvedChannel]
    return {
      channel: resolvedChannel,
      npmTag: chMeta.npmTag,
      desktopFeedChannel: chMeta.desktopFeedChannel,
      requestedVersion: cleanVersion,
      explicitVersion: true,
    }
  }

  const isDev = cleanChannel === 'dev'
    || cleanVersion === 'dev'
    || cleanVersion === 'next'
    || cleanVersion === 'nightly'
  const resolvedChannel = isDev ? 'dev' : 'stable'
  const chMeta = DSH_RELEASE_CHANNELS[resolvedChannel]
  return {
    channel: resolvedChannel,
    npmTag: chMeta.npmTag,
    desktopFeedChannel: chMeta.desktopFeedChannel,
    requestedVersion: mode === 'desktop' ? 'latest' : chMeta.npmTag,
    explicitVersion: false,
  }
}

/**
 * Resolve a plugin selection preset (`full` | `core` | `none`) or custom comma-separated/array list
 * into canonical `@xiaoxing/*` package names in deterministic install order.
 *
 * @param {string | readonly string[] | undefined | null} selection
 * @param {{ skipGateway?: boolean }} [options]
 * @returns {string[]}
 */
export function resolvePluginSelection(selection, { skipGateway = false } = {}) {
  if (selection === undefined || selection === null || selection === '') {
    return skipGateway ? [] : ['@xiaoxing/gateway']
  }
  if (typeof selection === 'string') {
    const trimmed = selection.trim().toLowerCase()
    if (trimmed in XIAOXING_PLUGIN_PRESETS) {
      return [...XIAOXING_PLUGIN_PRESETS[trimmed]]
    }
    selection = selection.split(',').map(s => s.trim()).filter(Boolean)
  }
  if (!Array.isArray(selection)) {
    const err = new Error('Invalid plugin selection. Use full, core, none, or a comma-separated list of @xiaoxing/* plugins.')
    err.code = 'INVALID_ARGUMENT'
    throw err
  }
  const selected = new Set()
  for (const raw of selection) {
    const token = String(raw || '').trim()
    if (!token) continue
    const low = token.toLowerCase()
    if (low === 'none') return []
    if (low === 'full') {
      for (const pkg of XIAOXING_PLUGIN_PRESETS.full) selected.add(pkg)
      continue
    }
    if (low === 'core') {
      selected.add('@xiaoxing/gateway')
      continue
    }
    const entry = findXiaoxingCatalogEntry(token)
    if (entry) {
      selected.add(entry.packageName)
      continue
    }
    if (token.startsWith('@xiaoxing/')) {
      selected.add(token)
      continue
    }
    const err = new Error(`Unsupported plugin "${token}". Xiaoxing Gateway setup only installs @xiaoxing/* suite plugins (${XIAOXING_SUITE_CATALOG.map(e => e.id).join(', ')}).`)
    err.code = 'NON_XIAOXING_PLUGIN_FORBIDDEN'
    throw err
  }
  // Keep canonical catalog order (gateway first), followed by any extra @xiaoxing/* packages.
  const ordered = []
  for (const entry of XIAOXING_SUITE_CATALOG) {
    if (selected.has(entry.packageName)) {
      ordered.push(entry.packageName)
      selected.delete(entry.packageName)
    }
  }
  for (const extra of selected) ordered.push(extra)
  return ordered
}

/**
 * Best-effort, short-timeout lookup of live npm dist-tags for `@deepseek-ai/dsh`
 * so interactive setup can display real current versions alongside channel labels.
 * Gracefully returns `null` offline or on timeout.
 */
export async function fetchNpmDshDistTags({ registry, fetchImpl = globalThis.fetch, timeoutMs = 2500 } = {}) {
  if (typeof fetchImpl !== 'function') return null
  const base = (typeof registry === 'string' && registry.trim() ? registry.trim() : 'https://registry.npmjs.org').replace(/\/+$/u, '')
  const url = `${base}/-/package/@deepseek-ai/dsh/dist-tags`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { signal: controller.signal })
    if (!res?.ok) return null
    const data = await res.json()
    if (!data || typeof data !== 'object') return null
    return {
      latest: typeof data.latest === 'string' ? data.latest : null,
      next: typeof data.next === 'string' ? data.next : null,
      alpha: typeof data.alpha === 'string' ? data.alpha : null,
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

const HEX_SHA_40 = /^[0-9a-f]{40}$/iu

/**
 * Parse a GitHub shorthand (`github:owner/repo[#ref]`), repository URL, or GitHub
 * archive tarball URL into `{ owner, repo, ref, pinnedSha }`.
 * Returns `null` for non-GitHub specs (local paths, npm registry specs, other hosts).
 * @param {string} rawSpec
 */
export function parseGitHubSpec(rawSpec) {
  if (typeof rawSpec !== 'string') return null
  const spec = rawSpec.trim()
  if (!spec) return null

  // github:owner/repo[#ref]
  const shortMatch = /^github:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:#([^&\s]+))?$/iu.exec(spec)
  if (shortMatch) {
    const ref = shortMatch[3] || 'main'
    return {
      owner: shortMatch[1],
      repo: shortMatch[2],
      ref,
      pinnedSha: HEX_SHA_40.test(ref) ? ref.toLowerCase() : null,
    }
  }

  // https://github.com/owner/repo/archive/refs/heads/<branch>.tar.gz
  const branchArchive = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/archive\/refs\/heads\/([^/]+)\.tar\.gz$/iu.exec(spec)
  if (branchArchive) {
    return {
      owner: branchArchive[1],
      repo: branchArchive[2],
      ref: branchArchive[3],
      pinnedSha: null,
    }
  }

  // https://github.com/owner/repo/archive/refs/tags/<tag>.tar.gz
  const tagArchive = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/archive\/refs\/tags\/([^/]+)\.tar\.gz$/iu.exec(spec)
  if (tagArchive) {
    return {
      owner: tagArchive[1],
      repo: tagArchive[2],
      ref: tagArchive[3],
      pinnedSha: null,
      isTag: true,
    }
  }

  // https://github.com/owner/repo/archive/<40-hex-sha>.tar.gz
  const shaArchive = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/archive\/([0-9a-f]{40})\.tar\.gz$/iu.exec(spec)
  if (shaArchive) {
    return {
      owner: shaArchive[1],
      repo: shaArchive[2],
      ref: 'main',
      pinnedSha: shaArchive[3].toLowerCase(),
    }
  }

  // https://github.com/owner/repo[.git][#ref]
  const repoUrl = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:#([^&\s]+))?$/iu.exec(spec)
  if (repoUrl) {
    const ref = repoUrl[3] || 'main'
    return {
      owner: repoUrl[1],
      repo: repoUrl[2],
      ref,
      pinnedSha: HEX_SHA_40.test(ref) ? ref.toLowerCase() : null,
    }
  }

  return null
}

/**
 * Resolve a GitHub branch/tag SHA over pure HTTPS Smart HTTP (`info/refs?service=git-upload-pack`).
 * Requires ZERO `git` binary and does NOT consume GitHub REST API rate limits.
 * @param {string} owner
 * @param {string} repo
 * @param {{ ref?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 * @returns {Promise<string | null>}
 */
export async function fetchGitHubRefSha(owner, repo, { ref = 'main', fetchImpl = globalThis.fetch, timeoutMs = 4000 } = {}) {
  if (typeof fetchImpl !== 'function') return null
  const url = `https://github.com/${owner}/${repo}.git/info/refs?service=git-upload-pack`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { signal: controller.signal })
    if (!res?.ok) return null
    const body = await res.text()
    const escaped = ref.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    const headPattern = new RegExp(`([0-9a-f]{40})\\s+refs/heads/${escaped}(?:\\s|\\0|$)`, 'iu')
    const headMatch = headPattern.exec(body)
    if (headMatch?.[1]) return headMatch[1].toLowerCase()
    const tagPattern = new RegExp(`([0-9a-f]{40})\\s+refs/tags/${escaped}(?:\\^\\{\\})?(?:\\s|\\0|$)`, 'iu')
    const tagMatch = tagPattern.exec(body)
    if (tagMatch?.[1]) return tagMatch[1].toLowerCase()
    if (ref === 'HEAD' || ref === 'main') {
      const fallbackHead = /([0-9a-f]{40})\s+HEAD(?:\s|\0|$)/iu.exec(body)
      if (fallbackHead?.[1]) return fallbackHead[1].toLowerCase()
    }
    return null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Convert a GitHub plugin spec (`github:owner/repo`, repo URL, or GitHub archive URL)
 * into a git-free HTTPS `.tar.gz` URL accepted by both `dsh plugin add` and `pnpm add`
 * without spawning `git` or triggering `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`.
 *
 * When `resolveLatestSha` is true (default), resolves the target ref to an immutable
 * `https://github.com/<owner>/<repo>/archive/<sha>.tar.gz` URL over pure HTTPS so
 * subsequent updates detect new commits cleanly and skip no-op reinstalls instantly.
 *
 * @param {string} rawSpec
 * @param {{ resolveLatestSha?: boolean, refreshPinned?: boolean, fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function resolveGitHubTarballSpec(rawSpec, {
  resolveLatestSha = true,
  refreshPinned = false,
  strictRefresh = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = 4000,
} = {}) {
  const parsed = parseGitHubSpec(rawSpec)
  if (!parsed) {
    return { spec: rawSpec, isGitHub: false, immutable: false, sha: null }
  }
  const { owner, repo, ref, pinnedSha, isTag } = parsed
  if (pinnedSha && !refreshPinned) {
    return {
      spec: `https://github.com/${owner}/${repo}/archive/${pinnedSha}.tar.gz`,
      isGitHub: true,
      immutable: true,
      sha: pinnedSha,
    }
  }
  if (resolveLatestSha) {
    const sha = await fetchGitHubRefSha(owner, repo, { ref, fetchImpl, timeoutMs })
    if (sha) {
      return {
        spec: `https://github.com/${owner}/${repo}/archive/${sha}.tar.gz`,
        isGitHub: true,
        immutable: true,
        sha,
      }
    }
  }
  // Never silently downgrade an explicitly pinned immutable SHA back to a mutable branch URL!
  if (pinnedSha) {
    if (strictRefresh) {
      const err = new Error(`Failed to resolve latest commit SHA for ${owner}/${repo} (${ref}); refusing to downgrade pinned artifact ${pinnedSha.slice(0, 8)} to mutable branch URL.`)
      err.code = 'ARTIFACT_RESOLUTION_FAILED'
      throw err
    }
    return {
      spec: `https://github.com/${owner}/${repo}/archive/${pinnedSha}.tar.gz`,
      isGitHub: true,
      immutable: true,
      sha: pinnedSha,
      refreshFailed: true,
    }
  }
  const fallbackUrl = isTag
    ? `https://github.com/${owner}/${repo}/archive/refs/tags/${ref}.tar.gz`
    : `https://github.com/${owner}/${repo}/archive/refs/heads/${ref}.tar.gz`
  return {
    spec: fallbackUrl,
    isGitHub: true,
    immutable: false,
    sha: null,
  }
}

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
    // Compare core tuple against upper bound so e.g. 25.0.0-alpha.1 never satisfies ^24.22.3.
    if (ver.major !== upper.major) return ver.major < upper.major
    if (ver.minor !== upper.minor) return ver.minor < upper.minor
    return ver.patch < upper.patch
  }
  if (comp.startsWith('~')) {
    const base = parseSemver(comp.slice(1))
    if (!base) return false
    if (compareSemver(ver, base) < 0) return false
    const upper = { major: base.major, minor: base.minor + 1, patch: 0, prerelease: [] }
    if (ver.major !== upper.major) return ver.major < upper.major
    if (ver.minor !== upper.minor) return ver.minor < upper.minor
    return ver.patch < upper.patch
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
 * Check whether a Node.js runtime version satisfies DSH's required Node engine range
 * (`^24.22.3 || >=26.13.1` by default).
 * @param {string} nodeVersion
 * @param {string} [range=REQUIRED_NODE_ENGINE]
 * @returns {{ compatible: boolean, version: string, requiredRange: string, reason: string }}
 */
export function checkNodeCompatibility(nodeVersion, range = REQUIRED_NODE_ENGINE) {
  const cleanVersion = typeof nodeVersion === 'string' ? nodeVersion.trim().replace(/^v/u, '') : String(nodeVersion ?? '')
  const parsed = parseSemver(cleanVersion)
  if (!parsed) {
    return {
      compatible: false,
      version: cleanVersion || 'unknown',
      requiredRange: range,
      reason: `Unparseable Node.js version: ${JSON.stringify(nodeVersion)}`,
    }
  }
  const orGroups = String(range).split('||').map(s => s.trim()).filter(Boolean)
  for (const group of orGroups) {
    const parts = group.split(/\s+/u).filter(Boolean)
    if (parts.length > 0 && parts.every(part => satisfiesComparator(parsed, part))) {
      return {
        compatible: true,
        version: cleanVersion,
        requiredRange: range,
        reason: `Node.js v${cleanVersion} satisfies required range "${range}".`,
      }
    }
  }
  return {
    compatible: false,
    version: cleanVersion,
    requiredRange: range,
    reason: `Node.js v${cleanVersion} does not satisfy required range "${range}".`,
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
 * Compute streaming SHA-512 base64 digest of a file on disk (electron-builder feed format).
 * @param {string} filePath
 * @returns {Promise<{ sha512: string, bytes: number }>}
 */
export async function computeFileSha512Base64(filePath) {
  const info = await stat(filePath)
  const hash = createHash('sha512')
  await new Promise((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', rejectPromise)
    stream.on('end', resolvePromise)
  })
  return {
    sha512: hash.digest('base64'),
    bytes: info.size,
  }
}

/**
 * Verify a local artifact against an expected SHA-256 (hex), SHA-512 (base64), and/or byte length.
 * @param {string} filePath
 * @param {{ sha256?: string, sha512?: string, bytes?: number }} expected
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
  let actualSha512 = null
  if (typeof expected.sha512 === 'string' && expected.sha512.trim()) {
    const computed512 = await computeFileSha512Base64(filePath)
    actualSha512 = computed512.sha512
    const want512 = expected.sha512.trim()
    if (actualSha512 !== want512) {
      return {
        ok: false,
        code: 'SHA512_MISMATCH',
        message: `SHA-512 mismatch for ${basename(filePath)}: expected ${want512}, got ${actualSha512}`,
        actual: { ...actual, sha512: actualSha512 },
        expected: want512,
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
    verifiedSha512: Boolean(expected.sha512),
    sha256: actual.sha256,
    ...(actualSha512 ? { sha512: actualSha512 } : {}),
    bytes: actual.bytes,
  }
}

/**
 * Parse electron-builder release feed YAML (e.g. `stable.yml`) including folded
 * multiline scalars (`>-`, `>`, `|-`, `|`) without external dependencies.
 * @param {string} yamlText
 * @param {string} [baseFeedUrl]
 */
export function parseDesktopFeedYaml(yamlText, baseFeedUrl = '') {
  if (typeof yamlText !== 'string' || !yamlText.trim()) {
    const err = new Error('Desktop release feed YAML is empty')
    err.code = 'INVALID_FEED'
    throw err
  }
  const lines = yamlText.replace(/\r\n/gu, '\n').split('\n')
  const fields = {}
  let firstFileSize = null
  let firstFileUrl = null
  let firstFileSha512 = null

  const unquote = val => {
    const trimmed = val.trim()
    if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
      return trimmed.slice(1, -1)
    }
    return trimmed
  }

  const readScalar = (startIdx, inlineValue, baseIndent) => {
    const v = inlineValue.trim()
    if (v === '>-' || v === '>' || v === '|-' || v === '|') {
      const parts = []
      let idx = startIdx + 1
      while (idx < lines.length) {
        const line = lines[idx]
        if (line.trim() === '') {
          idx += 1
          continue
        }
        const indent = line.length - line.trimStart().length
        if (indent <= baseIndent) break
        parts.push(line.trim())
        idx += 1
      }
      return { value: parts.join(''), nextIndex: idx - 1 }
    }
    return { value: unquote(v), nextIndex: startIdx }
  }

  let inFiles = false
  let fileItemCount = 0
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line.trim() || line.trim().startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (indent === 0) {
      inFiles = false
      const colon = line.indexOf(':')
      if (colon < 0) continue
      const key = line.slice(0, colon).trim()
      const rest = line.slice(colon + 1)
      if (key === 'files') {
        inFiles = true
        fileItemCount = 0
        continue
      }
      const res = readScalar(i, rest, indent)
      fields[key] = res.value
      i = res.nextIndex
      continue
    }
    if (inFiles) {
      const trimmed = line.trim()
      if (trimmed === '-') {
        fileItemCount += 1
        continue
      }
      const seqMatch = /^(\s*-\s+)/u.exec(line)
      if (seqMatch) {
        fileItemCount += 1
      }
      const keyIndent = seqMatch ? seqMatch[1].length : indent
      const cleaned = seqMatch ? line.slice(seqMatch[1].length).trim() : trimmed
      const colon = cleaned.indexOf(':')
      if (colon < 0) continue
      const key = cleaned.slice(0, colon).trim()
      const rest = cleaned.slice(colon + 1)
      const res = readScalar(i, rest, keyIndent)
      if (fileItemCount === 1) {
        if (key === 'url' && firstFileUrl === null) firstFileUrl = res.value
        if (key === 'sha512' && firstFileSha512 === null) firstFileSha512 = res.value
        if (key === 'size' && firstFileSize === null && /^\d+$/u.test(res.value)) firstFileSize = Number(res.value)
      }
      i = res.nextIndex
    }
  }

  const version = typeof fields.version === 'string' && fields.version.trim() ? fields.version.trim() : null
  const rawPath = firstFileUrl || fields.path || null
  const sha512 = firstFileSha512 || fields.sha512 || null
  if (!version || !rawPath) {
    const err = new Error('Desktop release feed YAML missing required version or installer path')
    err.code = 'INVALID_FEED'
    throw err
  }
  const downloadUrl = /^https?:\/\//iu.test(rawPath)
    ? rawPath
    : (baseFeedUrl ? new URL(rawPath, baseFeedUrl.endsWith('/') ? baseFeedUrl : `${baseFeedUrl}/`).href : rawPath)

  return {
    version,
    downloadUrl,
    sha512,
    size: firstFileSize,
    releaseDate: fields.releaseDate ?? null,
  }
}

/**
 * Fetch and parse the official electron-builder Desktop feed manifest (e.g. `stable.yml`).
 * @param {string} feedUrl
 * @param {{ channel?: string, fetchImpl?: typeof fetch }} [options]
 */
export async function fetchDesktopFeedRelease(feedUrl, { channel = 'stable', fetchImpl = globalThis.fetch } = {}) {
  if (typeof feedUrl !== 'string' || !feedUrl.trim()) {
    const err = new Error('No verified Desktop feed URL is available for this platform')
    err.code = 'UNSUPPORTED_PLATFORM'
    throw err
  }
  const base = feedUrl.endsWith('/') ? feedUrl : `${feedUrl}/`
  const feedFileUrl = `${base}${channel}.yml`
  const res = await fetchImpl(feedFileUrl)
  if (!res.ok) {
    const err = new Error(`Failed to fetch Desktop release feed ${feedFileUrl} (HTTP ${res.status})`)
    err.code = 'FEED_FETCH_FAILED'
    throw err
  }
  const text = await res.text()
  return {
    ...parseDesktopFeedYaml(text, base),
    feedFileUrl,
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

const FINGERPRINT_ROOT_FILES = ['client.js', 'cordis.patch.yml', 'icon.svg', 'index.js', 'package.json']
const FINGERPRINT_SUBDIRS = ['deploy', 'lib']
const FINGERPRINT_EXT_RE = /\.(?:js|mjs|cjs|json|yml|yaml)$/iu
const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/iu

async function collectRelativeSourceFiles(rootDir, relDir, out) {
  const fullDir = join(rootDir, relDir)
  let entries
  try {
    entries = await readdir(fullDir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const ent of entries) {
    if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'tests') continue
    const relPath = `${relDir}/${ent.name}`
    if (ent.isDirectory()) {
      await collectRelativeSourceFiles(rootDir, relPath, out)
    } else if (ent.isFile() && FINGERPRINT_EXT_RE.test(ent.name)) {
      out.push(relPath)
    }
  }
}

/**
 * Compute a deterministic SHA-256 content fingerprint directly from the ACTUAL installed/loaded
 * package directory files, completely independent of any Profile `package.json` dependency spec (R3-04).
 * Also reads module-local commit metadata (`gitHead` / `commitSha` / `xiaoxingCommit`) if present.
 *
 * @param {string} packageDir
 */
export async function computePackageContentFingerprint(packageDir) {
  if (typeof packageDir !== 'string' || !packageDir.trim()) {
    return { ok: false, fingerprint: null, fileCount: 0, moduleDir: null, moduleVersion: null, moduleCommitSha: null }
  }
  const resolvedDir = await realpath(packageDir).catch(() => resolve(packageDir))
  if (!(await pathExists(resolvedDir))) {
    return { ok: false, fingerprint: null, fileCount: 0, moduleDir: resolvedDir, moduleVersion: null, moduleCommitSha: null }
  }
  const pkgRead = await readJsonSafe(join(resolvedDir, 'package.json'))
  const moduleVersion = pkgRead.exists && !pkgRead.error && typeof pkgRead.value?.version === 'string' && pkgRead.value.version.trim()
    ? pkgRead.value.version.trim()
    : null
  const rawCommit = pkgRead.exists && !pkgRead.error && pkgRead.value && typeof pkgRead.value === 'object'
    ? (pkgRead.value.gitHead ?? pkgRead.value.commitSha ?? pkgRead.value.xiaoxingCommit ?? null)
    : null
  const moduleCommitSha = typeof rawCommit === 'string' && FULL_COMMIT_SHA_RE.test(rawCommit.trim())
    ? rawCommit.trim().toLowerCase()
    : null

  const relFiles = []
  for (const name of FINGERPRINT_ROOT_FILES) {
    if (await pathExists(join(resolvedDir, name))) {
      relFiles.push(name)
    }
  }
  for (const sub of FINGERPRINT_SUBDIRS) {
    await collectRelativeSourceFiles(resolvedDir, sub, relFiles)
  }
  relFiles.sort()

  if (relFiles.length === 0) {
    return { ok: false, fingerprint: null, fileCount: 0, moduleDir: resolvedDir, moduleVersion, moduleCommitSha }
  }

  const hash = createHash('sha256')
  let hashedCount = 0
  for (const rel of relFiles) {
    try {
      const bytes = await readFile(join(resolvedDir, rel))
      hash.update(rel)
      hash.update('\0')
      hash.update(bytes)
      hash.update('\0')
      hashedCount += 1
    } catch {
      return { ok: false, fingerprint: null, fileCount: hashedCount, moduleDir: resolvedDir, moduleVersion, moduleCommitSha }
    }
  }
  return {
    ok: hashedCount > 0,
    fingerprint: hashedCount > 0 ? `sha256:${hash.digest('hex')}` : null,
    fileCount: hashedCount,
    moduleDir: resolvedDir,
    moduleVersion,
    moduleCommitSha,
  }
}

/**
 * Inspect resolved tarball commit SHA for `packageName` from pnpm lockfiles (`pnpm-lock.yaml` or
 * `node_modules/.pnpm/lock.yaml`), ignoring declared `specifier:` lines (R3-04).
 * Returns lowercase 40-hex SHA or `null` if unavailable.
 *
 * @param {string} profileDir
 * @param {string} [packageName='@xiaoxing/gateway']
 */
export async function readPnpmLockResolvedPackageSha(profileDir, packageName = '@xiaoxing/gateway') {
  if (typeof profileDir !== 'string' || !profileDir.trim()) return null
  const candidates = [
    join(profileDir, 'node_modules', '.pnpm', 'lock.yaml'),
    join(profileDir, 'pnpm-lock.yaml'),
  ]
  const escapedPkg = packageName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  for (const lockPath of candidates) {
    let text
    try {
      text = await readFile(lockPath, 'utf8')
    } catch {
      continue
    }
    // 1. Importer resolved `version:` line under `'@xiaoxing/gateway':` (never `specifier:`!)
    const importerRe = new RegExp(`['"]?${escapedPkg}['"]?:[\\r\\n]+(?:[ \\t]+[^\\r\\n]*[\\r\\n]+)*?[ \\t]+version:\\s*['"]?(https?:\\/\\/[^\\s'"]+)['"]?`, 'u')
    const impMatch = importerRe.exec(text)
    if (impMatch?.[1]) {
      const sha = parseGitHubSpec(impMatch[1])?.pinnedSha?.toLowerCase() ?? null
      if (sha) return sha
    }
    // 2. Packages table key `'@xiaoxing/gateway@https://.../archive/<sha>.tar.gz':`
    const pkgKeyRe = new RegExp(`['"]?${escapedPkg}@(https?:\\/\\/[^'")\\s]+)['"]?`, 'u')
    const pkgMatch = pkgKeyRe.exec(text)
    if (pkgMatch?.[1]) {
      const sha = parseGitHubSpec(pkgMatch[1])?.pinnedSha?.toLowerCase() ?? null
      if (sha) return sha
    }
  }
  return null
}
