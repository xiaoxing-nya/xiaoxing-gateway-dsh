/**
 * Round 3 operational reliability audit regression suite (`gateway-v1-audit-round3-handoff.md`):
 * - R3-01: Desktop startup readiness discipline (crash, starting, unknown, degraded, timeout, version check, healthy ready)
 * - R3-02: Desktop true rollback & honest recovery failure across online upgrade & stopped first-start (independent disk state)
 * - R3-03: Runtime verification exception/timeout enters unified single-attempt recovery (B throws -> recovers A; A throws -> recovery_failed; no A -> no_recovery_point)
 * - R3-04: Artifact identity & boot receipt fingerprint independent of Profile dependency declaration (same version, different commit)
 * - R3-05: Idempotent disk-verified reentry from `installing` checkpoint (disk=B skips install, disk=A installs fixed target, disk=corrupt/unknown refuses duplicate install & recovers; mutable branch & reentry cap)
 * - R3-06: Strict runtime-verified plugin history trust (legacy `verifiedAt`-only records marked unverified & skipped for rollback; with/without `history[]`)
 * - R3-07: Passive `getStatus` & re-run `setup` never promote unverified registry version or clear `pendingVerification` (including shared installation sibling query)
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runCliCommand } from '../deploy/core/cli.mjs'
import { GatewayManager } from '../deploy/core/manager.mjs'
import { createPlatformAdapter } from '../deploy/core/platform.mjs'
import { computePackageContentFingerprint } from '../deploy/core/release.mjs'
import { executeOneShotTask } from '../deploy/core/runner.mjs'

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

async function computeSimpleFingerprint(pkgDir) {
  const res = await computePackageContentFingerprint(pkgDir)
  return res.ok ? res.fingerprint : null
}

test('[R3-01] Desktop readiness strictly rejects crash, starting, unknown, degraded, timeout, and disk-version mismatch before promoting healthyVersions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-r3-01-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'desktop')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), '{"name":"desktop"}\n')
    await writeFile(join(profileDir, 'cordis.patch.yml'), '# desktop-cfg\n')

    let diskVersion = '0.3.0-rc.4'
    let runningPid = null
    let behavior = 'crash' // 'crash' | 'starting' | 'unknown' | 'degraded' | 'wrong_disk_version' | 'healthy'
    let pollCount = 0

    const platform = createPlatformAdapter({
      platform: 'win32',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async readInstalledDshVersion() { return diskVersion },
      async detectExistingInstallations() {
        return [{
          kind: 'desktop',
          source: 'managed',
          version: diskVersion,
          installDir: join(dir, 'desktop'),
          executablePath: join(dir, 'desktop', 'DeepSeek Harness.exe'),
          cliPath: join(dir, 'desktop', 'dsh.cmd'),
        }]
      },
      async installDshDesktop({ version }) {
        if (behavior === 'wrong_disk_version') {
          // Installer returned ok, but actual disk stayed at old version!
          return { ok: true, version }
        }
        diskVersion = version
        return { ok: true, version }
      },
      async startInstance() {
        pollCount = 0
        runningPid = 44001
        return { ok: true, pid: runningPid, commandHint: 'DeepSeek Harness.exe' }
      },
      async stopInstance() {
        runningPid = null
        return { ok: true }
      },
      async inspectProcess(pid) {
        if (pid !== runningPid) return { pid, alive: false, executablePath: '', commandLine: '' }
        if (behavior === 'crash') {
          runningPid = null
          return { pid, alive: false, executablePath: '', commandLine: '' }
        }
        if (behavior === 'unknown') {
          return { pid, alive: true, executablePath: 'C:\\Windows\\System32\\notepad.exe', commandLine: 'notepad.exe' }
        }
        return {
          pid,
          alive: true,
          executablePath: join(dir, 'desktop', 'DeepSeek Harness.exe'),
          commandLine: `"${join(dir, 'desktop', 'DeepSeek Harness.exe')}"`,
        }
      },
      async discoverOwnedProcess() { return null },
    })

    const mgr = new GatewayManager({ stateDir, platformAdapter: platform })
    await mgr.init()
    await mgr.registerInstance({
      id: 'desk-main',
      mode: 'desktop',
      source: 'managed',
      profileName: 'desktop',
      dshHome,
      installDir: join(dir, 'desktop'),
      executablePath: join(dir, 'desktop', 'DeepSeek Harness.exe'),
      cliPath: join(dir, 'desktop', 'dsh.cmd'),
      version: '0.3.0-rc.4',
      desiredState: 'stopped',
    })
    await mgr._commitHealthyVersion((await mgr.resolveTargetInstance('desk-main')).installation.id, '0.3.0-rc.4')

    // Helper: set up a pending first-start B without rollback recovery artifact so failure stays observable
    const seedPendingB = async () => {
      runningPid = null
      diskVersion = '0.3.0-rc.5'
      await mgr.store.mutateRegistry(reg => {
        const instl = Object.values(reg.installations)[0]
        instl.version = '0.3.0-rc.5'
        instl.healthyVersions = ['0.3.0-rc.4']
        instl.pendingVerification = {
          operation: 'upgrade',
          targetVersion: '0.3.0-rc.5',
          previousVersion: 'unknown', // isolate R3-01 readiness checks without rollback rewriting version
          previousHealthyVersions: ['0.3.0-rc.4'],
          instanceId: 'desk-main',
          attempts: 0,
          maxAttempts: 1,
        }
        reg.instances['desk-main'].desiredState = 'stopped'
        reg.instances['desk-main'].runtimeMeta.lastPid = null
        return reg
      })
    }

    // 1. Immediate crash after launch -> MUST fail, MUST NOT promote 0.3.0-rc.5 or clear pendingVerification!
    behavior = 'crash'
    await seedPendingB()
    const rCrash = await mgr.startInstance('desk-main', { dryRun: false, healthTimeoutMs: 250 })
    assert.equal(rCrash.ok, false, 'crashed Desktop must NEVER return ok:true')
    assert.notEqual(rCrash.verificationState, 'verified_running')
    let instl = (await mgr.resolveTargetInstance('desk-main')).installation
    assert.deepEqual(instl.healthyVersions, ['0.3.0-rc.4'], 'crashed Desktop version must NOT enter healthyVersions')
    assert.ok(instl.pendingVerification, 'pendingVerification must NOT be cleared on crash')

    // 2. Process ownership unknown (foreign PID) -> MUST time out and fail!
    behavior = 'unknown'
    await seedPendingB()
    const rUnknown = await mgr.startInstance('desk-main', { dryRun: false, healthTimeoutMs: 250 })
    assert.equal(rUnknown.ok, false, 'unknown Desktop process must NOT pass readiness')
    instl = (await mgr.resolveTargetInstance('desk-main')).installation
    assert.deepEqual(instl.healthyVersions, ['0.3.0-rc.4'])
    assert.ok(instl.pendingVerification)

    // 3. Degraded status (e.g. interrupted transaction) -> MUST NOT promote as healthy!
    behavior = 'degraded'
    await seedPendingB()
    const origGetStatus = mgr.getStatus.bind(mgr)
    mgr.getStatus = async (id, opts) => {
      const base = await origGetStatus(id, opts)
      if (behavior === 'degraded') return { ...base, status: { ...base.status, healthState: 'degraded', underlyingHealthState: 'degraded' } }
      if (behavior === 'starting') return { ...base, status: { ...base.status, healthState: 'starting', underlyingHealthState: 'starting' } }
      return base
    }
    const rDegraded = await mgr.startInstance('desk-main', { dryRun: false, healthTimeoutMs: 250 })
    assert.equal(rDegraded.ok, false, 'degraded Desktop must NOT promote as healthy')
    assert.deepEqual((await mgr.resolveTargetInstance('desk-main')).installation.healthyVersions, ['0.3.0-rc.4'])

    // 4. Stuck in `starting` until timeout -> MUST fail with START_TIMEOUT!
    behavior = 'starting'
    await seedPendingB()
    const rStarting = await mgr.startInstance('desk-main', { dryRun: false, healthTimeoutMs: 250 })
    assert.equal(rStarting.ok, false)
    assert.equal(rStarting.code, 'START_TIMEOUT')
    assert.deepEqual((await mgr.resolveTargetInstance('desk-main')).installation.healthyVersions, ['0.3.0-rc.4'])

    // 5. Healthy process BUT actual disk version is still old A (mismatch with target B) -> MUST fail!
    behavior = 'healthy'
    await seedPendingB()
    diskVersion = '0.3.0-rc.4'
    const rWrongVer = await mgr.startInstance('desk-main', { dryRun: false, healthTimeoutMs: 250 })
    assert.equal(rWrongVer.ok, false, 'Desktop with mismatched actual disk version must NOT pass')
    assert.deepEqual((await mgr.resolveTargetInstance('desk-main')).installation.healthyVersions, ['0.3.0-rc.4'])

    // 6. Genuine healthy Desktop with matching actual disk version 0.3.0-rc.5 -> PASSES, clears pending & promotes!
    behavior = 'healthy'
    await seedPendingB()
    diskVersion = '0.3.0-rc.5'
    mgr.getStatus = origGetStatus
    const rHealthy = await mgr.startInstance('desk-main', { dryRun: false, healthTimeoutMs: 400 })
    assert.equal(rHealthy.ok, true, `healthy Desktop should succeed: ${JSON.stringify(rHealthy)}`)
    assert.equal(rHealthy.firstStartVerified, true)
    assert.equal(rHealthy.verificationState, 'verified_running')
    instl = (await mgr.resolveTargetInstance('desk-main')).installation
    assert.equal(instl.pendingVerification, null)
    assert.deepEqual(instl.healthyVersions, ['0.3.0-rc.4', '0.3.0-rc.5'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[R3-02] Desktop rollback restores fixed artifact A, verifies independent disk version & config order, and refuses to forge recovery when rollback fails or is unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-r3-02-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'desktop')
    await mkdir(join(profileDir, 'sessions'), { recursive: true })
    await writeFile(join(profileDir, 'package.json'), '{"name":"desktop"}\n')
    await writeFile(join(profileDir, 'cordis.patch.yml'), '# desktop-config-A\n')
    await writeFile(join(profileDir, 'sessions', 'keep.db'), 'USER_DATA_SAFE')

    let diskVersion = '0.3.0-rc.4'
    let runningPid = 55001
    let rollbackMode = 'real_restore' // 'real_restore' | 'installer_fails' | 'installer_lies_disk_still_B' | 'restored_A_crashes'
    const timeline = []

    const platform = createPlatformAdapter({
      platform: 'win32',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async readInstalledDshVersion() { return diskVersion },
      async detectExistingInstallations() {
        return [{
          kind: 'desktop',
          source: 'managed',
          version: diskVersion,
          installDir: join(dir, 'desktop'),
          executablePath: join(dir, 'desktop', 'DeepSeek Harness.exe'),
          cliPath: join(dir, 'desktop', 'dsh.cmd'),
        }]
      },
      async installDshDesktop({ version }) {
        timeline.push(`installDesktop:${version}`)
        if (version === '0.3.0-rc.5') {
          diskVersion = '0.3.0-rc.5'
          await writeFile(join(profileDir, 'cordis.patch.yml'), '# desktop-config-B-incompatible\n')
          return { ok: true, version: '0.3.0-rc.5' }
        }
        if (version === '0.3.0-rc.4') {
          if (rollbackMode === 'installer_fails') {
            return { ok: false, code: 'DESKTOP_VERSION_MISMATCH', message: 'Pinned Desktop A installer unavailable' }
          }
          if (rollbackMode === 'installer_lies_disk_still_B') {
            // Installer returned ok:true, but disk STILL holds 0.3.0-rc.5!
            return { ok: true, version: '0.3.0-rc.4' }
          }
          diskVersion = '0.3.0-rc.4'
          return { ok: true, version: '0.3.0-rc.4' }
        }
        return { ok: false, code: 'UNKNOWN_VERSION', message: `Unexpected ${version}` }
      },
      async stopInstance() {
        timeline.push(`stop:${diskVersion}`)
        runningPid = null
        return { ok: true }
      },
      async startInstance() {
        const cfg = (await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8')).trim()
        timeline.push(`start:${diskVersion}:${cfg}`)
        if (diskVersion === '0.3.0-rc.5') {
          return { ok: false, code: 'START_FAILED_IMMEDIATELY', message: 'Desktop B crashed on boot' }
        }
        if (cfg.includes('config-B')) {
          return { ok: false, code: 'INCOMPATIBLE_CONFIG', message: 'Desktop A cannot read B config' }
        }
        if (rollbackMode === 'restored_A_crashes') {
          runningPid = null
          return { ok: true, pid: 55099 } // exits immediately -> inspectProcess returns dead!
        }
        runningPid = 55002
        return { ok: true, pid: runningPid, commandHint: 'DeepSeek Harness.exe' }
      },
      async inspectProcess(pid) {
        if (pid === runningPid && runningPid !== null) {
          return {
            pid,
            alive: true,
            executablePath: join(dir, 'desktop', 'DeepSeek Harness.exe'),
            commandLine: `"${join(dir, 'desktop', 'DeepSeek Harness.exe')}"`,
          }
        }
        return { pid, alive: false, executablePath: '', commandLine: '' }
      },
      async discoverOwnedProcess() { return null },
    })

    const mgr = new GatewayManager({ stateDir, platformAdapter: platform })
    await mgr.init()
    await mgr.registerInstance({
      id: 'desk-main',
      mode: 'desktop',
      source: 'managed',
      profileName: 'desktop',
      dshHome,
      installDir: join(dir, 'desktop'),
      executablePath: join(dir, 'desktop', 'DeepSeek Harness.exe'),
      cliPath: join(dir, 'desktop', 'dsh.cmd'),
      version: '0.3.0-rc.4',
      desiredState: 'running',
    })
    await mgr._commitHealthyVersion((await mgr.resolveTargetInstance('desk-main')).installation.id, '0.3.0-rc.4')
    await mgr.store.mutateRegistry(reg => {
      reg.instances['desk-main'].runtimeMeta.lastPid = 55001
      return reg
    })

    // Case 1 (Online upgrade rollback succeeds legitimately): stops B -> reinstalls A -> verifies disk=A -> restores config -> starts A healthy
    timeline.length = 0
    rollbackMode = 'real_restore'
    const upgOkRb = await mgr.applyDshVersionOperation({
      operation: 'upgrade',
      instanceId: 'desk-main',
      targetVersion: '0.3.0-rc.5',
      confirmed: true,
      healthTimeoutMs: 300,
    })
    assert.equal(upgOkRb.ok, false, 'failed Desktop upgrade must remain ok:false even after clean recovery')
    assert.equal(upgOkRb.transaction.status, 'rolled_back')
    assert.equal(diskVersion, '0.3.0-rc.4')
    assert.equal((await mgr.resolveTargetInstance('desk-main')).installation.version, '0.3.0-rc.4')
    assert.equal(await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8'), '# desktop-config-A\n')
    assert.equal(await readFile(join(profileDir, 'sessions', 'keep.db'), 'utf8'), 'USER_DATA_SAFE')
    assert.ok(timeline.includes('installDesktop:0.3.0-rc.4'), 'Desktop rollback MUST invoke real installer for old version A')
    assert.ok(timeline.indexOf('installDesktop:0.3.0-rc.4') < timeline.lastIndexOf('start:0.3.0-rc.4:# desktop-config-A'))

    // Case 2 (Online upgrade rollback FAILS because Desktop A installer is unavailable) -> MUST report RECOVERY_FAILED and MUST NOT forge registry back to A!
    rollbackMode = 'installer_fails'
    const upgFailRb = await mgr.applyDshVersionOperation({
      operation: 'upgrade',
      instanceId: 'desk-main',
      targetVersion: '0.3.0-rc.5',
      confirmed: true,
      healthTimeoutMs: 300,
    })
    assert.equal(upgFailRb.ok, false)
    assert.equal(upgFailRb.code, 'RECOVERY_FAILED')
    assert.equal(upgFailRb.transaction.status, 'failed_recovery')
    assert.equal(diskVersion, '0.3.0-rc.5')
    assert.equal((await mgr.resolveTargetInstance('desk-main')).installation.version, '0.3.0-rc.5', 'MUST NOT forge registry version back to A when disk is still B')

    // Reset back to healthy stopped A for stopped first-start tests!
    diskVersion = '0.3.0-rc.4'
    runningPid = null
    await writeFile(join(profileDir, 'cordis.patch.yml'), '# desktop-config-A\n')
    await mgr.store.mutateRegistry(reg => {
      const instl = Object.values(reg.installations)[0]
      instl.version = '0.3.0-rc.4'
      instl.healthyVersions = ['0.3.0-rc.4']
      instl.pendingVerification = null
      reg.instances['desk-main'].desiredState = 'stopped'
      reg.instances['desk-main'].runtimeMeta.lastPid = null
      return reg
    })

    // Case 3 (Stopped upgrade -> first start B fails -> installer lies & leaves disk=B) -> MUST fail recovery & NOT forge registry!
    const upgStopped = await runCliCommand(['dsh', 'upgrade', '--instance', 'desk-main', '--version', '0.3.0-rc.5', '--json'], { manager: mgr })
    assert.equal(upgStopped.exitCode, 0)
    rollbackMode = 'installer_lies_disk_still_B'
    const firstLie = await mgr.startInstance('desk-main', { dryRun: false, healthTimeoutMs: 300 })
    assert.equal(firstLie.ok, false)
    assert.equal(firstLie.code, 'FIRST_START_RECOVERY_FAILED')
    assert.equal(firstLie.outcome, 'recovery_failed')
    assert.equal(diskVersion, '0.3.0-rc.5')
    assert.equal((await mgr.resolveTargetInstance('desk-main')).installation.version, '0.3.0-rc.5', 'MUST NOT forge registry version when disk still holds B')

    // Case 4 (Stopped upgrade -> first start B fails -> restores disk=A, BUT A crashes!) -> MUST report recovery_failed (NEVER rolled_back_recovered!)
    diskVersion = '0.3.0-rc.4'
    runningPid = null
    await writeFile(join(profileDir, 'cordis.patch.yml'), '# desktop-config-A\n')
    await mgr.store.mutateRegistry(reg => {
      const instl = Object.values(reg.installations)[0]
      instl.version = '0.3.0-rc.4'
      instl.healthyVersions = ['0.3.0-rc.4']
      instl.pendingVerification = null
      reg.instances['desk-main'].desiredState = 'stopped'
      return reg
    })
    await runCliCommand(['dsh', 'upgrade', '--instance', 'desk-main', '--version', '0.3.0-rc.5', '--json'], { manager: mgr })
    rollbackMode = 'restored_A_crashes'
    const firstCrashA = await mgr.startInstance('desk-main', { dryRun: false, healthTimeoutMs: 250 })
    assert.equal(firstCrashA.ok, false)
    assert.equal(firstCrashA.code, 'FIRST_START_RECOVERY_FAILED')
    assert.equal(firstCrashA.outcome, 'recovery_failed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[R3-03] Runtime verify exception enters unified single-attempt recovery (B throws -> recovers A; A also throws -> recovery_failed; no A -> no_recovery_point)', async () => {
  const rp = { spec: `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_A}.tar.gz`, sha: SHA_A, version: '0.1.0', artifactKey: `sha:${SHA_A}` }
  const specB = `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_B}.tar.gz`

  // Case 1: B verification throws -> recovers immutable A once -> A verifies ok -> task failed + rolled_back_recovered
  {
    const calls = []
    let t = { taskId: 't1', kind: 'gateway_self_update', status: 'queued', instanceId: 'i', logs: [], payload: { action: 'update', spec: specB } }
    const m = {
      store: { getTask: async () => structuredClone(t), updateTask: async (_, fn) => { t = fn(structuredClone(t)); return t }, appendEvent: async () => {} },
      getStatus: async () => ({ status: { healthState: 'healthy', underlyingHealthState: 'healthy' } }),
      getVerifiedPluginRecoveryPoint: async () => rp,
      manageXiaoxingPlugin: async ({ action, spec, allowRefreshPinned }) => {
        calls.push(`${action}:${spec}:refresh=${Boolean(allowRefreshPinned)}`)
        return { ok: true, result: { spec } }
      },
      restartInstance: async (_id, opts) => {
        assert.equal(opts.skipPluginAutoUpdate, true, 'must forbid pre-start auto-update during self-update & recovery')
        return { ok: true }
      },
      verifyGatewayRuntimeEvidence: async (_id, { expectedSpec }) => {
        if (expectedSpec === specB) throw new Error('EIO reading receipt for B')
        return { ok: true, checks: { installRecord: { ok: true }, artifactIdentity: { ok: true, installedVersion: '0.1.0' }, hostReady: { ok: true }, gatewayLoaded: { ok: true } } }
      },
    }
    const r = await executeOneShotTask({ manager: m, taskId: 't1', delayMs: 0 })
    assert.equal(r.ok, false)
    assert.equal(t.status, 'failed')
    assert.equal(t.result.ok, false)
    assert.equal(t.result.outcome, 'rolled_back_recovered')
    assert.equal(t.stages.verify.status, 'failed')
    assert.match(t.stages.verify.detail, /EIO reading receipt for B/)
    assert.equal(t.stages.recovery.status, 'ok')
    assert.equal(t.checkpoint.recoveryAttempts, 1)
    assert.deepEqual(calls, [`update:${specB}:refresh=false`, `rollback:${rp.spec}:refresh=false`])
  }

  // Case 2: BOTH B and A verification throw -> settles recovery_failed without recursive retry!
  {
    const calls = []
    let t = { taskId: 't2', kind: 'gateway_self_update', status: 'queued', instanceId: 'i', logs: [], payload: { action: 'update', spec: specB } }
    const m = {
      store: { getTask: async () => structuredClone(t), updateTask: async (_, fn) => { t = fn(structuredClone(t)); return t }, appendEvent: async () => {} },
      getStatus: async () => ({ status: { healthState: 'healthy', underlyingHealthState: 'healthy' } }),
      getVerifiedPluginRecoveryPoint: async () => rp,
      manageXiaoxingPlugin: async ({ action, spec }) => { calls.push(`${action}:${spec}`); return { ok: true, result: { spec } } },
      restartInstance: async () => ({ ok: true }),
      verifyGatewayRuntimeEvidence: async () => { throw new Error('persistent verify error') },
    }
    const r = await executeOneShotTask({ manager: m, taskId: 't2', delayMs: 0 })
    assert.equal(r.ok, false)
    assert.equal(t.status, 'failed')
    assert.equal(t.result.ok, false)
    assert.equal(t.result.outcome, 'recovery_failed')
    assert.equal(t.checkpoint.recoveryAttempts, 1, 'must NEVER recursively retry recovery')
    assert.equal(calls.length, 2)
  }

  // Case 3: B verification throws and NO verified A exists -> no_recovery_point!
  {
    let t = { taskId: 't3', kind: 'gateway_self_update', status: 'queued', instanceId: 'i', logs: [], payload: { action: 'update', spec: specB } }
    const m = {
      store: { getTask: async () => structuredClone(t), updateTask: async (_, fn) => { t = fn(structuredClone(t)); return t }, appendEvent: async () => {} },
      getStatus: async () => ({ status: { healthState: 'healthy', underlyingHealthState: 'healthy' } }),
      getVerifiedPluginRecoveryPoint: async () => null,
      manageXiaoxingPlugin: async ({ spec }) => ({ ok: true, result: { spec } }),
      restartInstance: async () => ({ ok: true }),
      verifyGatewayRuntimeEvidence: async () => { throw new Error('verify boom') },
    }
    const r = await executeOneShotTask({ manager: m, taskId: 't3', delayMs: 0 })
    assert.equal(r.ok, false)
    assert.equal(t.status, 'failed')
    assert.equal(t.result.ok, false)
    assert.equal(t.result.outcome, 'no_recovery_point')
    assert.equal(t.checkpoint.recoveryAttempts, 0)
  }
})

test('[R3-04] Artifact verification uses independent module content fingerprint & commit metadata (rejects Profile=B when actual loaded/disk module is same-version A)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-r3-04-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    const gwModDir = join(profileDir, 'node_modules', '@xiaoxing', 'gateway')
    const altLoadedDirA = join(dir, 'loaded-copy-A')
    await mkdir(gwModDir, { recursive: true })
    await mkdir(altLoadedDirA, { recursive: true })

    const specB = `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_B}.tar.gz`

    // Write same-version A code into altLoadedDirA
    await writeFile(join(altLoadedDirA, 'package.json'), JSON.stringify({ name: '@xiaoxing/gateway', version: '0.1.0', gitHead: SHA_A }) + '\n')
    await writeFile(join(altLoadedDirA, 'index.js'), '// build A\nexport const BUILD = "A"\n')
    const fpA = await computeSimpleFingerprint(altLoadedDirA)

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
      httpProbe: async () => ({ reachable: true, statusCode: 401, dshSignature: true, latencyMs: 4 }),
    })
    await mgr.init()
    await mgr.registerInstance({
      id: 'web-fp',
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
      reg.instances['web-fp'].runtimeMeta.lastPid = process.pid
      return reg
    })

    const launchAt = new Date().toISOString()

    // Case 1: Profile package.json points to B, disk has B (with gitHead B), BUT running Host actually loaded same-version A (PID/nonce/time ALL valid!) -> MUST REJECT!
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'web', dependencies: { '@xiaoxing/gateway': specB } }) + '\n')
    await writeFile(join(gwModDir, 'package.json'), JSON.stringify({ name: '@xiaoxing/gateway', version: '0.1.0', gitHead: SHA_B }) + '\n')
    await writeFile(join(gwModDir, 'index.js'), '// build B\nexport const BUILD = "B"\n')
    const fpB = await computeSimpleFingerprint(gwModDir)
    assert.notEqual(fpA, fpB)

    await writeBootReceipt(stateDir, 'web-fp', {
      schemaVersion: 1,
      instanceId: 'web-fp',
      profile: 'web',
      profileDir,
      pid: process.pid,
      bootedAt: new Date().toISOString(),
      bootNonce: 'nonce-r3-04',
      gatewayVersion: '0.1.0',
      moduleFingerprint: fpA, // Host actually loaded A!
      moduleCommitSha: SHA_A,
      gatewayLoaded: true,
    })
    const evMismatchLoaded = await mgr.verifyGatewayRuntimeEvidence('web-fp', {
      expectedSpec: specB,
      expectedVersion: '0.1.0',
      expectedSha: SHA_B,
      expectedBootNonce: 'nonce-r3-04',
      launchStartedAt: launchAt,
    })
    assert.equal(evMismatchLoaded.ok, false, 'Profile=B with loaded same-version A MUST be rejected')
    assert.equal(evMismatchLoaded.checks.gatewayLoaded.ok, false)

    // Case 2: Profile package.json points to B, disk module has NO gitHead and NO pnpm-lock.yaml (insufficient independent commit proof!) -> MUST reject as unverified!
    await writeFile(join(gwModDir, 'package.json'), JSON.stringify({ name: '@xiaoxing/gateway', version: '0.1.0' }) + '\n')
    await writeFile(join(gwModDir, 'index.js'), '// build A pretending to be B\nexport const BUILD = "A"\n')
    const fpNoMeta = await computeSimpleFingerprint(gwModDir)
    await writeBootReceipt(stateDir, 'web-fp', {
      schemaVersion: 1,
      instanceId: 'web-fp',
      profile: 'web',
      profileDir,
      pid: process.pid,
      bootedAt: new Date().toISOString(),
      bootNonce: 'nonce-r3-04',
      gatewayVersion: '0.1.0',
      moduleFingerprint: fpNoMeta,
      gatewayLoaded: true,
    })
    const evInsufficient = await mgr.verifyGatewayRuntimeEvidence('web-fp', {
      expectedSpec: specB,
      expectedVersion: '0.1.0',
      expectedSha: SHA_B,
      expectedBootNonce: 'nonce-r3-04',
      launchStartedAt: launchAt,
    })
    assert.equal(evInsufficient.ok, false, 'without independent commit proof beyond profile package.json, same-version SHA must be unverified')
    assert.equal(evInsufficient.checks.artifactIdentity.ok, false)

    // Case 3: Profile points to B AND independent pnpm-lock.yaml proves resolved tarball SHA_B AND loaded moduleFingerprint === disk fpB -> PASSES!
    await writeFile(join(gwModDir, 'index.js'), '// real build B\nexport const BUILD = "B"\n')
    await writeFile(join(profileDir, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      "      '@xiaoxing/gateway':",
      `        specifier: ${specB}`,
      `        version: ${specB}`,
      '',
    ].join('\n'))
    const fpRealB = await computeSimpleFingerprint(gwModDir)
    await writeBootReceipt(stateDir, 'web-fp', {
      schemaVersion: 1,
      instanceId: 'web-fp',
      profile: 'web',
      profileDir,
      pid: process.pid,
      bootedAt: new Date().toISOString(),
      bootNonce: 'nonce-r3-04',
      gatewayVersion: '0.1.0',
      moduleFingerprint: fpRealB,
      gatewayLoaded: true,
    })
    const evValidB = await mgr.verifyGatewayRuntimeEvidence('web-fp', {
      expectedSpec: specB,
      expectedVersion: '0.1.0',
      expectedSha: SHA_B,
      expectedBootNonce: 'nonce-r3-04',
      launchStartedAt: launchAt,
    })
    assert.equal(evValidB.ok, true, `valid independent lockfile + content fingerprint should pass: ${JSON.stringify(evValidB)}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[R3-05] Reentry from `installing` checkpoint inspects real disk first (B skips install, A installs fixed target, partial/corrupt recovers without duplicate install)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-r3-05-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    const gwModDir = join(profileDir, 'node_modules', '@xiaoxing', 'gateway')
    await mkdir(gwModDir, { recursive: true })

    const specA = `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_A}.tar.gz`
    const specB = `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_B}.tar.gz`
    const mutableMain = 'https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/refs/heads/main.tar.gz'

    const cliCalls = []
    let runningPid = process.pid

    const writeDiskArtifact = async (spec, sha, tag) => {
      await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'web', dependencies: { '@xiaoxing/gateway': spec } }) + '\n')
      await writeFile(join(gwModDir, 'package.json'), JSON.stringify({ name: '@xiaoxing/gateway', version: '0.1.0', gitHead: sha }) + '\n')
      await writeFile(join(gwModDir, 'index.js'), `// build ${tag}\nexport const BUILD = "${tag}"\n`)
    }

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
        runningPid = process.pid
        const modPkg = JSON.parse(await readFile(join(gwModDir, 'package.json'), 'utf8'))
        const fp = await computeSimpleFingerprint(gwModDir)
        await writeBootReceipt(stateDir, 'web-re', {
          schemaVersion: 1,
          instanceId: 'web-re',
          profile: 'web',
          profileDir,
          pid: runningPid,
          bootedAt: new Date().toISOString(),
          bootNonce: opts.bootNonce ?? null,
          gatewayVersion: modPkg.version,
          moduleFingerprint: fp,
          moduleCommitSha: modPkg.gitHead ?? null,
          gatewayLoaded: true,
        })
        return { ok: true, pid: runningPid, bootNonce: opts.bootNonce ?? null, commandHint: '--profile web' }
      },
      async runDshPluginCli(_instl, _prof, args) {
        cliCalls.push(args[1])
        if (args[1] === specB) await writeDiskArtifact(specB, SHA_B, 'B')
        else if (args[1] === specA) await writeDiskArtifact(specA, SHA_A, 'A')
        return { ok: true, exitCode: 0 }
      },
    })

    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => runningPid
        ? { reachable: true, statusCode: 401, dshSignature: true, latencyMs: 4 }
        : { reachable: false, statusCode: null, error: 'ECONNREFUSED' },
      // If anyone illegally re-resolves mutable main on reentry, remote now points to SHA_C!
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => `003f${SHA_C} refs/heads/main\n` }),
      spawnRunner: () => ({ pid: null }),
    })
    await mgr.init()
    await mgr.registerInstance({
      id: 'web-re',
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
    await writeDiskArtifact(specA, SHA_A, 'A')
    const fpA = await computeSimpleFingerprint(gwModDir)
    const rpA = { spec: specA, sha: SHA_A, version: '0.1.0', fingerprint: fpA, artifactKey: `sha:${SHA_A}` }

    // Case 1: Disk ALREADY has B when interrupted in `installing` -> MUST NOT reinstall B, goes straight to restart & verify!
    cliCalls.length = 0
    await writeDiskArtifact(specB, SHA_B, 'B')
    const tDiskB = await mgr.store.createTask({
      kind: 'gateway_self_update',
      instanceId: 'web-re',
      payload: { action: 'update', spec: mutableMain, restartAfter: true },
    })
    await mgr.store.updateTask(tDiskB.taskId, tk => {
      tk.status = 'running'
      tk.holderPid = 99999999
      tk.checkpoint = {
        phase: 'installing',
        recoveryPoint: rpA,
        previousRunningState: { wasRunning: true, desiredState: 'running' },
        targetSpec: specB,
        targetSha: SHA_B,
        targetVersion: '0.1.0',
        installApplied: false,
        recoveryAttempts: 0,
        maxRecoveryAttempts: 1,
      }
      return tk
    })
    const rDiskB = await executeOneShotTask({ taskId: tDiskB.taskId, manager: mgr, delayMs: 0 })
    assert.equal(rDiskB.ok, true, `disk=B reentry should verify and succeed: ${JSON.stringify(rDiskB.task)}`)
    assert.deepEqual(cliCalls, [], 'disk already holds B -> MUST NOT call install again')
    assert.equal(rDiskB.task.stages.install.status, 'skipped')

    // Case 2: Disk STILL holds intact A -> installs FIXED targetSpec (specB, NEVER mutable SHA_C!) and succeeds!
    cliCalls.length = 0
    await writeDiskArtifact(specA, SHA_A, 'A')
    const tDiskA = await mgr.store.createTask({
      kind: 'gateway_self_update',
      instanceId: 'web-re',
      payload: { action: 'update', spec: mutableMain, restartAfter: true },
    })
    await mgr.store.updateTask(tDiskA.taskId, tk => {
      tk.status = 'running'
      tk.holderPid = 99999999
      tk.checkpoint = {
        phase: 'installing',
        recoveryPoint: rpA,
        previousRunningState: { wasRunning: true, desiredState: 'running' },
        targetSpec: specB,
        targetSha: SHA_B,
        targetVersion: '0.1.0',
        installApplied: false,
        recoveryAttempts: 0,
        maxRecoveryAttempts: 1,
      }
      return tk
    })
    const rDiskA = await executeOneShotTask({ taskId: tDiskA.taskId, manager: mgr, delayMs: 0 })
    assert.equal(rDiskA.ok, true, `disk=A reentry should install fixed target B: ${JSON.stringify(rDiskA.task)}`)
    assert.deepEqual(cliCalls, [specB], 'must install pre-pinned targetSpec B, never re-resolve mutable main to C')

    // Case 3: Partial/corrupt disk (profile package.json truncated!) -> refuses duplicate install of B and recovers A!
    cliCalls.length = 0
    await writeFile(join(profileDir, 'package.json'), '{corrupted-partial-write')
    const tCorrupt = await mgr.store.createTask({
      kind: 'gateway_self_update',
      instanceId: 'web-re',
      payload: { action: 'update', spec: specB, restartAfter: true },
    })
    await mgr.store.updateTask(tCorrupt.taskId, tk => {
      tk.status = 'running'
      tk.holderPid = 99999999
      tk.checkpoint = {
        phase: 'installing',
        recoveryPoint: rpA,
        previousRunningState: { wasRunning: true, desiredState: 'running' },
        targetSpec: specB,
        targetSha: SHA_B,
        targetVersion: '0.1.0',
        installApplied: false,
        recoveryAttempts: 0,
        maxRecoveryAttempts: 1,
      }
      return tk
    })
    const rCorrupt = await executeOneShotTask({ taskId: tCorrupt.taskId, manager: mgr, delayMs: 0 })
    assert.equal(rCorrupt.ok, false)
    assert.equal(rCorrupt.task.status, 'failed')
    assert.equal(rCorrupt.task.result.ok, false)
    assert.equal(rCorrupt.task.result.outcome, 'rolled_back_recovered')
    assert.deepEqual(cliCalls, [specA], 'partial/corrupt disk must NOT reinstall B; must recover A directly')

    // Case 4: Reentry count exceeds maxReentries -> refuses retry/install/rollback and settles recovery_failed!
    cliCalls.length = 0
    const tReCap = await mgr.store.createTask({
      kind: 'gateway_self_update',
      instanceId: 'web-re',
      payload: { action: 'update', spec: specB, restartAfter: true },
    })
    await mgr.store.updateTask(tReCap.taskId, tk => {
      tk.status = 'running'
      tk.holderPid = 99999999
      tk.checkpoint = {
        phase: 'installing',
        recoveryPoint: rpA,
        targetSpec: specB,
        targetSha: SHA_B,
        installApplied: false,
        recoveryAttempts: 0,
        maxRecoveryAttempts: 1,
        reentryCount: 2,
        maxReentries: 2,
      }
      return tk
    })
    const rReCap = await executeOneShotTask({ taskId: tReCap.taskId, manager: mgr, delayMs: 0 })
    assert.equal(rReCap.ok, false)
    assert.equal(rReCap.task.result.outcome, 'recovery_failed')
    assert.deepEqual(cliCalls, [], 'exceeded reentry cap must NOT re-install or rollback')

    // Case 5: Interrupted DURING recovery (`phase: 'recovering'`) -> refuses infinite rollback loop!
    cliCalls.length = 0
    const tRecInt = await mgr.store.createTask({
      kind: 'gateway_self_update',
      instanceId: 'web-re',
      payload: { action: 'update', spec: specB, restartAfter: true },
    })
    await mgr.store.updateTask(tRecInt.taskId, tk => {
      tk.status = 'running'
      tk.holderPid = 99999999
      tk.checkpoint = {
        phase: 'recovering',
        recoveryPoint: rpA,
        targetSpec: specB,
        targetSha: SHA_B,
        installApplied: true,
        recoveryAttempts: 1,
        maxRecoveryAttempts: 1,
      }
      return tk
    })
    const rRecInt = await executeOneShotTask({ taskId: tRecInt.taskId, manager: mgr, delayMs: 0 })
    assert.equal(rRecInt.ok, false)
    assert.equal(rRecInt.task.result.outcome, 'recovery_failed')
    assert.deepEqual(cliCalls, [], 'interrupted recovery must NEVER loop rollback')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[R3-06] Legacy `verifiedAt`-only plugin records are preserved as unverified and skipped for rollback (with and without history[])', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-r3-06-'))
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
      async runDshPluginCli(_instl, prof, args) {
        addSpecs.push(args[1])
        await writeFile(join(prof.profileDir, 'package.json'), JSON.stringify({
          name: 'web',
          dependencies: { '@xiaoxing/persona-manager': args[1] },
        }) + '\n')
        return { ok: true, exitCode: 0 }
      },
    })
    const mgr = new GatewayManager({ stateDir, platformAdapter: platform })
    await mgr.init()
    await mgr.registerInstance({
      id: 'web-hist',
      mode: 'web',
      source: 'managed',
      profileName: 'web',
      dshHome,
      installDir: dir,
      executablePath: join(dir, 'dsh'),
      cliPath: join(dir, 'dsh'),
      version: '0.3.0-rc.5',
      port: 3480,
      desiredState: 'stopped',
    })

    // Format 1 (WITH history[]): A runtime-verified, legacy B (only old install-time verifiedAt, NO status), C failed -> rollback MUST skip legacy B and pick A!
    await mgr.store.mutateRegistry(reg => {
      const prof = Object.values(reg.profiles)[0]
      prof.managedPlugins['@xiaoxing/persona-manager'] = {
        spec: specC,
        sha: SHA_C,
        artifactKey: `sha:${SHA_C}`,
        status: 'failed',
        verifiedAt: null,
        history: [
          { spec: specA, sha: SHA_A, artifactKey: `sha:${SHA_A}`, status: 'verified', verifiedAt: '2026-12-23T01:00:00.000Z', verificationSource: 'runtime' },
          // Legacy Round-1 entry written at install time with `verifiedAt` and NO `status`!
          { spec: specB, sha: SHA_B, artifactKey: `sha:${SHA_B}`, verifiedAt: '2026-12-23T02:00:00.000Z', installedAt: '2026-12-23T02:00:00.000Z' },
          { spec: specC, sha: SHA_C, artifactKey: `sha:${SHA_C}`, status: 'failed', verifiedAt: null, failedAt: '2026-12-23T03:00:00.000Z' },
        ],
      }
      return reg
    })
    const rpWithHist = await mgr.getVerifiedPluginRecoveryPoint('web-hist', '@xiaoxing/persona-manager', { excludeArtifactKeys: [`sha:${SHA_C}`] })
    assert.equal(rpWithHist?.spec, specA, 'must skip legacy verifiedAt-only B and select truly runtime-verified A')

    addSpecs.length = 0
    const rb1 = await mgr.manageXiaoxingPlugin({ action: 'rollback', packageName: '@xiaoxing/persona-manager', instanceId: 'web-hist' })
    assert.equal(rb1.ok, true)
    assert.equal(addSpecs.at(-1), specA)

    // Format 2 (WITHOUT history[]): legacy single record with ONLY install-time verifiedAt -> MUST NOT be trusted for auto-rollback, and preserved as legacy_unverified!
    await mgr.store.mutateRegistry(reg => {
      const prof = Object.values(reg.profiles)[0]
      prof.managedPlugins['@xiaoxing/persona-manager'] = {
        spec: specB,
        sha: SHA_B,
        verifiedAt: '2026-12-23T02:00:00.000Z',
        updatedAt: '2026-12-23T02:00:00.000Z',
      }
      return reg
    })
    const rpLegacyOnly = await mgr.getVerifiedPluginRecoveryPoint('web-hist', '@xiaoxing/persona-manager')
    assert.equal(rpLegacyOnly, null, 'legacy verifiedAt-only record without history[] must NOT be trusted as recovery point')

    // Installing C preserves legacy B in history[] marked `legacy_unverified` (NOT promoted to verified!)
    await mgr.manageXiaoxingPlugin({ action: 'update', packageName: '@xiaoxing/persona-manager', spec: specC, instanceId: 'web-hist' })
    const profAfter = (await mgr.resolveTargetInstance('web-hist')).profile
    const histB = profAfter.managedPlugins['@xiaoxing/persona-manager'].history.find(h => h.sha === SHA_B)
    assert.ok(histB, 'legacy B entry must be preserved in history')
    assert.equal(histB.status, 'legacy_unverified')
    assert.equal(histB.verifiedAt, null)

    // Default rollback from C MUST refuse because NO runtime-verified candidate exists!
    await assert.rejects(
      () => mgr.manageXiaoxingPlugin({ action: 'rollback', packageName: '@xiaoxing/persona-manager', instanceId: 'web-hist' }),
      err => err.code === 'NO_ROLLBACK_ARTIFACT',
    )

    // Re-verifying B with genuine runtime evidence promotes B and allows rollback!
    await mgr.markPluginArtifactVerification('web-hist', '@xiaoxing/persona-manager', { spec: specB, sha: SHA_B, status: 'verified' })
    const rpAfterReverify = await mgr.getVerifiedPluginRecoveryPoint('web-hist', '@xiaoxing/persona-manager', { excludeArtifactKeys: [`sha:${SHA_C}`] })
    assert.equal(rpAfterReverify?.spec, specB)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[R3-07] Passive getStatus & re-run setup never promote unverified registry version or clear pendingVerification (including shared installation sibling query)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-r3-07-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profA = join(dshHome, 'profiles', 'web-a')
    const profB = join(dshHome, 'profiles', 'web-b')
    await mkdir(profA, { recursive: true })
    await mkdir(profB, { recursive: true })
    await writeFile(join(profA, 'package.json'), '{"name":"web-a"}\n')
    await writeFile(join(profB, 'package.json'), '{"name":"web-b"}\n')

    const pidA = 88001
    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async installDshWeb({ installDir, version }) {
        const exe = join(installDir, 'node_modules', '.bin', 'dsh')
        return { ok: true, installDir, executablePath: exe, cliPath: exe, version }
      },
      async inspectProcess(pid) {
        return pid === pidA
          ? { pid, alive: true, executablePath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'), commandLine: 'dsh --profile web-a' }
          : { pid, alive: false, executablePath: '', commandLine: '' }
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
      executablePath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'),
      cliPath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'),
      version: '0.3.0-rc.4', port: 3480, desiredState: 'running',
    })
    await mgr.registerInstance({
      id: 'web-b', mode: 'web', source: 'managed', installationId: 'instl-shared',
      profileName: 'web-b', dshHome, installDir: join(dir, 'dsh-web'),
      executablePath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'),
      cliPath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'),
      version: '0.3.0-rc.4', port: 3481, desiredState: 'stopped',
    })
    await mgr.store.mutateRegistry(reg => {
      reg.installations['instl-shared'].healthyVersions = ['0.3.0-rc.4']
      reg.instances['web-a'].runtimeMeta.lastPid = pidA
      return reg
    })

    // Case 1: Old A process is still running healthy on web-a, while registry version is updated to B (e.g. re-run setup)
    //         and web-b has pendingVerification for B!
    await mgr.store.mutateRegistry(reg => {
      reg.installations['instl-shared'].version = '0.3.0-rc.9'
      reg.installations['instl-shared'].pendingVerification = {
        operation: 'upgrade',
        targetVersion: '0.3.0-rc.9',
        previousVersion: '0.3.0-rc.4',
        previousHealthyVersions: ['0.3.0-rc.4'],
        instanceId: 'web-b',
        attempts: 0,
        maxAttempts: 1,
      }
      return reg
    })

    // Querying status on healthy sibling web-a (running old A!) MUST update lastHealthyAt,
    // yet MUST NOT promote 0.3.0-rc.9 into healthyVersions or clear web-b's pendingVerification!
    const stA = await mgr.getStatus('web-a')
    assert.equal(stA.status.healthState, 'healthy')
    assert.ok(stA.instance.runtimeMeta.lastHealthyAt, 'ordinary status observation should still update lastHealthyAt')

    const regAfterStatus = await mgr.store.readRegistry()
    assert.deepEqual(regAfterStatus.installations['instl-shared'].healthyVersions, ['0.3.0-rc.4'], 'passive getStatus MUST NOT promote unverified registry version B')
    assert.ok(regAfterStatus.installations['instl-shared'].pendingVerification, 'passive sibling getStatus MUST NOT clear pendingVerification')

    // Case 2: Re-running setup(start:false) on web-a while old A runs, then querying status -> MUST still NOT promote new version!
    await mgr.bootstrapSetup({ mode: 'web', instanceId: 'web-a', profileName: 'web-a', version: '0.3.0-rc.10', dshHome, skipGateway: true, start: false })
    const stAfterSetup = await mgr.getStatus('web-a')
    assert.equal(stAfterSetup.status.healthState, 'healthy')
    const regAfterSetupStatus = await mgr.store.readRegistry()
    assert.ok(!regAfterSetupStatus.installations['instl-shared'].healthyVersions.includes('0.3.0-rc.10'), 'old A process status must NOT promote newly configured rc.10')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

let passed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS [reliability-audit-r3] ${name}`)
  } catch (error) {
    console.error(`FAIL [reliability-audit-r3] ${name}`)
    console.error(error)
    process.exit(1)
  }
}
console.log(`reliability-audit-r3.test.mjs: ${passed}/${tests.length} passed`)
