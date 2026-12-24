# 小星网关 V1｜分平台验收与验证记录

记录日期：2026-12-23
- 开发与检查宿主机：Windows x64（Node `v24.22.3`、PowerShell 7、运行中 DSH Desktop `0.3.0-rc.4`）
- 真实 Linux 联调环境：CNB 远端容器 Debian GNU/Linux 13 (trixie) x64（Node `v24.22.2`、pnpm `10.34.10`、全新安装的真实 `@deepseek-ai/dsh@0.3.0-rc.4`，PID 1 为 `docker-init`，无图形会话、无在线 `systemd`）

> 本表严格区分**已真实环境验证**、**已隔离/模拟验证**与**尚未验证**。仅对实际跑通的链路标记“已真实环境验证”；容器内缺失 `systemd`/浏览器、Windows 真机服务写入与 macOS 硬件仍保持诚实的待验收标记。

## 1. 功能与契约验收表

| 验收项 | 状态 | 证据 / 验证方式 | 备注与未覆盖部分 |
|---|---|---|---|
| 运行时契约核对（DSH `0.3.0-rc.4`） | **已真实环境验证** | 核查 `app.asar` 与 npm 安装的真实 `@deepseek-ai/cordis@4.2.1`、`@deepseek-ai/dsh-commands`、`@deepseek-ai/dsh-plugin-manager`、`@deepseek-ai/dsh-api-gateway`、`@deepseek-ai/dsh-client-connection` 源码及 `.d.ts` | 桌面版更新源仅核实 Windows x64 `app-update.yml` |
| `pnpm pack` 打包 + 官方 `dsh plugin --profile web add <tgz>` 安装 + `--dump-config` | **已真实环境验证（Linux）** | 在 CNB Debian 13 隔离目录 `/tmp/xxgw-e2e` 通过 `deploy/xiaoxing.sh plugin install` 调官方 `dsh plugin --profile web add` 成功写入 `profiles/web/package.json`，`dsh --profile web --dump-config` 正确展开 `xiaoxing-gateway` 条目 | Windows / macOS 打包实装待单独环境验证 |
| 真实 DSH `0.3.0-rc.4` Web 进程启动 / 零警告激活 / 客户端 Bundle 托管 / 优雅停止 | **已真实环境验证（Linux）** | `xiaoxing.sh start` 拉起 `dsh --profile web --host 127.0.0.1 --port 3480 --no-open`，启动日志零警告/零错误；`xiaoxing.sh status` 通过 `/proc/<pid>` 归属校验 + 回环 HTTP 探测返回 `healthy`；DSH Web 托管包含 `@xiaoxing/gateway/client.js` 的聚合客户端脚本返回 HTTP 200（49831 B）；`xiaoxing.sh stop` 发送 `SIGTERM` 干净退出且零残留进程 | 未在真实 Chromium/Firefox 中完成页面视觉与点击渲染验收（CNB 容器无浏览器） |
| 真实 DSH `0.3.0-rc.4` HTTP Remote RPC（`@deepseek-ai/dsh-api-gateway` + 真实 `pluginManager`） | **已真实环境验证（Linux）** | 使用启动令牌换取会话 Cookie，向真实运行中的 `http://127.0.0.1:3480/api/xiaoxingGateway/*` 发送标准 `client-request` 信封，全量验证 `getOverview`、`listSuitePlugins`（真实 `LocalizedText` 与 `nonXiaoxingCount=29` 过滤）、`listCommands`/`configureCommand`/`inspectCommandConflicts`/`resetCommand`、`runDiagnostics`、`getSettings`、`createBackup`/`listBackups`、`exportDiagnosticReport` 及 4 类安全护栏（Plan C、`HOST_MUTATION_FORBIDDEN`、`NON_XIAOXING_PLUGIN_FORBIDDEN`、`FRONTEND_FORBIDDEN`） | 浏览器内 React 页面实际渲染、明暗主题视觉、390px 窄屏布局与交互点击待在有浏览器环境实测 |
| 命令接口标准 V1（真实 Cordis 4.2 + 真实 `@deepseek-ai/dsh-commands`） | **已真实环境验证（Linux）** | 在 CNB Linux 加载真实 `@deepseek-ai/cordis` + `@deepseek-ai/dsh-commands` + `@xiaoxing/gateway`，实测 `/xstatus`、`/xcommands` 执行与会话日志事件、`configureCommand` 重命名/纯别名 `/xs` 生效、`resetCommand` 还原、第三方 `@xiaoxing/*` 插件贡献与卸载零残留、网关卸载/重载零残留且不干扰内置 `/plan` | 第三方 IM 渠道侧实机联调待另行环境验证 |
| 一次性外部任务执行器 (`deploy/core/runner.mjs`) 触发真实宿主重启 | **已真实环境验证（Linux）** | 通过真实 HTTP RPC `POST /api/xiaoxingGateway/executeInstanceAction`（`restart`, `confirmed: true`）触发分离式 `runner.mjs` 一次性进程，自动优雅停止旧 DSH（`PID 6164`）并拉起新 DSH（`PID 6364`，`health=healthy`，`http=401`），任务落盘 `succeeded`，`runner.mjs` 进程数为 `0` | WebSocket 页面断线后浏览器自动/手动重连 UX 待在真实浏览器实测 |
| 独立管理核心与事务保护（多实例防错、并发可写 Profile 保护、SHA-256、中断恢复、回退护数据） | **已隔离/模拟验证 + Linux 实机验证** | Windows 与 Linux 均通过全部 5 套 21 个单测；Linux 实机额外验证了 `plugin install`/`dsh upgrade`（`0.3.0-rc.4 -> 0.3.0-rc.5`）/`dsh rollback`（自动回退至 `0.3.0-rc.4`）/`backup create`/`doctor check --full`/`autostart` 容器 `SYSTEMD_OFFLINE` 诚实识别 | 真实断电中断与 Windows 权限提升路径待独立真机验收 |
| Windows PowerShell 引导脚本 (`deploy/xiaoxing.ps1`) | **已实际验证（帮助与调用链路）** | 本机真实 `pwsh -NoProfile -ExecutionPolicy Bypass -File deploy/xiaoxing.ps1 --help` | 未在本机执行真实安装、服务注册或计划任务写入 |
| 免克隆远程引导脚本 (`install.sh` / `install.ps1`)、`setup` 从 0 部署与真实 `dsh upgrade/rollback` | **Linux Web 全链路已真实环境验证（含零系统 Node/npm/pnpm 空白环境）；Windows `install.ps1` 与 `stable.yml` 预演已隔离验证** | **Linux（CNB Debian 13，实测 `env -i PATH=~/.local/bin:/usr/bin:/bin` 零系统 `node`/`npm`/`pnpm` 环境）**：`dash -n` / `sh -n` / `bash -n` 通过；管道执行 `install.sh \| sh` 自动从官方 `nodejs.org/dist/latest-v24.x/SHASUMS256.txt` 拉取并校验 SHA-256 安装便携 Node.js `v24.24.0` 至 `~/.dsh/xiaoxing/runtime/node`（免 root）、原子解压 `deploy/` 并创建 `~/.local/bin/xiaoxing` 软链且零临时目录残留；直接执行软链命令 `xiaoxing setup --mode web --version 0.3.0-rc.4 --gateway-spec <.tgz> --start --json` 经 `npm install --prefix` 自动装入真实 `@deepseek-ai/dsh@0.3.0-rc.4` + `pnpm@10`、经官方 `dsh plugin add` 装入 `@xiaoxing/gateway` 并直接返回 `desiredState: "running"` 与 `healthState: "healthy"`；实测真实 HTTP Remote RPC（`getOverview`/`listSuitePlugins`/`listCommands`/`runDiagnostics`/`getSettings`）全部 `ok: true`；实测运行中实例 `dsh upgrade` 安全拦截、停机后 `dsh upgrade --version 0.3.0-rc.5` 与 `dsh rollback`（自动回退 `0.3.0-rc.4`）后重启均通过实时 HTTP RPC 验证宿主版本号与诊断全绿。<br>**Windows 本机**：实测 `install.ps1` 4 种调用链路（`scriptblock`、`iex` 无作用域泄漏、`-File`、`file://` 与错误码透传）零残留；纯 Node 读取本机 `app.asar` 识别 Desktop `0.3.0-rc.4`；联网解析官方 `stable.yml` 预演 `0.3.0-rc.5`（含 `downloadUrl` / `sha512` / `size`） | 独立 Windows 测试机零 Node 自动拉取/实装 Desktop `0.3.0-rc.5`/实网 `dsh upgrade` 及 macOS 真机实跑 `install.sh` 待独立环境验收 |
| 包清单、导出路径、LF 规范、`deploy/` 零外部依赖独立性、文档链接校验 | **已真实环境验证（Windows & Linux）** | Windows 与 CNB Debian 13 Linux 双端 `npm run check` & `npm test` 全部通过 | — |

