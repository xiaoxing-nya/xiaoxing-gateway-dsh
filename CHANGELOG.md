# Changelog

## 0.1.0 (V1 Development Snapshot — 2026-12-23)

- 建立 `@xiaoxing/gateway` 独立插件仓库与 `deploy/` 零依赖独立部署工具。
- 实现命令贡献协议 V1（`xiaoxingCommands`、`@xiaoxing/gateway/commands`）：提供者上下文防冒认校验、Profile 隔离持久化、原子重命名与冲突保护、Agent 局部遮蔽检测、卸载/重载零残留，以及内置只读 `/xstatus` 与 `/xcommands`。
- 实现跨平台共享管理核心（`deploy/core/`）、一次性分离执行器（`runner.mjs`）、非交互 CLI 与交互菜单（`cli.mjs`）及 Windows/Linux/macOS 引导入口（`xiaoxing.ps1` / `xiaoxing.sh`）。
- 新增免克隆单文件远程引导脚本（`install.sh` / `install.ps1`）、从 0 一键部署命令（`setup`）、真实 Web CLI（`npm install --prefix` + 自动配齐 `pnpm`）与 Windows x64 官方 `stable.yml` Desktop 安装/升级/SHA-512 校验/失败自动回退执行器，以及纯 Node `app.asar` Desktop 版本识别。
- `install.sh` / `install.ps1` 补齐无 Node.js / 低版本 Node.js 机器的免 root 便携 Node.js 24 自动拉取与 `SHASUMS256.txt` 校验（隔离安装到 `~/.dsh/xiaoxing/runtime/node`），修复 `xiaoxing.sh` 经 `~/.local/bin/xiaoxing` 软链调用时的路径解析，并确保 `xiaoxing.sh` / `xiaoxing.ps1` / `platform.mjs`（含 `systemd`、`launchd` 配置）全链路透传便携运行时 `PATH`。
- 修复三端实测暴露的全部关键缺陷：
  - Windows 进程生命周期：补齐基于 PowerShell CIM（`-EncodedCommand`）的 `inspectProcess` 进程归属核验、`startInstance` 直接解析 `dsh.cmd` 为 `node.exe` 启动（消除 `cmd.exe` 包装层、修复 PID 漂移与 0 字节实例日志）、`stopInstance` 使用 `taskkill /T` 清理进程树，并修复全平台 `lastHealthyAt` 持久化与 `start` 后等待 Web 端点就绪。
  - Node.js 严格 SemVer 门禁：`install.sh`、`install.ps1` 与 `doctor` 统一按 `^24.22.3 || >=26.13.1` 精确到补丁号校验（拦截如 macOS `v24.22.1` 并自动安装便携 Node 24 / 在诊断中提示）。
  - CLI `PATH` 快捷命令：`install.sh` 无条件创建 `~/.local/bin/xiaoxing`（可选写入 shell rc），`install.ps1` 创建 `%USERPROFILE%\.dsh\xiaoxing\bin\xiaoxing.cmd` 并加入用户 `PATH`（保持便携 Node 隔离，支持 `XIAOXING_NO_MODIFY_PATH=1`）。
  - 配置快照与 `engines.dsh` 校验：首次安装跳过空 0 文件预装快照，并在 `setup` 完成后落盘真实基线快照；`SuitePluginCoordinator` 从已安装插件 `package.json` 读取实际 `engines.dsh` 声明并在 UI 与诊断中展示。
  - 前端五页双语与诊断体验：补全中文/英文全部状态枚举、原因文案、自启动说明、`Search` 标签与 `/xstatus`/`/xcommands` 多语描述，诊断页展开全部已执行检查项（`checks[]`），并优化 390px 窄屏卡片与表单换行。
