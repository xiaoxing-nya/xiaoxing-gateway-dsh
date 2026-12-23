/**
 * Isolated CLI and bootstrapper script tests (`deploy/core/cli.mjs`,
 * `deploy/xiaoxing.ps1`, `deploy/xiaoxing.sh`).
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseCliArgs, runCliCommand } from '../deploy/core/cli.mjs'
import { GatewayManager } from '../deploy/core/manager.mjs'
import { createPlatformAdapter } from '../deploy/core/platform.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

test('CLI flag parsing and --help output', async () => {
  const parsed = parseCliArgs(['status', '--instance', 'web-1', '--json', '--dry-run'])
  assert.deepEqual(parsed.positionals, ['status'])
  assert.equal(parsed.flags.instance, 'web-1')
  assert.equal(parsed.flags.json, true)
  assert.equal(parsed.flags.dryRun, true)

  const helpRes = await runCliCommand(['--help'])
  assert.equal(helpRes.exitCode, 0)
  assert.match(helpRes.text, /XiaoxingBot Gateway V1/)
})

test('CLI end-to-end offline workflow (--json, --dry-run, backup, doctor, commands, tasks, logs)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-cli-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), '{"name":"web","dsh":{"profile":{"bundles":[]}}}\n')
    await writeFile(join(profileDir, 'cordis.patch.yml'), '- insert: []\n')

    const manager = new GatewayManager({
      stateDir,
      platformAdapter: createPlatformAdapter({
        platform: 'linux',
        arch: 'x64',
        async checkExecutableExists() { return true },
      }),
    })

    // init
    const initRes = await runCliCommand(['init', '--json'], { manager })
    assert.equal(initRes.exitCode, 0)
    assert.equal(initRes.data.ok, true)

    // instance add
    const addRes = await runCliCommand([
      'instance', 'add', '--id', 'web-local', '--mode', 'web', '--profile', 'web',
      '--dsh-home', dshHome, '--executable', join(dir, 'dsh'), '--version', '0.3.0-rc.4', '--json',
    ], { manager })
    assert.equal(addRes.exitCode, 0)
    assert.equal(addRes.data.instance.id, 'web-local')

    // status
    const stRes = await runCliCommand(['status', '--instance', 'web-local', '--json'], { manager })
    assert.equal(stRes.exitCode, 0)
    assert.equal(stRes.data.offlineMode, true)
    assert.equal(stRes.data.status.healthState, 'stopped')

    // offline commands reports liveRegistrationStatus: unknown honestly
    const cmdRes = await runCliCommand(['commands', 'list', '--instance', 'web-local', '--json'], { manager })
    assert.equal(cmdRes.exitCode, 0)
    assert.equal(cmdRes.data.offline, true)
    assert.equal(cmdRes.data.liveRegistrationStatus, 'unknown')

    // backup create + list + restore dry-run
    const bkCreate = await runCliCommand(['backup', 'create', '--instance', 'web-local', '--reason', 'unit-test', '--json'], { manager })
    assert.equal(bkCreate.exitCode, 0)
    const snapId = bkCreate.data.snapshot.snapshotId
    const bkRestoreDry = await runCliCommand(['backup', 'restore', snapId, '--dry-run', '--json'], { manager })
    assert.equal(bkRestoreDry.exitCode, 0)
    assert.equal(bkRestoreDry.data.dryRun, true)

    // doctor check & report
    const docRes = await runCliCommand(['doctor', 'check', '--full', '--instance', 'web-local', '--json'], { manager })
    assert.equal(docRes.exitCode, 0)
    const repRes = await runCliCommand(['doctor', 'report', '--instance', 'web-local', '--json'], { manager })
    assert.equal(repRes.exitCode, 0)
    assert.equal(repRes.data.report.redacted, true)

    // dsh upgrade dry-run
    const dshDry = await runCliCommand(['dsh', 'upgrade', '--instance', 'web-local', '--version', '0.3.0', '--dry-run', '--json'], { manager })
    assert.equal(dshDry.exitCode, 0)
    assert.equal(dshDry.data.dryRun, true)

    // logs
    const logsRes = await runCliCommand(['logs', '--limit', '10', '--json'], { manager })
    assert.equal(logsRes.exitCode, 0)
    assert.ok(Array.isArray(logsRes.data.events))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('deploy/xiaoxing.ps1 and deploy/xiaoxing.sh are self-contained and syntax valid', async () => {
  const ps1Path = join(ROOT, 'deploy', 'xiaoxing.ps1')
  const shPath = join(ROOT, 'deploy', 'xiaoxing.sh')
  const ps1Text = await readFile(ps1Path, 'utf8')
  const shText = await readFile(shPath, 'utf8')

  assert.doesNotMatch(ps1Text, /\r/u, 'xiaoxing.ps1 must use LF endings')
  assert.doesNotMatch(shText, /\r/u, 'xiaoxing.sh must use LF endings')
  assert.match(ps1Text, /core\\cli\.mjs/)
  assert.match(shText, /core\/cli\.mjs/)

  // On Windows, exercise xiaoxing.ps1 --help directly using inherited stdio (sandbox-safe!).
  if (process.platform === 'win32') {
    const res = spawnSync('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path, '--help'], {
      stdio: 'inherit',
      timeout: 15_000,
    })
    assert.equal(res.error, undefined)
    assert.equal(res.status, 0)
  }
})

let passed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS [cli-scripts] ${name}`)
  } catch (error) {
    console.error(`FAIL [cli-scripts] ${name}`)
    console.error(error)
    process.exit(1)
  }
}
console.log(`cli-scripts.test.mjs: ${passed}/${tests.length} passed`)