## 2. 真实环境联调中发现并已修复的问题

本次在 CNB Debian 13 Linux + 真实 `@deepseek-ai/dsh@0.3.0-rc.4` 实机联调中发现并闭环修复了 6 个单测替身未能暴露的真实集成问题（均已补齐回归单测并在真实 DSH 中复验通过）：

1. **`deploy/core/manager.mjs` 事务回调 `this` 丢失**：`runTransaction` 参数对象中方法简写 `async apply(tx)` 导致 `this.platform.runDshPluginCli` 报 `TypeError`；已改为箭头函数并新增回归测试。
2. **Cordis 4.2 严格 `Context` Proxy 访问未注入属性抛错**：`lib/commands/protocol.js` 读取 `providerCtx.scope` 在真实 Cordis 4.2 报 `cannot get property "scope" without inject`；已改为安全读取 `fiber.entry?.name` / `fiber.runtime?.name` 并补齐严格 Proxy 单测。
3. **DSH `0.3.0-rc.4` `@deepseek-ai/dsh-api-gateway` SRC Remote 发现约束**：`XiaoxingGatewayService` 缺少 `this.typertRemote` 绑定，且 Remote 方法签名含默认参数 `(request = {})` 会被 `methodParameterNames` 拒绝（`gateway/signature-invalid`），且零参方法与客户端 `{ request }` 实参不匹配；已补齐 `this.typertRemote` 并将全部 20 个 Remote 方法统一为严格纯标识符签名 `(request)`。
4. **`client.js` Remote 命名空间查找与 `RemoteResult<T>` 解包**：真实 DSH 客户端将命名空间挂载在 `ctx.get('remote.xiaoxingGateway')` 并返回 `{ ok: true, value }` / `{ ok: false, error }` 信封；已修正 `createRpcClient` 查找顺序与双层信封解包。
5. **真实 DSH `pluginManager` 类型适配 (`lib/host/plugin-suite.js` & `client.js`)**：真实 `BundleInfo.meta.title/description` 为 `LocalizedText` 对象（`{ en, zh }`）、`BundleInfo.error` 为 `ManagementError` 对象、`PluginInfo` 使用 `moduleName`/`fiberPhase`/`diagnostic`、启用方法为 `setBundleEnabled`、`ChangeResult` 以 `application` 判定成败；已全部完成安全适配与单测覆盖，避免浏览器 React 直接渲染对象崩溃。
6. **托管实例环境变量透传 (`index.js` / `instance-bridge.js` / `platform.mjs`)**：`index.js` 补齐读取 `XIAOXING_GATEWAY_STATE_DIR` 与 `ctx.get('profileContext')`，`platform.startInstance` 透传 `XIAOXING_GATEWAY_STATE_DIR`、`XIAOXING_GATEWAY_INSTANCE_ID`、`DSH_PROFILE`、`DSH_PROFILE_DIR`，确保自定义 `--state-dir` 下 Host 插件准确识别当前实例。

