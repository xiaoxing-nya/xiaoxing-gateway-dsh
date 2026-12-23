/**
 * Standalone package contract validator for `@xiaoxing/gateway`.
 *
 * Checks:
 * - `package.json` fields, exports, `files`, `engines.dsh`, `dsh.bundle`, `dsh.client`
 * - `cordis.patch.yml` LF formatting and expected row
 * - `locale/en.json` and `locale/zh.json` metadata completeness
 * - `icon.svg` self-containment (36x36, no `<style>`, no `<text>`, no `<script>`)
 * - `deploy/` standalone self-containment (zero external imports outside `deploy/` or `node:*`)
 * - All relative Markdown links across README, CONTRIBUTING, deploy/README, and docs/*
 * - Syntax checks for every `.js` / `.mjs` module using inherited stdio (Windows sandbox safe)
 */

import { spawnSync } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const problems = []
const note = msg => problems.push(msg)
const expect = (cond, msg) => { if (!cond) note(msg) }

async function isFile(rel) {
  try { return (await stat(resolve(root, rel))).isFile() } catch { return false }
}

async function isDir(rel) {
  try { return (await stat(resolve(root, rel))).isDirectory() } catch { return false }
}

async function listFiles(dirRel) {
  const out = []
  async function walk(cur) {
    const entries = await readdir(cur, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.local') continue
      const full = join(cur, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) out.push(relative(root, full).replace(/\\/gu, '/'))
    }
  }
  await walk(resolve(root, dirRel))
  return out.sort()
}

