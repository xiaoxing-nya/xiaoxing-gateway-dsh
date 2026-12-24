# 小星网关独立部署与管理脚本（`deploy/`）

本目录零第三方依赖，可脱离 `@xiaoxing/gateway` 插件目录独立分发与运行。仅需满足 `^24.22.3 || >=26.13.1` 的 Node.js（或由远程引导脚本自动配置隔离便携版 Node.js 24），即可在 DSH 未安装、无法启动或网关未加载时完成部署、接入、诊断修复、快照恢复与版本管理。

## 快速开始

- **Windows（PowerShell）**：
  ```powershell
  pwsh -NoProfile -ExecutionPolicy Bypass -File .\xiaoxing.ps1 --help
  pwsh -NoProfile -ExecutionPolicy Bypass -File .\xiaoxing.ps1 setup --mode web --dry-run
  pwsh -NoProfile -ExecutionPolicy Bypass -File .\xiaoxing.ps1 discover
  ```
- **Linux / macOS（Shell）**：
  ```sh
  sh ./xiaoxing.sh --help
  sh ./xiaoxing.sh setup --mode web --dry-run
  sh ./xiaoxing.sh discover
  ```
- **交互模式**：在终端中无参数运行 `xiaoxing.ps1` / `xiaoxing.sh` 进入中文管理菜单；运行 `setup --interactive`（或无参数执行根目录远程引导脚本）进入交互式安装向导。

> 空机器免克隆一键引导命令见仓库根目录 [README](../README.md)。

## 常用选项

| 选项 | 说明 |
|---|---|
| `--instance <id>` | 指定目标实例（多实例时所有写操作强制要求显式指定） |
| `--state-dir <dir>` | 覆盖管理器状态目录（默认 `${DSH_HOME:-~/.dsh}/xiaoxing/gateway/manager`） |
| `--channel stable\|dev` | `setup` / `dsh` 通道选择（`stable` → `latest`/`stable.yml`，`dev` → `next`/`nightly.yml`） |
| `--plugins full\|core\|none\|<list>` | `setup` 插件组合（`full` 完整三件套、`core` 仅网关、逗号分隔包名或 `none`） |
| `--offline-dir <dir>` + `--manifest <file>` | 使用本地离线制品与校验清单 |
| `--registry <url>` | 覆盖 npm registry 地址 |
| `--strict` | 配合 `doctor check` 使用；存在错误项时返回非零退出码 |
| `--dry-run` | 仅预览操作计划，不写入文件、不触碰进程或系统服务 |
| `--yes` / `-y` | 非交互模式下显式确认变更或恢复操作 |
| `--json` | 输出结构化 JSON（参数错误同样输出可解析 JSON） |
| `-v` / `--version` | 输出 CLI 版本、入口路径与能力清单（等价于 `version` 子命令） |
| `-h` / `--help` | 查看帮助（支持 `<command> --help` 查看子命令示例） |

## 常用环境变量

| 变量 | 用途 |
|---|---|
| `DSH_HOME` | 覆盖默认 DSH 主目录（默认为 `~/.dsh`） |
| `XIAOXING_GATEWAY_STATE_DIR` | 覆盖管理器状态目录（优先级高于默认路径，低于 `--state-dir`） |
| `XIAOXING_NODE` | 显式指定 Node.js 可执行文件路径 |
| `XIAOXING_WINDOWS_SERVICE_WRAPPER` | Windows Web `boot` 服务所需的 Win32 SCM 包装器路径（如 WinSW / NSSM） |
| `XIAOXING_CLI_DIR` | 远程引导脚本安装独立 CLI 的目标目录（默认 `${DSH_HOME}/xiaoxing/cli`） |
| `XIAOXING_REPO` / `XIAOXING_REF` | 覆盖引导脚本下载仓库与分支/标签（默认 `xiaoxing-nya/xiaoxing-gateway-dsh` / `main`） |
| `XIAOXING_ARCHIVE_URL` | 覆盖引导脚本下载归档 URL 或本地 `.tar.gz`/`.zip` 路径 |
| `XIAOXING_AUTO_NODE` | 设为 `0` 时禁用自动下载便携版 Node.js 24 |
| `XIAOXING_NODE_VERSION` / `XIAOXING_NODE_MIRROR` | 指定便携版 Node.js 版本通道（默认 `latest-v24.x`）与镜像源（默认 `https://nodejs.org/dist`） |
| `XIAOXING_NODE_ARCHIVE` | 指定离线便携版 Node.js 归档路径，跳过联网下载 |
| `XIAOXING_NO_MODIFY_PATH` | 设为 `1` 时跳过修改 shell rc / Windows 用户 `PATH` |
| `XIAOXING_CLI_ONLY` / `XIAOXING_NONINTERACTIVE` | 设为 `1` 时跳过引导脚本的交互式安装向导 |

## 关键文件

- `xiaoxing.ps1` / `xiaoxing.sh`：跨平台引导脚本，负责定位 Node.js 运行时并转发给 `core/cli.mjs`。
- `core/cli.mjs`：非交互 CLI、交互式安装向导与中文管理菜单。
- `core/runner.mjs`：宿主重启、停止与网关自更新的一次性分离执行器，执行完毕立即退出。
- `core/*.mjs`：共享管理核心（状态存储、平台适配、进程归属核验、制品校验、事务快照、诊断修复）。

完整数据模型、命令速查、自启动策略与故障排查见 [部署与运维指南](../docs/deployment-and-ops.md)。
