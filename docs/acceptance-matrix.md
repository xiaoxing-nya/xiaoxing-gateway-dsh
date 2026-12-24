# 小星网关 V1｜分平台验收与验证记录

更新日期：2026-12-25

> 本表严格区分 **已真实环境验证**、**已隔离/模拟验证** 与 **尚未验证**；模拟或容器结果不替代真机验收。

## 1. 自动化验证基线

在仓库根目录执行 `npm run check`（包契约、`deploy/` 独立性、相对文档链接与全量 JS/MJS 语法）与 `npm test`（**12 套 66 项**隔离测试）：

| 测试套件 | 用例数 | 覆盖范围 |
|---|---|---|
| [command-protocol.test.mjs](../tests/command-protocol.test.mjs) | 6 | Protocol v1 校验、防冒认、Profile 持久化、冲突/遮蔽、卸载零残留、内置命令 |
| [manager-core.test.mjs](../tests/manager-core.test.mjs) | 9 | 数据模型、多实例防错、锁与快照用户数据保护、中断事务、诊断 |
| [cli-scripts.test.mjs](../tests/cli-scripts.test.mjs) | 5 | 跨平台引导脚本、`setup`、渠道/插件解析与 CLI 退出码 |
| [host-service.test.mjs](../tests/host-service.test.mjs) | 4 | `XiaoxingGatewayService` 20 个 Remote 方法与越权护栏 |
| [client-contract.test.mjs](../tests/client-contract.test.mjs) | 1 | Client 契约、EN/ZH 字典 1:1 对齐与主题令牌 |
| [reliability-audit.test.mjs](../tests/reliability-audit.test.mjs) | 10 | 一轮可靠性整改（P0 #01–#11、P2） |
| [reliability-audit-r2.test.mjs](../tests/reliability-audit-r2.test.mjs) | 7 | 二轮复审整改（R2-01 至 R2-08） |
| [reliability-audit-r3.test.mjs](../tests/reliability-audit-r3.test.mjs) | 7 | 三轮复审整改（R3-01 至 R3-07） |
| [linux-acceptance-fixes.test.mjs](../tests/linux-acceptance-fixes.test.mjs) | 5 | Linux 实机缺陷回归（`BUG-01..03`、`OBS-01/04`） |
| [windows-acceptance-fixes.test.mjs](../tests/windows-acceptance-fixes.test.mjs) | 5 | Windows 实机缺陷回归（`F1..F8`、残缺 Web Profile） |
| [shell-review-fixes.test.mjs](../tests/shell-review-fixes.test.mjs) | 4 | Shell/CLI 体验评审回归（`S01..S10`） |
| [ui-review-fixes.test.mjs](../tests/ui-review-fixes.test.mjs) | 3 | Web UI 体验评审回归（`01..12`） |

---

## 2. 分平台实机验收矩阵

| 平台 / 形态 | 免克隆引导 / 安装 | 宿主升级、回退与插件链路 | 原生自启动 / 服务管理 | Web UI / RPC / 受控重启 | 状态结论 |
|---|---|---|---|---|---|
| **Linux x64 · Web CLI**（Debian 13 容器 + Ubuntu 24.04 实机） | **已真实环境验证**（含零系统 Node `env -i` 便携 Node 24 与 SHA-256 校验） | **已真实环境验证**（真实 `0.3.0-rc.4 ↔ 0.3.0-rc.5` 升降级、共享护栏、`runner.mjs` 故障网关自动恢复、`detach`/`uninstall`） | 容器/无用户 D-Bus 场景已验证 `SYSTEMD_OFFLINE`；**活跃 `systemctl --user` 待验收** | **已真实环境验证**（真实 HTTP Remote RPC、Chrome 5 页 UI、EN/ZH、明暗主题、390×844 无溢出与重启重连） | 主链路通过；活跃 `systemd --user` 待验 |
| **Windows x64 · Web CLI**（Windows 11 26H2 非管理员） | **已真实环境验证**（`install.ps1` 与 `setup`、`init_web_profile`、4 柱证据晋升） | **已真实环境验证**（升降级回退、共享护栏、数据保护、`runner.mjs` 故障包自动恢复、`detach`/`uninstall`） | 旧 `schtasks` 失败后已改用 `Register-ScheduledTask`（已单测），**待实机重测** | UI 5 页/EN/ZH/明暗/390×844（Edge headless）已验；受控重启误杀 `runner.mjs` 已修复（`F1`），**待实机重测** | 主链路通过；`F1–F8` 待实机复验 |
| **Windows x64 · Desktop** | 已实测读取本机 `app.asar` 与联网解析 `stable.yml`（SHA-512） | 升降级与回退已隔离模拟验证；**实机待验收** | Task Scheduler 契约已单测；**实机待验收** | **待验收** | 待独立测试机实机验收 |
| **Linux · Desktop** | 未核实官方制品源（默认拒绝盲装，需显式 `--manifest`） | — | XDG Autostart 已单测 | **待验收** | 尚未验证 |
| **macOS arm64 / x64** | 未核实官方 Desktop feed URL；`install.sh` / `xiaoxing.sh` 未经真机实跑 | — | `launchd` plist 与 `launchctl` 已单测 | **待验收** | 尚未验证 |