## 3. 分平台实机验收矩阵

| 平台 / 形态 | 引导脚本 | 官方制品源核验 | 原生自启动 / 服务管理 | 宿主重启 / 真实 RPC 实机 | 结论 |
|---|---|---|---|---|---|
| Linux x64 · Web CLI（Debian 13 容器，无全局 `pnpm`） | **`install.sh` 管道免克隆引导 + `xiaoxing.sh` 均已实机验证**（`dash`/`sh`/`bash`） | **已实机验证**（`setup` 自动安装 `@deepseek-ai/dsh@0.3.0-rc.4` + `pnpm@10` + 真实 `dsh upgrade 0.3.0-rc.5` + `dsh rollback 0.3.0-rc.4` + 本地 `.tgz`） | 已实机验证容器无 `systemd` 时诚实返回 `SYSTEMD_OFFLINE` 与预览；**真实 PID 1 `systemd` 主机注册待验收** | **已实机验证**（`setup --start`、`start`/`status`/`stop`、升级/回退后真实 HTTP Remote RPC、真实 `runner.mjs` 一次性重启） | **Linux 容器 Web 从 0 部署、升级、回退与 RPC 闭环已全部通过；真机 `systemd` 与浏览器 UI 待验收** |
| Windows x64 · Web CLI | `xiaoxing.ps1` 帮助链路已实测 | 通过 npm `@deepseek-ai/dsh`（需联网或离线制品） | Windows Service / Task Scheduler 定义生成已单测；**真机注册待验收** | **待验收** | 待独立环境实机验收 |
| Windows x64 · Official Desktop | `xiaoxing.ps1` 已实测；Desktop 内置 `dsh.cmd` 载体路径已核实 | 已从本机 `app-update.yml` 核实 Windows x64 feed URL | Task Scheduler 登录任务定义已单测；**真机注册待验收** | **待验收** | 待独立环境实机验收 |
| Windows x64 · `install.ps1` + `setup` | **`install.ps1` 本地归档原子解压 + 参数透传已实测（零残留）** | **已实时联网解析 `stable.yml`（`0.3.0-rc.5` + SHA-512）并纯 Node 读取本机 `app.asar`（`0.3.0-rc.4`）** | 同上 | 实网装包/升级待独立测试机验收 | `install.ps1` 与 `--dry-run` 闭环已验证；实机写操作待独立测试机验收 |
| Linux · Desktop | 未核实官方 Linux Desktop 制品 | **未核实（默认拒绝盲装，需显式 `--manifest`）** | XDG Autostart 能力已声明 | **待验收** | **尚未验证** |
| macOS arm64 / x64 · Web / Desktop | `xiaoxing.sh` 结构已检查；**macOS 实机待验收** | **未核实官方 macOS feed URL（需显式 `--manifest` 或实机确认）** | `launchd` plist 生成已单测；**真机 `launchctl` 待验收** | **待验收** | **尚未实机验证** |

