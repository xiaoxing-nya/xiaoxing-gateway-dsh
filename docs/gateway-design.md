# 小星网关 V1｜架构设计说明

## 1. 定位与边界

`@xiaoxing/gateway` V1 是面向 DeepSeek Harness（`^0.3.0-rc.4`）的**本机套件管理与命令协调插件**，而非反向代理。

### 核心决策

1. **运行管理**：依托系统原生服务管理器与按需执行的独立脚本；宿主中断类任务由一次性分离进程 `deploy/core/runner.mjs` 执行完毕即退出。**无常驻守护进程、无定时健康检查、无独立 IPC 管理服务。**
2. **实例管理（方案 C）**：底层与独立脚本支持本机多实例（分离 Installation / Profile / Instance）；DSH 前端严格限定仅管理当前所在的单一实例。
3. **命令能力**：业务插件通过可选 Cordis 服务 `xiaoxingCommands` 贡献命令，网关统一注册到 DSH 原生 `ctx.commands`；支持启禁、重命名、纯别名、冲突检查与 Profile 级持久化，**不做预填参数快捷命令、提示词模板或脚本编排**。
4. **插件边界**：仅协调 `@xiaoxing/*` 套件插件，不接管非小星插件，不依赖兄弟插件源码目录。

### 严格禁止项

- 不修改 DSH 源码；前端仅只读展示 DSH 版本与兼容性，禁止任何安装、升级、回退或卸载 DSH 本体的入口（包括经诊断修复接口绕过）。
- 不含反向代理、公网登录页、换证转发、TLS 证书管理或公网暴露。
- 不在父目录建立总仓库，也不与兄弟插件共享可变状态。

---

## 2. 模块拓扑

以下列出主要源码与运维入口（完整文件清单以仓库为准）：

```text
gateway/
├── index.js                      Host 入口：提供 xiaoxingCommands / xiaoxingGateway，写入一次性启动回执
├── client.js                     Client 入口：设置 → 小星网关（5 个视图，--dsw-alias-* 令牌，EN/ZH）
├── cordis.patch.yml              DSH bundle 注册声明（dataDir 指向 dshHomePath('xiaoxing', 'gateway')）
├── install.sh / install.ps1      免克隆单文件远程引导脚本（自动拉取 deploy/ 与便携版 Node.js 24）
├── locale/ / icon.svg            中英文插件元信息与自包含图标
├── scripts/check-package.mjs     包契约、deploy/ 独立性、相对文档链接与全量语法校验
├── tests/                        12 套隔离自动化测试（由 tests/run.mjs 调度）
├── lib/
│   ├── errors.js                 GatewayError、稳定错误码与脱敏门面
│   ├── commands/
│   │   ├── protocol.js           Protocol v1 校验、身份映射与防冒认核验（@xiaoxing/gateway/commands）
│   │   ├── config-store.js       按 Profile 隔离的原子 JSON 覆盖存储
│   │   ├── registry.js           XiaoxingCommandsService（原生注册/销毁、冲突/遮蔽检测、原子重命名）
│   │   └── builtin-commands.js   只读内置命令 /xstatus 与 /xcommands
│   └── host/
│       ├── instance-bridge.js    当前实例识别与独立管理器桥接（缺失时降级为只读诊断 + 命令模式）
│       ├── plugin-suite.js       基于原生 pluginManager 的 @xiaoxing/* 协调（自更新交由外部任务）
│       └── service.js            XiaoxingGatewayService（20 个 Remote 方法，强制权限与单实例护栏）
└── deploy/                       零第三方依赖、可独立分发的管理工具
    ├── xiaoxing.ps1 / .sh        Windows / Linux / macOS 引导入口
    └── core/
        ├── fs-atomic.mjs         原子写、跨进程文件锁（含死 PID 接管）、受保护用户数据过滤与范围快照
        ├── redact.mjs            日志、错误与诊断报告脱敏器（调用栈级循环检测、默认路径脱敏）
        ├── state-store.mjs       Installation / Profile / Instance / Transaction / Task / Snapshot / Events 存储
        ├── platform.mjs          平台能力探测、安装发现、原生自启动管理、官方 CLI 封装与磁盘版本读取
        ├── process-probe.mjs     进程归属核验（拒绝壳包装器）与 8 态健康综合判定
        ├── release.mjs           SemVer 兼容、渠道/目录解析、SHA-256/SHA-512 校验与模块内容指纹
        ├── transactions.mjs      带快照、锁与日志的更新事务引擎及断电中断恢复
        ├── diagnostics.mjs       按需诊断（Node/宿主/Profile 模板/插件/配置/自启动/冲突/事务/任务/命令/快照）
        ├── manager.mjs           GatewayManager 统一业务编排
        ├── runner.mjs            一次性分离任务执行器（含 --reparent 跳板与单次自动恢复）
        └── cli.mjs               非交互 CLI、交互式安装向导与中文管理菜单
```