// 1. Validate package.json
const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
expect(manifest.name === '@xiaoxing/gateway', 'package name must be @xiaoxing/gateway')
expect(manifest.type === 'module', 'package must be ESM ("type": "module")')
expect(manifest.private === true, 'private must remain true until publishing is explicitly authorized')
expect(manifest.license === 'MIT', 'license must be MIT')
expect(manifest.author?.name === 'xiaoxing-nya', 'author.name must be xiaoxing-nya')
expect(manifest.author?.email === 'xiaoxing_bot@luoli.my', 'author.email must be xiaoxing_bot@luoli.my')
expect(manifest.engines?.node === '^24.22.3 || >=26.13.1', 'engines.node must match DSH host ^24.22.3 || >=26.13.1')
expect(typeof manifest.engines?.dsh === 'string' && manifest.engines.dsh.includes('0.3.0-rc.4'), 'engines.dsh must target 0.3.0-rc.4')
expect(manifest.dsh?.manifestVersion === 1, 'dsh.manifestVersion must be 1')
expect(manifest.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch must point to ./cordis.patch.yml')
expect(manifest.dsh?.client?.platform === 'web', 'dsh.client.platform must be web')
for (const dep of ['@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-client-locale']) {
  expect(manifest.dsh?.client?.inject?.includes(dep), `dsh.client.inject must include ${dep}`)
}

// 2. Required shipped files and directories
const requiredFiles = [
  'index.js',
  'client.js',
  'install.sh',
  'install.ps1',
  'cordis.patch.yml',
  'icon.svg',
  'README.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'LICENSE',
  'locale/en.json',
  'locale/zh.json',
  'deploy/xiaoxing.ps1',
  'deploy/xiaoxing.sh',
  'deploy/README.md',
  'docs/command-protocol-v1.md',
  'docs/deployment-and-ops.md',
  'docs/gateway-design.md',
  'docs/acceptance-matrix.md',
]
for (const f of requiredFiles) {
  expect(await isFile(f), `missing required file: ${f}`)
}
for (const d of ['lib', 'lib/commands', 'lib/host', 'deploy', 'deploy/core', 'docs', 'locale', 'tests', 'scripts']) {
  expect(await isDir(d), `missing required directory: ${d}`)
}
for (const entry of ['index.js', 'client.js', 'install.sh', 'install.ps1', 'lib', 'deploy', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'docs', 'LICENSE']) {
  expect(Array.isArray(manifest.files) && manifest.files.includes(entry), `package.json files must include ${entry}`)
}
for (const [exp, target] of Object.entries(manifest.exports ?? {})) {
  if (typeof target !== 'string' || exp.includes('*') || target.includes('*')) continue
  expect(await isFile(target.replace(/^\.\//u, '')), `export "${exp}" points to missing file "${target}"`)
}

// 3. Validate cordis.patch.yml
const patchText = await readFile(resolve(root, 'cordis.patch.yml'), 'utf8')
expect(!patchText.includes('\r'), 'cordis.patch.yml must use LF line endings')
expect(patchText.endsWith('\n') && !patchText.endsWith('\n\n'), 'cordis.patch.yml needs exactly one trailing newline')
for (const frag of ['id: xiaoxing-gateway', "name: '@xiaoxing/gateway'", "dataDir: !!js dshHomePath('xiaoxing', 'gateway')"]) {
  expect(patchText.includes(frag), `cordis.patch.yml must contain ${frag}`)
}

// 4. Validate locales
for (const loc of ['locale/en.json', 'locale/zh.json']) {
  const parsed = JSON.parse(await readFile(resolve(root, loc), 'utf8'))
  expect(typeof parsed.meta?.title === 'string' && parsed.meta.title.trim().length > 0, `${loc} missing meta.title`)
  expect(typeof parsed.meta?.description === 'string' && parsed.meta.description.trim().length > 0, `${loc} missing meta.description`)
}

// 5. Validate icon.svg
const iconSvg = await readFile(resolve(root, 'icon.svg'), 'utf8')
expect(iconSvg.includes('viewBox="0 0 36 36"'), 'icon.svg must use viewBox="0 0 36 36"')
expect(!/<(?:script|style|text|image|foreignObject)\b/iu.test(iconSvg), 'icon.svg must be self-contained geometry without script/style/text/image/foreignObject')

// 6. Validate deploy/ zero-external-dependency self-containment
const deployFiles = await listFiles('deploy')
const importPattern = /(?:import\s+(?:[^'"]+\s+from\s+)?|import\s*\()\s*['"]([^'"]+)['"]/gu
for (const rel of deployFiles) {
  if (!rel.endsWith('.mjs') && !rel.endsWith('.js')) continue
  const text = await readFile(resolve(root, rel), 'utf8')
  for (const match of text.matchAll(importPattern)) {
    const spec = match[1]
    if (spec.startsWith('node:')) continue
    if (!spec.startsWith('./') && !spec.startsWith('../')) {
      note(`deploy file ${rel} must not depend on external npm package "${spec}"`)
      continue
    }
    const target = resolve(dirname(resolve(root, rel)), spec)
    const deployRoot = resolve(root, 'deploy')
    if (!target.startsWith(deployRoot)) {
      note(`deploy file ${rel} imports outside deploy/: "${spec}"`)
    }
  }
}

// 7. Validate all relative Markdown links
const mdFiles = ['README.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'deploy/README.md', ...(await listFiles('docs')).filter(f => f.endsWith('.md'))]
const linkPattern = /!?\[[^\]]*\]\(([^)]+)\)/gu
for (const mdRel of mdFiles) {
  const mdFull = resolve(root, mdRel)
  const mdText = await readFile(mdFull, 'utf8')
  for (const match of mdText.matchAll(linkPattern)) {
    let dest = match[1].trim()
    if (dest.startsWith('<') && dest.endsWith('>')) dest = dest.slice(1, -1).trim()
    if (!dest || dest.startsWith('#') || /^[a-z]+:/iu.test(dest)) continue
    const withoutHash = dest.split('#')[0]
    if (!withoutHash) continue
    const resolvedDest = resolve(dirname(mdFull), withoutHash)
    try {
      await stat(resolvedDest)
    } catch {
      note(`broken Markdown link in ${mdRel}: "${dest}"`)
    }
  }
}

// 8. Syntax-check every .js / .mjs file with inherited stdio
const allCodeFiles = (await listFiles('.')).filter(f => f.endsWith('.js') || f.endsWith('.mjs'))
for (const rel of allCodeFiles) {
  const res = spawnSync(process.execPath, ['--check', resolve(root, rel)], { stdio: 'inherit' })
  if (res.error || res.status !== 0) {
    note(`syntax check failed for ${rel}`)
  }
}

if (problems.length > 0) {
  console.error(`Package check failed with ${problems.length} issue(s):`)
  for (const p of problems) console.error(`  - ${p}`)
  process.exit(1)
}

console.log(`check-package.mjs: OK (${allCodeFiles.length} code files, ${mdFiles.length} docs checked, deploy/ self-contained)`)