## 4. 仍待后续完成的真实环境验收项

1. **真实浏览器页面验收**：在具备图形浏览器的隔离测试 Profile 中打开 `设置 → 小星网关`，检查中英文切换、明暗主题、390px 窄屏布局、5 个分页交互点击与重启后重连体验。
2. **真实宿主原生服务验收**：在非容器的 Linux（PID 1 `systemd`）、独立 Windows 测试机（Task Scheduler / Windows Service）与 macOS（`launchd`）上分别实测 `autostart enable/disable/repair` 与崩溃自动恢复边界。
3. **Windows / macOS 真机实装写入验收**：Linux Debian 13 空目录 `install.sh | sh -s -- setup --mode web --start` 及真实 `dsh upgrade 0.3.0-rc.5` / `dsh rollback 0.3.0-rc.4` 已全部实机通过；后续仍需在独立 Windows 测试机实测 Desktop `0.3.0-rc.5` 安装/回退与 Web CLI 实装，以及在 macOS 实机验证 `install.sh` + `launchd`。

## 5. 运维可靠性专项审核（P0 #01–#05、P1 #06–#11、P2）整改与验收记录

基线：`81d3f49`（审核文档：`小星Bot/docs/gateway-v1-audit-handoff.md`）。全部 11 项问题与 P2 均已在隔离自动化套件（[reliability-audit.test.mjs](../tests/reliability-audit.test.mjs)，共 6 套 35 项测试）中完成先复现、再修复、再回归验证；本轮未触碰宿主机现用 `~/.dsh`、Windows 服务或计划任务。

