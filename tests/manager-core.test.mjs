/**
 * Exhaustive isolated tests for the standalone cross-platform management core
 * (`deploy/core/*`) using temporary directories and fake OS adapters.
 * Never touches real user `~/.dsh`, active DSH profiles, or OS services.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { isProtectedUserDataPath, snapshotScopedFiles } from '../deploy/core/fs-atomic.mjs'
import { GatewayManager } from '../deploy/core/manager.mjs'
import { createPlatformAdapter, parseWindowsCimProcessJson, renderAutostartDefinition, resolveWindowsDirectLaunch } from '../deploy/core/platform.mjs'
import { evaluateInstanceStatus, verifyProcessOwnership } from '../deploy/core/process-probe.mjs'
import {
  checkDshCompatibility,
  checkNodeCompatibility,
  parseDesktopFeedYaml,
  parseGitHubSpec,
  resolveDshChannelTarget,
  resolveGitHubTarballSpec,
  resolvePluginSelection,
  verifyArtifactChecksum,
} from '../deploy/core/release.mjs'
import { executeOneShotTask } from '../deploy/core/runner.mjs'
import { detectInterruptedTransactions, recoverInterruptedTransaction, runTransaction } from '../deploy/core/transactions.mjs'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function createFakePlatform(opts = {}) {
  const runningPids = new Map() // pid -> { commandLine, executablePath }
  let nextPid = 41000
  return createPlatformAdapter({
    platform: opts.platform ?? 'linux',
    arch: opts.arch ?? 'x64',
    isElevated: opts.isElevated ?? false,
    hasGraphicalSession: opts.hasGraphicalSession ?? true,
    async checkExecutableExists(p) {
      if (opts.missingExecutable) return false
      return Boolean(p)
    },
    async queryAutostart(instance, installation) {
      return {
        configured: Boolean(instance.autostartPolicy?.enabled),
        managerKind: 'systemd-user',
        unitName: `${instance.autostartPolicy?.unitName}.service`,
        targetPath: `/tmp/fake/${instance.autostartPolicy?.unitName}.service`,
        targetPathExists: opts.staleAutostart ? false : Boolean(instance.autostartPolicy?.enabled),
        executableExists: !opts.missingExecutable && Boolean(installation?.executablePath),
        verifiedLive: true,
      }
    },
    async applyAutostart(instance, _installation, _profile, { enabled, dryRun }) {
      return { ok: true, dryRun, enabled, unitName: instance.autostartPolicy?.unitName }
    },
    async inspectProcess(pid) {
      const info = runningPids.get(pid)
      if (!info) return { pid, alive: false, commandLine: '', executablePath: '' }
      return { pid, alive: true, ...info }
    },
    async queryServiceStatus() {
      return opts.serviceStatus ?? { known: false, active: false, failed: false, pid: null }
    },
    async startInstance(instance, installation, profile, { dryRun }) {
      if (dryRun) return { ok: true, dryRun: true }
      const pid = nextPid++
      const cmdHint = `dsh --profile ${profile.name}`
      runningPids.set(pid, {
        commandLine: `${installation.executablePath} ${cmdHint}`,
        executablePath: installation.executablePath,
      })
      return { ok: true, pid, commandHint: cmdHint }
    },
    async stopInstance(instance, _probe, { dryRun }) {
      if (dryRun) return { ok: true, dryRun: true }
      if (instance.runtimeMeta?.lastPid) runningPids.delete(instance.runtimeMeta.lastPid)
      return { ok: true }
    },
    async runDshPluginCli(_installation, _profile, args, { dryRun }) {
      return { ok: true, dryRun, exitCode: 0, args }
    },
    ...(opts.overrides ?? {}),
    _runningPids: runningPids,
  })
}

test('SemVer engines.dsh compatibility and SHA-256 artifact checksum verification', async () => {
  assert.equal(checkDshCompatibility('0.3.0-rc.4', '^0.3.0-rc.4').compatible, true)
  assert.equal(checkDshCompatibility('0.3.0', '^0.3.0-rc.4').compatible, true)
  assert.equal(checkDshCompatibility('0.3.5', '^0.3.0-rc.4').compatible, true)
  assert.equal(checkDshCompatibility('0.4.0', '^0.3.0-rc.4').compatible, false)
  assert.equal(checkDshCompatibility('0.4.0-rc.1', '^0.3.0-rc.4').compatible, false)
  assert.equal(checkDshCompatibility('0.2.2-rc.5', '^0.3.0-rc.4').compatible, false)
  assert.equal(checkDshCompatibility('0.3.0-rc.4', 'workspace:*').compatible, false)

  // Exact Node.js engine gate (^24.22.3 || >=26.13.1)
  assert.equal(checkNodeCompatibility('22.24.0').compatible, false)
  assert.equal(checkNodeCompatibility('24.22.1').compatible, false)
  assert.equal(checkNodeCompatibility('24.22.2').compatible, false)
  assert.equal(checkNodeCompatibility('24.22.3').compatible, true)
  assert.equal(checkNodeCompatibility('v24.24.0').compatible, true)
  assert.equal(checkNodeCompatibility('25.0.0').compatible, false)
  assert.equal(checkNodeCompatibility('25.0.0-alpha.1').compatible, false)
  assert.equal(checkNodeCompatibility('26.13.0').compatible, false)
  assert.equal(checkNodeCompatibility('26.13.1').compatible, true)
  assert.equal(checkNodeCompatibility('27.0.0').compatible, true)

  const dir = await mkdtemp(join(tmpdir(), 'xxgw-art-'))
  try {
    const file = join(dir, 'bundle.tgz')
    const data = Buffer.from('deterministic-artifact-payload')
    await writeFile(file, data)
    const digest = createHash('sha256').update(data).digest('hex')

    const okRes = await verifyArtifactChecksum(file, { sha256: digest, bytes: data.length })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.verifiedSha256, true)

    const badRes = await verifyArtifactChecksum(file, { sha256: '0'.repeat(64) })
    assert.equal(badRes.ok, false)
    assert.equal(badRes.code, 'SHA256_MISMATCH')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('multi-instance selection guard, shared writable profile protection, and shared installation impact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-multi-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const mgr = new GatewayManager({ stateDir, platformAdapter: createFakePlatform() })
    await mgr.init()

    const r1 = await mgr.registerInstance({
      id: 'web-a',
      displayName: 'Web A',
      mode: 'web',
      installationId: 'instl-shared',
      profileName: 'web-a',
      dshHome,
      installDir: join(dir, 'dsh-bin'),
      executablePath: join(dir, 'dsh-bin', 'dsh'),
      version: '0.3.0-rc.4',
      port: 3080,
    })
    assert.equal(r1.ok, true)

    // Single instance auto-selected for mutating operation
    const start1 = await mgr.startInstance(undefined, { dryRun: true })
    assert.equal(start1.ok, true)
    assert.equal(start1.instanceId, 'web-a')

    // Reject binding a second instance to the same writable profile by default
    await assert.rejects(
      () => mgr.registerInstance({
        id: 'web-a-dup',
        mode: 'web',
        installationId: 'instl-shared',
        profileId: r1.profile.id,
        profileName: 'web-a',
        dshHome,
        installDir: join(dir, 'dsh-bin'),
        executablePath: join(dir, 'dsh-bin', 'dsh'),
        version: '0.3.0-rc.4',
      }),
      err => err.code === 'PROFILE_IN_USE',
    )

    // Register second instance on distinct profile sharing the same Installation
    await mgr.registerInstance({
      id: 'web-b',
      displayName: 'Web B',
      mode: 'web',
      installationId: 'instl-shared',
      profileName: 'web-b',
      dshHome,
      installDir: join(dir, 'dsh-bin'),
      executablePath: join(dir, 'dsh-bin', 'dsh'),
      version: '0.3.0-rc.4',
      port: 3081,
    })

    // Multi-instance write without explicit --instance MUST fail with INSTANCE_REQUIRED
    await assert.rejects(
      () => mgr.startInstance(undefined, { dryRun: true }),
      err => err.code === 'INSTANCE_REQUIRED',
    )

    // Explicit --instance succeeds
    const start2 = await mgr.startInstance('web-b', { dryRun: true })
    assert.equal(start2.ok, true)
    assert.equal(start2.instanceId, 'web-b')

    // Shared installation impact lists BOTH instances
    const impact = await mgr.previewInstallationImpact('instl-shared')
    assert.equal(impact.affectedCount, 2)
    assert.deepEqual(impact.affectedInstances.map(i => i.id).sort(), ['web-a', 'web-b'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('all 8 health states, process ownership verification, and user-stop vs crash semantics', async () => {
  const baseInstance = { id: 'web-1', mode: 'web', desiredState: 'running', runtimeMeta: { lastStartedAt: new Date(Date.now() - 60_000).toISOString() } }
  const installation = { executablePath: '/opt/dsh/bin/dsh' }
  const profile = { name: 'web' }

  // Ownership check rejects unrelated process so we never kill innocent processes
  const unrelated = verifyProcessOwnership({ pid: 9999, commandLine: '/usr/bin/python3 app.py', executablePath: '/usr/bin/python3' }, { instance: baseInstance, installation, profile })
  assert.equal(unrelated.owned, false)
  const owned = verifyProcessOwnership({ pid: 8888, commandLine: '/opt/dsh/bin/dsh --profile web', executablePath: '/opt/dsh/bin/dsh' }, { instance: baseInstance, installation, profile })
  assert.equal(owned.owned, true)

  // Verify all 8 states
  assert.equal(evaluateInstanceStatus({ instance: baseInstance, inMaintenance: true }).healthState, 'maintenance')
  assert.equal(evaluateInstanceStatus({ instance: baseInstance, processInfo: { alive: true, owned: true, pid: 1 }, httpProbe: { attempted: true, reachable: true, statusCode: 200 } }).healthState, 'healthy')
  assert.equal(evaluateInstanceStatus({ instance: baseInstance, processInfo: { alive: true, owned: true, pid: 1 }, httpProbe: { attempted: true, reachable: true, statusCode: 200 }, hasDegradedDiagnostics: true }).healthState, 'degraded')
  assert.equal(evaluateInstanceStatus({ instance: { ...baseInstance, runtimeMeta: { lastStartedAt: new Date().toISOString() } }, processInfo: { alive: true, owned: true, pid: 1 }, httpProbe: { attempted: true, reachable: false } }).healthState, 'starting')
  assert.equal(evaluateInstanceStatus({ instance: baseInstance, processInfo: { alive: true, owned: true, pid: 1 }, httpProbe: { attempted: true, reachable: false, error: 'timeout' } }).healthState, 'unresponsive')
  assert.equal(evaluateInstanceStatus({ instance: { ...baseInstance, desiredState: 'stopped', lastUserStopAt: new Date().toISOString() }, processInfo: { alive: false, owned: false } }).healthState, 'stopped')
  assert.equal(evaluateInstanceStatus({ instance: baseInstance, processInfo: { alive: false, owned: false } }).healthState, 'start_failed')
  assert.equal(evaluateInstanceStatus({ instance: baseInstance, processInfo: { alive: true, owned: false, pid: 9999 } }).healthState, 'unknown')
})

test('cross-platform autostart definitions & platform capability enforcement', async () => {
  const instance = { id: 'web1', displayName: 'Web 1', mode: 'web', autostartPolicy: { enabled: true, scope: 'login', crashRecovery: 'os-managed', unitName: 'xiaoxing-dsh-web1' }, launchConfig: { host: '127.0.0.1', port: 3080, openBrowser: false } }
  const installation = { executablePath: '/opt/dsh/dsh' }
  const profile = { name: 'web', dshHome: '/home/user/.dsh' }

  const linuxUnit = renderAutostartDefinition({ instance, installation, profile, platform: 'linux' })
  assert.equal(linuxUnit.managerKind, 'systemd-user')
  assert.match(linuxUnit.content, /Restart=on-failure/)

  const macPlist = renderAutostartDefinition({ instance, installation, profile, platform: 'darwin' })
  assert.equal(macPlist.managerKind, 'launchd-agent')
  assert.match(macPlist.content, /SuccessfulExit/)

  const winTask = renderAutostartDefinition({ instance, installation, profile, platform: 'win32' })
  assert.equal(winTask.managerKind, 'windows-task-scheduler')

  const winBoot = renderAutostartDefinition({ instance: { ...instance, autostartPolicy: { ...instance.autostartPolicy, scope: 'boot' } }, installation, profile, platform: 'win32' })
  assert.equal(winBoot.managerKind, 'windows-service')
  assert.equal(winBoot.requiresPrivilege, true)

  // Desktop instance rejects boot-level autostart honestly
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-auto-'))
  try {
    const mgr = new GatewayManager({ stateDir: join(dir, 'state'), platformAdapter: createFakePlatform({ platform: 'win32' }) })
    await mgr.init()
    await mgr.registerInstance({ id: 'desk1', mode: 'desktop', profileName: 'desktop', dshHome: join(dir, 'home'), executablePath: 'C:\\Fake\\DeepSeek Harness.exe', version: '0.3.0-rc.4' })
    await assert.rejects(
      () => mgr.configureAutostart('desk1', { enabled: true, scope: 'boot' }, { dryRun: true }),
      err => err.code === 'UNSUPPORTED_PLATFORM',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('transaction rollback preserves user data, detects power-loss interruption, and blocks irreversible rollback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-tx-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    await mkdir(join(profileDir, 'sessions'), { recursive: true })
    await mkdir(join(profileDir, 'personas'), { recursive: true })
    await writeFile(join(profileDir, 'package.json'), '{"name":"profile","version":"1.0.0"}\n')
    await writeFile(join(profileDir, 'cordis.patch.yml'), '- insert: []\n')
    await writeFile(join(profileDir, 'sessions', 'user-chat.db'), 'PRECIOUS_USER_SESSION_DATA')
    await writeFile(join(profileDir, 'personas', 'SOUL.md'), 'PRECIOUS_USER_PERSONA')
    await writeFile(join(profileDir, '.credentials.yaml'), 'secret: KEEP_ME\n')

    // Confirm protected user-data guard rejects user paths
    assert.equal(isProtectedUserDataPath('sessions/user-chat.db'), true)
    assert.equal(isProtectedUserDataPath('personas/SOUL.md'), true)
    assert.equal(isProtectedUserDataPath('.credentials.yaml'), true)
    const snapCheck = await snapshotScopedFiles(profileDir, join(dir, 'snap-test'), ['package.json', 'sessions/user-chat.db', '.credentials.yaml'])
    assert.deepEqual(snapCheck.copied, ['package.json'])
    assert.deepEqual(snapCheck.skippedProtected, ['sessions/user-chat.db', '.credentials.yaml'])

    const mgr = new GatewayManager({ stateDir, platformAdapter: createFakePlatform() })
    await mgr.init()

    // 1. Failed post-apply health check automatically rolls back package.json without touching sessions/personas/credentials!
    const failedTx = await runTransaction(mgr.store, {
      kind: 'plugin_update',
      instanceId: 'web-1',
      snapshotSpec: {
        scope: 'profile-config',
        targetRoot: profileDir,
        relativePaths: ['package.json', 'cordis.patch.yml'],
        reason: 'test rollback',
      },
      async apply() {
        await writeFile(join(profileDir, 'package.json'), '{"name":"profile","version":"2.0.0-broken"}\n')
        await writeFile(join(profileDir, 'sessions', 'user-chat.db'), 'UPDATED_SESSION_AFTER_SNAPSHOT')
      },
      async verify() {
        return { ok: false, message: 'simulated health failure' }
      },
    })
    assert.equal(failedTx.ok, false)
    assert.equal(failedTx.transaction.status, 'rolled_back')
    // Config restored to v1.0.0
    assert.equal(await readFile(join(profileDir, 'package.json'), 'utf8'), '{"name":"profile","version":"1.0.0"}\n')
    // User session was NOT rolled back or wiped!
    assert.equal(await readFile(join(profileDir, 'sessions', 'user-chat.db'), 'utf8'), 'UPDATED_SESSION_AFTER_SNAPSHOT')
    assert.equal(await readFile(join(profileDir, 'personas', 'SOUL.md'), 'utf8'), 'PRECIOUS_USER_PERSONA')
    assert.equal(await readFile(join(profileDir, '.credentials.yaml'), 'utf8'), 'secret: KEEP_ME\n')

    // 2. Interrupted (power-loss) transaction with dead PID detected and recovered
    const fakeSnapId = failedTx.transaction.snapshotId
    await writeFile(join(profileDir, 'package.json'), '{"name":"profile","version":"half-written"}\n')
    await mgr.store.saveTransaction({
      id: 'tx-powerloss-1',
      kind: 'plugin_update',
      instanceId: 'web-1',
      holderPid: 99999999,
      status: 'in_progress',
      startedAt: new Date().toISOString(),
      snapshotId: fakeSnapId,
      irreversibleMigration: false,
      steps: [],
    })
    const interrupted = await detectInterruptedTransactions(mgr.store)
    assert.equal(interrupted.length, 1)
    assert.equal(interrupted[0].id, 'tx-powerloss-1')
    const recovered = await recoverInterruptedTransaction(mgr.store, 'tx-powerloss-1')
    assert.equal(recovered.ok, true)
    assert.equal(await readFile(join(profileDir, 'package.json'), 'utf8'), '{"name":"profile","version":"1.0.0"}\n')

    // 3. Irreversible migration blocks unsafe automatic rollback and preserves scene
    const irrevTx = await runTransaction(mgr.store, {
      kind: 'dsh_upgrade',
      instanceId: 'web-1',
      irreversibleMigration: true,
      snapshotSpec: {
        scope: 'profile-config',
        targetRoot: profileDir,
        relativePaths: ['package.json'],
        reason: 'irreversible test',
      },
      async apply() {
        await writeFile(join(profileDir, 'package.json'), '{"name":"profile","version":"3.0.0-migrated"}\n')
        throw new Error('post-migration verification error')
      },
    })
    assert.equal(irrevTx.ok, false)
    assert.equal(irrevTx.code, 'IRREVERSIBLE_MIGRATION')
    assert.equal(irrevTx.transaction.status, 'failed_recovery')
    assert.equal(await readFile(join(profileDir, 'package.json'), 'utf8'), '{"name":"profile","version":"3.0.0-migrated"}\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('diagnostics, CLI-only host repair barrier for frontend, Xiaoxing plugin boundary, and one-shot runner', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-diag-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'profile',
      dependencies: { '@xiaoxing/gateway': '0.1.0', 'third-party-plugin': '1.0.0' },
      dsh: { profile: { bundles: ['@xiaoxing/gateway', 'third-party-plugin'] } },
    }))

    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: createFakePlatform({ missingExecutable: true, staleAutostart: true }),
    })
    await mgr.init()
    await mgr.registerInstance({
      id: 'web-main',
      mode: 'web',
      profileName: 'web',
      dshHome,
      executablePath: join(dir, 'missing-dsh'),
      version: '0.3.0-rc.4',
      autostartEnabled: true,
    })

    // Non-Xiaoxing plugin refused
    await assert.rejects(
      () => mgr.manageXiaoxingPlugin({ action: 'update', packageName: 'third-party-plugin', instanceId: 'web-main' }),
      err => err.code === 'NON_XIAOXING_PLUGIN_FORBIDDEN',
    )

    // Xiaoxing plugin install delegates cleanly to platform.runDshPluginCli inside transaction (no this-binding loss)
    const pluginTx = await mgr.manageXiaoxingPlugin({
      action: 'install',
      packageName: '@xiaoxing/gateway',
      spec: '/tmp/fake-gw.tgz',
      instanceId: 'web-main',
    })
    assert.equal(pluginTx.ok, true)
    assert.equal(pluginTx.transaction.status, 'committed')
    assert.deepEqual(pluginTx.result.cliResult.args, ['add', '/tmp/fake-gw.tgz'])

    // Diagnostics detect host executable missing (CLI-only), third-party error (not autoFixable), Xiaoxing error (autoFixable)
    const diagFrontend = await mgr.runDiagnosticsForInstance('web-main', {
      mode: 'full',
      caller: 'frontend',
      liveContext: {
        livePlugins: [
          { name: '@xiaoxing/broken', version: '0.1.0', error: 'Failed with sk-secret1234567890abcd' },
          { name: 'third-party-broken', version: '1.0.0', error: 'SyntaxError' },
        ],
        commandState: { nativeAvailable: true, conflicts: [{ name: 'plan' }], shadows: [], orphanCount: 1 },
      },
    })
    const hostFinding = diagFrontend.findings.find(f => f.id === 'DIAG_HOST_EXECUTABLE_MISSING')
    assert.ok(hostFinding)
    assert.equal(hostFinding.cliOnly, true)
    assert.equal(hostFinding.allowedForCaller, false)

    const thirdPartyFinding = diagFrontend.findings.find(f => f.id === 'DIAG_PLUGIN_ERROR:third-party-broken')
    assert.equal(thirdPartyFinding.autoFixable, false)

    // Frontend caller MUST be blocked from triggering host repair
    await assert.rejects(
      () => mgr.applyDiagnosticRepair('web-main', 'repair_host_reinstall_same_version', { caller: 'frontend', confirmed: true }),
      err => err.code === 'HOST_MUTATION_FORBIDDEN',
    )

    // Redacted report scrubs secrets
    const report = await mgr.exportRedactedReport('web-main', {
      caller: 'frontend',
      liveContext: {
        livePlugins: [{ name: '@xiaoxing/broken', version: '0.1.0', error: 'Failed with sk-secret1234567890abcd' }],
      },
    })
    const serialized = JSON.stringify(report)
    assert.doesNotMatch(serialized, /sk-secret1234567890abcd/)
    assert.match(serialized, /\[REDACTED/)

    // One-shot external task executes cleanly and settles as succeeded
    const mgrHealthy = new GatewayManager({ stateDir, platformAdapter: createFakePlatform() })
    const queued = await mgrHealthy.queueAndDispatchExternalTask({
      kind: 'restart_instance',
      instanceId: 'web-main',
      disruptionPreview: { willDisconnectSessions: true },
      spawnNow: false,
    })
    assert.equal(queued.task.status, 'queued')
    const execRes = await executeOneShotTask({ taskId: queued.taskId, manager: mgrHealthy, dryRun: true })
    assert.equal(execRes.ok, true)
    const after = await mgrHealthy.getTask(queued.taskId)
    assert.equal(after.task.status, 'succeeded')
    assert.ok(after.task.finishedAt)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Desktop stable.yml YAML parser, SHA-512 base64 checksum, real DSH upgrade rollback, and one-command bootstrapSetup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-setup-'))
  try {
    // 1. Parse real electron-builder folded multiline stable.yml format
    const sampleYaml = [
      'version: 0.3.0-rc.5',
      'files:',
      '  - url: >-',
      '      https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.5-win-x64.exe',
      '    sha512: >-',
      '      4yCg1u5eZXULCDoK/B628OdpjNvcCWxz1aKSPz2rjsPCGxCPwSFj8DII0vpZb49oniVvpO3u+Embvk47gbeiXA==',
      '    size: 312752944',
      'path: >-',
      '  https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.5-win-x64.exe',
      'sha512: >-',
      '  4yCg1u5eZXULCDoK/B628OdpjNvcCWxz1aKSPz2rjsPCGxCPwSFj8DII0vpZb49oniVvpO3u+Embvk47gbeiXA==',
      "releaseDate: '2026-12-23T08:50:19.803Z'",
    ].join('\n')
    const parsed = parseDesktopFeedYaml(sampleYaml, 'https://download.deepseek.com/dsh-desk/feeds/win-x64/')
    assert.equal(parsed.version, '0.3.0-rc.5')
    assert.equal(parsed.downloadUrl, 'https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.5-win-x64.exe')
    assert.equal(parsed.sha512, '4yCg1u5eZXULCDoK/B628OdpjNvcCWxz1aKSPz2rjsPCGxCPwSFj8DII0vpZb49oniVvpO3u+Embvk47gbeiXA==')
    assert.equal(parsed.size, 312752944)

    // 2. Verify streaming SHA-512 base64 checksum (match & mismatch)
    const blob = join(dir, 'installer.bin')
    await writeFile(blob, 'fake-installer-payload')
    const want512 = createHash('sha512').update('fake-installer-payload').digest('base64')
    const ok512 = await verifyArtifactChecksum(blob, { sha512: want512, bytes: 22 })
    assert.equal(ok512.ok, true)
    assert.equal(ok512.verifiedSha512, true)
    const bad512 = await verifyArtifactChecksum(blob, { sha512: 'AAAA' })
    assert.equal(bad512.ok, false)
    assert.equal(bad512.code, 'SHA512_MISMATCH')

    // 3. One-command bootstrapSetup: dry-run, real web install, idempotent re-run, and upgrade rollback
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const installCalls = []
    const pluginCalls = []
    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async detectExistingInstallations() { return [] },
      async checkExecutableExists() { return true },
      async installDshWeb({ installDir, version, dryRun }) {
        installCalls.push({ installDir, version, dryRun })
        const exe = join(installDir, 'node_modules', '.bin', 'dsh')
        if (dryRun) return { ok: true, dryRun: true, installDir, executablePath: exe, cliPath: exe, version }
        return { ok: true, installDir, executablePath: exe, cliPath: exe, version: version === 'latest' ? '0.3.0-rc.4' : version }
      },
      async runDshPluginCli(instl, prof, args, { dryRun } = {}) {
        pluginCalls.push({ args, dryRun })
        return { ok: true, exitCode: 0, args }
      },
    })
    const mgr = new GatewayManager({ stateDir, platformAdapter: platform })

    const drySetup = await mgr.bootstrapSetup({ mode: 'web', dshHome, dryRun: true })
    assert.equal(drySetup.ok, true)
    assert.equal(drySetup.dryRun, true)
    assert.equal(await mgr.store.isInitialized(), false, 'dry-run setup must not write state store')

    const liveSetup = await mgr.bootstrapSetup({
      mode: 'web',
      dshHome,
      version: '0.3.0-rc.4',
      gatewaySpec: '/tmp/xiaoxing-gateway.tgz',
    })
    assert.equal(liveSetup.ok, true)
    assert.equal(liveSetup.instance.id, 'web-main')
    assert.equal(liveSetup.installation.version, '0.3.0-rc.4')
    assert.equal(pluginCalls.length, 1)
    assert.deepEqual(pluginCalls[0].args, ['add', '/tmp/xiaoxing-gateway.tgz'])

    // Re-running setup updates idempotently without duplicate instance errors
    const rerun = await mgr.bootstrapSetup({ mode: 'web', dshHome, skipGateway: true })
    assert.equal(rerun.ok, true)
    assert.equal(rerun.steps.find(s => s.step === 'register_instance').updatedExisting, true)

    // Real DSH upgrade triggers platform.installDshWeb and rolls back cleanly when verifyHook fails
    const failedUpgrade = await mgr.applyDshVersionOperation({
      operation: 'upgrade',
      instanceId: 'web-main',
      targetVersion: '0.3.0-rc.9',
      verifyHook: async () => ({ ok: false, message: 'smoke check failed' }),
    })
    assert.equal(failedUpgrade.ok, false)
    assert.equal(failedUpgrade.transaction.status, 'rolled_back')
    // Last installDshWeb call restored previous healthy version 0.3.0-rc.4!
    assert.equal(installCalls.at(-1).version, '0.3.0-rc.4')
    const afterRollback = await mgr.resolveTargetInstance('web-main', { requireExplicitWhenMultiple: false })
    assert.equal(afterRollback.installation.version, '0.3.0-rc.4')

    // Unverified Linux Desktop setup is honestly rejected without --manifest
    const unsupportedDesktop = await mgr.bootstrapSetup({ mode: 'desktop', dshHome, dryRun: true })
    assert.equal(unsupportedDesktop.ok, false)
    assert.equal(unsupportedDesktop.code, 'UNSUPPORTED_PLATFORM')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Windows CIM parser, direct .cmd launch resolution, lastHealthyAt persistence, baseline snapshots, and Node doctor checks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-field-fixes-'))
  try {
    // 1. Parse Windows CIM Win32_Process JSON cleanly
    const cim = parseWindowsCimProcessJson('{"pid":2400,"executablePath":"C:\\\\Users\\\\demo\\\\.dsh\\\\xiaoxing\\\\runtime\\\\node\\\\node.exe","commandLine":"\\"C:\\\\Users\\\\demo\\\\.dsh\\\\xiaoxing\\\\runtime\\\\node\\\\node.exe\\" \\"C:\\\\Users\\\\demo\\\\.dsh\\\\xiaoxing\\\\dsh-web\\\\node_modules\\\\@deepseek-ai\\\\dsh\\\\lib\\\\bin.js\\" --profile web --port 3480"}')
    assert.equal(cim.pid, 2400)
    assert.match(cim.executablePath, /node\.exe$/i)
    assert.match(cim.commandLine, /--profile web/)
    assert.equal(parseWindowsCimProcessJson(''), null)

    // 2. Ownership check matches Windows backslash paths and direct Node invocation of @deepseek-ai/dsh
    const winOwned = verifyProcessOwnership(
      { pid: 2400, executablePath: cim.executablePath, commandLine: cim.commandLine },
      {
        instance: { id: 'web-main', mode: 'web', runtimeMeta: { lastCommandHint: '--profile web' } },
        installation: {
          installDir: 'C:\\Users\\demo\\.dsh\\xiaoxing\\dsh-web',
          executablePath: 'C:\\Users\\demo\\.dsh\\xiaoxing\\dsh-web\\node_modules\\.bin\\dsh.cmd',
        },
        profile: { name: 'web' },
      },
    )
    assert.equal(winOwned.owned, true)

    // 3. Direct Windows launch resolves node_modules/.bin/dsh.cmd -> [nodeExe, jsEntry, ...args] with shell: false
    const fakePrefix = join(dir, 'dsh-web')
    const fakeBinDir = join(fakePrefix, 'node_modules', '.bin')
    const fakeDshDir = join(fakePrefix, 'node_modules', '@deepseek-ai', 'dsh', 'lib')
    await mkdir(fakeBinDir, { recursive: true })
    await mkdir(fakeDshDir, { recursive: true })
    const fakeDshCmd = join(fakeBinDir, 'dsh.cmd')
    const fakeJsEntry = join(fakeDshDir, 'bin.js')
    await writeFile(fakeDshCmd, '@echo off\r\nnode "%dp0%\\..\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n')
    await writeFile(fakeJsEntry, 'console.log("fake dsh")\n')
    await writeFile(join(fakePrefix, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.4', bin: { dsh: './lib/bin.js' } }))

    const resolved = resolveWindowsDirectLaunch(fakeDshCmd, ['--profile', 'web', '--port', '3480'], join(dir, 'empty-home'))
    assert.equal(resolved.shell, false)
    assert.equal(resolved.resolvedEntry, fakeJsEntry)
    assert.equal(resolved.args[0], fakeJsEntry)
    assert.deepEqual(resolved.args.slice(1), ['--profile', 'web', '--port', '3480'])

    // 4. startInstance + getStatus persists lastHealthyAt and populates reasonCode
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const fakePlatform = createFakePlatform({ platform: 'linux', arch: 'x64' })
    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: fakePlatform,
      httpProbe: async () => ({ reachable: true, statusCode: 401, latencyMs: 5 }),
    })
    await mgr.init()
    await mgr.registerInstance({
      id: 'web-live',
      mode: 'web',
      profileName: 'web',
      dshHome,
      installDir: join(dir, 'dsh-bin'),
      executablePath: join(dir, 'dsh-bin', 'dsh'),
      version: '0.3.0-rc.4',
      port: 3480,
    })
    const started = await mgr.startInstance('web-live', { dryRun: false })
    assert.equal(started.ok, true)
    assert.equal(started.status.healthState, 'healthy')
    assert.equal(started.status.reasonCode, 'web_healthy')
    assert.ok(started.lastHealthyAt, 'lastHealthyAt must be populated after healthy verification')
    const regAfter = await mgr.store.readRegistry()
    assert.ok(regAfter.instances['web-live'].runtimeMeta.lastHealthyAt, 'lastHealthyAt must be persisted to registry')

    // 5. bootstrapSetup skips empty 0-file pre-install snapshot and creates a non-empty baseline snapshot after plugin install
    const dshHome2 = join(dir, 'dsh-home-2')
    const stateDir2 = join(dir, 'state-2')
    const setupPlatform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async installDshWeb({ installDir }) {
        const exe = join(installDir, 'node_modules', '.bin', 'dsh')
        return { ok: true, installDir, executablePath: exe, cliPath: exe, version: '0.3.0-rc.4' }
      },
      async runDshPluginCli(_instl, prof) {
        await mkdir(prof.profileDir, { recursive: true })
        await writeFile(join(prof.profileDir, 'package.json'), '{"name":"web","dependencies":{"@xiaoxing/gateway":"0.1.0"}}\n')
        return { ok: true, exitCode: 0 }
      },
    })
    const mgr2 = new GatewayManager({ stateDir: stateDir2, platformAdapter: setupPlatform })
    const setupRes = await mgr2.bootstrapSetup({ mode: 'web', dshHome: dshHome2, gatewaySpec: '/tmp/gw.tgz' })
    assert.equal(setupRes.ok, true)
    const snaps = (await mgr2.listBackups()).snapshots
    assert.equal(snaps.length, 1, 'should not create an empty 0-file pre-install snapshot')
    assert.ok(snaps[0].copiedFiles.includes('package.json'), 'post-setup baseline snapshot must include real profile package.json')

    // 6. Diagnostics flags incompatible Node.js (e.g. 24.22.1) and returns expanded checks[]
    const { runDiagnostics } = await import('../deploy/core/diagnostics.mjs')
    const target2 = await mgr2.resolveTargetInstance('web-main')
    const diagBadNode = await runDiagnostics({
      store: mgr2.store,
      platform: setupPlatform,
      instance: target2.instance,
      installation: target2.installation,
      profile: target2.profile,
      allInstances: target2.allInstances,
      nodeVersion: '24.22.1',
      mode: 'full',
      caller: 'cli',
    })
    assert.ok(diagBadNode.findings.some(f => f.id === 'DIAG_NODE_VERSION_INCOMPATIBLE'))
    assert.ok(Array.isArray(diagBadNode.checks) && diagBadNode.checks.length >= 6)
    assert.equal(diagBadNode.checks.find(c => c.id === 'CHECK_NODE_RUNTIME').status, 'warn')
    assert.equal(diagBadNode.checks.find(c => c.id === 'CHECK_SNAPSHOTS').status, 'pass')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DSH stable/dev channel resolution, 3-plugin suite selection, and non-blocking pre-start plugin auto-update', async () => {
  // 1. Channel mapping: stable -> latest/stable.yml, dev -> next/nightly.yml
  const webStable = resolveDshChannelTarget({ channel: 'stable', mode: 'web' })
  assert.equal(webStable.channel, 'stable')
  assert.equal(webStable.requestedVersion, 'latest')
  assert.equal(webStable.desktopFeedChannel, 'stable')

  const webDev = resolveDshChannelTarget({ channel: 'dev', mode: 'web' })
  assert.equal(webDev.channel, 'dev')
  assert.equal(webDev.requestedVersion, 'next')
  assert.equal(webDev.desktopFeedChannel, 'nightly')

  const explicitVer = resolveDshChannelTarget({ version: '0.3.0-rc.5', mode: 'web' })
  assert.equal(explicitVer.requestedVersion, '0.3.0-rc.5')
  assert.equal(explicitVer.explicitVersion, true)

  // 2. Xiaoxing 3-plugin suite presets & strict @xiaoxing/* boundary
  assert.deepEqual(resolvePluginSelection('full'), ['@xiaoxing/gateway', '@xiaoxing/persona-manager', '@xiaoxing/api-provider-manager'])
  assert.deepEqual(resolvePluginSelection('core'), ['@xiaoxing/gateway'])
  assert.deepEqual(resolvePluginSelection('none'), [])
  assert.deepEqual(resolvePluginSelection('api-provider-manager,gateway'), ['@xiaoxing/gateway', '@xiaoxing/api-provider-manager'])
  assert.throws(() => resolvePluginSelection('dsh-qqbot'), err => err.code === 'NON_XIAOXING_PLUGIN_FORBIDDEN')

  // 3. Full bootstrapSetup with dev channel + full 3-plugin suite + pre-start autoUpdatePlugins
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-suite-autoupdate-'))
  try {
    const dshHome = join(dir, 'dsh-home')
    const stateDir = join(dir, 'state')
    const dshWebCalls = []
    const pluginCliCalls = []
    let failPluginCli = false
    let currentSha = '1111111111111111111111111111111111111111'
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      text: async () => `003f${currentSha} refs/heads/main\n`,
    })

    // 2b. Verify pure-HTTPS GitHub tarball resolution (zero git dependency) + offline fallback
    assert.deepEqual(parseGitHubSpec('github:xiaoxing-nya/xiaoxing-gateway-dsh'), {
      owner: 'xiaoxing-nya',
      repo: 'xiaoxing-gateway-dsh',
      ref: 'main',
      pinnedSha: null,
    })
    const resolvedSha = await resolveGitHubTarballSpec('github:xiaoxing-nya/xiaoxing-gateway-dsh', { fetchImpl: mockFetch })
    assert.equal(resolvedSha.immutable, true)
    assert.equal(resolvedSha.spec, `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${currentSha}.tar.gz`)
    const resolvedOffline = await resolveGitHubTarballSpec('github:xiaoxing-nya/xiaoxing-gateway-dsh', {
      fetchImpl: async () => { throw new Error('offline') },
    })
    assert.equal(resolvedOffline.immutable, false)
    assert.equal(resolvedOffline.spec, 'https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/refs/heads/main.tar.gz')

    const fakePlatform = createFakePlatform({
      platform: 'linux',
      arch: 'x64',
      overrides: {
        async installDshWeb(opts) {
          dshWebCalls.push(opts)
          const exe = join(opts.installDir, 'node_modules', '.bin', 'dsh')
          return { ok: true, installDir: opts.installDir, executablePath: exe, cliPath: exe, version: opts.version === 'next' ? '0.3.0-rc.5' : '0.3.0-rc.4' }
        },
        async runDshPluginCli(_instl, prof, args) {
          pluginCliCalls.push({ profile: prof.name, args })
          if (failPluginCli) {
            return { ok: false, exitCode: 1, message: 'simulated offline network error' }
          }
          await mkdir(prof.profileDir, { recursive: true })
          // Include a third-party plugin alongside @xiaoxing/* to verify update-all NEVER touches it
          await writeFile(join(prof.profileDir, 'package.json'), JSON.stringify({
            name: prof.name,
            dependencies: {
              '@xiaoxing/gateway': `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${currentSha}.tar.gz`,
              '@xiaoxing/persona-manager': `https://github.com/xiaoxing-nya/persona-manager/archive/${currentSha}.tar.gz`,
              '@xiaoxing/api-provider-manager': `https://github.com/xiaoxing-nya/api-provider-manager/archive/${currentSha}.tar.gz`,
              '@thirdparty/other-plugin': '1.0.0',
            },
          }, null, 2) + '\n')
          return { ok: true, exitCode: 0 }
        },
      },
    })

    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: fakePlatform,
      httpProbe: async () => ({ reachable: true, statusCode: 401, latencyMs: 5 }),
      fetchImpl: mockFetch,
    })

    const setupRes = await mgr.bootstrapSetup({
      mode: 'web',
      channel: 'dev',
      plugins: 'full',
      gatewaySpec: 'github:xiaoxing-nya/xiaoxing-gateway-dsh',
      autoUpdatePlugins: true,
      dshHome,
      start: false,
    })
    assert.equal(setupRes.ok, true)
    assert.equal(setupRes.channel, 'dev')
    assert.equal(dshWebCalls[0].version, 'next')
    assert.equal(setupRes.installation.channel, 'dev')
    assert.equal(setupRes.installation.version, '0.3.0-rc.5')
    assert.equal(pluginCliCalls.length, 3, 'all 3 Xiaoxing plugins must be installed')
    assert.ok(pluginCliCalls.every(c => /^https:\/\/github\.com\/xiaoxing-nya\/.+\/archive\/1111111111111111111111111111111111111111\.tar\.gz$/u.test(c.args[1])), 'must install via git-free HTTPS immutable tarballs')
    assert.deepEqual(setupRes.plugins.map(p => p.packageName), ['@xiaoxing/gateway', '@xiaoxing/persona-manager', '@xiaoxing/api-provider-manager'])
    assert.equal((await mgr.store.readSettings()).autoUpgradePlugins, true)

    // 4a. When installed immutable commit SHA already matches remote HEAD, pre-start check skips reinstall instantly
    pluginCliCalls.length = 0
    const startedUpToDate = await mgr.startInstance('web-main', { dryRun: false })
    assert.equal(startedUpToDate.ok, true)
    assert.equal(startedUpToDate.preStartPluginUpdate.ok, true)
    assert.equal(startedUpToDate.preStartPluginUpdate.upToDate.length, 3)
    assert.equal(startedUpToDate.preStartPluginUpdate.updated.length, 0)
    assert.equal(pluginCliCalls.length, 0, 'already up-to-date immutable SHA must skip dsh plugin add')

    // 4b. When remote HEAD advances to a new SHA, startInstance updates ONLY @xiaoxing/* plugins before spawning DSH
    await mgr.stopInstance('web-main', { dryRun: false })
    currentSha = '2222222222222222222222222222222222222222'
    pluginCliCalls.length = 0
    const startedOk = await mgr.startInstance('web-main', { dryRun: false })
    assert.equal(startedOk.ok, true)
    assert.equal(startedOk.preStartPluginUpdate.ok, true)
    assert.equal(startedOk.preStartPluginUpdate.updated.length, 3)
    assert.equal(pluginCliCalls.length, 3)
    assert.ok(!pluginCliCalls.some(c => JSON.stringify(c.args).includes('@thirdparty/other-plugin')), 'non-@xiaoxing/* plugins must never be updated')

    // 5. Offline failure during pre-start auto-update must NOT block DSH startup
    await mgr.stopInstance('web-main', { dryRun: false })
    currentSha = '3333333333333333333333333333333333333333'
    pluginCliCalls.length = 0
    failPluginCli = true
    const startedOffline = await mgr.startInstance('web-main', { dryRun: false })
    assert.equal(startedOffline.ok, true, 'transient plugin update failure must not block instance start')
    assert.equal(startedOffline.preStartPluginUpdate.ok, false)
    assert.equal(startedOffline.preStartPluginUpdate.failed.length, 3)

    // 6. Disabling autoUpgradePlugins skips pre-start plugin CLI calls entirely
    await mgr.stopInstance('web-main', { dryRun: false })
    await mgr.store.saveSettings({ autoUpgradePlugins: false })
    pluginCliCalls.length = 0
    failPluginCli = false
    const startedNoAuto = await mgr.startInstance('web-main', { dryRun: false })
    assert.equal(startedNoAuto.ok, true)
    assert.equal(startedNoAuto.preStartPluginUpdate, undefined)
    assert.equal(pluginCliCalls.length, 0)

    const skippedRes = await mgr.updateInstalledXiaoxingPlugins('web-main', { ifEnabledOnly: true })
    assert.equal(skippedRes.ok, true)
    assert.equal(skippedRes.skipped, true)

    // 7. Real platform.installDshWeb reuses already-installed matching DSH Web CLI + pnpm without running npm install
    const reuseDir = join(dir, 'reuse-web')
    const reuseBin = join(reuseDir, 'node_modules', '.bin')
    const reuseDshPkg = join(reuseDir, 'node_modules', '@deepseek-ai', 'dsh')
    await mkdir(reuseBin, { recursive: true })
    await mkdir(reuseDshPkg, { recursive: true })
    const realPlat = createPlatformAdapter()
    await writeFile(join(reuseBin, process.platform === 'win32' ? 'dsh.cmd' : 'dsh'), 'echo dsh\n')
    await writeFile(join(reuseBin, process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'), 'echo pnpm\n')
    await writeFile(join(reuseDshPkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.5' }))
    const reusedRes = await realPlat.installDshWeb({
      installDir: reuseDir,
      version: 'next',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ latest: '0.3.0-rc.4', next: '0.3.0-rc.5' }),
      }),
    })
    assert.equal(reusedRes.ok, true)
    assert.equal(reusedRes.reusedExisting, true)
    assert.equal(reusedRes.version, '0.3.0-rc.5')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

let passed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS [manager-core] ${name}`)
  } catch (error) {
    console.error(`FAIL [manager-core] ${name}`)
    console.error(error)
    process.exit(1)
  }
}
console.log(`manager-core.test.mjs: ${passed}/${tests.length} passed`)
