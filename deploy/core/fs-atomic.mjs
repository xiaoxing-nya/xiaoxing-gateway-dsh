/**
 * Atomic file writes, cross-process file locks with stale-PID recovery, and
 * scoped file snapshots. Zero external dependencies.
 * @module deploy/core/fs-atomic
 */

import { randomBytes } from 'node:crypto'
import { copyFile, lstat, mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'

const WINDOWS_TRANSIENT_RENAME_ERRORS = new Set(['EACCES', 'EBUSY', 'EPERM'])

function delay(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

/**
 * Check whether an OS PID currently exists (best-effort; EPERM means alive).
 * @param {number} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Atomically replace `filePath` with `content` (temp sibling + rename).
 * Creates parent directories automatically.
 * @param {string} filePath
 * @param {string|Uint8Array} content
 * @param {{ mode?: number, dirMode?: number }} [options]
 */
export async function writeFileAtomic(filePath, content, options = {}) {
  const target = resolve(filePath)
  await mkdir(dirname(target), {
    recursive: true,
    ...(options.dirMode !== undefined ? { mode: options.dirMode } : {}),
  })
  const temp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temp, content, {
      flag: 'wx',
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
    })
    let waitMs = 20
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temp, target)
        return
      } catch (error) {
        const retryable = process.platform === 'win32' && WINDOWS_TRANSIENT_RENAME_ERRORS.has(error?.code ?? '')
        if (!retryable || attempt >= 8) throw error
        await delay(waitMs)
        waitMs = Math.min(waitMs * 2, 200)
      }
    }
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Atomically write formatted JSON with LF trailing newline.
 * @param {string} filePath
 * @param {unknown} data
 */
export async function writeJsonAtomic(filePath, data) {
  const serialized = `${JSON.stringify(data, null, 2)}\n`
  await writeFileAtomic(filePath, serialized)
}

/**
 * Read JSON safely, returning `{ exists, value, error }` without throwing on ENOENT or parse errors.
 * @param {string} filePath
 * @returns {Promise<{ exists: boolean, value: unknown, error?: Error }>}
 */
export async function readJsonSafe(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8')
    try {
      return { exists: true, value: JSON.parse(raw) }
    } catch (parseError) {
      return { exists: true, value: undefined, error: parseError }
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, value: undefined }
    return { exists: true, value: undefined, error }
  }
}

/**
 * Acquire a cross-process lock file using `wx` exclusive creation.
 * Supports stale-holder detection when the recorded PID no longer exists.
 * @param {string} lockTargetPath - path to lock (lock file is `<path>.lock`).
 * @param {() => Promise<T>} fn - critical section.
 * @param {{ waitMs?: number, staleAfterMs?: number, ownerTag?: string }} [options]
 * @template T
 * @returns {Promise<T>}
 */
export async function withFileLock(lockTargetPath, fn, options = {}) {
  const lockPath = `${resolve(lockTargetPath)}.lock`
  const waitMs = typeof options.waitMs === 'number' && options.waitMs >= 0 ? options.waitMs : 30_000
  const staleAfterMs = typeof options.staleAfterMs === 'number' && options.staleAfterMs > 0 ? options.staleAfterMs : 300_000
  const ownerTag = typeof options.ownerTag === 'string' && options.ownerTag ? options.ownerTag : 'xiaoxing-gateway'
  const deadline = Date.now() + waitMs
  await mkdir(dirname(lockPath), { recursive: true })

  const holderPayload = JSON.stringify({
    pid: process.pid,
    owner: ownerTag,
    acquiredAt: new Date().toISOString(),
  }) + '\n'

  let acquired = false
  while (!acquired) {
    try {
      const handle = await open(lockPath, 'wx')
      try {
        await handle.writeFile(holderPayload, 'utf8')
      } finally {
        await handle.close()
      }
      acquired = true
      break
    } catch (error) {
      const contention = error?.code === 'EEXIST' || (error?.code === 'EPERM' && await pathExists(lockPath))
      if (!contention) throw error

      // Check whether the existing lock holder is dead or stale.
      let removedStale = false
      try {
        const raw = await readFile(lockPath, 'utf8')
        const info = JSON.parse(raw)
        const pidDead = Number.isInteger(info?.pid) && !isPidAlive(info.pid)
        const lockStat = await stat(lockPath).catch(() => null)
        const expired = lockStat !== null && (Date.now() - lockStat.mtimeMs) > staleAfterMs
        if (pidDead || expired) {
          await unlink(lockPath).catch(() => {})
          removedStale = true
        }
      } catch {
        const lockStat = await stat(lockPath).catch(() => null)
        if (lockStat !== null && (Date.now() - lockStat.mtimeMs) > staleAfterMs) {
          await unlink(lockPath).catch(() => {})
          removedStale = true
        }
      }
      if (removedStale) continue

      if (Date.now() >= deadline) {
        const err = new Error(`Timed out waiting for lock: ${lockPath}`)
        err.code = 'LOCK_TIMEOUT'
        throw err
      }
      await delay(50)
    }
  }

  try {
    return await fn()
  } finally {
    // Only remove the lock if we still own it.
    try {
      const raw = await readFile(lockPath, 'utf8')
      const info = JSON.parse(raw)
      if (info?.pid === process.pid) {
        await unlink(lockPath).catch(() => {})
      }
    } catch {
      await unlink(lockPath).catch(() => {})
    }
  }
}

