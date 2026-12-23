# 小星网关 V1｜架构设计说明

## 1. 定位与边界

`@xiaoxing/gateway` V1 是面向 DeepSeek Harness（`^0.3.0-rc.4`）的**本机套件管理与命令协调插件**，而非网络反向代理。

### 已确立的四项核心决策

1. **运行管理**：依靠系统原生服务管理器；独立脚本按需运行，宿主中断类任务由一次性分离进程 `deploy/core/runner.mjs` 执行完即退出。**无常驻守护进程、无定时健康检查、无独立 IPC 管理服务。**
2. **实例管理（方案 C）**：底层与独立脚本支持本机多实例（分离 Installation / Profile / Instance）；DSH 前端严格限定仅管理当前自身所在的单一实例。
3. **命令能力**：业务插件通过可选 Cordis 服务 `xiaoxingCommands` 贡献命令，网关统一注册到 DSH 原生 `ctx.commands`。支持启禁、重命名、纯别名、冲突检查与 Profile 级持久化；**不做预填参数快捷命令、提示词模板或脚本编排**。
4. **插件边界**：本次交付仅含 `@xiaoxing/gateway` 与版本化命令贡献规范 V1，使用内置只读 `/xstatus`、`/xcommands` 及测试替身验证；不修改其他小星插件，不接管非 `@xiaoxing/*` 插件。

### 严格禁止项

- 不修改 DSH 源码；前端仅只读展示 DSH 版本与兼容性，禁止任何安装、升级、切换、回退、卸载 DSH 本体入口（包括通过诊断修复接口绕过）。
- V1 不含反向代理、登录页、换证转发、TLS 证书管理或公网暴露。
- 不依赖兄弟插件目录相对导入，父目录不建总仓库。

---

## 2. 模块拓扑

```text
小星Bot/plugins/gateway/
├── index.js                      Host 入口：提供 xiaoxingCommands 与 xiaoxingGateway，注册 /xstatus & /xcommands
├── client.js                     Client 入口：设置 → 小星网关（5 个视图，纯 --dsw-alias-* 令牌，EN/ZH）
├── lib/
│   ├── errors.js                 GatewayError、稳定错误码与脱敏门面
│   ├── commands/
│   │   ├── protocol.js           Protocol v1 校验、身份映射、防冒认上下文核验（@xiaoxing/gateway/commands）
│   │   ├── config-store.js       按 Profile 隔离的原子 JSON 覆盖存储
│   │   ├── registry.js           XiaoxingCommandsService（原生注册/销毁、冲突与遮蔽、原子重命名）
│   │   └── builtin-commands.js   只读内置命令 /xstatus 与 /xcommands
│   └── host/
│       ├── instance-bridge.js    当前实例识别与独立管理器桥接（缺失时优雅降级为只读诊断+命令模式）
│       ├── plugin-suite.js       基于原生 pluginManager 的 @xiaoxing/* 套件插件协调（自更新交由外部任务）
│       └── service.js            XiaoxingGatewayService（20 个 Remote 方法，严格拦截越权操作）
└── deploy/                       零外部依赖、可脱离网关插件目录独立分发的管理工具
    ├── xiaoxing.ps1              Windows PowerShell 引导入口
    ├── xiaoxing.sh               Linux / macOS Shell 引导入口
    └── core/
        ├── fs-atomic.mjs         原子写、跨进程文件锁（含死 PID 接管）、受保护用户数据过滤与范围快照
        ├── redact.mjs            日志、错误与诊断报告脱敏器
        ├── state-store.mjs       Installation / Profile / Instance / Transaction / Task / Snapshot / Events 存储
        ├── platform.mjs          跨平台能力检测、已有安装发现、原生自启动渲染与官方 CLI 封装
        ├── process-probe.mjs     进程归属核验与 8 态健康综合判定
        ├── release.mjs           SemVer 兼容判定、Release 清单解析与流式 SHA-256 校验
        ├── transactions.mjs      带快照、锁与日志的更新事务引擎及断电中断恢复
        ├── diagnostics.mjs       6 类按需诊断、安全修复匹配与前端 CLI-only 防护
        ├── manager.mjs           GatewayManager 统一业务编排
        ├── runner.mjs            一次性分离任务执行器（执行完毕即退出）
        └── cli.mjs               非交互 CLI + 交互式终端菜单
```

---

## 3. Remote RPC 契约（Host ↔ Client）

`XiaoxingGatewayService` 通过 `@deepseek-ai/dsh-typert-protocol/remote-methods` 暴露以下 20 个直接方法（避开 `RemoteNamespaceService.prototype.remove` 保留名）：

- 运行概览与当前实例：`getOverview`、`previewInstanceAction`、`executeInstanceAction`、`getTaskStatus`
- 小星插件管理：`listSuitePlugins`、`manageSuitePlugin`
- 命令管理：`listCommands`、`configureCommand`、`resetCommand`、`pruneOrphanCommand`、`inspectCommandConflicts`
- 诊断、修复与快照：`runDiagnostics`、`previewRepair`、`applyRepair`、`exportDiagnosticReport`、`createBackup`、`listBackups`、`restoreBackup`
- 设置：`getSettings`、`saveSettings`

所有方法均返回统一脱敏信封（`{ ok: true, ... }` 或 `{ ok: false, code, message, retryable, details? }`），不向前端抛出未处理异常，也不泄漏任何密钥或凭据。
