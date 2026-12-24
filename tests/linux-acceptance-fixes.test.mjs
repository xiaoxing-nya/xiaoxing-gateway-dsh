import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GatewayManager } from '../deploy/core/manager.mjs'
import { createPlatformAdapter, renderAutostartDefinition } from '../deploy/core/platform.mjs'
import { redactText } from '../deploy/core/redact.mjs'
import { computePackageContentFingerprint } from '../deploy/core/release.mjs'

const tests = []
const test = (name, fn) => tests.push({ name, fn })

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

test('[BUG-01] Linux systemd-user probes user D-Bus independently, avoids orphan units, rolls back failed writes, and returns persisted policy on failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-lin-bug01-'))
  try {
    const fakeHome = join(dir, 'home')
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const installDir = join(dir, 'dsh-web')
    const profileDir = join(dshHome, 'profiles', 'web-a')
    await mkdir(fakeHome, { recursive: true })
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), '{"name":"web-a"}\n')

    // Case 1: PID 1 systemd is `running`, yet `systemctl --user` fails with no user D-Bus (exact Ubuntu DevBox finding).
    const cmdLog = []
    const platformNoUserBus = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      homeDir: fakeHome,
      isElevated: false,
      async checkExecutableExists() { return true },
      execCmd(cmd, args) {
        cmdLog.push([cmd, ...args])
        if (cmd === 'systemctl' && args[0] === '--user' && args[1] === 'is-system-running') {
          return { status: 1, stdout: '', stderr: 'Failed to connect to bus: No medium found\n' }
        }
        if (cmd === 'systemctl' && args[0] === 'is-system-running') {
          return { status: 0, stdout: 'running\n', stderr: '' }
        }
        return { status: 1, stdout: '', stderr: 'unexpected call' }
      },
    })

    const caps = platformNoUserBus.getCapabilities()
    assert.equal(caps.systemdRunning, true, 'system PID 1 systemd is running')
    assert.equal(caps.systemdUserRunning, false, 'systemd --user D-Bus must be probed independently and report false')
    assert.equal(caps.autostart.web.crashRecoveryByScope.login.supported, false)
    assert.equal(caps.autostart.web.crashRecoveryByScope.boot.supported, true)

    const mgr = new GatewayManager({ stateDir, platformAdapter: platformNoUserBus })
    await mgr.init()
    await mgr.registerInstance({
      id: 'lin-web',
      mode: 'web',
      source: 'managed',
      profileName: 'web-a',
      dshHome,
      installDir,
      executablePath: join(installDir, 'node_modules', '.bin', 'dsh'),
      cliPath: join(installDir, 'node_modules', '.bin', 'dsh'),
      version: '0.3.0-rc.4',
      port: 3981,
    })

    const statusBefore = await mgr.getAutostartStatus('lin-web')
    assert.equal(statusBefore.live.managerKind, 'systemd-user')
    assert.equal(statusBefore.live.systemdRunning, false, 'autostart status must NOT claim systemdRunning=true for unavailable systemd-user')
    assert.equal(statusBefore.live.systemdSystemRunning, true)
    assert.equal(statusBefore.live.systemdUserRunning, false)
    assert.equal(statusBefore.live.verifiedLive, false, 'must NOT report verifiedLive=true when user D-Bus is unavailable')
    assert.equal(statusBefore.live.enabledLive, null)

    const enableRes = await mgr.configureAutostart('lin-web', { enabled: true, scope: 'login', crashRecovery: 'none' }, { dryRun: false })
    assert.equal(enableRes.ok, false)
    assert.equal(enableRes.code, 'SYSTEMD_OFFLINE', 'must return SYSTEMD_OFFLINE instead of SYSTEMCTL_FAILED')
    assert.equal(existsSync(enableRes.definition.targetPath), false, 'must NEVER leave an orphan .service unit file on disk')
    assert.equal(enableRes.policy.enabled, false, 'failed response policy must reflect persisted state (false), NOT preview true')
    assert.equal(enableRes.requestedPolicy.enabled, true)
    const regAfterFail = await mgr.store.readRegistry()
    assert.equal(regAfterFail.instances['lin-web'].autostartPolicy.enabled, false)

    // Case 2: systemd --user IS online, but `systemctl --user enable` fails -> newly created orphan `.service` MUST be rolled back!
    const unitPath = join(fakeHome, '.config', 'systemd', 'user', 'xiaoxing-dsh-lin-web.service')
    let failStep = 'enable'
    const platformFailEnable = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      homeDir: fakeHome,
      isElevated: false,
      execCmd(cmd, args) {
        if (cmd === 'systemctl' && args.includes('is-system-running')) {
          return { status: 0, stdout: 'running\n', stderr: '' }
        }
        if (cmd === 'systemctl' && args.includes('daemon-reload')) {
          return failStep === 'daemon-reload'
            ? { status: 1, stdout: '', stderr: 'daemon-reload denied' }
            : { status: 0, stdout: '', stderr: '' }
        }
        if (cmd === 'systemctl' && args.includes('enable')) {
          return failStep === 'enable'
            ? { status: 1, stdout: '', stderr: 'enable refused' }
            : { status: 0, stdout: '', stderr: '' }
        }
        return { status: 0, stdout: '', stderr: '' }
      },
    })
    const mgr2 = new GatewayManager({ stateDir, platformAdapter: platformFailEnable })
    const resFailEnable = await mgr2.configureAutostart('lin-web', { enabled: true, scope: 'login', crashRecovery: 'os-managed' }, { dryRun: false })
    assert.equal(resFailEnable.ok, false)
    assert.equal(resFailEnable.code, 'SYSTEMCTL_FAILED')
    assert.equal(existsSync(unitPath), false, 'failed systemctl enable must clean up newly created orphan .service file')
    assert.equal(resFailEnable.policy.enabled, false)

    // Case 3: Existing unit file before repair/update failure -> MUST restore previous file content instead of leaving corrupted write!
    await mkdir(join(fakeHome, '.config', 'systemd', 'user'), { recursive: true })
    await writeFile(unitPath, '# PREVIOUS_GOOD_UNIT\n', 'utf8')
    failStep = 'daemon-reload'
    const resFailReload = await mgr2.configureAutostart('lin-web', { enabled: true, scope: 'login', crashRecovery: 'os-managed' }, { dryRun: false })
    assert.equal(resFailReload.ok, false)
    assert.equal(resFailReload.code, 'SYSTEMCTL_FAILED')
    assert.equal(await readFile(unitPath, 'utf8'), '# PREVIOUS_GOOD_UNIT\n', 'existing unit file must be restored if daemon-reload fails')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[BUG-02] Custom-named Web profiles auto-initialize via official `--from-default-profile web --dump-config` before plugin install or start', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-lin-bug02-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const installDir = join(dir, 'dsh-web')
    const fakeDsh = join(installDir, 'node_modules', '.bin', 'dsh')
    await mkdir(join(installDir, 'node_modules', '.bin'), { recursive: true })
    await writeFile(fakeDsh, '#!/usr/bin/env sh\nexit 0\n', 'utf8')

    const callTrace = []
    let failInitFor = null
    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async installDshWeb({ installDir: targetDir, version }) {
        return { ok: true, installDir: targetDir, executablePath: fakeDsh, cliPath: fakeDsh, version }
      },
      execCmd(cmd, args) {
        if (cmd === fakeDsh && args.includes('--from-default-profile')) {
          const profName = args[args.indexOf('--profile') + 1]
          callTrace.push(`init:${profName}:${args.join(' ')}`)
          if (failInitFor === profName) {
            return { status: 1, stdout: '', stderr: `simulated template init error for ${profName}` }
          }
          const profDir = join(dshHome, 'profiles', profName)
          mkdirSync(profDir, { recursive: true })
          writeFileSync(join(profDir, 'package.json'), JSON.stringify({
            name: `dsh-profile-${profName}`,
            dependencies: { '@deepseek-ai/dsh-web-app': 'latest' },
          }) + '\n')
          return { status: 0, stdout: 'plugins: {}\n', stderr: '' }
        }
        return { status: 0, stdout: '', stderr: '' }
      },
      async runDshPluginCli(_instl, prof, args) {
        callTrace.push(`plugin:${prof.name}:${args.join(' ')}`)
        await mkdir(prof.profileDir, { recursive: true })
        await writeFile(join(prof.profileDir, 'package.json'), JSON.stringify({
          name: `dsh-profile-${prof.name}`,
          dependencies: { '@deepseek-ai/dsh-web-app': 'latest', '@xiaoxing/gateway': args[1] },
        }) + '\n')
        const modDir = join(prof.profileDir, 'node_modules', '@xiaoxing', 'gateway')
        await mkdir(modDir, { recursive: true })
        await writeFile(join(modDir, 'package.json'), JSON.stringify({ name: '@xiaoxing/gateway', version: '0.1.0', gitHead: SHA_A }) + '\n')
        return { ok: true, exitCode: 0 }
      },
      async startInstance(inst, _instl, prof) {
        callTrace.push(`start:${prof.name}`)
        return { ok: true, managedBy: 'direct-process', pid: process.pid, commandHint: `--profile ${prof.name}` }
      },
      async inspectProcess(pid) {
        return pid === process.pid
          ? { pid, alive: true, executablePath: fakeDsh, commandLine: `${fakeDsh} --profile web-b` }
          : { pid, alive: false, executablePath: '', commandLine: '' }
      },
    })

    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => ({ reachable: true, statusCode: 401, dshSignature: true, latencyMs: 5 }),
    })

    // 1. Dry-run preview includes init_web_profile step for custom profile `web-a`
    const dryRes = await mgr.bootstrapSetup({
      mode: 'web',
      instanceId: 'lin-web-a',
      profileName: 'web-a',
      dshHome,
      installDir,
      version: '0.3.0-rc.4',
      gatewaySpec: `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_A}.tar.gz`,
      dryRun: true,
    })
    assert.equal(dryRes.ok, true)
    assert.ok(dryRes.steps.some(s => s.step === 'init_web_profile' && s.profileName === 'web-a' && s.template === 'web'))

    // 2. Real bootstrapSetup initializes `web-a` with `--from-default-profile web --dump-config` BEFORE `dsh plugin add`!
    const setupRes = await mgr.bootstrapSetup({
      mode: 'web',
      instanceId: 'lin-web-a',
      profileName: 'web-a',
      dshHome,
      installDir,
      version: '0.3.0-rc.4',
      gatewaySpec: `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_A}.tar.gz`,
      dryRun: false,
    })
    assert.equal(setupRes.ok, true, JSON.stringify(setupRes))
    assert.equal(callTrace.length, 2)
    assert.ok(callTrace[0].startsWith('init:web-a:--profile web-a --from-default-profile web --dump-config'), `unexpected init call: ${callTrace[0]}`)
    assert.ok(callTrace[1].startsWith('plugin:web-a:add '), `plugin add must follow initWebProfile, got: ${callTrace[1]}`)

    // 3. Re-running bootstrapSetup once `web-a/package.json` exists MUST skip initWebProfile
    callTrace.length = 0
    const rerunRes = await mgr.bootstrapSetup({
      mode: 'web',
      instanceId: 'lin-web-a',
      profileName: 'web-a',
      dshHome,
      installDir,
      version: '0.3.0-rc.4',
      skipGateway: true,
      dryRun: false,
    })
    assert.equal(rerunRes.ok, true)
    assert.deepEqual(callTrace, [], 'already-initialized profile must skip initWebProfile')

    // 4. Default literal profile name `web` MUST skip initWebProfile
    const defaultRes = await mgr.bootstrapSetup({
      mode: 'web',
      instanceId: 'lin-web-default',
      profileName: 'web',
      dshHome,
      installDir,
      version: '0.3.0-rc.4',
      skipGateway: true,
      dryRun: false,
    })
    assert.equal(defaultRes.ok, true)
    assert.deepEqual(callTrace, [], 'default profile name "web" does not need --from-default-profile')

    // 5. `instance add --mode web --profile web-b` followed directly by `startInstance` (L4 Step 3 / W3 Step 5) auto-initializes `web-b` BEFORE starting!
    await mgr.registerInstance({
      id: 'lin-web-b',
      mode: 'web',
      source: 'managed',
      profileName: 'web-b',
      dshHome,
      installDir,
      executablePath: fakeDsh,
      cliPath: fakeDsh,
      version: '0.3.0-rc.4',
      port: 3982,
    })
    const startB = await mgr.startInstance('lin-web-b', { dryRun: false, waitForHealthy: false })
    assert.equal(startB.ok, true, JSON.stringify(startB))
    assert.equal(callTrace.length, 2)
    assert.ok(callTrace[0].startsWith('init:web-b:--profile web-b --from-default-profile web --dump-config'))
    assert.equal(callTrace[1], 'start:web-b')

    // 5b. Direct `manageXiaoxingPlugin` on a freshly registered custom web profile `web-c` also initializes web template first!
    callTrace.length = 0
    await mgr.registerInstance({
      id: 'lin-web-c',
      mode: 'web',
      source: 'managed',
      profileName: 'web-c',
      dshHome,
      installDir,
      executablePath: fakeDsh,
      cliPath: fakeDsh,
      version: '0.3.0-rc.4',
      port: 3983,
    })
    const plugC = await mgr.manageXiaoxingPlugin({
      action: 'install',
      packageName: '@xiaoxing/gateway',
      spec: `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_A}.tar.gz`,
      instanceId: 'lin-web-c',
    })
    assert.equal(plugC.ok, true, JSON.stringify(plugC))
    assert.equal(callTrace.length, 2)
    assert.ok(callTrace[0].startsWith('init:web-c:--profile web-c --from-default-profile web --dump-config'))
    assert.ok(callTrace[1].startsWith('plugin:web-c:add '))

    // 6. Failure in initWebProfile aborts bootstrapSetup cleanly without installing plugins into a broken profile!
    callTrace.length = 0
    failInitFor = 'web-bad'
    const badRes = await mgr.bootstrapSetup({
      mode: 'web',
      instanceId: 'lin-web-bad',
      profileName: 'web-bad',
      dshHome,
      installDir,
      version: '0.3.0-rc.4',
      gatewaySpec: `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_A}.tar.gz`,
      dryRun: false,
    })
    assert.equal(badRes.ok, false)
    assert.equal(badRes.code, 'PROFILE_INIT_FAILED')
    assert.equal(callTrace.length, 1, 'must NOT call dsh plugin add after initWebProfile fails')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[BUG-03] Autostart definitions propagate XIAOXING_NODE, custom stateDir, and instance env vars across Linux/macOS/Windows, and supervised starts never fabricate bootNonce', async () => {
  const instance = {
    id: 'lin-web',
    displayName: 'Lin Web',
    mode: 'web',
    autostartPolicy: { enabled: true, scope: 'login', crashRecovery: 'os-managed', unitName: 'xiaoxing-dsh-lin-web' },
    launchConfig: { host: '127.0.0.1', port: 3981, openBrowser: false, env: { EXTRA_GATEWAY_FLAG: 'enabled' } },
  }
  const installation = { executablePath: '/tmp/test/dsh-web/node_modules/.bin/dsh', cliPath: '/tmp/test/dsh-web/node_modules/.bin/dsh' }
  const profile = { name: 'web-a', dshHome: '/tmp/test/dsh-home', profileDir: '/tmp/test/dsh-home/profiles/web-a' }

  // 1. Linux systemd unit
  const linuxDef = renderAutostartDefinition({
    instance,
    installation,
    profile,
    platform: 'linux',
    stateDir: '/tmp/test/custom-state',
    nodePath: '/opt/portable/node-v24/bin/node',
    homeDir: '/tmp/test/home',
  })
  assert.ok(linuxDef.content.includes('Environment="DSH_HOME=/tmp/test/dsh-home"'))
  assert.ok(linuxDef.content.includes('Environment="DSH_PROFILE=web-a"'))
  assert.ok(linuxDef.content.includes('Environment="DSH_PROFILE_DIR=/tmp/test/dsh-home/profiles/web-a"'))
  assert.ok(linuxDef.content.includes('Environment="XIAOXING_GATEWAY_INSTANCE_ID=lin-web"'))
  assert.ok(linuxDef.content.includes('Environment="XIAOXING_GATEWAY_STATE_DIR=/tmp/test/custom-state"'))
  assert.ok(linuxDef.content.includes('Environment="XIAOXING_NODE=/opt/portable/node-v24/bin/node"'))
  assert.ok(linuxDef.content.includes('Environment="EXTRA_GATEWAY_FLAG=enabled"'))
  const linuxPathLine = linuxDef.content.split('\n').find(l => l.startsWith('Environment="PATH='))
  assert.ok(linuxPathLine, 'Linux unit must include PATH')
  assert.ok(linuxPathLine.indexOf('/opt/portable/node-v24/bin') < linuxPathLine.indexOf('/usr/bin'), 'portable Node bin must precede /usr/bin in systemd PATH')

  // 2. macOS launchd plist
  const macDef = renderAutostartDefinition({
    instance,
    installation,
    profile,
    platform: 'darwin',
    stateDir: '/tmp/test/custom-state',
    nodePath: '/opt/portable/node-v24/bin/node',
    homeDir: '/tmp/test/home',
  })
  assert.ok(macDef.content.includes('<key>XIAOXING_GATEWAY_STATE_DIR</key>'))
  assert.ok(macDef.content.includes('<string>/tmp/test/custom-state</string>'))
  assert.ok(macDef.content.includes('<key>XIAOXING_NODE</key>'))
  assert.ok(macDef.content.includes('<string>/opt/portable/node-v24/bin/node</string>'))
  assert.ok(macDef.content.includes('<key>DSH_PROFILE</key>'))
  assert.ok(macDef.content.includes('<key>XIAOXING_GATEWAY_INSTANCE_ID</key>'))

  // 3. Windows Task Scheduler `.cmd` launcher
  const winDef = renderAutostartDefinition({
    instance,
    installation: { executablePath: 'C:\\Test\\dsh-web\\node_modules\\.bin\\dsh.cmd' },
    profile: { name: 'web-a', dshHome: 'C:\\Test\\dsh-home', profileDir: 'C:\\Test\\dsh-home\\profiles\\web-a' },
    platform: 'win32',
    stateDir: 'C:\\Test\\custom-state',
    nodePath: 'C:\\Portable\\node24\\node.exe',
  })
  assert.ok(winDef.launcherScript.includes('set "XIAOXING_GATEWAY_STATE_DIR=C:\\Test\\custom-state"'))
  assert.ok(winDef.launcherScript.includes('set "XIAOXING_NODE=C:\\Portable\\node24\\node.exe"'))
  assert.ok(winDef.launcherScript.includes('C:\\Portable\\node24'))

  // 4. Supervised systemd-user start must return bootNonce: null (never fabricate a direct-process UUID nonce)
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-lin-bug03-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), '{"name":"web"}\n')
    let active = false
    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      homeDir: join(dir, 'home'),
      systemdRunning: true,
      systemdUserRunning: true,
      async checkExecutableExists() { return true },
      execCmd(cmd, args) {
        if (cmd === 'systemctl' && args.includes('show')) {
          return {
            status: 0,
            stdout: `LoadState=loaded\nActiveState=${active ? 'active' : 'inactive'}\nSubState=${active ? 'running' : 'dead'}\nMainPID=${active ? 61001 : 0}\n`,
            stderr: '',
          }
        }
        if (cmd === 'systemctl' && args.includes('start')) {
          active = true
          return { status: 0, stdout: '', stderr: '' }
        }
        return { status: 0, stdout: '', stderr: '' }
      },
    })
    const mgr = new GatewayManager({
      stateDir,
      platformAdapter: platform,
      httpProbe: async () => active
        ? { reachable: true, statusCode: 401, dshSignature: true, latencyMs: 3 }
        : { reachable: false, statusCode: null, error: 'ECONNREFUSED' },
    })
    await mgr.init()
    await mgr.registerInstance({
      id: 'lin-svc',
      mode: 'web',
      source: 'managed',
      profileName: 'web',
      dshHome,
      installDir: join(dir, 'dsh-web'),
      executablePath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'),
      cliPath: join(dir, 'dsh-web', 'node_modules', '.bin', 'dsh'),
      version: '0.3.0-rc.4',
      port: 3981,
      autostartEnabled: true,
      autostartScope: 'login',
    })
    const started = await mgr.startInstance('lin-svc', { dryRun: false, waitForHealthy: true, healthTimeoutMs: 2000 })
    assert.equal(started.ok, true)
    assert.equal(started.managedBy, 'systemd-user')
    assert.equal(started.bootNonce, null, 'systemd-managed start must NOT leak a direct-process bootNonce')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('[OBS-01] redactText redacts URL query tokens cleanly without trailing ] and is strictly idempotent', () => {
  const url = 'http://127.0.0.1:3981/?token=launchSecret123&next=/settings'
  const once = redactText(url)
  assert.equal(once, 'http://127.0.0.1:3981/?token=[REDACTED]&next=/settings')
  assert.equal(redactText(once), once, 'URL query redaction must be idempotent')

  const mixed = 'api_key=sk-1234567890abcdef token=mySecretToken99 {"password":"hiddenValue12"}'
  const mixedOnce = redactText(mixed)
  assert.equal(mixedOnce, 'api_key=[REDACTED_KEY] token=[REDACTED] {"password":"[REDACTED]"}')
  assert.equal(redactText(mixedOnce), mixedOnce, 'mixed secret redaction must be idempotent')
})