/**
 * Test whether a path exists on disk without following broken symlinks.
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
export async function pathExists(targetPath) {
  try {
    await lstat(targetPath)
    return true
  } catch {
    return false
  }
}

/**
 * User-data directory names that rollback and program maintenance MUST NEVER overwrite or delete.
 */
export const PROTECTED_USER_DATA_DIRS = Object.freeze([
  'sessions',
  'workspaces',
  'attachments',
  'personas',
  'xiaoxing/personas',
  'credentials',
  '.credentials.yaml',
  'skills',
  'storages',
])

/**
 * Check whether a relative path points inside a protected user-data area.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isProtectedUserDataPath(relPath) {
  const normalized = String(relPath).replace(/\\/gu, '/').replace(/^\/+/u, '')
  if (!normalized) return false
  const parts = normalized.split('/')
  const first = parts[0]
  if (PROTECTED_USER_DATA_DIRS.includes(first)) return true
  for (const guarded of PROTECTED_USER_DATA_DIRS) {
    if (normalized === guarded || normalized.startsWith(`${guarded}/`)) return true
  }
  return false
}

/**
 * Copy a scoped allow-list of files from `sourceRoot` into `snapshotDir`.
 * Explicitly refuses any file inside protected user-data directories.
 * @param {string} sourceRoot
 * @param {string} snapshotDir
 * @param {string[]} relativePaths
 * @returns {Promise<{ copied: string[], missing: string[], skippedProtected: string[] }>}
 */
export async function snapshotScopedFiles(sourceRoot, snapshotDir, relativePaths) {
  const base = resolve(sourceRoot)
  const destBase = resolve(snapshotDir)
  await mkdir(destBase, { recursive: true })
  const copied = []
  const missing = []
  const skippedProtected = []

  for (const rawRel of relativePaths) {
    const rel = String(rawRel).replace(/\\/gu, '/').replace(/^\/+/u, '')
    if (!rel || rel.includes('..')) continue
    if (isProtectedUserDataPath(rel)) {
      skippedProtected.push(rel)
      continue
    }
    const src = resolve(base, rel)
    if (!src.startsWith(base)) continue
    if (!(await pathExists(src))) {
      missing.push(rel)
      continue
    }
    const srcStat = await lstat(src)
    if (srcStat.isFile()) {
      const dst = resolve(destBase, rel)
      await mkdir(dirname(dst), { recursive: true })
      await copyFile(src, dst)
      copied.push(rel)
    } else if (srcStat.isDirectory()) {
      const stack = [rel]
      while (stack.length > 0) {
        const curRel = stack.pop()
        if (isProtectedUserDataPath(curRel)) {
          skippedProtected.push(curRel)
          continue
        }
        const curSrc = resolve(base, curRel)
        const entries = await readdir(curSrc, { withFileTypes: true })
        for (const entry of entries) {
          const childRel = `${curRel}/${entry.name}`
          if (isProtectedUserDataPath(childRel)) {
            skippedProtected.push(childRel)
            continue
          }
          if (entry.isDirectory()) stack.push(childRel)
          else if (entry.isFile()) {
            const dst = resolve(destBase, childRel)
            await mkdir(dirname(dst), { recursive: true })
            await copyFile(resolve(base, childRel), dst)
            copied.push(childRel)
          }
        }
      }
    }
  }
  return { copied, missing, skippedProtected }
}

/**
 * Restore ONLY the recorded scoped files from `snapshotDir` into `targetRoot`.
 * Refuses protected user-data paths and never wipes unrelated files in `targetRoot`.
 * @param {string} snapshotDir
 * @param {string} targetRoot
 * @param {string[]} copiedRelativePaths
 * @returns {Promise<{ restored: string[], skippedProtected: string[] }>}
 */
export async function restoreScopedFiles(snapshotDir, targetRoot, copiedRelativePaths) {
  const srcBase = resolve(snapshotDir)
  const dstBase = resolve(targetRoot)
  const restored = []
  const skippedProtected = []

  for (const rawRel of copiedRelativePaths) {
    const rel = String(rawRel).replace(/\\/gu, '/').replace(/^\/+/u, '')
    if (!rel || rel.includes('..')) continue
    if (isProtectedUserDataPath(rel)) {
      skippedProtected.push(rel)
      continue
    }
    const src = resolve(srcBase, rel)
    const dst = resolve(dstBase, rel)
    if (!src.startsWith(srcBase) || !dst.startsWith(dstBase)) continue
    if (!(await pathExists(src))) continue
    const content = await readFile(src)
    await writeFileAtomic(dst, content)
    restored.push(rel)
  }
  return { restored, skippedProtected }
}

/**
 * List regular files recursively relative to `rootDir`.
 * @param {string} rootDir
 * @returns {Promise<string[]>}
 */
export async function listFilesRecursive(rootDir) {
  const base = resolve(rootDir)
  if (!(await pathExists(base))) return []
  const out = []
  async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) out.push(relative(base, full).replace(/\\/gu, '/'))
    }
  }
  await walk(base)
  return out.sort()
}
