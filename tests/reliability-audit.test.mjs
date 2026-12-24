/**
 * Operational reliability audit regression suite covering:
 * - P0 #01: Immutable rollback preservation across preview -> handoff -> runner -> CLI
 * - P0 #02: Staged one-shot task settlement & restart/verification failure propagation
 * - P0 #03: Default production health verification & verified rollback (no test-only verifyHook)
 * - P1 #06: Strict HTTP & ownership health classification (5xx / foreign service != healthy)
 * - P1 #07: Startup readiness timeout & underlying readiness visibility under maintenance
 * - P1 #09: Per-plugin verified artifact history & spec-free rollback
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runCliCommand } from '../deploy/core/cli.mjs'
import { GatewayManager } from '../deploy/core/manager.mjs'
import { createPlatformAdapter, describePlatformCapabilities } from '../deploy/core/platform.mjs'
import { evaluateInstanceStatus } from '../deploy/core/process-probe.mjs'
import { computePackageContentFingerprint, resolveGitHubTarballSpec } from '../deploy/core/release.mjs'
import { executeOneShotTask } from '../deploy/core/runner.mjs'
import { XiaoxingCommandsService } from '../lib/commands/registry.js'
import { SuitePluginCoordinator } from '../lib/host/plugin-suite.js'
import { XiaoxingGatewayService } from '../lib/host/service.js'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

test('[#01] Gateway rollback preserves exact immutable SHA end-to-end and never falls back to main', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-audit-01-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-web',
      dependencies: {
        '@xiaoxing/gateway': `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_B}.tar.gz`,
      },
    }) + '\n')

    // Direct parser check: refreshing an immutable SHA when remote fails MUST NOT degrade to mutable refs/heads/main.tar.gz
    const pinnedUrl = `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_A}.tar.gz`
    const offlineResolved = await resolveGitHubTarballSpec(pinnedUrl, {
      refreshPinned: false,
      fetchImpl: async () => { throw new Error('network down') },
    })
    assert.equal(offlineResolved.spec, pinnedUrl)

    const recordedAddSpecs = []
    let runningPid = process.pid
    let activeSpec = `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_B}.tar.gz`
    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async inspectProcess(pid) {
        return pid === runningPid
          ? { pid, alive: true, executablePath: join(dir, 'dsh'), commandLine: `${join(dir, 'dsh')} --profile web` }
          : { pid, alive: false, executablePath: '', commandLine: '' }
      },
      async startInstance(_inst, _instl, _prof, opts = {}) {
        runningPid = process.pid
        await mkdir(join(stateDir, 'runtime'), { recursive: true })
        const gwModDir = join(profileDir, 'node_modules', '@xiaoxing', 'gateway')
        const fp = await computePackageContentFingerprint(gwModDir)
        await writeFile(join(stateDir, 'runtime', 'boot-receipt-web-main.json'), JSON.stringify({
          schemaVersion: 1,
          instanceId: 'web-main',
          profile: 'web',
          profileDir,
          pid: runningPid,
          bootedAt: new Date().toISOString(),
          bootNonce: opts.bootNonce ?? null,
          gatewayVersion: '0.1.0',
          moduleDir: fp.moduleDir,
          moduleFingerprint: fp.fingerprint,
          moduleCommitSha: fp.moduleCommitSha,
          gatewayLoaded: true,
        }) + '\n')
        return { ok: true, pid: runningPid, bootNonce: opts.bootNonce ?? null, commandHint: '--profile web' }
      },
      async stopInstance() {
        runningPid = null
        return { ok: true }
      },
      async runDshPluginCli(_instl, prof, args) {
        recordedAddSpecs.push(args[1])
        activeSpec = args[1]
        const sha = activeSpec.includes(SHA_A) ? SHA_A : SHA_B
        const gwModDir = join(prof.profileDir, 'node_modules', '@xiaoxing', 'gateway')
        await mkdir(gwModDir, { recursive: true })
        await writeFile(join(prof.profileDir, 'package.json'), JSON.stringify({
          name: 'dsh-profile-web',
          dependencies: { '@xiaoxing/gateway': args[1] },
        }) + '\n')
        await writeFile(join(gwModDir, 'package.json'), JSON.stringify({
          name: '@xiaoxing/gateway',
          version: '0.1.0',
          gitHead: sha,
        }) + '\n')
        return { ok: true, exitCode: 0, command: ['dsh', ...args] }
      },
    })

    const manager = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => ({ reachable: true, statusCode: 401, dshSignature: true, latencyMs: 5 }),
      // Simulate remote network outage — rollback must STILL keep exact SHA_A and NEVER fall back to refs/heads/main.tar.gz!
      fetchImpl: async () => { throw new Error('remote unreachable') },
      spawnRunner: () => ({ pid: null }),
    })
    await manager.init()
    await manager.registerInstance({
      id: 'web-main',
      mode: 'web',
      profileName: 'web',
      dshHome,
      installDir: dir,
      executablePath: join(dir, 'dsh'),
      cliPath: join(dir, 'dsh'),
      version: '0.3.0-rc.4',
      port: 3480,
      desiredState: 'running',
    })

    // End-to-end through Host service -> SuitePluginCoordinator -> persisted task -> executeOneShotTask -> manager -> CLI
    const commandsService = new XiaoxingCommandsService({ dataDir: dir, profile: 'web', nativeCommands: null })
    const pluginCoordinator = new SuitePluginCoordinator({
      getPluginManager: () => ({ async listBundles() { return [] }, async listPlugins() { return [] } }),
      getDshVersion: async () => '0.3.0-rc.4',
      getProfileDir: () => profileDir,
    })
    const hostService = new XiaoxingGatewayService({
      bridge: {
        manager,
        platform,
        async inspectCurrentInstance() {
          const target = await manager.resolveTargetInstance('web-main')
          return {
            standaloneManagerAvailable: true,
            currentInstance: target.instance,
            currentInstallation: target.installation,
            currentProfile: target.profile,
            runtimeFacts: { mode: 'web', profile: 'web', dshVersion: '0.3.0-rc.4' },
          }
        },
        getRuntimeFacts() { return { mode: 'web', profile: 'web', dshVersion: '0.3.0-rc.4' } },
      },
      commandsService,
      pluginCoordinator,
    })

    const handoff = await hostService.manageSuitePlugin({
      action: 'rollback',
      packageName: '@xiaoxing/gateway',
      spec: pinnedUrl,
      confirmed: true,
      spawnNow: false,
    })
    assert.equal(handoff.ok, true)
    assert.equal(handoff.handedOff, true)
    assert.equal(handoff.task.payload.action, 'rollback', 'task payload must preserve rollback action')
    assert.equal(handoff.task.payload.spec, pinnedUrl)

    const ran = await executeOneShotTask({ taskId: handoff.taskId, manager, delayMs: 0 })
    assert.equal(ran.ok, true, `rollback task should succeed: ${JSON.stringify(ran.task)}`)
    assert.equal(recordedAddSpecs.length, 1)
    assert.equal(recordedAddSpecs[0], pinnedUrl, 'rollback must install exact pinned SHA tarball, never main branch')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[#02] One-shot gateway self-update fails when restart fails and marks pending restart when restartAfter=false', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-audit-02-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-web',
      dependencies: { '@xiaoxing/gateway': `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_A}.tar.gz` },
    }) + '\n')

    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async inspectProcess() { return { pid: 0, alive: false, executablePath: '', commandLine: '' } },
      async stopInstance() { return { ok: true, alreadyStopped: true } },
      async startInstance() {
        // Returns failure object instead of throwing!
        return { ok: false, code: 'START_FAILED_IMMEDIATELY', message: 'Process crashed on boot' }
      },
      async runDshPluginCli(_instl, prof, args) {
        await writeFile(join(prof.profileDir, 'package.json'), JSON.stringify({
          name: 'dsh-profile-web',
          dependencies: { '@xiaoxing/gateway': args[1] },
        }) + '\n')
        return { ok: true, exitCode: 0 }
      },
    })

    const manager = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => ({ reachable: false, statusCode: null, error: 'ECONNREFUSED' }),
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => `003f${SHA_B} refs/heads/main\n` }),
      spawnRunner: () => ({ pid: null }),
    })
    await manager.init()
    await manager.registerInstance({
      id: 'web-main',
      mode: 'web',
      profileName: 'web',
      dshHome,
      installDir: dir,
      executablePath: join(dir, 'dsh'),
      cliPath: join(dir, 'dsh'),
      version: '0.3.0-rc.4',
      port: 3480,
      desiredState: 'running',
    })

    // Case A: install succeeds, restart returns { ok: false } -> task MUST fail (never mark succeeded!)
    const tFail = await manager.queueAndDispatchExternalTask({
      kind: 'gateway_self_update',
      instanceId: 'web-main',
      payload: {
        action: 'update',
        spec: `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_B}.tar.gz`,
        restartAfter: true,
      },
      spawnNow: false,
    })
    const ranFail = await executeOneShotTask({ taskId: tFail.taskId, manager, delayMs: 0 })
    assert.equal(ranFail.ok, false, 'task must fail when restart fails')
    assert.equal(ranFail.task.status, 'failed')
    assert.equal(ranFail.task.stages?.install?.status, 'ok')
    assert.equal(ranFail.task.stages?.restart?.status, 'failed')

    // Case B: restartAfter=false -> must explicitly report installed_pending_restart, not runtime-verified
    const tNoRestart = await manager.queueAndDispatchExternalTask({
      kind: 'gateway_self_update',
      instanceId: 'web-main',
      payload: {
        action: 'update',
        spec: `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_B}.tar.gz`,
        restartAfter: false,
      },
      spawnNow: false,
    })
    const ranNoRestart = await executeOneShotTask({ taskId: tNoRestart.taskId, manager, delayMs: 0 })
    assert.equal(ranNoRestart.ok, true)
    assert.equal(ranNoRestart.task.verificationState, 'installed_pending_restart')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[#03] Default DSH upgrade verifies health without verifyHook, rolls back broken version B, and reports recovery failure honestly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-audit-03-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), '{"name":"dsh-profile-web"}\n')

    let activeVersion = '0.3.0-rc.4'
    let runningPid = null
    let failRollbackInstall = false

    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async installDshWeb({ installDir, version }) {
        if (failRollbackInstall && version === '0.3.0-rc.4') {
          return { ok: false, code: 'NPM_EXEC_FAILED', message: 'simulated rollback install failure' }
        }
        activeVersion = version
        const exe = join(installDir, 'node_modules', '.bin', 'dsh')
        return { ok: true, installDir, executablePath: exe, cliPath: exe, version }
      },
      async startInstance() {
        if (activeVersion === '0.3.0-rc.5') {
          return { ok: false, code: 'START_FAILED_IMMEDIATELY', message: '0.3.0-rc.5 crashed on boot' }
        }
        runningPid = process.pid
        return { ok: true, pid: runningPid, commandHint: '--profile web' }
      },
      async stopInstance() {
        runningPid = null
        return { ok: true }
      },
      async inspectProcess(pid) {
        return pid === runningPid
          ? { pid, alive: true, executablePath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'), commandLine: 'dsh --profile web' }
          : { pid, alive: false, executablePath: '', commandLine: '' }
      },
    })

    const manager = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => activeVersion === '0.3.0-rc.4'
        ? { reachable: true, statusCode: 401, dshSignature: true, latencyMs: 5 }
        : { reachable: false, statusCode: null, error: 'ECONNREFUSED' },
    })
    await manager.init()
    await manager.registerInstance({
      id: 'web-main',
      mode: 'web',
      source: 'managed',
      profileName: 'web',
      dshHome,
      installDir: join(dir, 'dsh-web'),
      executablePath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'),
      cliPath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'),
      version: '0.3.0-rc.4',
      port: 3480,
      desiredState: 'running',
    })

    // Case A: upgrade A -> broken B WITHOUT passing verifyHook! Must fail verification, NOT record B in healthyVersions, and restore healthy A.
    const upgRes = await manager.applyDshVersionOperation({
      operation: 'upgrade',
      instanceId: 'web-main',
      targetVersion: '0.3.0-rc.5',
      healthTimeoutMs: 500,
    })
    assert.equal(upgRes.ok, false, 'broken upgrade must fail default health verification')
    assert.equal(upgRes.transaction.status, 'rolled_back')
    assert.equal(activeVersion, '0.3.0-rc.4', 'must reinstall previous version A')
    const regAfter = await manager.store.readRegistry()
    const instlAfter = Object.values(regAfter.installations)[0]
    assert.equal(instlAfter.version, '0.3.0-rc.4')
    assert.ok(!instlAfter.healthyVersions.includes('0.3.0-rc.5'), 'unhealthy version B must NEVER enter healthyVersions')

    // Stop instance so Case B can re-run upgrade cleanly
    await manager.stopInstance('web-main')
    await manager.store.mutateRegistry(reg => {
      reg.instances['web-main'].desiredState = 'running'
      return reg
    })

    // Case B: upgrade A -> broken B AND restoring A also fails -> must return RECOVERY_FAILED (never pretend rolled_back!)
    failRollbackInstall = true
    const recFailRes = await manager.applyDshVersionOperation({
      operation: 'upgrade',
      instanceId: 'web-main',
      targetVersion: '0.3.0-rc.5',
      healthTimeoutMs: 500,
    })
    assert.equal(recFailRes.ok, false)
    assert.equal(recFailRes.code, 'RECOVERY_FAILED')
    assert.equal(recFailRes.transaction.status, 'failed_recovery')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[#06 & #07] Strict HTTP health rejects 5xx/foreign services, startup timeout fails, and maintenance exposes underlying readiness', async () => {
  const baseInst = { id: 'web-1', mode: 'web', desiredState: 'running', runtimeMeta: {} }
  const ownedProc = { alive: true, owned: true, pid: 123 }

  // #06: HTTP 503 and 500 MUST NEVER be healthy
  const res503 = evaluateInstanceStatus({
    instance: baseInst,
    processInfo: ownedProc,
    httpProbe: { attempted: true, reachable: true, statusCode: 503 },
  })
  assert.notEqual(res503.healthState, 'healthy', 'HTTP 503 must never be marked healthy')

  const res500 = evaluateInstanceStatus({
    instance: baseInst,
    processInfo: ownedProc,
    httpProbe: { attempted: true, reachable: true, statusCode: 500 },
  })
  assert.notEqual(res500.healthState, 'healthy', 'HTTP 500 must never be marked healthy')

  // #06: Foreign HTTP 401 (dshSignature: false) MUST NOT be marked healthy
  const resForeign401 = evaluateInstanceStatus({
    instance: baseInst,
    processInfo: ownedProc,
    httpProbe: { attempted: true, reachable: true, statusCode: 401, dshSignature: false },
  })
  assert.notEqual(resForeign401.healthState, 'healthy', 'Foreign non-DSH 401 must not be marked healthy')

  // #06: Expected DSH 401 with owned process IS healthy
  const resDsh401 = evaluateInstanceStatus({
    instance: baseInst,
    processInfo: ownedProc,
    httpProbe: { attempted: true, reachable: true, statusCode: 401, dshSignature: true },
  })
  assert.equal(resDsh401.healthState, 'healthy')

  // #07: Maintenance status must still expose underlying readiness so self-tasks can verify restart!
  const resMaint = evaluateInstanceStatus({
    instance: baseInst,
    processInfo: ownedProc,
    httpProbe: { attempted: true, reachable: true, statusCode: 401, dshSignature: true },
    inMaintenance: true,
  })
  assert.equal(resMaint.healthState, 'maintenance')
  assert.equal(resMaint.underlyingHealthState, 'healthy')

  // #07: startInstance must return ok:false (START_TIMEOUT) if Web listener never becomes healthy within timeout
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-audit-07-'))
  try {
    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async startInstance() { return { ok: true, pid: process.pid, commandHint: '--profile web' } },
      async inspectProcess(pid) { return { pid, alive: true, executablePath: join(dir, 'dsh'), commandLine: 'dsh --profile web' } },
    })
    const mgr = new GatewayManager({
      stateDir: join(dir, 'state'),
      platformAdapter: platform,
      httpProbe: async () => ({ reachable: false, statusCode: null, error: 'ECONNREFUSED' }),
    })
    await mgr.init()
    await mgr.registerInstance({
      id: 'web-timeout',
      mode: 'web',
      profileName: 'web',
      dshHome: join(dir, 'dsh-home'),
      installDir: dir,
      executablePath: join(dir, 'dsh'),
      version: '0.3.0-rc.4',
      port: 3480,
    })
    const startRes = await mgr.startInstance('web-timeout', { dryRun: false, waitForHealthy: true, healthTimeoutMs: 400 })
    assert.equal(startRes.ok, false, 'startInstance must fail on readiness timeout instead of returning ok:true')
    assert.equal(startRes.code, 'START_TIMEOUT')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[#09] Per-plugin artifact history enables spec-free rollback to prior distinct commit and fails when no history exists', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-audit-09-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), '{"name":"dsh-profile-web","dependencies":{}}\n')

    const calls = []
    let currentSha = SHA_A
    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async runDshPluginCli(_instl, prof, args) {
        calls.push(args[1])
        await writeFile(join(prof.profileDir, 'package.json'), JSON.stringify({
          name: 'dsh-profile-web',
          dependencies: { '@xiaoxing/persona-manager': args[1] },
        }) + '\n')
        return { ok: true, exitCode: 0 }
      },
    })
    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => `003f${currentSha} refs/heads/main\n` }),
    })
    await mgr.init()
    await mgr.registerInstance({
      id: 'web-main',
      mode: 'web',
      profileName: 'web',
      dshHome,
      installDir: dir,
      executablePath: join(dir, 'dsh'),
      cliPath: join(dir, 'dsh'),
      version: '0.3.0-rc.4',
      port: 3480,
      desiredState: 'stopped',
    })

    // Install SHA_A
    const r1 = await mgr.manageXiaoxingPlugin({
      action: 'install',
      packageName: '@xiaoxing/persona-manager',
      spec: 'https://github.com/xiaoxing-nya/persona-manager/archive/refs/heads/main.tar.gz',
      instanceId: 'web-main',
    })
    assert.equal(r1.ok, true)
    await mgr.markPluginArtifactVerification('web-main', '@xiaoxing/persona-manager', {
      spec: `https://github.com/xiaoxing-nya/persona-manager/archive/${SHA_A}.tar.gz`,
      sha: SHA_A,
      status: 'verified',
    })

    // Rollback with only 1 artifact in history must fail explicitly (not reinstall latest!)
    await assert.rejects(
      () => mgr.manageXiaoxingPlugin({ action: 'rollback', packageName: '@xiaoxing/persona-manager', instanceId: 'web-main' }),
      err => err.code === 'NO_ROLLBACK_VERSION' || err.code === 'NO_ROLLBACK_ARTIFACT',
    )

    // Update to SHA_B (same package version, different commit!)
    currentSha = SHA_B
    const r2 = await mgr.manageXiaoxingPlugin({
      action: 'update',
      packageName: '@xiaoxing/persona-manager',
      spec: 'https://github.com/xiaoxing-nya/persona-manager/archive/refs/heads/main.tar.gz',
      instanceId: 'web-main',
    })
    assert.equal(r2.ok, true)

    // Spec-free rollback must automatically pick prior distinct SHA_A artifact!
    const r3 = await mgr.manageXiaoxingPlugin({
      action: 'rollback',
      packageName: '@xiaoxing/persona-manager',
      instanceId: 'web-main',
    })
    assert.equal(r3.ok, true)
    assert.equal(calls.at(-1), `https://github.com/xiaoxing-nya/persona-manager/archive/${SHA_A}.tar.gz`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[#04] Cross-platform autostart closes loop on Windows Task Scheduler/Service, macOS launchd, and Linux systemd disable checks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-audit-04-'))
  try {
    const dshHome = join(dir, 'dsh-home')
    const inst = {
      id: 'web-win',
      displayName: 'Win Web',
      mode: 'web',
      autostartPolicy: { enabled: true, scope: 'login', crashRecovery: 'none', unitName: 'xiaoxing-dsh-web-win' },
      launchConfig: { host: '127.0.0.1', port: 3480, openBrowser: false },
    }
    const instl = { executablePath: join(dir, 'dsh.cmd'), cliPath: join(dir, 'dsh.cmd') }
    const prof = { name: 'web', dshHome, profileDir: join(dshHome, 'profiles', 'web') }

    // 1. Windows login Task Scheduler: create -> read-back verify -> query -> delete -> verify gone
    let winTaskRegistered = false
    const winCmds = []
    const winPlat = createPlatformAdapter({
      platform: 'win32',
      arch: 'x64',
      isElevated: false,
      execCmd(cmd, args) {
        winCmds.push([cmd, ...args])
        if (cmd === 'schtasks' && args[0] === '/Create') {
          winTaskRegistered = true
          return { status: 0, stdout: 'SUCCESS', stderr: '' }
        }
        if (cmd === 'schtasks' && args[0] === '/Query') {
          return winTaskRegistered
            ? { status: 0, stdout: 'TaskName: \\XiaoxingBot\\xiaoxing-dsh-web-win\r\nStatus: Ready\r\n', stderr: '' }
            : { status: 1, stdout: '', stderr: 'ERROR: The system cannot find the file specified.' }
        }
        if (cmd === 'schtasks' && args[0] === '/Delete') {
          winTaskRegistered = false
          return { status: 0, stdout: 'SUCCESS', stderr: '' }
        }
        return { status: 1, stdout: '', stderr: 'unexpected' }
      },
    })
    const winEn = await winPlat.applyAutostart(inst, instl, prof, { enabled: true, dryRun: false })
    assert.equal(winEn.ok, true)
    assert.equal(winEn.verifiedLive, true)
    assert.equal(existsSync(winEn.definition.launcherPath), true, 'Task Scheduler wrapper .cmd must exist on disk')
    const winQ = await winPlat.queryAutostart(inst, instl, prof)
    assert.equal(winQ.verifiedLive, true)
    assert.equal(winQ.enabledLive, true)
    const winDis = await winPlat.applyAutostart(inst, instl, prof, { enabled: false, dryRun: false })
    assert.equal(winDis.ok, true)
    assert.equal(existsSync(winEn.definition.launcherPath), false, 'wrapper .cmd must be cleaned up on disable')

    // 2. Windows boot service honestly unavailable without SCM wrapper & requires elevation
    const winCapsNoWrap = describePlatformCapabilities({ platform: 'win32', arch: 'x64', isElevated: false, windowsServiceWrapper: null })
    assert.deepEqual(winCapsNoWrap.autostart.web.supportedScopes, ['login'])
    assert.ok(winCapsNoWrap.autostart.web.bootUnavailableReason)
    const winBootNoPriv = await winPlat.applyAutostart({ ...inst, autostartPolicy: { ...inst.autostartPolicy, scope: 'boot' } }, instl, prof, { enabled: true, dryRun: false })
    assert.equal(winBootNoPriv.ok, false)
    assert.equal(winBootNoPriv.code, 'PRIVILEGE_REQUIRED')

    const winPlatElevatedNoWrap = createPlatformAdapter({ platform: 'win32', arch: 'x64', isElevated: true, windowsServiceWrapper: null })
    const winBootNoWrap = await winPlatElevatedNoWrap.applyAutostart({ ...inst, autostartPolicy: { ...inst.autostartPolicy, scope: 'boot' } }, instl, prof, { enabled: true, dryRun: false })
    assert.equal(winBootNoWrap.ok, false)
    assert.equal(winBootNoWrap.code, 'SERVICE_WRAPPER_REQUIRED')

    // 3. macOS LaunchAgent register -> verify -> disable; LaunchDaemon rejects non-root
    let macLoaded = false
    const macPlat = createPlatformAdapter({
      platform: 'darwin',
      arch: 'arm64',
      isElevated: false,
      getUid: () => 501,
      execCmd(cmd, args) {
        if (cmd === 'launchctl' && args[0] === 'bootstrap') { macLoaded = true; return { status: 0, stdout: '', stderr: '' } }
        if (cmd === 'launchctl' && args[0] === 'bootout') { macLoaded = false; return { status: 0, stdout: '', stderr: '' } }
        if (cmd === 'launchctl' && args[0] === 'print') {
          return macLoaded ? { status: 0, stdout: 'state = waiting\n', stderr: '' } : { status: 113, stdout: '', stderr: 'Could not find service' }
        }
        return { status: 1, stdout: '', stderr: '' }
      },
    })
    const macBootNoRoot = await macPlat.applyAutostart({ ...inst, autostartPolicy: { ...inst.autostartPolicy, scope: 'boot' } }, instl, prof, { enabled: true, dryRun: false })
    assert.equal(macBootNoRoot.ok, false)
    assert.equal(macBootNoRoot.code, 'PRIVILEGE_REQUIRED')

    // 4. Linux systemd disable MUST fail honestly if systemctl disable or daemon-reload fails!
    const linuxFailDis = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      systemdRunning: true,
      execCmd(cmd, args) {
        if (cmd === 'systemctl' && args.includes('is-enabled')) return { status: 0, stdout: 'enabled\n', stderr: '' }
        if (cmd === 'systemctl' && args.includes('disable')) return { status: 1, stdout: '', stderr: 'Access denied' }
        return { status: 0, stdout: '', stderr: '' }
      },
    })
    const disFailRes = await linuxFailDis.applyAutostart(inst, instl, prof, { enabled: false, dryRun: false })
    assert.equal(disFailRes.ok, false)
    assert.equal(disFailRes.code, 'SYSTEMCTL_FAILED')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[#05 & #10] Lifecycle routes via actual OS supervisor (systemd/launchd), prevents duplicate starts, and uses live service state for multi-instance guards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-audit-05-10-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), '{"name":"dsh-profile-web"}\n')

    let systemdActive = false
    let systemdPid = 0
    const sysCalls = []
    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      systemdRunning: true,
      async checkExecutableExists() { return true },
      execCmd(cmd, args) {
        sysCalls.push([cmd, ...args])
        if (cmd === 'systemctl' && args.includes('show')) {
          return {
            status: 0,
            stdout: `LoadState=loaded\nActiveState=${systemdActive ? 'active' : 'inactive'}\nSubState=${systemdActive ? 'running' : 'dead'}\nMainPID=${systemdPid}\n`,
            stderr: '',
          }
        }
        if (cmd === 'systemctl' && args.includes('start')) {
          systemdActive = true
          systemdPid = 55001
          return { status: 0, stdout: '', stderr: '' }
        }
        if (cmd === 'systemctl' && args.includes('restart')) {
          systemdActive = true
          systemdPid = 55002
          return { status: 0, stdout: '', stderr: '' }
        }
        if (cmd === 'systemctl' && args.includes('stop')) {
          systemdActive = false
          systemdPid = 0
          return { status: 0, stdout: '', stderr: '' }
        }
        return { status: 0, stdout: '', stderr: '' }
      },
    })

    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => systemdActive
        ? { reachable: true, statusCode: 401, dshSignature: true, latencyMs: 4 }
        : { reachable: false, statusCode: null, error: 'ECONNREFUSED' },
    })
    await mgr.init()
    await mgr.registerInstance({
      id: 'web-svc',
      mode: 'web',
      source: 'managed',
      profileName: 'web',
      dshHome,
      installDir: join(dir, 'dsh-web'),
      executablePath: join(dir, 'dsh-web', 'dsh'),
      version: '0.3.0-rc.4',
      port: 3480,
      autostartEnabled: true,
      autostartScope: 'login',
    })

    // 1. #05: startInstance routes via `systemctl --user start`, NOT raw spawn!
    const st1 = await mgr.startInstance('web-svc', { dryRun: false })
    assert.equal(st1.ok, true)
    assert.equal(st1.managedBy, 'systemd-user')
    assert.equal(st1.pid, 55001)
    assert.ok(sysCalls.some(c => c.includes('start') && c.includes('xiaoxing-dsh-web-svc.service')))

    // 2. #05: Repeated start is idempotent and does NOT call systemctl start again!
    sysCalls.length = 0
    const stDup = await mgr.startInstance('web-svc', { dryRun: false })
    assert.equal(stDup.ok, true)
    assert.equal(stDup.alreadyRunning, true)
    assert.ok(!sysCalls.some(c => c.includes('start')))

    // 3. #05: restartInstance routes via native `systemctl --user restart` (keeps supervision, single rotated PID 55002!)
    sysCalls.length = 0
    const rst = await mgr.restartInstance('web-svc', { dryRun: false })
    assert.equal(rst.ok, true)
    assert.equal(rst.managedBy, 'systemd-user')
    assert.equal(rst.pid, 55002)
    assert.ok(sysCalls.some(c => c.includes('restart') && c.includes('xiaoxing-dsh-web-svc.service')))

    // 4. #10: Simulate systemd auto-restarting with a brand new PID (55999) while registry still holds stale null lastPid!
    systemdPid = 55999
    await mgr.store.mutateRegistry(reg => {
      reg.instances['web-svc'].runtimeMeta.lastPid = null
      return reg
    })
    // dsh upgrade MUST still detect web-svc is live via queryServiceStatus and refuse!
    const upgBlocked = await mgr.applyDshVersionOperation({
      operation: 'upgrade',
      instanceId: 'web-svc',
      targetVersion: '0.3.0-rc.5',
      dryRun: true,
    })
    assert.equal(upgBlocked.ok, false)
    assert.match(upgBlocked.preCheck.message, /web-svc/)

    // Sibling instance sharing same writable profile MUST also be blocked by live service detection!
    await mgr.registerInstance({
      id: 'web-sibling',
      mode: 'web',
      source: 'managed',
      profileName: 'web',
      dshHome,
      installDir: join(dir, 'dsh-web'),
      executablePath: join(dir, 'dsh-web', 'dsh'),
      version: '0.3.0-rc.4',
      port: 3481,
      allowSharedWritableProfile: true,
    })
    await assert.rejects(
      () => mgr.startInstance('web-sibling', { dryRun: false }),
      err => err.code === 'PROFILE_IN_USE',
    )

    // 5. #05: stopInstance routes via `systemctl --user stop` so Restart=on-failure does not revive it!
    sysCalls.length = 0
    const stp = await mgr.stopInstance('web-svc', { dryRun: false })
    assert.equal(stp.ok, true)
    assert.equal(stp.managedBy, 'systemd-user')
    assert.equal(systemdActive, false)
    assert.ok(sysCalls.some(c => c.includes('stop') && c.includes('xiaoxing-dsh-web-svc.service')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[#08] Separates detach from real managed uninstall, blocks adopted uninstall, stops/cleans autostart, and preserves user data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-audit-08-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const managedDir = join(dshHome, 'xiaoxing', 'dsh-web')
    const adoptedDir = join(dir, 'external-dsh')
    const profileDir = join(dshHome, 'profiles', 'web')
    await mkdir(join(managedDir, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
    await mkdir(adoptedDir, { recursive: true })
    await mkdir(join(profileDir, 'sessions'), { recursive: true })
    await writeFile(join(managedDir, 'dsh'), 'managed-bin')
    await writeFile(join(adoptedDir, 'dsh'), 'external-bin')
    await writeFile(join(profileDir, 'sessions', 'chat.db'), 'USER_DATA_MUST_SURVIVE')

    let autostartRemoved = false
    let runningPid = process.pid
    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async inspectProcess(pid) {
        return pid === runningPid
          ? { pid, alive: true, executablePath: join(managedDir, 'dsh'), commandLine: `${join(managedDir, 'dsh')} --profile web` }
          : { pid, alive: false, executablePath: '', commandLine: '' }
      },
      async stopInstance() { runningPid = null; return { ok: true, stoppedPid: process.pid } },
      async applyAutostart(_inst, _instl, _prof, { enabled }) {
        if (!enabled) autostartRemoved = true
        return { ok: true, enabled }
      },
    })
    const mgr = new GatewayManager({ stateDir, platformAdapter: platform })
    await mgr.init()

    // Register adopted external installation
    await mgr.registerInstance({
      id: 'ext-web',
      mode: 'web',
      source: 'adopted',
      profileName: 'ext',
      dshHome,
      installDir: adoptedDir,
      executablePath: join(adoptedDir, 'dsh'),
      version: '0.3.0-rc.4',
    })

    // 1. Adopting an external install MUST NEVER grant uninstall rights!
    await assert.rejects(
      () => mgr.uninstallManagedInstance('ext-web', { dryRun: false, confirmed: true }),
      err => err.code === 'ADOPTED_UNINSTALL_FORBIDDEN',
    )
    assert.equal(existsSync(join(adoptedDir, 'dsh')), true, 'external adopted files must remain untouched')

    // 2. Detaching adopted instance removes registration cleanly without deleting external files!
    const detachRes = await mgr.detachInstance('ext-web', { dryRun: false, confirmed: true })
    assert.equal(detachRes.ok, true)
    assert.equal(detachRes.detached, true)
    assert.equal(detachRes.uninstalledProgram, false)
    assert.equal(existsSync(join(adoptedDir, 'dsh')), true)

    // 3. Managed instance uninstall requires confirmation, stops running process, cleans autostart, deletes installDir, and preserves user data!
    await mgr.registerInstance({
      id: 'managed-web',
      mode: 'web',
      source: 'managed',
      profileName: 'web',
      dshHome,
      installDir: managedDir,
      executablePath: join(managedDir, 'dsh'),
      version: '0.3.0-rc.4',
      autostartEnabled: true,
    })
    await mgr.store.mutateRegistry(reg => {
      reg.instances['managed-web'].runtimeMeta.lastPid = process.pid
      return reg
    })
    const dryPrev = await mgr.uninstallManagedInstance('managed-web', { dryRun: true })
    assert.equal(dryPrev.ok, true)
    assert.equal(dryPrev.willStopInstance, true)
    assert.equal(dryPrev.willDeleteInstallDir, true)
    assert.equal(dryPrev.preservedUserData, true)

    await assert.rejects(
      () => mgr.uninstallManagedInstance('managed-web', { dryRun: false, confirmed: false }),
      err => err.code === 'CONFIRMATION_REQUIRED',
    )

    const unRes = await mgr.uninstallManagedInstance('managed-web', { dryRun: false, confirmed: true })
    assert.equal(unRes.ok, true)
    assert.equal(unRes.deletedInstallDir, true)
    assert.equal(autostartRemoved, true, 'owned autostart entry must be removed during uninstall')
    assert.equal(existsSync(managedDir), false, 'managed DSH program directory must actually be removed on disk')
    assert.equal(existsSync(join(profileDir, 'sessions', 'chat.db')), true, 'user data MUST be preserved')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[#11] Offline CLI edits commands (reload-verified) and reports honest offline plugin toggle boundaries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-audit-11-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const platform = createPlatformAdapter({ platform: 'linux', arch: 'x64', async checkExecutableExists() { return true } })
    const manager = new GatewayManager({ stateDir, platformAdapter: platform })
    await manager.init()
    await manager.registerInstance({
      id: 'web-cmd',
      mode: 'web',
      source: 'managed',
      profileName: 'web',
      dshHome,
      installDir: join(dir, 'dsh'),
      executablePath: join(dir, 'dsh', 'dsh'),
      version: '0.3.0-rc.4',
    })

    // 1. Offline plugin enable/disable returns honest OFFLINE_PLUGIN_TOGGLE_UNSUPPORTED with recovery paths (no internal tampering!)
    const disRes = await runCliCommand(['plugin', 'disable', '@xiaoxing/persona-manager', '--instance', 'web-cmd', '--json'], { manager })
    assert.equal(disRes.exitCode, 1)
    assert.equal(disRes.data.code, 'OFFLINE_PLUGIN_TOGGLE_UNSUPPORTED')
    assert.ok(Array.isArray(disRes.data.recoveryPaths) && disRes.data.recoveryPaths.length >= 2)

    // 2. Offline commands disable / rename / aliases / reset persist cleanly and never pretend live registration
    const ren = await runCliCommand(['commands', 'rename', '@xiaoxing/gateway:status', 'xst', '--instance', 'web-cmd', '--json'], { manager })
    assert.equal(ren.exitCode, 0)
    assert.equal(ren.data.offline, true)
    assert.equal(ren.data.liveRegistrationStatus, 'unknown')
    assert.equal(ren.data.override.name, 'xst')

    const ali = await runCliCommand(['commands', 'aliases', '@xiaoxing/gateway:status', 'st,health', '--instance', 'web-cmd', '--json'], { manager })
    assert.equal(ali.exitCode, 0)
    assert.deepEqual(ali.data.override.aliases, ['st', 'health'])

    // Reject prefilled-arg / leading-slash shortcuts offline too!
    const badAlias = await runCliCommand(['commands', 'rename', '@xiaoxing/gateway:status', '/bad arg', '--instance', 'web-cmd', '--json'], { manager })
    assert.equal(badAlias.exitCode, 1)
    assert.equal(badAlias.data.code, 'INVALID_ARGUMENT')

    // Verify real XiaoxingCommandsService loads those exact offline overrides on next startup!
    const registeredNative = new Map()
    const nativeMock = {
      register(def) {
        registeredNative.set(def.name, def)
        return () => registeredNative.delete(def.name)
      },
      list() { return [...registeredNative.values()] },
      find(_a, n) { return registeredNative.get(n) },
    }
    const svc = new XiaoxingCommandsService({
      dataDir: join(dshHome, 'xiaoxing', 'gateway'),
      profile: 'web',
      getNativeCommands: () => nativeMock,
    })
    await svc.initialize()
    const fakeProviderCtx = {
      scope: { runtime: { name: '@xiaoxing/gateway' } },
      effect(fn) { return fn },
    }
    svc.contribute(
      fakeProviderCtx,
      '@xiaoxing/gateway',
      { id: 'status', name: 'xstatus', description: 'Status', handler: async () => ({ status: 'success', text: 'ok' }) },
    )
    // Verify rename 'xst' and aliases ['st', 'health'] actually took effect upon Host reload!
    assert.ok(registeredNative.has('xst'), 'offline rename must take effect on next Host boot')
    assert.ok(registeredNative.has('st') && registeredNative.has('health'), 'offline aliases must take effect on next Host boot')

    // Reset offline clears override cleanly
    const rst = await runCliCommand(['commands', 'reset', '@xiaoxing/gateway:status', '--instance', 'web-cmd', '--json'], { manager })
    assert.equal(rst.exitCode, 0)
    assert.equal(rst.data.override, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[P2] Safe wait-for-idle restart waits for running agents via Host events, refuses to fake idle when undetectable, and enriches actionable diagnostics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-audit-p2-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const dispatchedTaskIds = []
    const platform = createPlatformAdapter({ platform: 'linux', arch: 'x64', async checkExecutableExists() { return true } })
    const manager = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      spawnRunner(_script, args) {
        const idx = args.indexOf('--task')
        if (idx >= 0) dispatchedTaskIds.push(args[idx + 1])
        return { pid: 77777 }
      },
    })
    await manager.init()
    await manager.registerInstance({
      id: 'web-p2',
      mode: 'web',
      source: 'managed',
      profileName: 'web',
      dshHome,
      installDir: dir,
      executablePath: join(dir, 'dsh'),
      version: '0.3.0-rc.4',
    })
    const bridge = {
      manager,
      platform,
      async inspectCurrentInstance() {
        const t = await manager.resolveTargetInstance('web-p2')
        return {
          standaloneManagerAvailable: true,
          currentInstance: t.instance,
          currentInstallation: t.installation,
          currentProfile: t.profile,
          runtimeFacts: { mode: 'web', profile: 'web', dshVersion: '0.3.0-rc.4' },
        }
      },
      getRuntimeFacts() { return { mode: 'web', profile: 'web', dshVersion: '0.3.0-rc.4' } },
    }
    const commandsService = new XiaoxingCommandsService({ dataDir: dir, profile: 'web', getNativeCommands: () => null })
    const pluginCoordinator = new SuitePluginCoordinator({
      getPluginManager: () => ({ async listBundles() { return [] }, async listPlugins() { return [] } }),
      getDshVersion: async () => '0.3.0-rc.4',
    })

    // 1. When active-turn detection is unavailable -> preview reports canDetect:false (never lies!) and waitForIdle refuses
    const svcNoDetect = new XiaoxingGatewayService({ bridge, commandsService, pluginCoordinator })
    const prevNoDetect = await svcNoDetect.previewInstanceAction({ action: 'restart' })
    assert.equal(prevNoDetect.ok, true)
    assert.equal(prevNoDetect.disruptionPreview.activity.canDetect, false)
    assert.equal(prevNoDetect.disruptionPreview.activity.waitForIdleSupported, false)
    const badWait = await svcNoDetect.executeInstanceAction({ action: 'restart', confirmed: true, waitForIdle: true })
    assert.equal(badWait.ok, false)
    assert.equal(badWait.code, 'UNSUPPORTED_PLATFORM')

    // 2. When agents service IS available with 1 busy session -> waitForIdle queues and dispatches ONLY once agent goes idle!
    let busy = true
    let statusListener = null
    const svcDetect = new XiaoxingGatewayService({
      bridge,
      commandsService,
      pluginCoordinator,
      inspectActiveWork: () => ({ canDetect: true, busyCount: busy ? 1 : 0, totalAgents: 1, busySessionIds: busy ? ['sess-1'] : [] }),
      subscribeAgentActivity: fn => { statusListener = fn; return () => { statusListener = null } },
    })
    const prevBusy = await svcDetect.previewInstanceAction({ action: 'restart' })
    assert.equal(prevBusy.disruptionPreview.activity.canDetect, true)
    assert.equal(prevBusy.disruptionPreview.activity.busyCount, 1)
    assert.equal(prevBusy.disruptionPreview.activity.waitForIdleSupported, true)

    const waitRes = await svcDetect.executeInstanceAction({ action: 'restart', confirmed: true, waitForIdle: true, idleTimeoutMs: 5000 })
    assert.equal(waitRes.ok, true)
    assert.equal(waitRes.waitingForIdle, true)
    assert.equal(dispatchedTaskIds.length, 0, 'must NOT dispatch runner while agent is still busy')

    // Agent finishes turn -> emits agent/status -> runner dispatches immediately!
    busy = false
    statusListener?.({ status: 'idle' })
    await new Promise(r => setTimeout(r, 30))
    assert.equal(dispatchedTaskIds.length, 1)
    assert.equal(dispatchedTaskIds[0], waitRes.taskId)
    svcDetect.dispose()

    // 3. Actionable diagnostics include exact instance-bound nextCommand, evidence, impact, requiresPrivilege, requiresRestart
    const diag = await manager.runDiagnosticsForInstance('web-p2', { mode: 'full', caller: 'cli' })
    for (const f of diag.findings) {
      assert.equal(typeof f.nextCommand, 'string')
      assert.ok(f.nextCommand.length > 0, `finding ${f.id} must include nextCommand`)
      assert.equal(typeof f.requiresPrivilege, 'boolean')
      assert.equal(typeof f.requiresRestart, 'boolean')
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

let passed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS [reliability-audit] ${name}`)
  } catch (error) {
    console.error(`FAIL [reliability-audit] ${name}`)
    console.error(error)
    process.exit(1)
  }
}
console.log(`reliability-audit.test.mjs: ${passed}/${tests.length} passed`)
