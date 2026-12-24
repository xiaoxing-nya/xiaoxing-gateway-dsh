# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。历史测试与实机验证详情见 [分平台验收与验证记录](docs/acceptance-matrix.md)。

## 0.1.0 — 2026-12-25（V1 开发快照）

### 新增

- **插件与命令协议 V1**：建立 `@xiaoxing/gateway` 独立仓库，提供可选 Cordis 服务 `xiaoxingCommands`（`@xiaoxing/gateway/commands`）、防冒认校验、Profile 隔离持久化、原子重命名与冲突/局部遮蔽检测、卸载零残留，以及内置只读命令 `/xstatus` 与 `/xcommands`。
- **Host Remote 服务与设置页**：暴露 20 个 `xiaoxingGateway` Remote 方法及「设置 → 小星网关」五个视图（运行概览、插件管理、自定义命令、诊断与修复、设置），支持中英文切换、明暗主题令牌与严格单实例/只读 DSH 版本边界。
- **独立跨平台管理工具与免克隆引导**：提供零依赖 `deploy/`（`xiaoxing.ps1` / `xiaoxing.sh`、`cli.mjs`、`runner.mjs` 及共享核心）与单文件远程引导脚本 `install.sh` / `install.ps1`；支持无 Node/低版本环境自动安装 SHA-256 校验的隔离便携版 Node.js 24、`xiaoxing` 快捷入口、默认交互式安装向导与 `setup` 一键部署。
- **运维与安全能力**：支持 DSH `stable`/`dev` 通道、小星三件套免 `git` HTTPS tarball 安装（解析不可变 SHA）、启动前插件自动更新、原生自启动（Windows Task Scheduler / Service 门禁、Linux `systemd`、macOS `launchd`）、按实例隔离的范围快照、`instance detach` 与受管 `dsh uninstall` 分离、离线命令编辑、`xiaoxing version`、`doctor check --strict`、`task resume` 及「等待空闲后重启」。

### 变更

- 网关自更新与 DSH 宿主升级统一为严格验证与单次自动恢复闭环：分离安装/待生效/已验证/失败状态，启用 4 柱运行证据校验与独立模块内容指纹，仅在真实就绪后晋升 `healthyVersions`，严格执行「停故障版本 → 恢复旧程序并核验磁盘版本 → 恢复范围快照 → 按原意愿启动并验证」回退顺序。
- 诊断报告默认开启本机路径脱敏（`redactPathsInReports: true`），并支持单次导出开关与 JSON 下载。
- `install.sh` / `install.ps1` 的 `--dry-run` 与交互取消先在临时目录暂存执行，保证零持久化副作用；所有参数错误在 `--json` 下输出可解析 JSON。
- 前端设置页改为按组脏检测提交与局部失败诚实提示；禁用网关需二次显式确认；按版本回退统一规范 `operationPlan`；诊断页问题优先并折叠通过项。

### 修复

- 修复 Windows 进程树终止误杀 `runner.mjs`、壳包装进程误认、非管理员登录自启权限错误与中文输出乱码、`shell: true` 触发 `DEP0190` 警告以及无窗口 `node.exe` 停机无效盲等。
- 修复 Linux 无用户 D-Bus 时 `systemd-user` 误判与孤儿单元文件残留、自定义 Web Profile 缺 `@deepseek-ai/dsh-web-app`（含旧残缺 Profile 诊断与修复）、自启动环境变量透传及常规启动网关回执晋升。
- 修复脱敏 URL 参数多余尾部 `]` 与同级对象误标 `[CIRCULAR]`、跨实例快照恢复与任务恢复未拦截、同版本多安装目录 ID 冲突与重复 `setup` 原位切换 Profile、以及中英文文案与重启/更新结局标签混淆。
