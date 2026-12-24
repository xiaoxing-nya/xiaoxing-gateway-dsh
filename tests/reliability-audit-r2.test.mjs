/**
 * Round 2 operational reliability audit regression suite (`gateway-v1-audit-round2-handoff.md`):
 * - R2-01 & R2-08: Gateway self-update auto-recovery to verified A + unified task.result.ok / outcomes
 * - R2-02: Strict 4-pillar runtime evidence (install record, exact artifact/SHA, host healthy, fresh gateway boot receipt)
 * - R2-03: Full CLI DSH upgrade lifecycle (managed maintenance stop/verify + stop->upgrade->first-start rollback)
 * - R2-04: Plugin history state separation (verified vs pending vs failed) & no swallowed write errors
 * - R2-05: Strict healthyVersions discipline across setup / re-run setup / failed start
 * - R2-06: Windows Task Scheduler login task live process discovery (re-login, recycled PID, duplicate/upgrade guard)
 * - R2-07: Strict rollback ordering (stop broken -> restore program -> restore scoped config -> start -> verify)
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runCliCommand } from '../deploy/core/cli.mjs'
import { GatewayManager } from '../deploy/core/manager.mjs'
import { createPlatformAdapter } from '../deploy/core/platform.mjs'
import { computePackageContentFingerprint } from '../deploy/core/release.mjs'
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
const SHA_C = 'cccccccccccccccccccccccccccccccccccccccc'

async function writeBootReceipt(stateDir, instanceId, receipt) {
  const dir = join(stateDir, 'runtime')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `boot-receipt-${instanceId}.json`), JSON.stringify(receipt, null, 2) + '\n')
}

test('[R2-02 & R2-08] Strict runtime verification rejects missing/corrupt files, SHA mismatch, missing/stale boot receipt, and keeps task.result.ok consistent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-r2-02-'))
  try {
    // 1. Exact Round 2 minimal repro: missing profile dir + version 99.0.1 MUST FAIL (never verified_running!),
    //    and task.result.ok MUST match task.status === 'succeeded' in BOTH cases!
    for (const restartOk of [true, false]) {
      const task = {
        taskId: 'test',
        status: 'queued',
        kind: 'gateway_self_update',
        instanceId: 'fake',
        logs: [],
        payload: { action: 'update', version: '99.0.1' },
      }
      const manager = {
        store: {
          getTask: async () => task,
          updateTask: async (_, fn) => fn(task),
          appendEvent: async () => {},
        },
        manageXiaoxingPlugin: async () => ({ ok: true }),
        restartInstance: async () => ({ ok: restartOk, pid: restartOk ? process.pid : null }),
        getStatus: async () => ({
          profile: { name: 'web', profileDir: join(dir, '__missing_profile__') },
          status: { healthState: 'healthy', underlyingHealthState: 'healthy', verifiedPid: process.pid },
        }),
      }
      const r = await executeOneShotTask({ manager, taskId: 'test', delayMs: 0 })
      assert.equal(r.ok, false, `missing evidence must fail (restartOk=${restartOk})`)
      assert.equal(r.task.status, 'failed')
      assert.equal(r.task.result.ok, false, 'R2-08: task.result.ok must NEVER be true when task.status is failed')
      assert.notEqual(r.task.verificationState, 'verified_running')
    }

    // 2. Real manager evidence checks: corrupt JSON, SHA mismatch, host healthy without gateway receipt, stale receipt, and valid fresh receipt
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    const gwModDir = join(profileDir, 'node_modules', '@xiaoxing', 'gateway')
    await mkdir(gwModDir, { recursive: true })

    const specA = `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_A}.tar.gz`
    const specB = `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_B}.tar.gz`

    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async inspectProcess(pid) {
        return pid === process.pid
          ? { pid, alive: true, executablePath: join(dir, 'dsh'), commandLine: `${join(dir, 'dsh')} --profile web` }
          : { pid, alive: false, executablePath: '', commandLine: '' }
      },
    })
    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => ({ reachable: true, statusCode: 401, dshSignature: true, latencyMs: 5 }),
    })
    await mgr.init()
    await mgr.registerInstance({
      id: 'web-ev',
      mode: 'web',
      source: 'managed',
      profileName: 'web',
      dshHome,
      installDir: dir,
      executablePath: join(dir, 'dsh'),
      version: '0.3.0-rc.5',
      port: 3480,
      desiredState: 'running',
    })
    await mgr.store.mutateRegistry(reg => {
      reg.instances['web-ev'].runtimeMeta.lastPid = process.pid
      return reg
    })

    const launchAt = new Date().toISOString()

    // 2a. Corrupt package.json -> fails installRecord
    await writeFile(join(profileDir, 'package.json'), '{broken json')
    const evCorrupt = await mgr.verifyGatewayRuntimeEvidence('web-ev', { expectedSpec: specB, expectedSha: SHA_B, launchStartedAt: launchAt })
    assert.equal(evCorrupt.ok, false)
    assert.equal(evCorrupt.checks.installRecord.ok, false)

    // 2b. Same version 0.1.0, WRONG SHA (A instead of B) -> fails artifactIdentity
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'web', dependencies: { '@xiaoxing/gateway': specA } }) + '\n')
    await writeFile(join(gwModDir, 'package.json'), JSON.stringify({ name: '@xiaoxing/gateway', version: '0.1.0' }) + '\n')
    const evWrongSha = await mgr.verifyGatewayRuntimeEvidence('web-ev', { expectedSpec: specB, expectedVersion: '0.1.0', expectedSha: SHA_B, launchStartedAt: launchAt })
    assert.equal(evWrongSha.ok, false)
    assert.equal(evWrongSha.checks.artifactIdentity.ok, false)

    // 2c. Correct specB on disk + host HTTP healthy, BUT NO boot receipt -> fails gatewayLoaded
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'web', dependencies: { '@xiaoxing/gateway': specB } }) + '\n')
    await writeFile(join(gwModDir, 'package.json'), JSON.stringify({ name: '@xiaoxing/gateway', version: '0.1.0', gitHead: SHA_B }) + '\n')
    const evNoReceipt = await mgr.verifyGatewayRuntimeEvidence('web-ev', { expectedSpec: specB, expectedVersion: '0.1.0', expectedSha: SHA_B, launchStartedAt: launchAt })
    assert.equal(evNoReceipt.ok, false)
    assert.equal(evNoReceipt.checks.hostReady.ok, true)
    assert.equal(evNoReceipt.checks.gatewayLoaded.ok, false)

    // 2d. Stale receipt from old process BEFORE restart -> MUST be rejected!
    await writeBootReceipt(stateDir, 'web-ev', {
      schemaVersion: 1,
      instanceId: 'web-ev',
      profile: 'web',
      pid: process.pid,
      bootedAt: new Date(Date.now() - 60_000).toISOString(),
      gatewayVersion: '0.1.0',
      gatewaySpec: specB,
      gatewaySha: SHA_B,
      gatewayLoaded: true,
    })
    const evStale = await mgr.verifyGatewayRuntimeEvidence('web-ev', { expectedSpec: specB, expectedVersion: '0.1.0', expectedSha: SHA_B, launchStartedAt: launchAt })
    assert.equal(evStale.ok, false)
    assert.equal(evStale.checks.gatewayLoaded.ok, false)

    // 2d-bis. Wrong PID and wrong bootNonce receipts -> MUST be rejected!
    await writeBootReceipt(stateDir, 'web-ev', {
      schemaVersion: 1,
      instanceId: 'web-ev',
      profile: 'web',
      pid: process.pid + 1,
      bootedAt: new Date().toISOString(),
      bootNonce: 'nonce-ok',
      gatewayVersion: '0.1.0',
      gatewaySpec: specB,
      gatewaySha: SHA_B,
      gatewayLoaded: true,
    })
    const evWrongPid = await mgr.verifyGatewayRuntimeEvidence('web-ev', { expectedSpec: specB, expectedVersion: '0.1.0', expectedSha: SHA_B, expectedBootNonce: 'nonce-ok', launchStartedAt: launchAt })
    assert.equal(evWrongPid.ok, false)
    assert.equal(evWrongPid.checks.gatewayLoaded.ok, false)

    await writeBootReceipt(stateDir, 'web-ev', {
      schemaVersion: 1,
      instanceId: 'web-ev',
      profile: 'web',
      pid: process.pid,
      bootedAt: new Date().toISOString(),
      bootNonce: 'nonce-old',
      gatewayVersion: '0.1.0',
      gatewaySpec: specB,
      gatewaySha: SHA_B,
      gatewayLoaded: true,
    })
    const evWrongNonce = await mgr.verifyGatewayRuntimeEvidence('web-ev', { expectedSpec: specB, expectedVersion: '0.1.0', expectedSha: SHA_B, expectedBootNonce: 'nonce-new', launchStartedAt: launchAt })
    assert.equal(evWrongNonce.ok, false)
    assert.equal(evWrongNonce.checks.gatewayLoaded.ok, false)

    // 2e. Fresh receipt matching current PID, instance, profile, version, and SHA -> PASSES!
    const fpValidB = await computePackageContentFingerprint(gwModDir)
    await writeBootReceipt(stateDir, 'web-ev', {
      schemaVersion: 1,
      instanceId: 'web-ev',
      profile: 'web',
      pid: process.pid,
      bootedAt: new Date().toISOString(),
      gatewayVersion: '0.1.0',
      moduleDir: fpValidB.moduleDir,
      moduleFingerprint: fpValidB.fingerprint,
      moduleCommitSha: fpValidB.moduleCommitSha,
      gatewayLoaded: true,
    })
    const evValid = await mgr.verifyGatewayRuntimeEvidence('web-ev', { expectedSpec: specB, expectedVersion: '0.1.0', expectedSha: SHA_B, launchStartedAt: launchAt })
    assert.equal(evValid.ok, true)
    assert.equal(evValid.checks.installRecord.ok, true)
    assert.equal(evValid.checks.artifactIdentity.ok, true)
    assert.equal(evValid.checks.hostReady.ok, true)
    assert.equal(evValid.checks.gatewayLoaded.ok, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[R2-01] Gateway self-update auto-recovers verified artifact A when B fails restart/load, handles missing recovery point & recovery failure, and never loops', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-r2-01-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    const gwModDir = join(profileDir, 'node_modules', '@xiaoxing', 'gateway')
    await mkdir(gwModDir, { recursive: true })

    const specA = `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_A}.tar.gz`
    const specB = `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_B}.tar.gz`

    let activeSpec = specA
    let runningPid = process.pid
    let failRollbackA = false
    const cliActions = []

    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async inspectProcess(pid) {
        return pid === runningPid
          ? { pid, alive: true, executablePath: join(dir, 'dsh'), commandLine: `${join(dir, 'dsh')} --profile web` }
          : { pid, alive: false, executablePath: '', commandLine: '' }
      },
      async stopInstance() {
        runningPid = null
        return { ok: true }
      },
      async startInstance(_inst, _instl, _prof, opts = {}) {
        // B crashes on boot; A boots cleanly and writes fresh boot receipt!
        if (activeSpec === specB) {
          return { ok: false, code: 'START_FAILED_IMMEDIATELY', message: 'Gateway B crashed during boot' }
        }
        runningPid = process.pid
        const fp = await computePackageContentFingerprint(gwModDir)
        await writeBootReceipt(stateDir, 'web-main', {
          schemaVersion: 1,
          instanceId: 'web-main',
          profile: 'web',
          pid: runningPid,
          bootedAt: new Date().toISOString(),
          bootNonce: opts.bootNonce ?? null,
          gatewayVersion: '0.1.0',
          moduleDir: fp.moduleDir,
          moduleFingerprint: fp.fingerprint,
          moduleCommitSha: fp.moduleCommitSha,
          gatewayLoaded: true,
        })
        return { ok: true, pid: runningPid, bootNonce: opts.bootNonce ?? null, commandHint: '--profile web' }
      },
      async runDshPluginCli(_instl, prof, args) {
        const specArg = args[1]
        cliActions.push(specArg)
        if (failRollbackA && specArg === specA) {
          return { ok: false, exitCode: 1, message: 'simulated rollback A install failure' }
        }
        activeSpec = specArg
        const sha = specArg.includes(SHA_A) ? SHA_A : (specArg.includes(SHA_B) ? SHA_B : SHA_C)
        await writeFile(join(prof.profileDir, 'package.json'), JSON.stringify({ name: 'web', dependencies: { '@xiaoxing/gateway': specArg } }) + '\n')
        await writeFile(join(gwModDir, 'package.json'), JSON.stringify({ name: '@xiaoxing/gateway', version: '0.1.0', gitHead: sha }) + '\n')
        return { ok: true, exitCode: 0 }
      },
    })

    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => runningPid
        ? { reachable: true, statusCode: 401, dshSignature: true, latencyMs: 4 }
        : { reachable: false, statusCode: null, error: 'ECONNREFUSED' },
      // Network returns SHA_C if anyone illegally tries to refresh SHA during rollback!
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => `003f${SHA_C} refs/heads/main\n` }),
      spawnRunner: () => ({ pid: null }),
    })
    await mgr.init()
    await mgr.registerInstance({
      id: 'web-main',
      mode: 'web',
      source: 'managed',
      profileName: 'web',
      dshHome,
      installDir: dir,
      executablePath: join(dir, 'dsh'),
      cliPath: join(dir, 'dsh'),
      version: '0.3.0-rc.5',
      port: 3480,
      desiredState: 'running',
    })
    await mgr.store.saveSettings({ autoUpgradePlugins: true })

    // Case 1: NO verified recovery point yet -> update to broken B fails with outcome='no_recovery_point'
    const tNoRec = await mgr.queueAndDispatchExternalTask({
      kind: 'gateway_self_update',
      instanceId: 'web-main',
      payload: { action: 'update', spec: specB, restartAfter: true },
      spawnNow: false,
    })
    const rNoRec = await executeOneShotTask({ taskId: tNoRec.taskId, manager: mgr, delayMs: 0 })
    assert.equal(rNoRec.ok, false)
    assert.equal(rNoRec.task.status, 'failed')
    assert.equal(rNoRec.task.result.ok, false)
    assert.equal(rNoRec.task.result.outcome, 'no_recovery_point')

    // Now seed verified artifact A cleanly!
    cliActions.length = 0
    await mgr.manageXiaoxingPlugin({ action: 'install', packageName: '@xiaoxing/gateway', spec: specA, instanceId: 'web-main' })
    await mgr.markPluginArtifactVerification('web-main', '@xiaoxing/gateway', { spec: specA, sha: SHA_A, version: '0.1.0', status: 'verified' })

    // Case 2: Verified A exists -> update to broken B fails restart -> auto-recovers EXACT immutable A (NEVER SHA_C!),
    //         restarts & verifies A, AND still settles original update task as failed + rolled_back_recovered!
    cliActions.length = 0
    const tRec = await mgr.queueAndDispatchExternalTask({
      kind: 'gateway_self_update',
      instanceId: 'web-main',
      payload: { action: 'update', spec: specB, restartAfter: true },
      spawnNow: false,
    })
    const rRec = await executeOneShotTask({ taskId: tRec.taskId, manager: mgr, delayMs: 0 })
    assert.equal(rRec.ok, false, 'recovered failed update MUST NOT report original update as succeeded')
    assert.equal(rRec.task.status, 'failed')
    assert.equal(rRec.task.result.ok, false)
    assert.equal(rRec.task.result.outcome, 'rolled_back_recovered')
    assert.equal(rRec.task.stages.recovery.status, 'ok')
    assert.equal(activeSpec, specA, 'service must be restored to verified artifact A')
    assert.ok(!cliActions.includes(`https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_C}.tar.gz`), 'recovery must NEVER refresh SHA or run pre-start auto-update')

    // Case 3: Verified A exists -> update to broken B fails AND restoring A fails -> settles as recovery_failed!
    failRollbackA = true
    const tRecFail = await mgr.queueAndDispatchExternalTask({
      kind: 'gateway_self_update',
      instanceId: 'web-main',
      payload: { action: 'update', spec: specB, restartAfter: true },
      spawnNow: false,
    })
    const rRecFail = await executeOneShotTask({ taskId: tRecFail.taskId, manager: mgr, delayMs: 0 })
    assert.equal(rRecFail.ok, false)
    assert.equal(rRecFail.task.status, 'failed')
    assert.equal(rRecFail.task.result.ok, false)
    assert.equal(rRecFail.task.result.outcome, 'recovery_failed')
    assert.equal(rRecFail.task.stages.recovery.status, 'failed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[R2-01 & R2-08] Gateway self-update covers thrown restart, missing gateway receipt, happy path, crash re-entry cap, and CLI/Host/store consistency', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-r2-01-ext-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    const gwModDir = join(profileDir, 'node_modules', '@xiaoxing', 'gateway')
    await mkdir(gwModDir, { recursive: true })

    const specA = `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_A}.tar.gz`
    const specB = `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_B}.tar.gz`
    const specC = `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_C}.tar.gz`

    let activeSpec = specA
    let runningPid = process.pid
    let bBehavior = 'ok' // 'ok' | 'throw' | 'no_receipt'
    const cliCalls = []

    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async inspectProcess(pid) {
        return pid === runningPid
          ? { pid, alive: true, executablePath: join(dir, 'dsh'), commandLine: `${join(dir, 'dsh')} --profile web` }
          : { pid, alive: false, executablePath: '', commandLine: '' }
      },
      async stopInstance() { runningPid = null; return { ok: true } },
      async startInstance(_inst, _instl, _prof, opts = {}) {
        if (activeSpec === specB && bBehavior === 'throw') {
          throw new Error('simulated EPERM restart crash')
        }
        runningPid = process.pid
        if (!(activeSpec === specB && bBehavior === 'no_receipt')) {
          const fp = await computePackageContentFingerprint(gwModDir)
          await writeBootReceipt(stateDir, 'web-main', {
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
          })
        }
        return { ok: true, pid: runningPid, bootNonce: opts.bootNonce ?? null, commandHint: '--profile web' }
      },
      async runDshPluginCli(_instl, prof, args) {
        cliCalls.push(args[1])
        activeSpec = args[1]
        const sha = args[1].includes(SHA_A) ? SHA_A : (args[1].includes(SHA_B) ? SHA_B : SHA_C)
        await writeFile(join(prof.profileDir, 'package.json'), JSON.stringify({ name: 'web', dependencies: { '@xiaoxing/gateway': args[1] } }) + '\n')
        await writeFile(join(gwModDir, 'package.json'), JSON.stringify({ name: '@xiaoxing/gateway', version: '0.1.0', gitHead: sha }) + '\n')
        return { ok: true, exitCode: 0 }
      },
    })

    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => runningPid
        ? { reachable: true, statusCode: 401, dshSignature: true, latencyMs: 4 }
        : { reachable: false, statusCode: null, error: 'ECONNREFUSED' },
      spawnRunner: () => ({ pid: null }),
    })
    await mgr.init()
    await mgr.registerInstance({
      id: 'web-main',
      mode: 'web',
      source: 'managed',
      profileName: 'web',
      dshHome,
      installDir: dir,
      executablePath: join(dir, 'dsh'),
      cliPath: join(dir, 'dsh'),
      version: '0.3.0-rc.5',
      port: 3480,
      desiredState: 'running',
    })

    // Seed verified A
    await mgr.manageXiaoxingPlugin({ action: 'install', packageName: '@xiaoxing/gateway', spec: specA, instanceId: 'web-main' })
    await mgr.markPluginArtifactVerification('web-main', '@xiaoxing/gateway', { spec: specA, sha: SHA_A, version: '0.1.0', status: 'verified' })

    // Case A: Restart THROWS exception -> recovers A, result.ok === false, outcome === 'rolled_back_recovered'
    bBehavior = 'throw'
    const tThrow = await mgr.queueAndDispatchExternalTask({
      kind: 'gateway_self_update',
      instanceId: 'web-main',
      payload: { action: 'update', spec: specB, restartAfter: true },
      spawnNow: false,
    })
    const rThrow = await executeOneShotTask({ taskId: tThrow.taskId, manager: mgr, delayMs: 0 })
    assert.equal(rThrow.ok, false)
    assert.equal(rThrow.task.status, 'failed')
    assert.equal(rThrow.task.result.ok, false)
    assert.equal(rThrow.task.result.outcome, 'rolled_back_recovered')
    assert.equal(activeSpec, specA)

    // Case B: Restart succeeds and host HTTP is healthy, BUT gateway B fails to load (missing boot receipt) -> auto-recovers A!
    bBehavior = 'no_receipt'
    const tNoRcpt = await mgr.queueAndDispatchExternalTask({
      kind: 'gateway_self_update',
      instanceId: 'web-main',
      payload: { action: 'update', spec: specB, restartAfter: true },
      spawnNow: false,
    })
    const rNoRcpt = await executeOneShotTask({ taskId: tNoRcpt.taskId, manager: mgr, delayMs: 0 })
    assert.equal(rNoRcpt.ok, false)
    assert.equal(rNoRcpt.task.status, 'failed')
    assert.equal(rNoRcpt.task.result.ok, false)
    assert.equal(rNoRcpt.task.result.outcome, 'rolled_back_recovered')
    assert.equal(rNoRcpt.task.stages.verify.status, 'failed')
    assert.equal(rNoRcpt.task.stages.recovery.status, 'ok')
    assert.equal(activeSpec, specA)

    // Case C: Crash re-entry AFTER installApplied (dead PID) -> MUST NOT reinstall B, goes straight to verify/recovery once!
    cliCalls.length = 0
    bBehavior = 'no_receipt'
    activeSpec = specB
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'web', dependencies: { '@xiaoxing/gateway': specB } }) + '\n')
    const tReenter = await mgr.store.createTask({
      kind: 'gateway_self_update',
      instanceId: 'web-main',
      payload: { action: 'update', spec: specB, restartAfter: true },
    })
    await mgr.store.updateTask(tReenter.taskId, tk => {
      tk.status = 'running'
      tk.holderPid = 99999999
      tk.checkpoint = {
        phase: 'restarting',
        recoveryPoint: { spec: specA, sha: SHA_A, version: '0.1.0', artifactKey: `sha:${SHA_A}` },
        previousRunningState: { wasRunning: true, desiredState: 'running' },
        installApplied: true,
        installedSpec: specB,
        installedVersion: '0.1.0',
        installedSha: SHA_B,
        recoveryAttempts: 0,
        maxRecoveryAttempts: 1,
      }
      return tk
    })
    const rReenter = await executeOneShotTask({ taskId: tReenter.taskId, manager: mgr, delayMs: 0 })
    assert.equal(rReenter.task.stages.install.status, 'skipped', 'crash re-entry must NOT reinstall already-applied B')
    assert.ok(!cliCalls.includes(specB), 'must not call dsh plugin add for B again on re-entry')
    assert.equal(rReenter.task.result.outcome, 'rolled_back_recovered')
    assert.equal(activeSpec, specA)

    // Case D: Crash re-entry when recoveryAttempts >= maxRecoveryAttempts -> MUST NOT loop rollback!
    cliCalls.length = 0
    const tCap = await mgr.store.createTask({
      kind: 'gateway_self_update',
      instanceId: 'web-main',
      payload: { action: 'update', spec: specB, restartAfter: true },
    })
    await mgr.store.updateTask(tCap.taskId, tk => {
      tk.status = 'running'
      tk.holderPid = 99999999
      tk.checkpoint = {
        phase: 'recovering',
        recoveryPoint: { spec: specA, sha: SHA_A, version: '0.1.0', artifactKey: `sha:${SHA_A}` },
        previousRunningState: { wasRunning: true, desiredState: 'running' },
        installApplied: true,
        installedSpec: specB,
        installedVersion: '0.1.0',
        installedSha: SHA_B,
        recoveryAttempts: 1,
        maxRecoveryAttempts: 1,
      }
      return tk
    })
    const rCap = await executeOneShotTask({ taskId: tCap.taskId, manager: mgr, delayMs: 0 })
    assert.equal(rCap.ok, false)
    assert.equal(rCap.task.status, 'failed')
    assert.equal(rCap.task.result.ok, false)
    assert.equal(rCap.task.result.outcome, 'recovery_failed')
    assert.equal(cliCalls.length, 0, 'exhausted recovery cap must not invoke another rollback')

    // Case E: Happy path B -> verifies all 4 pillars, marks B verified, and CLI / Host RPC / store all agree!
    bBehavior = 'ok'
    const tOk = await mgr.queueAndDispatchExternalTask({
      kind: 'gateway_self_update',
      instanceId: 'web-main',
      payload: { action: 'update', spec: specC, restartAfter: true },
      spawnNow: false,
    })
    const rOk = await executeOneShotTask({ taskId: tOk.taskId, manager: mgr, delayMs: 0 })
    assert.equal(rOk.ok, true)
    assert.equal(rOk.task.status, 'succeeded')
    assert.equal(rOk.task.result.ok, true)
    assert.equal(rOk.task.result.outcome, 'succeeded')
    assert.equal(rOk.task.verificationState, 'verified_running')
    const profAfter = (await mgr.resolveTargetInstance('web-main')).profile
    assert.equal(profAfter.managedPlugins['@xiaoxing/gateway'].status, 'verified')
    assert.equal(profAfter.managedPlugins['@xiaoxing/gateway'].sha, SHA_C)

    // Verify R2-08 consistency across CLI `task status`, persisted store, and Host RPC `getTaskStatus`
    const cliTask = await runCliCommand(['task', 'status', tThrow.taskId, '--json'], { manager: mgr })
    assert.equal(cliTask.exitCode, 0)
    assert.equal(cliTask.data.task.status, 'failed')
    assert.equal(cliTask.data.task.result.ok, false)
    assert.equal(cliTask.data.task.result.outcome, 'rolled_back_recovered')

    const hostSvc = new XiaoxingGatewayService({
      bridge: {
        manager: mgr,
        platform,
        async inspectCurrentInstance() {
          const t = await mgr.resolveTargetInstance('web-main')
          return { standaloneManagerAvailable: true, currentInstance: t.instance, currentInstallation: t.installation, currentProfile: t.profile, runtimeFacts: { mode: 'web', profile: 'web', dshVersion: '0.3.0-rc.5' } }
        },
        getRuntimeFacts() { return { mode: 'web', profile: 'web', dshVersion: '0.3.0-rc.5' } },
      },
      commandsService: new XiaoxingCommandsService({ dataDir: dir, profile: 'web', nativeCommands: null }),
      pluginCoordinator: new SuitePluginCoordinator({
        getPluginManager: () => ({ async listBundles() { return [] }, async listPlugins() { return [] } }),
        getDshVersion: async () => '0.3.0-rc.5',
        getProfileDir: () => profileDir,
      }),
    })
    const hostTaskRes = await hostSvc.getTaskStatus({ taskId: tThrow.taskId })
    assert.equal(hostTaskRes.ok, true)
    assert.equal(hostTaskRes.task.status, 'failed')
    assert.equal(hostTaskRes.task.result.ok, false)
    assert.equal(hostTaskRes.task.result.outcome, 'rolled_back_recovered')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[R2-03 & R2-07] Full CLI DSH upgrade covers running->upgrade(--yes) and stop->upgrade->first-start rollback, restoring config BEFORE starting old version', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-r2-03-07-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    await mkdir(join(profileDir, 'sessions'), { recursive: true })
    await writeFile(join(profileDir, 'package.json'), '{"name":"web"}\n')
    await writeFile(join(profileDir, 'cordis.patch.yml'), '# config-for-A\n')
    await writeFile(join(profileDir, 'sessions', 'keep.db'), 'USER_SESSION_INTACT')

    let installedVersion = '0.3.0-rc.4'
    let runningPid = process.pid
    const timeline = []

    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async installDshWeb({ installDir, version }) {
        timeline.push(`install:${version}`)
        installedVersion = version
        // Simulate version B writing an incompatible config file during upgrade!
        if (version === '0.3.0-rc.5') {
          await writeFile(join(profileDir, 'cordis.patch.yml'), '# config-for-B-incompatible-with-A\n')
        }
        const exe = join(installDir, 'node_modules', '.bin', 'dsh')
        return { ok: true, installDir, executablePath: exe, cliPath: exe, version }
      },
      async stopInstance() {
        timeline.push(`stop:${installedVersion}`)
        runningPid = null
        return { ok: true }
      },
      async startInstance() {
        const cfg = await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8')
        timeline.push(`start:${installedVersion}:${cfg.trim()}`)
        // Version B always crashes on boot!
        if (installedVersion === '0.3.0-rc.5') {
          return { ok: false, code: 'START_FAILED_IMMEDIATELY', message: 'B crashed on boot' }
        }
        // R2-07 PROOF: Version A REFUSES to boot if B's config was NOT rolled back BEFORE starting A!
        if (cfg.includes('config-for-B')) {
          return { ok: false, code: 'INCOMPATIBLE_CONFIG', message: 'Version A cannot parse Version B config!' }
        }
        runningPid = process.pid
        return { ok: true, pid: runningPid, commandHint: '--profile web' }
      },
      async inspectProcess(pid) {
        return pid === runningPid
          ? { pid, alive: true, executablePath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'), commandLine: 'dsh --profile web' }
          : { pid, alive: false, executablePath: '', commandLine: '' }
      },
    })

    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => runningPid
        ? { reachable: true, statusCode: 401, dshSignature: true, latencyMs: 4 }
        : { reachable: false, statusCode: null, error: 'ECONNREFUSED' },
    })
    await mgr.init()
    await mgr.registerInstance({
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
    await mgr.store.mutateRegistry(reg => {
      reg.instances['web-main'].runtimeMeta.lastPid = process.pid
      return reg
    })

    // Path 0: Running instance A -> `dsh upgrade` WITHOUT `--yes` MUST prompt to stop or confirm (refusing silent stop)
    const cliPrompt = await runCliCommand(['dsh', 'upgrade', '--instance', 'web-main', '--version', '0.3.0-rc.5', '--json'], { manager: mgr })
    assert.equal(cliPrompt.exitCode, 1)
    assert.equal(cliPrompt.data.preCheck.code, 'RUNNING_INSTANCES_CONFIRMATION_REQUIRED')

    // Path 1: Running instance A -> `xiaoxing dsh upgrade --version 0.3.0-rc.5 --yes`:
    // Must maintenance-stop A -> install B -> try start B (fails!) -> restore A binary -> restore A config FIRST (R2-07!) -> start A cleanly!
    timeline.length = 0
    const cliUpg = await runCliCommand(['dsh', 'upgrade', '--instance', 'web-main', '--version', '0.3.0-rc.5', '--yes', '--json'], { manager: mgr })
    assert.equal(cliUpg.exitCode, 1)
    assert.equal(cliUpg.data.transaction.status, 'rolled_back', `R2-07 must restore config BEFORE starting A: ${JSON.stringify(cliUpg.data)}`)
    assert.equal(installedVersion, '0.3.0-rc.4')
    assert.equal(runningPid, process.pid, 'originally running instance A must be running healthy again')
    assert.equal(await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8'), '# config-for-A\n')
    assert.equal(await readFile(join(profileDir, 'sessions', 'keep.db'), 'utf8'), 'USER_SESSION_INTACT')
    // Assert strict R2-07 sequence in timeline: restore A binary -> config restored -> start A sees '# config-for-A'
    const idxRollbackInstallA = timeline.lastIndexOf('install:0.3.0-rc.4')
    const idxRollbackStartA = timeline.lastIndexOf('start:0.3.0-rc.4:# config-for-A')
    assert.ok(idxRollbackInstallA >= 0 && idxRollbackStartA > idxRollbackInstallA, `Expected install A then start A with restored config; timeline=${JSON.stringify(timeline)}`)

    // Path 2: User manually runs `stop` -> `dsh upgrade` -> `start` (B fails on first start!) -> MUST auto-rollback to A!
    const stopRes = await runCliCommand(['stop', '--instance', 'web-main', '--json'], { manager: mgr })
    assert.equal(stopRes.exitCode, 0)
    const upgStopped = await runCliCommand(['dsh', 'upgrade', '--instance', 'web-main', '--version', '0.3.0-rc.5', '--json'], { manager: mgr })
    assert.equal(upgStopped.exitCode, 0)
    assert.equal(upgStopped.data.result.verificationState, 'installed_pending_first_start')
    // Must persist pendingVerification and NOT add 0.3.0-rc.5 to healthyVersions yet!
    const regPending = await mgr.store.readRegistry()
    const instlPending = Object.values(regPending.installations)[0]
    assert.ok(instlPending.pendingVerification, 'stopped upgrade must persist pendingVerification recovery checkpoint')
    assert.ok(!instlPending.healthyVersions.includes('0.3.0-rc.5'))

    // Now user runs `start`: B fails -> auto-recovers A (binary + config + healthy start)!
    const firstStart = await runCliCommand(['start', '--instance', 'web-main', '--json'], { manager: mgr })
    assert.equal(firstStart.exitCode, 1, 'failed first-start after stopped upgrade must report failure even when rolled back')
    assert.equal(firstStart.data.code, 'FIRST_START_ROLLED_BACK')
    assert.equal(installedVersion, '0.3.0-rc.4')
    assert.equal(await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8'), '# config-for-A\n')
    assert.equal(runningPid, process.pid)

    // Path 3: User manually runs `stop` -> `dsh upgrade` to healthy C (0.3.0-rc.6) -> `start` succeeds -> clears pendingVerification & promotes C to healthyVersions!
    await runCliCommand(['stop', '--instance', 'web-main', '--json'], { manager: mgr })
    const upgC = await runCliCommand(['dsh', 'upgrade', '--instance', 'web-main', '--version', '0.3.0-rc.6', '--json'], { manager: mgr })
    assert.equal(upgC.exitCode, 0)
    assert.equal(upgC.data.result.verificationState, 'installed_pending_first_start')
    assert.ok(!(await mgr.resolveTargetInstance('web-main')).installation.healthyVersions.includes('0.3.0-rc.6'))
    const startC = await runCliCommand(['start', '--instance', 'web-main', '--json'], { manager: mgr })
    assert.equal(startC.exitCode, 0)
    assert.equal(startC.data.firstStartVerified, true)
    const instlAfterC = (await mgr.resolveTargetInstance('web-main')).installation
    assert.equal(instlAfterC.pendingVerification, null)
    assert.ok(instlAfterC.healthyVersions.includes('0.3.0-rc.6'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[R2-03] Shared installation lists all affected instances, refuses to silently stop siblings, and preserves each instance desiredState', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-r2-03-shared-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profA = join(dshHome, 'profiles', 'web-a')
    const profB = join(dshHome, 'profiles', 'web-b')
    await mkdir(profA, { recursive: true })
    await mkdir(profB, { recursive: true })
    await writeFile(join(profA, 'package.json'), '{"name":"web-a"}\n')
    await writeFile(join(profB, 'package.json'), '{"name":"web-b"}\n')

    const running = new Map([['web-a', 71001], ['web-b', 71002]])
    const stoppedLog = []
    const startedLog = []
    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async installDshWeb({ installDir, version }) {
        const exe = join(installDir, 'node_modules', '.bin', 'dsh')
        return { ok: true, installDir, executablePath: exe, cliPath: exe, version }
      },
      async inspectProcess(pid) {
        for (const [id, p] of running.entries()) {
          if (p === pid) return { pid, alive: true, executablePath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'), commandLine: `dsh --profile ${id}` }
        }
        return { pid, alive: false, executablePath: '', commandLine: '' }
      },
      async stopInstance(inst) {
        stoppedLog.push(inst.id)
        running.delete(inst.id)
        return { ok: true }
      },
      async startInstance(inst) {
        startedLog.push(inst.id)
        const pid = inst.id === 'web-a' ? 71011 : 71012
        running.set(inst.id, pid)
        return { ok: true, pid, commandHint: `--profile ${inst.id}` }
      },
    })
    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => ({ reachable: true, statusCode: 401, dshSignature: true, latencyMs: 4 }),
    })
    await mgr.init()
    await mgr.registerInstance({
      id: 'web-a', mode: 'web', source: 'managed', installationId: 'instl-shared',
      profileName: 'web-a', dshHome, installDir: join(dir, 'dsh-web'),
      executablePath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'), cliPath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'),
      version: '0.3.0-rc.4', port: 3480, desiredState: 'running',
    })
    await mgr.registerInstance({
      id: 'web-b', mode: 'web', source: 'managed', installationId: 'instl-shared',
      profileName: 'web-b', dshHome, installDir: join(dir, 'dsh-web'),
      executablePath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'), cliPath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'),
      version: '0.3.0-rc.4', port: 3481, desiredState: 'running',
    })
    await mgr.store.mutateRegistry(reg => {
      reg.instances['web-a'].runtimeMeta.lastPid = 71001
      reg.instances['web-b'].runtimeMeta.lastPid = 71002
      return reg
    })

    // 1. Even with --yes, MUST REFUSE to silently stop sibling `web-b` and must list ALL affected instances!
    const blocked = await runCliCommand(['dsh', 'upgrade', '--instance', 'web-a', '--version', '0.3.0-rc.5', '--yes', '--json'], { manager: mgr })
    assert.equal(blocked.exitCode, 1)
    assert.equal(blocked.data.preCheck.code, 'SHARED_INSTANCES_RUNNING')
    assert.equal(blocked.data.impact.affectedInstances.length, 2)
    assert.deepEqual(stoppedLog, [], 'must NEVER silently stop sibling web-b')

    // 2. Once user explicitly stops web-b, upgrading web-a --yes upgrades cleanly, restarts ONLY web-a, and keeps web-b stopped!
    await mgr.stopInstance('web-b', { dryRun: false })
    stoppedLog.length = 0
    startedLog.length = 0
    const okShared = await runCliCommand(['dsh', 'upgrade', '--instance', 'web-a', '--version', '0.3.0-rc.5', '--yes', '--json'], { manager: mgr })
    assert.equal(okShared.exitCode, 0, JSON.stringify(okShared.data))
    assert.deepEqual(stoppedLog, ['web-a'])
    assert.deepEqual(startedLog, ['web-a'])
    const regAfter = await mgr.store.readRegistry()
    assert.equal(regAfter.instances['web-a'].desiredState, 'running')
    assert.equal(regAfter.instances['web-b'].desiredState, 'stopped', 'sibling desiredState must be preserved')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[R2-04 & R2-05] Plugin history separates verified vs failed (skips failed B to rollback C->A) and setup never pollutes healthyVersions before verified start', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-r2-04-05-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), '{"name":"web","dependencies":{}}\n')

    const specA = `https://github.com/xiaoxing-nya/persona-manager/archive/${SHA_A}.tar.gz`
    const specB = `https://github.com/xiaoxing-nya/persona-manager/archive/${SHA_B}.tar.gz`
    const specC = `https://github.com/xiaoxing-nya/persona-manager/archive/${SHA_C}.tar.gz`
    const addSpecs = []

    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async installDshWeb({ installDir, version }) {
        const exe = join(installDir, 'node_modules', '.bin', 'dsh')
        return { ok: true, installDir, executablePath: exe, cliPath: exe, version: version === 'latest' ? '0.3.0-rc.4' : version }
      },
      async startInstance(_inst, instl) {
        if (instl.version === '0.3.0-rc.8') {
          return { ok: false, code: 'START_FAILED_IMMEDIATELY', message: 'simulated setup start failure' }
        }
        return { ok: true, pid: process.pid, commandHint: '--profile web' }
      },
      async inspectProcess(pid) {
        return pid === process.pid
          ? { pid, alive: true, executablePath: join(dshHome, 'xiaoxing', 'dsh-web', 'node_modules', '.bin', 'dsh'), commandLine: 'dsh --profile web' }
          : { pid, alive: false, executablePath: '', commandLine: '' }
      },
      async runDshPluginCli(_instl, prof, args) {
        addSpecs.push(args[1])
        await mkdir(prof.profileDir, { recursive: true })
        await writeFile(join(prof.profileDir, 'package.json'), JSON.stringify({
          name: 'web',
          dependencies: { '@xiaoxing/persona-manager': args[1] },
        }) + '\n')
        return { ok: true, exitCode: 0 }
      },
    })
    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => ({ reachable: true, statusCode: 401, dshSignature: true, latencyMs: 4 }),
    })

    // R2-05: bootstrapSetup(start:false) + re-run bootstrapSetup(version:'0.3.0-rc.9', start:false) MUST NOT promote unverified versions into healthyVersions!
    const s1 = await mgr.bootstrapSetup({ mode: 'web', version: '0.3.0-rc.4', dshHome, skipGateway: true, start: false })
    assert.equal(s1.ok, true)
    assert.deepEqual((await mgr.resolveTargetInstance('web-main')).installation.healthyVersions, [], 'unstarted setup must not mark version healthy')

    const s2 = await mgr.bootstrapSetup({ mode: 'web', version: '0.3.0-rc.9', dshHome, skipGateway: true, start: false })
    assert.equal(s2.ok, true)
    assert.deepEqual((await mgr.resolveTargetInstance('web-main')).installation.healthyVersions, [], 're-running setup without verified start must not pollute healthyVersions')

    // R2-05: bootstrapSetup(start:true) where startup fails MUST NOT promote version into healthyVersions!
    const sFail = await mgr.bootstrapSetup({ mode: 'web', version: '0.3.0-rc.8', dshHome, skipGateway: true, start: true })
    assert.equal(sFail.ok, false)
    assert.deepEqual((await mgr.resolveTargetInstance('web-main')).installation.healthyVersions, [], 'failed setup start must not promote version into healthyVersions')

    // R2-05: bootstrapSetup(start:true) where startup succeeds healthy DOES promote via unified rule!
    const sOk = await mgr.bootstrapSetup({ mode: 'web', version: '0.3.0-rc.4', dshHome, skipGateway: true, start: true })
    assert.equal(sOk.ok, true)
    assert.deepEqual((await mgr.resolveTargetInstance('web-main')).installation.healthyVersions, ['0.3.0-rc.4'])

    // R2-04: Install A (and verify A), install B (and mark B failed), install C (pending) -> default rollback from C MUST pick A, NOT failed B!
    await mgr.manageXiaoxingPlugin({ action: 'install', packageName: '@xiaoxing/persona-manager', spec: specA, instanceId: 'web-main' })
    let prof = (await mgr.resolveTargetInstance('web-main')).profile
    assert.equal(prof.managedPlugins['@xiaoxing/persona-manager'].status, 'pending_verification', 'newly installed plugin must not be marked verified before runtime verification')
    assert.equal(prof.managedPlugins['@xiaoxing/persona-manager'].verifiedAt, null)

    await mgr.markPluginArtifactVerification('web-main', '@xiaoxing/persona-manager', { spec: specA, sha: SHA_A, version: '0.2.0', status: 'verified' })

    await mgr.manageXiaoxingPlugin({ action: 'update', packageName: '@xiaoxing/persona-manager', spec: specB, instanceId: 'web-main' })
    await mgr.markPluginArtifactVerification('web-main', '@xiaoxing/persona-manager', { spec: specB, sha: SHA_B, version: '0.2.0', status: 'failed', reason: 'failed to activate' })

    await mgr.manageXiaoxingPlugin({ action: 'update', packageName: '@xiaoxing/persona-manager', spec: specC, instanceId: 'web-main' })

    addSpecs.length = 0
    const rb = await mgr.manageXiaoxingPlugin({ action: 'rollback', packageName: '@xiaoxing/persona-manager', instanceId: 'web-main' })
    assert.equal(rb.ok, true)
    assert.equal(addSpecs.at(-1), specA, 'R2-04: rollback from C must skip failed B and select last verified A!')

    // R2-04: Registry history write failure MUST NOT be swallowed (transaction must fail & roll back!)
    const origMutate = mgr.store.mutateRegistry.bind(mgr.store)
    mgr.store.mutateRegistry = async () => { throw new Error('EIO: simulated registry write failure') }
    try {
      const failHist = await mgr.manageXiaoxingPlugin({ action: 'update', packageName: '@xiaoxing/persona-manager', spec: specB, instanceId: 'web-main' })
      assert.equal(failHist.ok, false, 'history persistence error must never be swallowed')
      assert.match(failHist.message, /EIO: simulated registry write failure/)
    } finally {
      mgr.store.mutateRegistry = origMutate
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[R2-06] Windows Task Scheduler login launch discovers live owned DSH process after re-login/recycled PID without duplicating or killing foreign process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-r2-06-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const installDir = 'C:\\Users\\demo\\.dsh\\xiaoxing\\dsh-web'
    const dshCmd = `${installDir}\\node_modules\\.bin\\dsh.cmd`
    const liveTaskLaunchedPid = 64012
    const recycledForeignPid = 22222
    let dshStillRunning = true

    const platform = createPlatformAdapter({
      platform: 'win32',
      arch: 'x64',
      async checkExecutableExists() { return true },
      execCmd(cmd, args) {
        const joined = args.join(' ')
        if (cmd === 'schtasks' && args[0] === '/Query') {
          return { status: 0, stdout: 'TaskName: \\XiaoxingBot\\xiaoxing-dsh-win-web\r\nStatus: Ready\r\n', stderr: '' }
        }
        if ((cmd === 'powershell.exe' || cmd === 'pwsh') && joined.includes('-EncodedCommand')) {
          const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le')
          if (decoded.includes('ProcessId = 22222')) {
            return {
              status: 0,
              stdout: JSON.stringify({ pid: recycledForeignPid, executablePath: 'C:\\Windows\\System32\\notepad.exe', commandLine: 'notepad.exe notes.txt' }),
              stderr: '',
            }
          }
          if (decoded.includes('Win32_Process') && !decoded.includes('ProcessId =')) {
            const list = dshStillRunning
              ? [{
                pid: liveTaskLaunchedPid,
                executablePath: 'C:\\Users\\demo\\.dsh\\xiaoxing\\runtime\\node\\node.exe',
                // Use quoted flags matching renderAutostartDefinition's Windows Task Scheduler `.cmd` launcher!
                commandLine: `"C:\\Users\\demo\\.dsh\\xiaoxing\\runtime\\node\\node.exe" "${installDir}\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" "--profile" "web" "--host" "127.0.0.1" "--port" "3480" "--no-open"`,
              }]
              : []
            return { status: 0, stdout: JSON.stringify(list), stderr: '' }
          }
        }
        return { status: 0, stdout: '', stderr: '' }
      },
      async inspectProcess(pid) {
        if (pid === recycledForeignPid) {
          return { pid, alive: true, executablePath: 'C:\\Windows\\System32\\notepad.exe', commandLine: 'notepad.exe notes.txt' }
        }
        if (pid === liveTaskLaunchedPid && dshStillRunning) {
          return {
            pid,
            alive: true,
            executablePath: 'C:\\Users\\demo\\.dsh\\xiaoxing\\runtime\\node\\node.exe',
            commandLine: `"C:\\Users\\demo\\.dsh\\xiaoxing\\runtime\\node\\node.exe" "${installDir}\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" "--profile" "web" "--host" "127.0.0.1" "--port" "3480" "--no-open"`,
          }
        }
        return { pid, alive: false, executablePath: '', commandLine: '' }
      },
      async stopInstance(_inst, probe) {
        const targetPid = probe?.status?.verifiedPid ?? null
        assert.equal(targetPid, liveTaskLaunchedPid, 'stop must target discovered owned DSH PID, never recycled notepad.exe')
        dshStillRunning = false
        return { ok: true, stoppedPid: targetPid }
      },
    })

    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => dshStillRunning
        ? { reachable: true, statusCode: 401, dshSignature: true, latencyMs: 5 }
        : { reachable: false, statusCode: null, error: 'ECONNREFUSED' },
    })
    await mgr.init()
    await mgr.registerInstance({
      id: 'win-web',
      mode: 'web',
      source: 'managed',
      profileName: 'web',
      dshHome,
      installDir,
      executablePath: dshCmd,
      cliPath: dshCmd,
      version: '0.3.0-rc.5',
      port: 3480,
      autostartEnabled: true,
      autostartScope: 'login',
      desiredState: 'running',
    })
    // Simulate re-login: old PID in registry was recycled by unrelated notepad.exe (22222),
    // while Task Scheduler's .cmd already exited after starting real DSH under PID 64012!
    await mgr.store.mutateRegistry(reg => {
      reg.instances['win-web'].runtimeMeta.lastPid = recycledForeignPid
      return reg
    })

    // 1. status MUST discover live DSH PID 64012 and report healthy!
    const st = await mgr.getStatus('win-web')
    assert.equal(st.status.healthState, 'healthy')
    assert.equal(st.status.verifiedPid, liveTaskLaunchedPid)

    // 2. startInstance MUST detect it's already running and NOT spawn a duplicate!
    const dup = await mgr.startInstance('win-web', { dryRun: false })
    assert.equal(dup.ok, true)
    assert.equal(dup.alreadyRunning, true)
    assert.equal(dup.pid, liveTaskLaunchedPid)

    // 3. dsh upgrade MUST detect live discovered process and refuse to overwrite underneath it!
    const upg = await mgr.applyDshVersionOperation({ operation: 'upgrade', instanceId: 'win-web', targetVersion: '0.3.0-rc.6', dryRun: true })
    assert.equal(upg.ok, false)
    assert.match(upg.preCheck.message, /win-web/)

    // 4. Stopping while real DSH is discovered (even though lastPid is recycled notepad 22222) stops ONLY 64012!
    const stpOwned = await mgr.stopInstance('win-web', { dryRun: false })
    assert.equal(stpOwned.ok, true)
    assert.equal(stpOwned.stoppedPid, liveTaskLaunchedPid)

    // 5. When real DSH is NOT running and only unrelated recycled PID 22222 exists -> stop MUST refuse to kill notepad.exe!
    dshStillRunning = false
    await mgr.store.mutateRegistry(reg => {
      reg.instances['win-web'].runtimeMeta.lastPid = recycledForeignPid
      return reg
    })
    await assert.rejects(
      () => mgr.stopInstance('win-web', { dryRun: false }),
      err => err.code === 'PROCESS_OWNERSHIP_UNVERIFIED',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

let passed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS [reliability-audit-r2] ${name}`)
  } catch (error) {
    console.error(`FAIL [reliability-audit-r2] ${name}`)
    console.error(error)
    process.exit(1)
  }
}
console.log(`reliability-audit-r2.test.mjs: ${passed}/${tests.length} passed`)