- 升级 `install.sh` / `install.ps1` 初次使用默认交互流程：无参数运行不再只输出帮助说明，而是自动切入交互式安装向导（Unix 经 `main "$@"` 与 `/dev/tty` 重接终端，CI/无终端或 `XIAOXING_CLI_ONLY=1` 安全降级不阻塞）；向导依次引导选择部署形态、DSH 正式版（`stable` -> `latest`/`stable.yml`）或开发版（`dev` -> `next`/`nightly.yml`）、小星三件套组合（`@xiaoxing/gateway` / `@xiaoxing/persona-manager` / `@xiaoxing/api-provider-manager`）及是否开启「实例启动前自动更新插件」（无常驻进程，带快照与离线容错，支持 `xiaoxing plugin update-all` 与前端设置页开关）。
- 修复无 `git` 机器（如全新 Fedora / 精简容器 / Windows）安装小星插件报 `spawn git ENOENT` 与 `pnpm` git `prepare` 脚本拦截问题：小星三件套全面改为纯 HTTPS GitHub `.tar.gz` 归档安装，并经 Smart HTTP（`info/refs`）自动解析为不可变 `<commit-sha>.tar.gz`（零 `git` 依赖、无 GitHub API 限流，且启动前自动更新在 SHA 未变化时毫秒级跳过重装）；同时优化 `installDshWeb` 复用已匹配的本机 DSH Web 安装，避免重跑向导时重复耗时 `npm install`。
- 完成运维可靠性专项审核（P0 #01–#05、P1 #06–#11、P2）全量整改（详见 `docs/acceptance-matrix.md`）：
  - 升级与回退闭环（#01/#02/#03/#09）：回退严格保留 `rollback` 动作与不可变 SHA（绝不退回 `main`）；生产默认升级路径内建健康/版本验证与真回退重验（恢复失败明确返回 `RECOVERY_FAILED`），修复事务中断检测误判本进程事务的问题；按 Profile 记录每个插件已验证制品历史（支持同版本不同 SHA 无参回退）；`runner.mjs` 拆分为 `install`/`restart`/`verify` 分阶段落盘并区分 `installed_pending_restart`。
  - 原生自启动、实际托管路由与多实例护栏（#04/#05/#10）：补齐 Windows Task Scheduler（含封装 `.cmd`）与 macOS `launchd` 注册/回读/注销、Windows Service 诚实 SCM 包装器与权限门禁、Linux `systemd` 禁用错误校验；启停重启统一经实际托管者（`systemd`/`launchd`/Windows Service/直接进程）路由并保持幂等；多实例互斥与升级前检查统一复用实时服务状态加 Profile 启动锁。
  - 严格健康探测、安全卸载边界、离线 CLI 与 Hermes 风格安全重启（#06/#07/#08/#11/P2）：HTTP 探活校验 `5xx`/异常 `4xx` 与 DSH 指纹，启动超时返回 `START_TIMEOUT` 且维护态保留底层就绪信号；分离 `instance detach` 与 `dsh uninstall`（拒绝删外部接入安装并保护用户数据）；补齐离线 `commands` 全套编辑与诚实的 `plugin enable/disable` 边界指引；基于 DSH Host `ctx.agents` + `agent/status` 实现零常驻“等待空闲后重启 / 立即重启 / 取消”，诊断附带绑定实例的 `nextCommand` 并在前端分离展示安装/启用/运行/健康/待生效状态。
- 实现当前实例 Host Remote 服务（`xiaoxingGateway`，20 个方法）与 `设置 → 小星网关` Client 设置页（EN/ZH 双语、DSH 原生主题令牌、严格单实例与只读 DSH 版本边界）。
- 完成第二轮复审可靠性专项整改（R2-01 至 R2-08，详见 `docs/acceptance-matrix.md`）：
  - 网关自更新闭环自动恢复与结果统一（R2-01 / R2-08）：安装前持久化已验证旧制品 A、原运行状态与单次恢复上限；重启失败、抛异常、超时或运行证据校验失败时固定回退不可变 A（禁止刷新 SHA 与启动前自动更新）并复验 A，区分 `succeeded` / `rolled_back_recovered` / `recovery_failed` / `no_recovery_point` 且恢复成功仍判原更新失败；中断重进防重复安装与无限回退；统一 `task.result.ok === (task.status === 'succeeded')` 并修复 `redact.mjs` 同级引用误标 `[CIRCULAR]`，同步补齐前端 EN/ZH 结局标签。
  - 4 柱严格运行证据校验（R2-02）：`index.js`、`platform.mjs`、`manager.mjs` 与 `runner.mjs` 分开验证安装记录、精确制品/版本/SHA、宿主健康与一次性启动回执 `boot-receipt-<instanceId>.json`（绑定 PID、时间戳、`bootNonce`、实例、Profile 与制品身份），缺证据绝不标 `verified_running` 并衔接自动恢复。
  - 完整 CLI 升级事务与严格回退顺序（R2-03 / R2-07）：运行中实例确认（`--yes`）后维护停机（保留 `desiredState`）、升级、启动验证及失败自动回退；停止实例升级保持停止并持久化 `pendingVerification` 恢复点，首次 `start` 继续验证并在失败时自动回退；共享安装拒绝擅自停掉兄弟实例并完整列出受影响实例及原运行意愿；`transactions.mjs` 与 `manager.mjs` 严格按“停故障版本 → 恢复旧程序 → 恢复本次范围配置快照（不触碰用户数据）→ 按原状态启动 → 验证最终状态”顺序回退。
  - 插件历史与宿主健康版本提交纪律（R2-04 / R2-05）：插件安装/待生效/已验证/失败状态分离，默认回退只选最近不同已验证制品且不再吞掉注册表写入错误；`setup`、升级与首次启动统一经 `_commitHealthyVersion` 仅在真实健康验证通过后晋升 `healthyVersions`。
  - Windows 登录任务活体进程识别（R2-06）：新增基于 `Win32_Process` 与 `verifyProcessOwnership` 的活体进程发现（兼容 `.cmd` 带引号参数并跳过壳包装器与 Electron 子进程），覆盖重新登录、旧 PID 失效/被复用与启动器已退出场景，精准拦截重复启动/升级并防止误杀归属不明进程。