| 编号 | 基线问题 | 修复落点 | 自动化回归验证 | 实机待验部分 |
|---|---|---|---|---|
| **P0 #01** | 网关回退链路丢失 `rollback` 动作且刷新失败可退回 `main` | `release.mjs` 禁止已钉住 SHA 退回可变分支；`plugin-suite.js` / `service.js` / `runner.mjs` / `manager.mjs` 完整保留 `action: 'rollback'` 与不可变目标 | `reliability-audit.test.mjs` `[#01]` 覆盖预览→移交→任务落盘→`runner`→`dsh plugin add` 断网全链路 | 真实 Web 浏览器点击回退后重连体验 |
| **P0 #02** | 自更新后重启失败任务仍标 `succeeded`；不重启未标待生效 | `runner.mjs` 拆分 `stages.{install,restart,verify}` 与 `verificationState`，校验重启返回、健康状态及 `package.json`/版本生效；`restartAfter=false` 显式标 `installed_pending_restart` | `reliability-audit.test.mjs` `[#02]` 覆盖重启返回 `{ok:false}` 与 `restartAfter=false` | 真实 DSH 自更新后浏览器自动/手动重连 |
| **P0 #03** | 默认升级路径无健康验证、`healthyVersions` 提前写入、回退吞错 | `manager.mjs` 生产默认路径内建二进制/版本/运行健康校验（停止实例保持停止且延后晋升 `healthyVersions`）；`onRollback` 强制检查重装与重启动健康，失败返回 `RECOVERY_FAILED`；修复 `transactions.mjs` 误把本进程事务判中断的缺陷 | `reliability-audit.test.mjs` `[#03]` 覆盖无 `verifyHook` 的 A→坏 B 自动回退、不污染 `healthyVersions` 及恢复 A 失败报 `RECOVERY_FAILED` | 真机断电恢复与实网版本升级回退 |
| **P0 #04** | Windows/macOS 自启动仅预览；Linux 禁用吞错 | `platform.mjs` 补齐 Windows Task Scheduler（含环境变量封装 `.cmd`）创建/查询/删除回读、Windows Service 诚实门禁（缺 SCM 包装器或管理员权限时禁用并报错）、macOS LaunchAgent/Daemon `launchctl` 闭环、Linux `systemd` 禁用错误检查与 XDG 分支 | `reliability-audit.test.mjs` `[#04]` 注入命令执行器完整验证三平台注册/回读/权限/失败处理 | 独立 Windows/macOS/在线 PID 1 `systemd` Linux 真机服务注册 |
| **P0 #05** | 系统托管实例仍用 `spawn` / `kill` 绕开服务管理器 | `platform.mjs` 与 `manager.mjs` 统一先核实实际托管者（`systemd` / `launchd` / Windows Service / 直接进程），启停重启全部经对应原生管理器路由；重复启动幂等、未知归属拒杀 | `reliability-audit.test.mjs` `[#05 & #10]` 验证 `systemctl` 启动/幂等/单步重启/停止全路由 | 在线 `systemd` Linux / macOS `launchd` / Windows SCM 真机启停 |
| **P1 #06** | HTTP `503`/`500` 与端口不明服务被判 `healthy` | `process-probe.mjs` 检查状态码与 DSH 响应指纹（实测本机 DSH `401` 响应头与页面标记），拒绝 `5xx`、异常 `4xx` 与 `dshSignature: false` 外来服务，输出 `readiness` | `reliability-audit.test.mjs` `[#06 & #07]` + 本机 `http://127.0.0.1:59544/` 实测响应指纹 | — |
| **P1 #07** | 启动超时仍返回 `ok:true`；`maintenance` 遮蔽自重启健康校验 | `manager.mjs` 等待就绪同时覆盖 `running` 与 `service_active`，超时返回 `START_TIMEOUT`、晚退返回 `START_FAILED`；`evaluateInstanceStatus` 保留 `underlyingHealthState`，`getStatus` 支持 `ignoreTaskId` | `reliability-audit.test.mjs` `[#06 & #07]` | — |
| **P1 #08** | `dsh uninstall` 仅删登记且未区分取消接管与卸载受管程序 | `manager.mjs` / `cli.mjs` 拆分为 `instance detach`（安全解绑不删文件）与 `dsh uninstall`（仅限受管 Web 前缀，拒绝接管外部安装，停机+清自启+删目录核验+保留用户数据+保护共享引用） | `reliability-audit.test.mjs` `[#08]` | 独立测试机实装目录删除验证 |
| **P1 #09** | 插件覆盖记录无历史，无参数回退退化为裸包名 | `manager.mjs` 在 `profile.managedPlugins[pkg].history` 按 Profile 持久保存已验证的 `spec/version/sha/artifactKey`；无参回退自动定位最近不同健康制品，无历史报 `NO_ROLLBACK_ARTIFACT` | `reliability-audit.test.mjs` `[#09]` 覆盖同版本不同 SHA 提交回退与无历史失败 | — |
| **P1 #10** | 多实例互斥与升级检查仅盯旧 `lastPid` | `manager.mjs` 统一 `_inspectInstanceLive`（实时服务查询 + PID 归属核验）并加跨进程 `profile-*.startlock` 锁 | `reliability-audit.test.mjs` `[#05 & #10]` 验证 PID 轮换后仍拦升级与同 Profile 并发启动 | — |
| **P1 #11** | 独立 CLI 缺少离线命令编辑与插件启禁反馈 | 核实官方 `dsh plugin` CLI 无离线启禁命令：`cli.mjs` 显式提供 `plugin enable/disable` 返回 `OFFLINE_PLUGIN_TOGGLE_UNSUPPORTED` 与恢复路径（不篡改 DSH 内部文件）；补齐 `commands enable/disable/rename/aliases/reset/prune` 离线写入并验证重启生效 | `reliability-audit.test.mjs` `[#11]` 实测离线修改被 `XiaoxingCommandsService` 启动加载生效 | — |
| **P2** | 重启缺少运行中任务保护；诊断与前端状态分离不足 | 实测确认 DSH Host `ctx.agents.list()` + `agent/status` 可靠暴露运行态：`service.js` / `index.js` / `client.js` 实现“等待空闲后重启 / 立即重启 / 取消”（无 `agents` 时诚实告警不虚报空闲，零常驻）；`diagnostics.mjs` 为全部异常附带绑定 `--instance` 的 `nextCommand`；前端分离展示已安装/已启用/运行/健康/待生效/阶段结果 | `reliability-audit.test.mjs` `[P2]` + `client-contract.test.mjs` EN/ZH 全量键对齐 | 真实浏览器 UI 交互渲染与断线重连体验 |

