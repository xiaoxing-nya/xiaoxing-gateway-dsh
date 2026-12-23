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
