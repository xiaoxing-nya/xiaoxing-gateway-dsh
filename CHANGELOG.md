# Changelog

## 0.1.0 (V1 Development Snapshot — 2026-12-23)

- 建立 `@xiaoxing/gateway` 独立插件仓库与 `deploy/` 零依赖独立部署工具。
- 实现命令贡献协议 V1（`xiaoxingCommands`、`@xiaoxing/gateway/commands`）：提供者上下文防冒认校验、Profile 隔离持久化、原子重命名与冲突保护、Agent 局部遮蔽检测、卸载/重载零残留，以及内置只读 `/xstatus` 与 `/xcommands`。
- 实现跨平台共享管理核心（`deploy/core/`）、一次性分离执行器（`runner.mjs`）、非交互 CLI 与交互菜单（`cli.mjs`）及 Windows/Linux/macOS 引导入口（`xiaoxing.ps1` / `xiaoxing.sh`）。
- 新增免克隆单文件远程引导脚本（`install.sh` / `install.ps1`）、从 0 一键部署命令（`setup`）、真实 Web CLI（`npm install --prefix` + 自动配齐 `pnpm`）与 Windows x64 官方 `stable.yml` Desktop 安装/升级/SHA-512 校验/失败自动回退执行器，以及纯 Node `app.asar` Desktop 版本识别。
- `install.sh` / `install.ps1` 补齐无 Node.js / 低版本 Node.js 机器的免 root 便携 Node.js 24 自动拉取与 `SHASUMS256.txt` 校验（隔离安装到 `~/.dsh/xiaoxing/runtime/node`），修复 `xiaoxing.sh` 经 `~/.local/bin/xiaoxing` 软链调用时的路径解析，并确保 `xiaoxing.sh` / `xiaoxing.ps1` / `platform.mjs`（含 `systemd`、`launchd` 配置）全链路透传便携运行时 `PATH`。
- 实现当前实例 Host Remote 服务（`xiaoxingGateway`，20 个方法）与 `设置 → 小星网关` Client 设置页（EN/ZH 双语、DSH 原生主题令牌、严格单实例与只读 DSH 版本边界）。
- 完成 5 套 21 项隔离自动化测试与 `scripts/check-package.mjs` 静态包契约检查，并在 CNB Debian 13 Linux 无全局 `pnpm` 空白环境中完成 `install.sh` 免克隆管道引导、`setup --mode web --start` 从 0 安装真实 `@deepseek-ai/dsh@0.3.0-rc.4` 与 `@xiaoxing/gateway`、实时 HTTP Remote RPC、真实 `dsh upgrade`（`0.3.0-rc.5`）与 `dsh rollback`（`0.3.0-rc.4`）及一次性重启验收（详见 `docs/acceptance-matrix.md`）。