---

## 3. Remote RPC 契约（Host ↔ Client）

`XiaoxingGatewayService` 通过 `@deepseek-ai/dsh-typert-protocol/remote-methods` 暴露 20 个直接方法（绑定 `this.typertRemote`，统一纯标识符参数 `(request)` 以满足 DSH `dsh-api-gateway` SRC Remote 发现约束，避开保留名 `remove`）：

- **实例与任务**：`getOverview`、`previewInstanceAction`、`executeInstanceAction`、`getTaskStatus`
- **小星插件**：`listSuitePlugins`、`manageSuitePlugin`
- **自定义命令**：`listCommands`、`configureCommand`、`resetCommand`、`pruneOrphanCommand`、`inspectCommandConflicts`
- **诊断、修复与快照**：`runDiagnostics`、`previewRepair`、`applyRepair`、`exportDiagnosticReport`、`createBackup`、`listBackups`、`restoreBackup`
- **设置**：`getSettings`、`saveSettings`

统一返回脱敏信封 `{ ok: true, ... }` 或 `{ ok: false, code, message, retryable, details? }`。`saveSettings` 按分组独立提交与报告结果（局部失败返回 `ok: false, partialSuccess: true`）。

---

## 4. 关键可靠性设计

- **4 柱运行证据校验**：判定网关更新/启动为 `verified_running` 必须同时通过：① 安装记录、② 独立于 Profile 依赖声明的模块文件内容 SHA-256 指纹与 `pnpm-lock.yaml` 提交证明、③ 宿主健康与磁盘实际版本、④ 绑定本次 PID、`bootNonce`、实例与 Profile 的一次性启动回执（`boot-receipt-<instanceId>.json`）。历史中缺乏运行验证的旧记录标记为 `legacy_unverified`，不参与自动回退。
- **一次性执行与单次自动恢复**：宿主重启、停止与 `@xiaoxing/gateway` 自更新交由 `runner.mjs` 执行（Windows 使用 `--reparent` 双派生跳板脱离 DSH 进程树，避免终止宿主时误杀执行器）。任务进入 `installing` 前先将可变分支固化为不可变目标 SHA；重入时先核验磁盘真实状态并限制重入次数。重启或验证失败/抛异常时触发单次固定旧制品回退，统一契约 `task.result.ok === (task.status === 'succeeded')`（恢复成功仍判原更新失败）。
- **严格回退顺序**：涉及版本与配置快照的回退固定按「停故障版本 → 恢复旧程序并独立核验磁盘版本 → 恢复本次范围配置快照（不触碰用户数据）→ 按原运行意愿启动并验证最终状态」执行。
- **健康版本晋升纪律**：`healthyVersions` 仅在真实就绪验证通过后晋升；被动状态查询仅刷新 `lastHealthyAt`，不越权晋升版本或清除其他实例的 `pendingVerification`。
