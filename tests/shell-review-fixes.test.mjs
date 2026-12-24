/**
 * Regression test suite for every finding in the Shell & CLI product experience review
 * (`gateway-shell-review.md`, S01–S10):
 *
 * - S01: Unified `--dry-run` (missing flag values never swallow `--dry-run`; `init`, `instance add/adopt/select`,
 *   `backup create` perform zero writes on `--dry-run`; `install.sh` / `install.ps1` stage `--dry-run` and
 *   interactive cancel/preview cleanly).
 * - S02: Instance-scoped backups & strict cross-instance mismatch guards on `backup restore` (with `--yes`
 *   confirmation) and `task resume`.
 * - S03: Path-keyed installation identity (same DSH version in distinct dirs never overwrites) + unified
 *   existing-instance policy rejecting in-place profile migration in both preview and live `setup`.
 * - S04 & S09: `xiaoxing version` / `--version` / `-v` capability reporting, parseable `--json` on all
 *   argument errors, `doctor check --strict`, and `cliCheckCommand` in `DIAG_STALLED_TASK`.
 * - S05, S06, S08 & S10: Strict mode/port/channel validation, DSH/plugin compatibility warnings, first-use
 *   actionable onboarding & subcommand `--help`, honest version/RC/not-started/warning labels, and safe
 *   wizard defaults (skip auto-update when no plugins, copyable equivalent command, safe default cancel).
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CLI_CAPABILITIES, CLI_VERSION, parseCliArgs, runCliCommand, runSetupWizard } from '../deploy/core/cli.mjs'
import { GatewayManager } from '../deploy/core/manager.mjs'
import { createPlatformAdapter } from '../deploy/core/platform.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

test('[S01] Missing option values never swallow --dry-run, and dry-run on write commands leaves zero disk mutations', async () => {
  // 1. parseCliArgs rejects missing flag values immediately instead of swallowing `--dry-run`!
  assert.throws(() => parseCliArgs(['setup', '--mode', '--dry-run']), /Option --mode requires a value/u)
  assert.throws(() => parseCliArgs(['setup', '--mode', 'web', '--port', '--dry-run']), /Option --port requires a value/u)

  const dir = await mkdtemp(join(tmpdir(), 'xxgw-shell-s01-'))
  try {
    let bootstrapCalls = 0
    const recorder = {
      bootstrapSetup: async opts => {
        bootstrapCalls += 1
        return { ok: true, mode: opts.mode, dryRun: opts.dryRun }
      },
    }
    const missingMode = await runCliCommand(['setup', '--mode', '--dry-run', '--json'], { manager: recorder })
    assert.equal(missingMode.exitCode, 2)
    assert.equal(JSON.parse(missingMode.text).code, 'INVALID_ARGUMENT')
    const missingPort = await runCliCommand(['setup', '--mode', 'web', '--port', '--dry-run', '--json'], { manager: recorder })
    assert.equal(missingPort.exitCode, 2)
    assert.equal(bootstrapCalls, 0, 'invalid flags must never reach bootstrapSetup')

    // 2. Write commands with --dry-run leave zero persistent files!
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: createPlatformAdapter({ platform: 'linux', arch: 'arm64', async checkExecutableExists() { return true } }),
    })

    const initDry = await runCliCommand(['init', '--dry-run', '--json'], { manager: mgr })
    assert.equal(initDry.exitCode, 0)
    assert.equal(initDry.data.dryRun, true)
    assert.equal(existsSync(mgr.store.registryPath), false, 'init --dry-run must not write registry.json')

    const addDry = await runCliCommand([
      'instance', 'add', '--id', 'a', '--mode', 'web', '--profile', 'a', '--dsh-home', dshHome,
      '--install-dir', join(dir, 'install-a'), '--cli-path', join(dir, 'install-a', 'dsh'),
      '--version', '0.3.0-rc.5', '--port', '39571', '--dry-run', '--json',
    ], { manager: mgr })
    assert.equal(addDry.exitCode, 0)
    assert.equal(addDry.data.dryRun, true)
    assert.equal(existsSync(mgr.store.registryPath), false, 'instance add --dry-run must not write registry.json')

    // Real add A and B, then verify select --dry-run and backup create --dry-run do not mutate!
    await runCliCommand([
      'instance', 'add', '--id', 'a', '--mode', 'web', '--profile', 'a', '--dsh-home', dshHome,
      '--install-dir', join(dir, 'install-a'), '--cli-path', join(dir, 'install-a', 'dsh'),
      '--version', '0.3.0-rc.5', '--port', '39571', '--json',
    ], { manager: mgr })
    await runCliCommand([
      'instance', 'adopt', '--id', 'b', '--mode', 'web', '--profile', 'b', '--dsh-home', dshHome,
      '--install-dir', join(dir, 'install-b'), '--cli-path', join(dir, 'install-b', 'dsh'),
      '--version', '0.3.0-rc.5', '--port', '39572', '--json',
    ], { manager: mgr })
    await mkdir(join(dshHome, 'profiles', 'a'), { recursive: true })
    await writeFile(join(dshHome, 'profiles', 'a', 'package.json'), '{"name":"a"}\n')

    const selDry = await runCliCommand(['instance', 'select', 'b', '--dry-run', '--json'], { manager: mgr })
    assert.equal(selDry.exitCode, 0)
    assert.equal(selDry.data.dryRun, true)
    assert.equal((await mgr.listInstances()).defaultInstanceId, 'a', 'instance select --dry-run must not mutate defaultInstanceId')

    const bkDry = await runCliCommand(['backup', 'create', '--instance', 'a', '--dry-run', '--json'], { manager: mgr })
    assert.equal(bkDry.exitCode, 0)
    assert.equal(bkDry.data.dryRun, true)
    assert.deepEqual(bkDry.data.wouldCopy, ['package.json'])
    assert.equal((await mgr.listBackups()).snapshots.length, 0, 'backup create --dry-run must not persist a snapshot')

    // 3. Static contract check: install.sh and install.ps1 stage --dry-run & interactive preview without mutating CLI_DIR!
    const shText = await readFile(join(ROOT, 'install.sh'), 'utf8')
    const ps1Text = await readFile(join(ROOT, 'install.ps1'), 'utf8')
    assert.match(shText, /HAS_DRY_RUN/)
    assert.match(shText, /XIAOXING_INSTALLER_STAGED=1/)
    assert.match(ps1Text, /\$HasDryRun/)
    assert.match(ps1Text, /XIAOXING_INSTALLER_STAGED/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[S02] Backups & task resume enforce instance scoping, reject cross-instance mismatches, and require --yes for real restore', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-shell-s02-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: createPlatformAdapter({ platform: 'linux', arch: 'arm64', async checkExecutableExists() { return true } }),
    })
    for (const [id, port] of [['a', '39571'], ['b', '39572']]) {
      await mkdir(join(dshHome, 'profiles', id, 'sessions'), { recursive: true })
      await writeFile(join(dshHome, 'profiles', id, 'package.json'), JSON.stringify({ marker: `${id}-before` }))
      await writeFile(join(dshHome, 'profiles', id, 'sessions', 'marker'), 'KEEP_SESSION')
      await runCliCommand([
        'instance', 'add', '--id', id, '--mode', 'web', '--profile', id, '--dsh-home', dshHome,
        '--install-dir', join(dir, `install-${id}`), '--cli-path', join(dir, `install-${id}`, 'dsh'),
        '--version', '0.3.0-rc.5', '--port', port, '--json',
      ], { manager: mgr })
    }

    const created = await runCliCommand(['backup', 'create', '--instance', 'a', '--json'], { manager: mgr })
    assert.equal(created.exitCode, 0)
    const snapA = created.data.snapshot.snapshotId

    // Listing backups for B must NOT return A's snapshot!
    const listB = await runCliCommand(['backup', 'list', '--instance', 'b', '--json'], { manager: mgr })
    assert.equal(listB.exitCode, 0)
    assert.equal(listB.data.snapshots.length, 0)
    const listA = await runCliCommand(['backup', 'list', '--instance', 'a', '--json'], { manager: mgr })
    assert.equal(listA.data.snapshots.length, 1)

    // Edit A's config file
    const aFile = join(dshHome, 'profiles', 'a', 'package.json')
    await writeFile(aFile, JSON.stringify({ marker: 'a-edited' }))

    // Preview & real restore of A's snapshot targeting B MUST BOTH be rejected cleanly with zero edits!
    const crossDry = await runCliCommand(['backup', 'restore', snapA, '--instance', 'b', '--dry-run', '--json'], { manager: mgr })
    assert.equal(crossDry.exitCode, 1)
    assert.equal(crossDry.data.code, 'SNAPSHOT_INSTANCE_MISMATCH')
    const crossReal = await runCliCommand(['backup', 'restore', snapA, '--instance', 'b', '--yes', '--json'], { manager: mgr })
    assert.equal(crossReal.exitCode, 1)
    assert.equal(crossReal.data.code, 'SNAPSHOT_INSTANCE_MISMATCH')
    assert.equal(JSON.parse(await readFile(aFile, 'utf8')).marker, 'a-edited', 'cross-instance restore must not touch A')

    // Restoring A's own snapshot WITHOUT --yes MUST require explicit confirmation!
    const noYes = await runCliCommand(['backup', 'restore', snapA, '--instance', 'a', '--json'], { manager: mgr })
    assert.equal(noYes.exitCode, 1)
    assert.equal(noYes.data.code, 'CONFIRMATION_REQUIRED')
    assert.equal(JSON.parse(await readFile(aFile, 'utf8')).marker, 'a-edited')

    // Restoring A's own snapshot WITH --yes restores config while preserving sessions/marker!
    const okRestore = await runCliCommand(['backup', 'restore', snapA, '--instance', 'a', '--yes', '--json'], { manager: mgr })
    assert.equal(okRestore.exitCode, 0)
    assert.equal(JSON.parse(await readFile(aFile, 'utf8')).marker, 'a-before')
    assert.equal(await readFile(join(dshHome, 'profiles', 'a', 'sessions', 'marker'), 'utf8'), 'KEEP_SESSION')

    // Cross-instance task resume MUST also be rejected!
    const taskA = await mgr.store.createTask({ kind: 'restart_instance', instanceId: 'a', payload: {} })
    const crossTask = await runCliCommand(['task', 'resume', taskA.taskId, '--instance', 'b', '--dry-run', '--json'], { manager: mgr })
    assert.equal(crossTask.exitCode, 1)
    assert.equal(crossTask.data.code, 'TASK_INSTANCE_MISMATCH')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[S03] Distinct installDirs with same DSH version get separate installation IDs, and repeat setup rejects in-place profile migration consistently', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-shell-s03-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const plat = createPlatformAdapter({
      platform: 'linux',
      arch: 'arm64',
      async checkExecutableExists() { return true },
      async installDshWeb({ installDir, version, dryRun }) {
        return { ok: true, installDir, version: version || '0.3.0-rc.5', dryRun, executablePath: join(installDir, 'dsh'), cliPath: join(installDir, 'dsh') }
      },
    })
    const mgr = new GatewayManager({ stateDir, platformAdapter: plat })

    // Scene 1: Adopt two separate installDirs running the exact same DSH version -> MUST NOT overwrite each other!
    for (const [id, port] of [['a', '39571'], ['b', '39572']]) {
      const res = await runCliCommand([
        'instance', 'adopt', '--id', id, '--mode', 'web', '--profile', id, '--dsh-home', dshHome,
        '--version', '0.3.0-rc.5', '--install-dir', join(dir, `install-${id}`),
        '--cli-path', join(dir, `install-${id}`, 'dsh'), '--port', port, '--json',
      ], { manager: mgr })
      assert.equal(res.exitCode, 0)
    }
    const listed = (await mgr.listInstances()).instances
    const instA = listed.find(i => i.id === 'a')
    const instB = listed.find(i => i.id === 'b')
    assert.notEqual(instA.installation.id, instB.installation.id, 'different installDirs must receive distinct installation IDs')
    assert.equal(instA.installation.installDir, resolve(join(dir, 'install-a')))
    assert.equal(instB.installation.installDir, resolve(join(dir, 'install-b')))

    // Scene 2: Repeat setup on same instance ID with a DIFFERENT profile MUST fail in BOTH preview and live run!
    const mgr2 = new GatewayManager({ stateDir: join(dir, 'state2'), platformAdapter: plat })
    const s1 = await runCliCommand([
      'setup', '--mode', 'web', '--plugins', 'none', '--version', '0.3.0-rc.5',
      '--dsh-home', dshHome, '--id', 'web-main', '--profile', 'web', '--port', '39581', '--json',
    ], { manager: mgr2 })
    assert.equal(s1.exitCode, 0)
    assert.equal(s1.data.profile.name, 'web')

    const migratePreview = await runCliCommand([
      'setup', '--mode', 'web', '--plugins', 'none', '--version', '0.3.0-rc.5',
      '--dsh-home', dshHome, '--id', 'web-main', '--profile', 'draft-two', '--port', '39582', '--dry-run', '--json',
    ], { manager: mgr2 })
    assert.equal(migratePreview.exitCode, 1)
    assert.equal(migratePreview.data.code, 'PROFILE_MIGRATION_UNSUPPORTED')

    const migrateLive = await runCliCommand([
      'setup', '--mode', 'web', '--plugins', 'none', '--version', '0.3.0-rc.5',
      '--dsh-home', dshHome, '--id', 'web-main', '--profile', 'draft-two', '--port', '39582', '--json',
    ], { manager: mgr2 })
    assert.equal(migrateLive.exitCode, 1)
    assert.equal(migrateLive.data.code, 'PROFILE_MIGRATION_UNSUPPORTED')

    // Re-running with SAME profile (updating port) previews & applies consistently with existingInstanceDiff!
    const sameProfPreview = await runCliCommand([
      'setup', '--mode', 'web', '--plugins', 'none', '--version', '0.3.0-rc.5',
      '--dsh-home', dshHome, '--id', 'web-main', '--profile', 'web', '--port', '39582', '--dry-run', '--json',
    ], { manager: mgr2 })
    assert.equal(sameProfPreview.exitCode, 0)
    assert.equal(sameProfPreview.data.existingInstanceDiff.before.port, 39581)
    assert.equal(sameProfPreview.data.existingInstanceDiff.after.port, 39582)
    assert.equal(sameProfPreview.data.plannedInstance.profileName, 'web')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[S04, S05, S06, S08, S09 & S10] Version/capability discovery, strict JSON errors, input validation, compatibility warnings, onboarding, and safe wizard defaults', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-shell-s04-10-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const plat = createPlatformAdapter({
      platform: 'linux',
      arch: 'arm64',
      async checkExecutableExists() { return true },
      async installDshWeb({ installDir, version, dryRun }) {
        return { ok: true, installDir, version: version || 'latest', dryRun, executablePath: join(installDir, 'dsh'), cliPath: join(installDir, 'dsh') }
      },
    })
    const mgr = new GatewayManager({ stateDir, platformAdapter: plat })

    // S04 & S09: `version`, `--version`, `-v` return version + capabilities + entryPath!
    for (const argv of [['version', '--json'], ['--version', '--json'], ['-v', '--json']]) {
      const res = await runCliCommand(argv, { manager: mgr })
      assert.equal(res.exitCode, 0)
      const parsed = JSON.parse(res.text)
      assert.equal(parsed.ok, true)
      assert.equal(parsed.version, CLI_VERSION)
      assert.ok(parsed.capabilities.includes('task.resume'))
      assert.deepEqual(parsed.capabilities, [...CLI_CAPABILITIES])
    }

    // S09: Invalid options with `--json` ALWAYS emit parseable JSON!
    const badOpt = await runCliCommand(['status', '--json', '--bad-option'], { manager: mgr })
    assert.equal(badOpt.exitCode, 2)
    const parsedBad = JSON.parse(badOpt.text)
    assert.equal(parsedBad.ok, false)
    assert.equal(parsedBad.code, 'INVALID_ARGUMENT')

    // S05: Invalid mode / port rejected with zero writes; DSH 0.2.2 + plugins emits compatibilityWarnings!
    const badMode = await runCliCommand(['setup', '--mode', 'weeb', '--plugins', 'none', '--dry-run', '--json'], { manager: mgr })
    assert.equal(badMode.exitCode, 1)
    assert.equal(badMode.data.code, 'INVALID_ARGUMENT')

    for (const badPort of ['70000', '80', 'abc']) {
      const res = await runCliCommand(['setup', '--mode', 'web', '--port', badPort, '--plugins', 'none', '--dry-run', '--json'], { manager: mgr })
      assert.equal(res.exitCode, 1, `port ${badPort} must be rejected`)
      assert.equal(res.data.code, 'INVALID_ARGUMENT')
    }

    const incompatPreview = await runCliCommand([
      'setup', '--mode', 'web', '--version', '0.2.2', '--plugins', 'full', '--dsh-home', dshHome, '--dry-run', '--json',
    ], { manager: mgr })
    assert.equal(incompatPreview.exitCode, 0)
    assert.ok(incompatPreview.data.compatibilityWarnings.length > 0)
    assert.equal(incompatPreview.data.compatibilityWarnings[0].code, 'DSH_PLUGIN_INCOMPATIBLE')

    // S06: First-use status error points to working `xiaoxing setup --interactive` and `xiaoxing discover` + `xiaoxing instance adopt`!
    const emptyStatus = await runCliCommand(['status', '--json'], { manager: mgr })
    assert.equal(emptyStatus.exitCode, 1)
    assert.equal(emptyStatus.data.code, 'INSTANCE_NOT_FOUND')
    assert.match(emptyStatus.data.message, /xiaoxing setup --interactive/u)
    assert.match(emptyStatus.data.message, /xiaoxing instance adopt/u)
    const instHelp = await runCliCommand(['instance', '--help'], { manager: mgr })
    assert.equal(instHelp.exitCode, 0)
    assert.match(instHelp.text, /instance adopt --mode web/u)

    // S08: Setup preview never renders `vlatest` / `vnext`, and distinguishes installed vs started!
    const latestDryText = await runCliCommand([
      'setup', '--mode', 'web', '--channel', 'stable', '--plugins', 'none', '--dsh-home', dshHome, '--dry-run',
    ], { manager: mgr })
    assert.equal(latestDryText.exitCode, 0)
    assert.doesNotMatch(latestDryText.text, /\bvlatest\b/u)
    assert.match(latestDryText.text, /resolved at runtime/u)
    assert.match(latestDryText.text, /not started/u)

    // S09: `doctor check --strict` exits 1 when stalled task makes instance unhealthy!
    await mgr.init()
    await mgr.registerInstance({
      id: 'web-strict', mode: 'web', source: 'managed', profileName: 'web', dshHome,
      installDir: join(dir, 'dsh-web'), executablePath: join(dir, 'dsh-web', 'dsh'), version: '0.3.0-rc.5', port: 3480,
    })
    const stTask = await mgr.store.createTask({ kind: 'gateway_self_update', instanceId: 'web-strict', payload: {} })
    await mgr.store.updateTask(stTask.taskId, t => { t.status = 'running'; t.holderPid = 999993; return t })
    const docStrict = await runCliCommand(['doctor', 'check', '--instance', 'web-strict', '--strict', '--json'], { manager: mgr })
    assert.equal(docStrict.exitCode, 1)
    assert.equal(docStrict.data.healthy, false)
    const finding = docStrict.data.findings.find(f => f.id === `DIAG_STALLED_TASK:${stTask.taskId}`)
    assert.equal(finding?.cliCheckCommand, 'xiaoxing version')

    // S10: Interactive wizard skips auto-update when plugins=none, shows copyable equivalent command, and defaults empty Enter to cancel!
    const wizardLogs = []
    // Answers: channel=1 (stable), plugins=4 (none -> skips step 4!), port='', start='n', confirm='' (default cancel!)
    const wizardAnswers = ['1', '4', '', 'n', '']
    const wiz = await runSetupWizard({
      manager: new GatewayManager({ stateDir: join(dir, 'wiz-state'), platformAdapter: plat }),
      flags: { dshHome },
      fetchDistTags: async () => ({ latest: '0.3.0-rc.4', next: '0.3.0-rc.5' }),
      ask: async () => wizardAnswers.shift() ?? '',
      write: line => wizardLogs.push(line),
    })
    assert.equal(wiz.cancelled, true, 'empty Enter on final confirmation must safely cancel')
    assert.equal(existsSync(join(dir, 'wiz-state', 'registry.json')), false)
    const joinedLog = wizardLogs.join('\n')
    assert.match(joinedLog, /候选版 0\.3\.0-rc\.4/u, 'RC version must be labeled as RC candidate')
    assert.match(joinedLog, /已跳过/u, 'step 4 auto-update must be skipped when plugins=none')
    assert.match(joinedLog, /等价非交互命令.*xiaoxing setup/u, 'must show copyable non-interactive command')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

let passed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS [shell-review-fixes] ${name}`)
  } catch (error) {
    console.error(`FAIL [shell-review-fixes] ${name}`)
    console.error(error)
    process.exitCode = 1
    break
  }
}

if (passed === tests.length) {
  console.log(`shell-review-fixes.test.mjs: ${passed}/${tests.length} passed`)
}