- 完成第三轮复审可靠性专项整改（R3-01 至 R3-07，详见 `docs/acceptance-matrix.md`）：
  - Desktop 真实就绪验证与真实回退闭环（R3-01 / R3-02）：`platform.mjs` 新增独立磁盘版本读取 `readInstalledDshVersion`；`manager.mjs` 统一 `_waitForInstanceReady`（同时覆盖 Web 与 Desktop 限时就绪校验，拒绝崩溃/持续 `starting`/`unknown`/`degraded`/超时/磁盘版本不符，仅操作期等待、零常驻）与 `_restorePreviousDshProgram`（在线升级回退与停机首次启动恢复共用：确认故障进程已停 → 恢复固定旧制品 A → 独立核验磁盘实际版本 === A → 恢复范围配置快照 → 按原运行意愿启动并验证；无法恢复或磁盘版本不符时保留现场，绝不伪造登记版本、健康历史或恢复成功）。
  - 运行验证异常统一回退与检查点重入幂等（R3-03 / R3-05）：`runner.mjs` 在 `runRestartAndVerify` 及停机磁盘校验中统一捕获异常进入单次固定恢复流程（A 验证抛错明确报 `recovery_failed` 不递归）；进入 `installing` 前先固化可变分支到不可变目标 SHA，重入先按磁盘真实状态判定（已是 B 跳过安装继续验证、仍是完整 A 安装固定目标、部分写入/损坏/不明拒绝重复安装并转恢复），并补齐重入次数上限与恢复中断防循环。
  - 独立模块指纹与可信历史纪律（R3-04 / R3-06 / R3-07）：`release.mjs` 与 `index.js` 改用独立于 Profile 依赖声明的模块文件内容 SHA-256 指纹及 `pnpm-lock.yaml` 已解析 tarball / `gitHead` 核验同版本不同提交（证据不足只报未验证）；旧版仅带安装时 `verifiedAt` 的插件记录统一保留为 `legacy_unverified` 不参与自动回退，须经运行验证重新晋升；被动 `getStatus()` 仅更新 `lastHealthyAt`，不再越权晋升未验证登记版本或清除共享安装其它实例的 `pendingVerification`。
- 完成 Linux 真机验收（Ubuntu 24.04）发现缺陷修复（`BUG-01`–`BUG-03`、`OBS-01`、`OBS-04`，详见 `docs/acceptance-matrix.md`）：
  - `systemd-user` 独立 D-Bus 探测与原子落盘（`BUG-01`）：分离探测系统 `systemctl is-system-running` 与用户级 `systemctl --user is-system-running`，无用户 D-Bus 时直接返回 `SYSTEMD_OFFLINE` 且不落盘 `.service`；启用/校验失败时回滚新建或恢复旧单元文件（覆盖 Linux `systemd` / Windows Task Scheduler / macOS `launchd`）；`configureAutostart` 失败时返回真实持久化 `policy`。
  - 自定义 Web Profile 官方模板自动初始化（`BUG-02`）：`platform.mjs` 新增 `initWebProfile` 执行 `dsh --profile <name> --from-default-profile web --dump-config`，在 `bootstrapSetup`、`manageXiaoxingPlugin` 与 `startInstance` 中对尚无 `package.json` 的非 `web` 自定义 Web Profile 先初始化 `@deepseek-ai/dsh-web-app` 模板。
  - 自启动环境透传与托管启动 Nonce 修正（`BUG-03`）：Linux `systemd`、macOS `launchd` 与 Windows Task Scheduler 统一透传 `XIAOXING_NODE`（且便携 Node 目录优先于 `/usr/bin`）、`XIAOXING_GATEWAY_STATE_DIR`、`DSH_PROFILE`、`DSH_PROFILE_DIR` 与 `XIAOXING_GATEWAY_INSTANCE_ID`；受管服务启动不再回落返回直接进程的 `bootNonce`。
  - 脱敏幂等与常规启动网关回执晋升（`OBS-01` / `OBS-04`）：修复 `redactText` 对 `?token=...` 产生多余尾部 `]` 的问题并补齐 JSON 引号键名与严格幂等性；普通 `startInstance` 在非外部任务健康启动后对 `pending_verification` 网关进行限时 4 柱校验，全通过时同步晋升为 `verified`。
- 完成 9 套 54 项隔离自动化测试与 `scripts/check-package.mjs` 静态包契约检查，并在 Windows 与 Linux（Debian 13 容器 + Ubuntu 24.04 实机浏览器）环境中完成阶段实机验收（详见 `docs/acceptance-matrix.md`）。
