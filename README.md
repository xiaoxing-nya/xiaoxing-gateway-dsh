# @xiaoxing/gateway（小星网关 V1）

面向 DeepSeek Harness（`^0.3.0-rc.4`）的**本机套件管理与命令协调插件**，随仓库在 `deploy/` 下独立维护零依赖跨平台部署与运维脚本。

> **V1 边界**：聚焦本机实例管理、`@xiaoxing/*` 插件协调、按需诊断修复与命令贡献标准 V1。不含反向代理、登录页、换证转发、TLS 证书管理、常驻守护进程或定时健康检查。前端仅管理当前运行的单一实例，DSH 宿主版本只读展示（安装、升级、回退与卸载仅由独立脚本提供）。

## 快速安装

### 方式 A：已有 DSH，直接安装插件

```sh
dsh plugin add https://github.com/xiaoxing-nya/xiaoxing-gateway-dsh/archive/refs/heads/main.tar.gz
```

### 方式 B：空机器免克隆一键部署

- **Linux / macOS（Shell）**：
  ```sh
  # 默认进入交互式安装向导（选通道、插件组合、启动前自动更新与立即启动）
  curl -fsSL https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.sh | sh

  # 非交互安装（DSH 正式版 Web + 完整小星三件套 + 立即启动）
  curl -fsSL https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.sh | sh -s -- setup --mode web --channel stable --plugins full --start

  # 仅安装独立 CLI（不进入向导）
  curl -fsSL https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.sh | XIAOXING_CLI_ONLY=1 sh
  ```
- **Windows（PowerShell）**：
  ```powershell
  # 默认进入交互式安装向导
  irm https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.ps1 | iex

  # 非交互安装（DSH 正式版 Web + 完整小星三件套 + 立即启动）
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.ps1))) setup --mode web --channel stable --plugins full --start

  # 仅安装独立 CLI（不进入向导）
  $env:XIAOXING_CLI_ONLY = '1'; irm https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.ps1 | iex
  ```

上述两类引导脚本共用以下行为：

- **自动运行时**：若系统缺少 `node`/`npm` 或版本不满足 `^24.22.3 || >=26.13.1`，自动从官方源下载并校验 SHA-256，隔离安装便携版 Node.js 24 至 `${DSH_HOME:-~/.dsh}/xiaoxing/runtime/node`（免 root/管理员权限，不污染系统环境）。
- **快捷入口**：Linux/macOS 软链至 `~/.local/bin/xiaoxing`；Windows 创建 `%DSH_HOME%\xiaoxing\bin\xiaoxing.cmd`（默认 `%USERPROFILE%\.dsh`）。
- **可选项与安全预览**：支持选择 `stable` / `dev` 通道、插件预设（`full` / `core` / 自定义 / `none`）及「实例启动前插件自动更新」（默认关闭）。所有写操作与引导预览均支持 `--dry-run`（零持久化副作用）。环境变量与命令行参数明细见 [独立部署脚本说明](deploy/README.md)。

## 核心能力

1. **命令接口标准 V1（`xiaoxingCommands`）**：业务插件通过可选 Cordis 服务贡献斜杠命令，网关统一注册到 DSH 原生 `ctx.commands`；支持启禁、重命名、纯别名、冲突/局部遮蔽检测与按 Profile 持久化。内置只读验证命令 `/xstatus` 与 `/xcommands`。详见 [命令贡献接口规范 V1](docs/command-protocol-v1.md)。
2. **独立跨平台管理脚本（`deploy/`）**：提供 `xiaoxing.ps1` / `xiaoxing.sh` 与零依赖核心 `deploy/core/`，支持多实例隔离、原生自启动、制品校验、范围快照、中断事务/任务恢复与安全回退；重启、停止与自更新通过一次性分离执行器完成。详见 [部署与运维指南](docs/deployment-and-ops.md)。
3. **DSH 设置页（设置 → 小星网关）**：复用原生 `settings.section` 布局与 `--dsw-alias-*` 主题令牌，支持中英文切换，提供**运行概览**、**插件管理**（仅 `@xiaoxing/*`）、**自定义命令**、**诊断与修复**与**设置**五个视图。

## 文档导航

- [架构设计说明](docs/gateway-design.md) — 边界决策、模块拓扑、Remote RPC 与恢复机制
- [命令贡献接口规范 V1](docs/command-protocol-v1.md) — 接入协议、字段校验与示例
- [部署与运维指南](docs/deployment-and-ops.md) — 数据模型、命令速查、自启动与故障排查
- [分平台验收与验证记录](docs/acceptance-matrix.md) — 自动化测试基线、实机状态与待验项
- [独立部署脚本说明](deploy/README.md) — 独立运行方式、选项与环境变量
- [更新日志](CHANGELOG.md) · [维护与提交约定](CONTRIBUTING.md)

## 本地校验与测试

在仓库根目录执行（不改动真实 `~/.dsh` 或运行中的 DSH 实例）：

```sh
npm run check
npm test
```

## 许可与作者

- 作者：`xiaoxing-nya <xiaoxing_bot@luoli.my>`
- 许可：[MIT](LICENSE)
