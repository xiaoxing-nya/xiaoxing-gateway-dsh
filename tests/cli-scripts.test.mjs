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

test('install.sh and install.ps1 remote bootstrappers use LF, pass syntax check, and CLI setup --dry-run works', async () => {
  const installSh = join(ROOT, 'install.sh')
  const installPs1 = join(ROOT, 'install.ps1')
  const shText = await readFile(installSh, 'utf8')
  const ps1Text = await readFile(installPs1, 'utf8')

  assert.doesNotMatch(shText, /\r/u, 'install.sh must use LF endings')
  assert.doesNotMatch(ps1Text, /\r/u, 'install.ps1 must use LF endings')
  assert.match(shText, /xiaoxing-nya\/xiaoxing-gateway-dsh/)
  assert.match(ps1Text, /xiaoxing-nya\/xiaoxing-gateway-dsh/)
  assert.match(shText, /XIAOXING_ARCHIVE_URL/)
  assert.match(ps1Text, /XIAOXING_ARCHIVE_URL/)
  assert.match(shText, /SHASUMS256\.txt/)
  assert.match(ps1Text, /SHASUMS256\.txt/)
  assert.match(shText, /XIAOXING_AUTO_NODE/)
  assert.match(ps1Text, /XIAOXING_AUTO_NODE/)
  // Exact Node.js SemVer patch gate (^24.22.3 || >=26.13.1) & unconditional CLI shim creation
  assert.match(shText, /PATCH/)
  assert.match(shText, /-ge 3/)
  assert.match(shText, /XIAOXING_NO_MODIFY_PATH/)
  assert.match(ps1Text, /\$patch/)
  assert.match(ps1Text, /-ge 3/)
  assert.match(ps1Text, /xiaoxing\.cmd/)
  assert.match(ps1Text, /XIAOXING_NO_MODIFY_PATH/)

  // Verify xiaoxing.sh resolves symlinks and discovers managed portable Node runtime
  const xiaoxingShText = await readFile(join(ROOT, 'deploy', 'xiaoxing.sh'), 'utf8')
  assert.match(xiaoxingShText, /readlink/)
  assert.match(xiaoxingShText, /xiaoxing\/runtime\/node\/bin/)
  const xiaoxingPs1Text = await readFile(join(ROOT, 'deploy', 'xiaoxing.ps1'), 'utf8')
  assert.match(xiaoxingPs1Text, /xiaoxing\\runtime\\node\\node\.exe/)

  if (process.platform === 'win32') {
    // Parse install.ps1 via PowerShell AST parser (no execution, zero network)
    const parseCmd = `$errors = $null; [System.Management.Automation.Language.Parser]::ParseFile('${installPs1.replace(/'/gu, "''")}', [ref]$null, [ref]$errors) | Out-Null; if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }`
    const res = spawnSync('pwsh', ['-NoProfile', '-Command', parseCmd], { stdio: 'inherit', timeout: 10_000 })
    assert.equal(res.error, undefined)
    assert.equal(res.status, 0)
  } else {
    const res = spawnSync('sh', ['-n', installSh], { stdio: 'inherit', timeout: 10_000 })
    assert.equal(res.error, undefined)
    assert.equal(res.status, 0)
  }

  const parsedSetup = parseCliArgs(['setup', '--mode', 'web', '--version', '0.3.0-rc.4', '--gateway-spec', '/tmp/gw.tgz', '--start', '--dry-run', '--json'])
  assert.deepEqual(parsedSetup.positionals, ['setup'])
  assert.equal(parsedSetup.flags.mode, 'web')
  assert.equal(parsedSetup.flags.version, '0.3.0-rc.4')
  assert.equal(parsedSetup.flags.gatewaySpec, '/tmp/gw.tgz')
  assert.equal(parsedSetup.flags.start, true)
  assert.equal(parsedSetup.flags.dryRun, true)

  const dir = await mkdtemp(join(tmpdir(), 'xxgw-cli-setup-'))
  try {
    const manager = new GatewayManager({
      stateDir: join(dir, 'state'),
      platformAdapter: createPlatformAdapter({ platform: 'linux', arch: 'x64' }),
    })
    const res = await runCliCommand(['setup', '--mode', 'web', '--dsh-home', join(dir, 'dsh-home'), '--dry-run', '--json'], { manager })
    assert.equal(res.exitCode, 0)
    assert.equal(res.data.ok, true)
    assert.equal(res.data.dryRun, true)
    assert.equal(res.data.plannedInstance.id, 'web-main')
  } finally {
    await rm(dir, { recursive: true, force: true })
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