## 6. 第二轮复审整改与验证记录（R2-01 至 R2-08）

基线：`f098451`（复审文档：`小星Bot/docs/gateway-v1-audit-round2-handoff.md`，宿主机 Windows x64 / Node `v24.22.3` / DSH Desktop `0.3.0-rc.5`）。全部 8 项整改均在[第二轮可靠性回归套件](../tests/reliability-audit-r2.test.mjs)中完成先复现失败、再修复、再回归验证；全仓 `npm run check` 与 `npm test` 七组 **42/42** 通过（6 + 9 + 5 + 4 + 1 + 10 + 7）。本轮未触碰宿主机现用 Profile、未执行真实安装、服务注册、重启或浏览器操作，以下自动化通过**不替代**三平台实机验收。

| 编号 | 基线复现结果 | 修复落点 | 自动化回归验证（隔离/替身） | 仍待实机验收与残余风险 |
|---|---|---|---|---|
| **R2-01** | 安装 B 后重启失败仅记录 `failed`，未恢复已验证旧制品 A；缺少恢复次数与中断重进保护 | `runner.mjs` 在安装前持久化 `checkpoint`（已验证 A、原运行状态、单次恢复上限）；重启返回失败、抛异常、超时或 4 柱校验失败均固定回退 A（禁止刷新 SHA 与启动前自动更新）并复验 A；区分 `succeeded` / `rolled_back_recovered` / `recovery_failed` / `no_recovery_point`，恢复成功仍判原更新失败；中断重进不重复安装 B 且不无限回退 | `reliability-audit-r2.test.mjs` `[R2-01]` & `[R2-01 & R2-08]` 覆盖无恢复点、恢复成功、恢复失败、重启抛错、缺启动回执、中断重进与上限拦截 | 真实 DSH 自更新故障制品恢复与浏览器重连后任务展示 |
| **R2-02** | 缺失 Profile 且目标 `99.0.1`、宿主健康时执行器仍报 `succeeded / verified_running` | `index.js` + `platform.mjs` + `manager.mjs`（`verifyGatewayEvidence` / `verifyGatewayRuntimeEvidence`）+ `runner.mjs` 强制 4 柱分离校验（安装记录、精确制品/版本/SHA、宿主健康、关联本次启动 PID/时间戳/Nonce/实例/Profile/制品的一次性 `boot-receipt-<id>.json`）；缺证据一律失败并衔接 R2-01；未新增常驻进程或心跳 | `reliability-audit-r2.test.mjs` `[R2-02 & R2-08]` 复现最小用例并覆盖缺文件、损坏 JSON、版本不符、同版本不同 SHA、无回执、过期回执、错 PID 与错 Nonce | 真实 DSH 重启后 `index.js` 一次性回执写入时序验证 |
| **R2-03** | 正常 CLI 升级提示手动 `stop` 后，升级按 `stopped` 跳过启动验证，`start` 脱离事务 | `manager.mjs` + `transactions.mjs`：运行中目标实例未确认时返回 `RUNNING_INSTANCES_CONFIRMATION_REQUIRED`；确认（`--yes`）后维护停机（保留 `desiredState`）→ 应用 → 启动验证 → 失败按 R2-07 恢复 A；原本停止实例保持停止并持久化 `pendingVerification` 恢复点，首次 `start` 校验健康，失败自动按 R2-07 回退 A（`FIRST_START_ROLLED_BACK`），成功则清理并晋升健康版本；共享安装有兄弟运行实例时返回 `SHARED_INSTANCES_RUNNING` 并列出全部受影响实例，绝不擅自停兄弟实例 | `reliability-audit-r2.test.mjs` `[R2-03 & R2-07]` & `[R2-03]` 走默认 `runCliCommand` 覆盖无 `--yes` 提示、`--yes` 维护升级回退、`stop → upgrade → start` 失败回退与成功晋升、以及双实例共享安装护栏 | 真实 DSH Web CLI 跨版本升级/首次启动失败回退实机验证 |
| **R2-04** | 插件安装后未运行验证即写 `verifiedAt`，且 `mutateRegistry().catch(() => {})` 吞写错 | `manager.mjs` 分离 `pending_verification` / `verified` / `failed` 状态与 `installedAt`/`verifiedAt`/`failedAt`/`failureReason`，新增 `markPluginArtifactVerification` 与 `getVerifiedPluginRecoveryPoint`；默认回退只选最近不同已验证制品（跳过失败与未验证项），移除注册表写入静默 `.catch(() => {})` | `reliability-audit-r2.test.mjs` `[R2-04 & R2-05]` 覆盖 A 已验证 → B 失败 → C 安装后回退选 A（同版本不同 SHA）、以及注册表写入抛错不吞错 | — |
| **R2-05** | `registerInstance` 与 `bootstrapSetup` 已有实例分支在启动前即写入 `healthyVersions` | `manager.mjs` 统一经 `_commitHealthyVersion` 仅在实际健康验证通过后晋升 `healthyVersions`，移除 `registerInstance` 与 `bootstrapSetup` 提前写入 | `reliability-audit-r2.test.mjs` `[R2-04 & R2-05]` 覆盖 `setup(start:false)`、重跑 `setup`、`setup(start:true)` 失败均不晋升，仅健康启动后晋升 | — |
| **R2-06** | Windows 登录任务 `.cmd` 退出或重登录旧 PID 失效/被复用时可能无法识别实际 DSH 进程 | `platform.mjs` 新增 Windows `queryServiceStatus` 登录任务识别与 `discoverOwnedProcess`（`Win32_Process` + `verifyProcessOwnership` + 跳过壳包装器与 Electron 子进程）；`process-probe.mjs` 兼容带引号的 `"--profile"`/`"--port"`；`manager.mjs` `_inspectInstanceLive` 接入活体发现并修正 `stopInstance` 归属拦截逻辑 | `reliability-audit-r2.test.mjs` `[R2-06]` 覆盖重登录、旧 PID 被 `notepad.exe` 复用、带引号任务启动参数识别、防重复启动、拦截升级、精准停目标 PID 及归属不明拒绝误杀 | 独立 Windows 测试机真实注销/重新登录后 Task Scheduler 实机验证 |
| **R2-07** | `onRollback` 先重启旧版再由事务引擎恢复配置快照，旧版无法读新版配置会恢复失败 | `transactions.mjs` 拆分 `onRollbackBeforeSnapshot` → `restoreScopedSnapshot` → `onRollbackAfterSnapshot`；`manager.mjs` 事务回退与首次启动回退均严格执行：停故障版本 → 恢复旧程序 → 恢复本次范围配置快照（不触碰用户数据）→ 按原状态启动 → 验证最终状态 | `reliability-audit-r2.test.mjs` `[R2-03 & R2-07]` 用旧版拒绝解析新版配置的用例断言精确时间线顺序并校验 `sessions/keep.db` 完好 | 真实跨版本配置不兼容升级回退实机验证 |
| **R2-08** | `runner.mjs` 将安装 `result.ok:true` 透传到失败任务，且 `redact.mjs` 共享对象误标 `[CIRCULAR]` | `runner.mjs` 统一 `buildUnifiedResult` 使 `task.result.ok === (task.status === 'succeeded')` 并附 `outcome`，阶段结果仅保存在 `stages`；`redact.mjs` 改为调用栈级循环检测避免同级复用对象被替换 `[CIRCULAR]`；`service.js` 与 `client.js` 同步补齐 `task.outcome.*` / `task.verify.*` EN/ZH 字典与展示 | `reliability-audit-r2.test.mjs` `[R2-02 & R2-08]` & `[R2-01 & R2-08]` + `client-contract.test.mjs` 覆盖返回失败、抛异常、恢复成功、恢复失败，校验 CLI / 持久化存储 / Host RPC 一致 | 真实浏览器断线重连后任务结果卡片视觉核验 |