> 补充说明：运行时契约（Cordis 4.2、`@deepseek-ai/dsh-commands`、`@deepseek-ai/dsh-plugin-manager`、`@deepseek-ai/dsh-api-gateway`）及 `pnpm pack` + 官方 `dsh plugin add` 已针对 DSH `0.3.0-rc.4` / `0.3.0-rc.5` 实机核对通过。

---

## 3. 仍待实机验收项

1. **Linux 活跃 `systemd --user`**：在具备用户 D-Bus 会话的主机上验证便携 Node + `--state-dir` 场景下的启停、`kill -9` 自拉起与主动停机不误拉起。
2. **Windows 11 缺陷修复复验**：非管理员重跑 Task Scheduler 注册/注销与注销重登录、Web 浏览器受控重启与断线重连（`F1`）、`F2` 壳进程防误杀、`F4` `--scope boot` 错误码、`F5` 路径脱敏、`F7` 中文文案及 `F8` 零 `DEP0190`。
3. **Windows / macOS Desktop 实机升降级**：在独立测试机验证真实 Desktop 安装、故障崩溃与回退闭环。
4. **macOS 真机验证**：验证 `install.sh` 引导、便携 Node、`launchd` 注册与启停。
5. **交互边角场景**：忙时「等待空闲后重启」分支、真实 IM 聊天内执行 `/xstatus` 与 `/xcommands`、以及 AWS/Linux TTY 80 列中文向导与菜单排版。
6. **引导脚本预览零残留复测**：在真实 Linux / Windows 复测 `install.sh` / `install.ps1` 的 `--dry-run` 与交互取消零残留。

---

## 4. 历史专项整改索引

| 批次 | 编号范围 | 关键整改摘要 | 回归测试 |
|---|---|---|---|
| **真实 DSH 首次联调** | 6 项 | 修复事务回调 `this`、Cordis 4.2 严格 Proxy、`typertRemote` 纯参数签名、Client 双层解包、`LocalizedText` 适配与实例环境变量透传 | [host-service.test.mjs](../tests/host-service.test.mjs) · [command-protocol.test.mjs](../tests/command-protocol.test.mjs) |
| **可靠性一轮** | P0 #01–#11 · P2 | 保留 `rollback` 动作与不可变 SHA、默认升级健康验证与回退、原生自启动与托管路由、HTTP DSH 指纹、`detach`/`uninstall` 分离、离线命令编辑、等待空闲重启 | [reliability-audit.test.mjs](../tests/reliability-audit.test.mjs) |
| **可靠性二轮** | R2-01..08 | 自更新单次自动恢复与统一结果契约、4 柱启动回执、停机首启回退闭环、插件状态分离、Windows 活体进程发现、严格快照回退顺序、共享对象脱敏 | [reliability-audit-r2.test.mjs](../tests/reliability-audit-r2.test.mjs) |
| **可靠性三轮** | R3-01..07 | Desktop 独立磁盘版本就绪与真实回退、验证抛异常统一恢复、独立模块指纹 + `pnpm-lock.yaml` 证明、检查点重入幂等、`legacy_unverified` 隔离、被动查询禁越权晋升 | [reliability-audit-r3.test.mjs](../tests/reliability-audit-r3.test.mjs) |
| **Linux 实机修复** | `BUG-01..03` · `OBS-01/04` | 分离 `systemd-user` D-Bus 探测与回滚、自定义 Web Profile 模板初始化、自启动环境透传、脱敏幂等与常规启动网关回执晋升 | [linux-acceptance-fixes.test.mjs](../tests/linux-acceptance-fixes.test.mjs) |
| **Windows 实机修复** | `F1..F8` · `§0` | `--reparent` 防误杀 `runner.mjs` 与卡滞任务恢复、拒绝壳包装进程、`Register-ScheduledTask` 与 GB18030 解码、Boot 门禁错误码、默认路径脱敏、消除 `DEP0190`、残缺 Web Profile 诊断 | [windows-acceptance-fixes.test.mjs](../tests/windows-acceptance-fixes.test.mjs) |
| **产品与 Shell 评审** | `S01..S10` · `01..12` | `--dry-run` 只读契约、跨实例快照/任务阻断、规范化 `installDir` ID、`version`/`doctor --strict`/`--json` 错误、中文菜单与安全默认取消向导、禁用网关二次确认、回退 `operationPlan`、按组保存设置 | [shell-review-fixes.test.mjs](../tests/shell-review-fixes.test.mjs) · [ui-review-fixes.test.mjs](../tests/ui-review-fixes.test.mjs) |
