# 小星网关独立部署与管理脚本（`deploy/`）

本目录可脱离 `@xiaoxing/gateway` 插件目录**独立分发与运行**，零第三方依赖，仅需要 Node.js（`>= 24.22.3`）即可在 DSH 未安装、无法启动或网关未加载时完成初始化、接入、诊断修复、备份回退与版本管理。

## 快速开始

- **免克隆远程引导（空机器推荐）**：
  - Linux / macOS（交互式安装向导）：`curl -fsSL https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.sh | sh`
  - Windows（交互式安装向导）：`irm https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.ps1 | iex`
  - 非交互一键安装：`setup --mode web --channel stable|dev --plugins full|core|<list> [--auto-update-plugins] --start`
- **Windows（PowerShell）**：
  ```powershell
  pwsh -NoProfile -ExecutionPolicy Bypass -File .\xiaoxing.ps1 --help
  pwsh -NoProfile -ExecutionPolicy Bypass -File .\xiaoxing.ps1 setup --mode web --dry-run
  pwsh -NoProfile -ExecutionPolicy Bypass -File .\xiaoxing.ps1 init
  pwsh -NoProfile -ExecutionPolicy Bypass -File .\xiaoxing.ps1 discover
  ```
- **Linux / macOS（Shell）**：
  ```sh
  sh ./xiaoxing.sh --help
  sh ./xiaoxing.sh setup --mode web --dry-run
  sh ./xiaoxing.sh init
  sh ./xiaoxing.sh discover
  ```
- **交互式菜单**：在交互终端中不带参数直接运行 `xiaoxing.ps1` 或 `xiaoxing.sh`。

## 常用选项

- `--instance <id>`：指定目标实例（本机存在多实例时，所有写操作强制要求显式指定）。
- `--state-dir <dir>`：指定独立状态目录（便于测试隔离，不影响默认 `~/.dsh`）。
- `--offline-dir <dir>` + `--manifest <file>`：使用本地离线制品与 SHA-256 校验清单。
- `--dry-run`：仅预览影响与将要执行的配置/命令，不写入文件、不触碰进程或系统服务。
- `--yes`：非交互模式下显式确认修复或变更操作。
- `--json`：输出结构化 JSON。

## 关键文件

- `xiaoxing.ps1` / `xiaoxing.sh`：跨平台引导脚本，负责定位 Node.js 运行时并转发给 `core/cli.mjs`。
- `core/cli.mjs`：非交互 CLI 与交互菜单入口。
- `core/runner.mjs`：供宿主重启、停止与网关自更新使用的一次性分离执行器，执行完立即退出（无常驻守护进程）。
- `core/*.mjs`：跨平台共享管理核心（状态存储、平台适配、进程归属核验、制品校验、事务快照、诊断修复）。

完整部署、自启动策略与故障排查说明请见 [部署与运维指南](../docs/deployment-and-ops.md)。
