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

import { parseCliArgs, runCliCommand, runSetupWizard } from '../deploy/core/cli.mjs'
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
  // Default no-arg path launches interactive setup wizard cleanly (with /dev/tty on Unix & console check on Windows)
  assert.match(shText, /setup --interactive/)
  assert.match(shText, /\/dev\/tty/)
  assert.match(shText, /XIAOXING_CLI_ONLY/)
  assert.match(shText, /main "\$@"/)
  assert.match(ps1Text, /setup --interactive/)
  assert.match(ps1Text, /IsInputRedirected/)
  assert.match(ps1Text, /XIAOXING_CLI_ONLY/)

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

  const parsedNew = parseCliArgs(['setup', '--interactive', '--channel', 'dev', '--plugins', 'full', '--auto-update-plugins'])
  assert.equal(parsedNew.flags.interactive, true)
  assert.equal(parsedNew.flags.channel, 'dev')
  assert.equal(parsedNew.flags.plugins, 'full')
  assert.equal(parsedNew.flags.autoUpdatePlugins, true)

  const parsedNoAuto = parseCliArgs(['setup', '--no-auto-update-plugins'])
  assert.equal(parsedNoAuto.flags.autoUpdatePlugins, false)

  const parsedUpdateAll = parseCliArgs(['plugin', 'update-all', '--if-enabled', '--dry-run'])
  assert.deepEqual(parsedUpdateAll.positionals, ['plugin', 'update-all'])
  assert.equal(parsedUpdateAll.flags.ifEnabled, true)
  assert.equal(parsedUpdateAll.flags.dryRun, true)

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

test('Interactive setup wizard guides DSH channel, Xiaoxing plugin suite, and pre-start auto-update choices', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-cli-wizard-'))
  try {
    const dshHome = join(dir, 'dsh-home')
    const stateDir = join(dir, 'state')
    const installedSpecs = []
    let startedPid = null
    let installedWebVersion = null

    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async detectExistingInstallations() { return [] },
      async installDshWeb({ installDir, version }) {
        installedWebVersion = version
        const exe = join(installDir, 'node_modules', '.bin', 'dsh')
        return { ok: true, installDir, executablePath: exe, cliPath: exe, version: version === 'next' ? '0.3.0-rc.5' : '0.3.0-rc.4' }
      },
      async runDshPluginCli(_instl, prof, args) {
        installedSpecs.push(args[1])
        await mkdir(prof.profileDir, { recursive: true })
        let deps = {}
        try {
          deps = JSON.parse(await readFile(join(prof.profileDir, 'package.json'), 'utf8')).dependencies ?? {}
        } catch {}
        const spec = String(args[1] ?? '')
        if (spec.includes('persona-manager')) deps['@xiaoxing/persona-manager'] = spec
        else if (spec.includes('api-provider-manager')) deps['@xiaoxing/api-provider-manager'] = spec
        else deps['@xiaoxing/gateway'] = spec
        await writeFile(join(prof.profileDir, 'package.json'), JSON.stringify({ name: 'web', dependencies: deps }) + '\n')
        return { ok: true, exitCode: 0 }
      },
      async startInstance() {
        startedPid = process.pid
        return { ok: true, pid: startedPid, logFile: join(stateDir, 'logs', 'instance-web-main.log'), commandHint: '--profile web' }
      },
      async inspectProcess(pid) {
        return { pid, executablePath: 'dsh', commandLine: 'dsh --profile web' }
      },
    })
    const manager = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => ({ reachable: true, statusCode: 401, latencyMs: 5 }),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => '003faaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main\n',
      }),
    })

    // Scenario 1: Linux auto-selects web -> choose dev channel (2), full 3-plugin suite (1), enable auto-update (y), port 3580, start now (Y), confirm (Y)
    const answers1 = ['2', '1', 'y', '3580', 'Y', 'Y']
    const output1 = []
    const wiz1 = await runSetupWizard({
      manager,
      flags: { dshHome },
      fetchDistTags: async () => ({ latest: '0.3.0-rc.4', next: '0.3.0-rc.5', alpha: '0.4.0-alpha.1' }),
      ask: async () => answers1.shift() ?? '',
      write: line => output1.push(line),
    })
    assert.equal(wiz1.exitCode, 0)
    assert.equal(wiz1.data.ok, true)
    assert.equal(installedWebVersion, 'next')
    assert.equal(wiz1.data.channel, 'dev')
    assert.equal(wiz1.data.instance.launchConfig.port, 3580)
    assert.equal(installedSpecs.length, 3)
    assert.equal((await manager.store.readSettings()).autoUpgradePlugins, true)
    assert.equal(startedPid, process.pid)
    assert.ok(output1.some(l => l.includes('0.3.0-rc.5')))

    // Scenario 2: Custom plugin selection (3 -> gateway Y, persona n, api Y) + dry-run preview (d) then decline real install (n)
    const stateDir2 = join(dir, 'state2')
    const manager2 = new GatewayManager({ stateDir: stateDir2, platformAdapter: platform })
    const answers2 = ['1', '3', 'Y', 'n', 'Y', 'n', '', 'n', 'd', 'n']
    const wiz2 = await runSetupWizard({
      manager: manager2,
      flags: { dshHome: join(dir, 'dsh-home-2') },
      fetchDistTags: async () => ({ latest: '0.3.0-rc.4', next: '0.3.0-rc.5', alpha: '0.4.0-alpha.1' }),
      ask: async () => answers2.shift() ?? '',
      write: () => {},
    })
    assert.equal(wiz2.exitCode, 0)
    assert.equal(wiz2.cancelled, true)
    assert.equal(wiz2.data.dryRun, true)
    assert.deepEqual(wiz2.data.plannedPlugins.map(p => p.packageName), ['@xiaoxing/gateway', '@xiaoxing/api-provider-manager'])
    assert.equal(wiz2.data.autoUpgradePlugins, false)
    assert.equal(await manager2.store.isInitialized(), false, 'dry-run preview must leave state store untouched')

    // Scenario 3: CLI `plugin update-all --if-enabled --json` works end-to-end
    const updRes = await runCliCommand(['plugin', 'update-all', '--if-enabled', '--json'], { manager })
    assert.equal(updRes.exitCode, 0)
    assert.equal(updRes.data.ok, true)
    assert.equal(updRes.data.skipped, false)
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