test('[OBS-04] Ordinary healthy start waits briefly for fresh boot-receipt to promote pending @xiaoxing/gateway, without failing start if receipt is absent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xxgw-lin-obs04-'))
  try {
    const stateDir = join(dir, 'state')
    const dshHome = join(dir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'web')
    const gwModDir = join(profileDir, 'node_modules', '@xiaoxing', 'gateway')
    const specA = `https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/${SHA_A}.tar.gz`
    await mkdir(gwModDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'web', dependencies: { '@xiaoxing/gateway': specA } }) + '\n')
    await writeFile(join(gwModDir, 'package.json'), JSON.stringify({ name: '@xiaoxing/gateway', version: '0.1.0', gitHead: SHA_A }) + '\n')
    await writeFile(join(gwModDir, 'index.js'), 'export const name = "xiaoxing-gateway"\n')
    const fpA = await computePackageContentFingerprint(gwModDir)

    let runningPid = null
    let emitReceipt = true
    const platform = createPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      async checkExecutableExists() { return true },
      async inspectProcess(pid) {
        return pid === runningPid
          ? { pid, alive: true, executablePath: join(dir, 'dsh'), commandLine: 'dsh --profile web' }
          : { pid, alive: false, executablePath: '', commandLine: '' }
      },
      async stopInstance() { runningPid = null; return { ok: true } },
      async startInstance(_inst, _instl, _prof, opts = {}) {
        runningPid = process.pid
        if (emitReceipt) {
          // Simulate real DSH behavior where boot-receipt lands ~200ms AFTER HTTP 401 becomes reachable.
          setTimeout(async () => {
            await mkdir(join(stateDir, 'runtime'), { recursive: true })
            await writeFile(join(stateDir, 'runtime', 'boot-receipt-web-obs.json'), JSON.stringify({
              schemaVersion: 1,
              instanceId: 'web-obs',
              profile: 'web',
              profileDir,
              pid: runningPid,
              bootedAt: new Date().toISOString(),
              bootNonce: opts.bootNonce ?? null,
              gatewayVersion: '0.1.0',
              moduleDir: fpA.moduleDir,
              moduleFingerprint: fpA.fingerprint,
              moduleCommitSha: fpA.moduleCommitSha,
              gatewayLoaded: true,
            }) + '\n')
          }, 200)
        }
        return { ok: true, managedBy: 'direct-process', pid: runningPid, bootNonce: opts.bootNonce ?? null, commandHint: '--profile web' }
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
    const regInfo = await mgr.registerInstance({
      id: 'web-obs',
      mode: 'web',
      source: 'managed',
      profileName: 'web',
      dshHome,
      installDir: dir,
      executablePath: join(dir, 'dsh'),
      cliPath: join(dir, 'dsh'),
      version: '0.3.0-rc.4',
      port: 3981,
    })

    // Seed pending_verification plugin entry (as left by `setup` / `plugin install`).
    const seedPending = async () => {
      await mgr.store.mutateRegistry(reg => {
        reg.profiles[regInfo.profile.id].managedPlugins = {
          '@xiaoxing/gateway': {
            spec: specA,
            version: '0.1.0',
            sha: SHA_A,
            fingerprint: fpA.fingerprint,
            artifactKey: `sha:${SHA_A}`,
            status: 'pending_verification',
            verifiedAt: null,
            installedAt: new Date().toISOString(),
            history: [{
              spec: specA,
              version: '0.1.0',
              sha: SHA_A,
              fingerprint: fpA.fingerprint,
              artifactKey: `sha:${SHA_A}`,
              status: 'pending_verification',
              verifiedAt: null,
              installedAt: new Date().toISOString(),
            }],
          },
        }
        return reg
      })
    }

    // 1. Receipt arrives 200ms after HTTP 401 -> startInstance catches it and promotes @xiaoxing/gateway to verified!
    await seedPending()
    emitReceipt = true
    const stOk = await mgr.startInstance('web-obs', { dryRun: false, waitForHealthy: true, healthTimeoutMs: 2500 })
    assert.equal(stOk.ok, true)
    const regVerified = await mgr.store.readRegistry()
    const gwAfterOk = regVerified.profiles[regInfo.profile.id].managedPlugins['@xiaoxing/gateway']
    assert.equal(gwAfterOk.status, 'verified', 'ordinary healthy start with 4-pillar receipt must promote pending gateway to verified')
    assert.ok(gwAfterOk.verifiedAt)

    // 2. Stop, reset to pending_verification, remove receipt, start with emitReceipt=false -> start still succeeds, yet MUST NOT promote!
    await mgr.stopInstance('web-obs', { dryRun: false })
    await rm(join(stateDir, 'runtime', 'boot-receipt-web-obs.json'), { force: true })
    await seedPending()
    emitReceipt = false
    const stNoReceipt = await mgr.startInstance('web-obs', { dryRun: false, waitForHealthy: true, healthTimeoutMs: 350 })
    assert.equal(stNoReceipt.ok, true, 'ordinary host start must remain healthy even if gateway receipt is absent')
    const regStillPending = await mgr.store.readRegistry()
    assert.equal(regStillPending.profiles[regInfo.profile.id].managedPlugins['@xiaoxing/gateway'].status, 'pending_verification', 'absent boot receipt must NEVER falsely promote plugin to verified')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

let passed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS [linux-acceptance-fixes] ${name}`)
  } catch (error) {
    console.error(`FAIL [linux-acceptance-fixes] ${name}`)
    console.error(error)
    process.exit(1)
  }
}
console.log(`linux-acceptance-fixes.test.mjs: ${passed}/${tests.length} passed`)
