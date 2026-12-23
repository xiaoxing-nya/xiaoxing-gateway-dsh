# Changelog

## 0.1.0 (V1 Development Snapshot — 2026-12-23)

- 建立 `@xiaoxing/gateway` 独立插件仓库与 `deploy/` 零依赖独立部署工具。
- 实现命令贡献协议 V1（`xiaoxingCommands`、`@xiaoxing/gateway/commands`）：提供者上下文防冒认校验、Profile 隔离持久化、原子重命名与冲突保护、Agent 局部遮蔽检测、卸载/重载零残留，以及内置只读 `/xstatus` 与 `/xcommands`。
- 实现跨平台共享管理核心（`deploy/core/`）、一次性分离执行器（`runner.mjs`）、非交互 CLI 与交互菜单（`cli.mjs`）及 Windows/Linux/macOS 引导入口（`xiaoxing.ps1` / `xiaoxing.sh`）。
- 实现当前实例 Host Remote 服务（`xiaoxingGateway`，20 个方法）与 `设置 → 小星网关` Client 设置页（EN/ZH 双语、DSH 原生主题令牌、严格单实例与只读 DSH 版本边界）。
- 完成 5 套隔离自动化测试与 `scripts/check-package.mjs` 静态包契约检查；真实环境安装与跨平台实机验收记录为待验收状态。
