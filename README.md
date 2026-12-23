# @xiaoxing/gateway（小星网关 V1）

面向 DeepSeek Harness（`^0.3.0-rc.4`）的**本机套件管理与命令协调插件**，同时随仓库在 `deploy/` 下独立维护跨平台部署与运维脚本。

> **V1 边界说明**：本版本聚焦本机实例管理、小星插件协调、按需诊断修复与原生命令贡献标准 V1。**不包含**反向代理、公网登录页、换证转发、TLS 证书管理、后台常驻守护进程或定时健康检查。前端仅管理当前运行中的单一实例，DSH 宿主版本在前端为只读展示（安装、升级、回退与卸载仅在独立部署脚本提供）。

## 快速安装

### 方式 A：已有 DSH，直接安装 `@xiaoxing/gateway` 插件（无需克隆仓库）

```bash
dsh plugin add https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/refs/heads/main.tar.gz
```

### 方式 B：空机器从 0 一键部署（免手工 `git clone`）

- **Linux / macOS（Shell）**：
  ```sh
  # 默认直接进入交互式安装向导（依次选择 DSH 正式版/开发版、小星插件组合、插件启动前自动更新与立即启动）
  curl -fsSL https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.sh | sh

  # 非交互一条命令安装（DSH 正式版 Web + 完整小星三件套 + 立即启动）
  curl -fsSL https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.sh | sh -s -- setup --mode web --channel stable --plugins full --start

  # 仅拉取独立 CLI（不进入安装向导）
  curl -fsSL https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.sh | XIAOXING_CLI_ONLY=1 sh
  ```
- **Windows（PowerShell）**：
  ```powershell
  # 默认直接进入交互式安装向导（依次选择部署形态、DSH 正式版/开发版、小星插件组合、插件启动前自动更新）
  irm https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.ps1 | iex

  # 非交互一条命令安装（DSH 正式版 Web + 完整小星三件套 + 立即启动）
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.ps1))) setup --mode web --channel stable --plugins full --start

  # 仅拉取独立 CLI（不进入安装向导）
  $env:XIAOXING_CLI_ONLY = '1'; irm https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.ps1 | iex
  ```
  若机器尚未安装 Node.js（或系统版本不满足 DSH 要求的 `^24.22.3 || >=26.13.1` 或缺少 `npm`），`install.sh` / `install.ps1` 会自动从官方 `nodejs.org/dist/latest-v24.x` 下载并校验 SHA-256，安装隔离便携版 Node.js 24 到 `~/.dsh/xiaoxing/runtime/node`（**无需 root / 管理员权限、不污染系统环境**），并自动创建 `xiaoxing` 命令入口（Linux/macOS 软链到 `~/.local/bin/xiaoxing`，Windows 创建 `%USERPROFILE%\.dsh\xiaoxing\bin\xiaoxing.cmd`）。
  交互向导支持选择 DSH 正式版（`stable` -> `latest` / `stable.yml`）或开发版（`dev` -> `next` / `nightly.yml`）、小星三件套组合（`full` 完整套件 / `core` 仅核心网关 / 自定义逐个勾选），以及是否开启「实例启动前插件自动更新」（默认关闭，无常驻守护进程）。支持通过 `XIAOXING_CLI_ONLY=1`、`XIAOXING_NONINTERACTIVE=1`、`XIAOXING_ARCHIVE_URL`、`XIAOXING_NODE_MIRROR`、`XIAOXING_NODE_VERSION`、`XIAOXING_NODE_ARCHIVE`、`XIAOXING_AUTO_NODE=0`、`XIAOXING_NO_MODIFY_PATH=1`、`XIAOXING_CLI_DIR`、`XIAOXING_REF` 定制行为；所有写操作均支持 `--dry-run` 预演。

## 核心能力

1. **命令接口标准 V1（`xiaoxingCommands`）**
   - 业务插件通过可选 Cordis 服务 `xiaoxingCommands` 贡献命令定义，网关统一注册到 DSH 原生 `ctx.commands`。
   - 支持启禁、主命令重命名、纯别名（调用同一处理器，不做预填参数快捷命令）、全局冲突与 Agent 局部遮蔽检测、按 Profile 隔离的配置持久化与恢复默认。
   - 内置两条只读验证命令：`/xstatus`（当前实例只读状态概览）与 `/xcommands`（托管命令与状态列表）。
   - 完整规范与接入示例见 [命令贡献接口规范 V1](docs/command-protocol-v1.md)。

2. **独立跨平台管理脚本与共享核心（`deploy/`）**
   - Windows PowerShell（`deploy/xiaoxing.ps1`）、Linux/macOS Shell（`deploy/xiaoxing.sh`）引导入口 + 零依赖跨平台 JS 核心（`deploy/core/`）。
   - 支持本机多实例（严格区分安装、Profile、实例）、多实例写操作防错、并发可写 Profile 保护、系统原生自启动（Windows Service / Task Scheduler、`systemd`、`launchd`）、制品 SHA-256 校验、范围明确快照、事务断电中断识别与保护用户数据的安全回退。
   - 宿主重启、停止与网关自更新均通过持久化任务交由系统服务管理器或一次性外部执行器（`deploy/core/runner.mjs`）完成，执行完立即退出。
   - 详见 [独立部署脚本说明](deploy/README.md) 与 [部署与运维指南](docs/deployment-and-ops.md)。

3. **DSH 设置页（设置 → 小星网关）**
   - 复用 DSH 原生 `settings.section` 布局与 `--dsw-alias-*` 明暗主题令牌，支持中英文切换。
   - 提供五个专注视图：**运行概览**、**插件管理**（仅 `@xiaoxing/*`）、**自定义命令**、**诊断与修复**、**设置**（仅展示当前平台实际支持的自启动与恢复能力）。

## 文档导航

- [架构设计说明](docs/gateway-design.md)
- [命令贡献接口规范 V1](docs/command-protocol-v1.md)
- [部署、运维与故障排查指南](docs/deployment-and-ops.md)
- [分平台验收与验证记录](docs/acceptance-matrix.md)
- [独立部署脚本说明](deploy/README.md)
- [维护与提交约定](CONTRIBUTING.md)

## 本地校验与测试

在仓库根目录执行（不改动真实用户 `~/.dsh` 或当前运行的 DSH 环境）：

```powershell
npm run check
npm test
```

## 许可与作者

- 作者：`xiaoxing-nya <xiaoxing_bot@luoli.my>`
- 许可：[MIT](LICENSE)
