# 小星网关 V1｜部署、运维与故障排查指南

本文档说明独立管理脚本（`deploy/xiaoxing.ps1`、`deploy/xiaoxing.sh`）与共享核心（`deploy/core/`）的部署、运维与排障方法。远程引导与环境变量列表见 [独立部署脚本说明](../deploy/README.md)。

---

## 1. 核心数据模型

| 概念 | 职责 | 关键字段 |
|---|---|---|
| **安装（Installation）** | DSH 宿主程序与版本（按规范化 `installDir` 隔离 ID） | `id`, `kind` (`web-cli` / `desktop`), `source` (`managed` / `adopted`), `version`, `installDir`, `executablePath`, `cliPath`, `healthyVersions` |
| **Profile** | 插件与配置目录 | `id`, `name`, `dshHome`, `profileDir`, `writable`, `isDesktopProfile` |
| **实例（Instance）** | 绑定安装与 Profile 的运行目标 | `id`, `displayName`, `mode` (`web` / `desktop`), `installationId`, `profileId`, `launchConfig`, `managementScope`, `desiredState`, `autostartPolicy` |

安全约束：
- 单实例自动选中；多实例写操作必须显式传 `--instance <id>`（否则报 `INSTANCE_REQUIRED`）。
- 禁止并发实例共用同一可写 Profile（否则报 `PROFILE_IN_USE`），也不支持通过重跑 `setup` 原位切换已有实例的 Profile（`PROFILE_MIGRATION_UNSUPPORTED`）。
- 共享安装变更前先执行 `dsh impact`；存在运行中的兄弟实例时会拒绝擅自停机并列出受影响实例。
- `instance adopt` 默认 `managementScope: 'adopted-preserve'`，保留既有运行方式，不擅自接管系统服务。

---

## 2. 常用命令与运行边界

默认状态目录：`${DSH_HOME:-~/.dsh}/xiaoxing/gateway/manager`（可用 `XIAOXING_GATEWAY_STATE_DIR` 或 `--state-dir` 覆盖）。

| 分类 | 命令示例 | 说明 |
|---|---|---|
| **安装与发现** | `setup [--interactive] [--mode web\|desktop] [--channel stable\|dev] [--version <ver>] [--plugins full\|core\|none\|<list>] [--auto-update-plugins] [--start]` | 交互向导或一键部署；重复运行复用匹配的本机 Web 安装 |
| | `init` / `discover` / `instance list\|add\|adopt\|select` | 初始化状态库、只读发现与登记已有 DSH |
| **解绑与卸载** | `instance detach --instance <id> --yes` | 仅取消网关纳管，不删除 DSH 文件与用户数据 |
| | `dsh uninstall --instance <id> --yes` | 仅限受管 Web 前缀：停机、清自启动并删程序目录（保留用户数据，拒绝删除外部接入安装） |
| **生命周期** | `status` / `start` / `stop` / `restart` | 经实际托管者路由（服务管理器或直接进程） |
| **自启动** | `autostart status\|enable\|disable\|repair [--scope login\|boot] [--crash-recovery os-managed\|none]` | 管理平台原生自启动 |
| **宿主与插件** | `dsh impact` / `dsh install\|upgrade\|set-version\|rollback` | 宿主版本管理（仅 CLI，前端禁止） |
| | `plugin install\|update\|rollback\|uninstall <@xiaoxing/pkg> [--spec <spec>]` | 通过对应 DSH 安装的官方 `dsh plugin` CLI 操作小星插件 |
| | `plugin update-all [--if-enabled]` / `plugin enable\|disable <@xiaoxing/pkg>` | 批量更新；离线启禁返回 `OFFLINE_PLUGIN_TOGGLE_UNSUPPORTED` 与替代路径 |
| **离线命令** | `commands list\|conflicts\|enable\|disable\|rename\|aliases\|reset\|prune` | 离线编辑 Profile 命令覆盖（下次启动生效；离线状态标 `unknown`） |
| **诊断与快照** | `doctor check [--full] [--strict]` / `doctor repair <id>` / `doctor report` | 按需诊断、`--strict` 错误非零退出与脱敏报告（默认脱敏本机路径） |
| | `backup create\|list\|restore <snapshotId> [--instance <id>] [--dry-run \| --yes]` | 按实例隔离范围快照；恢复强制 `--yes` 且拒绝跨实例 |
| **任务与日志** | `task list\|status <id>\|resume <id>` / `logs [--limit <n>]` / `version` | 查看与恢复外部任务、脱敏事件、查看 CLI 版本与能力清单 |

关键行为约定：
- **免 `git` 安装**：小星三件套通过纯 HTTPS GitHub `.tar.gz` 归档安装，并解析不可变 `<commit-sha>.tar.gz`；开启「启动前插件自动更新」后，SHA 未变化时跳过重装。
- **自定义 Web Profile**：对尚无 `package.json` 的非 `web` 自定义 Web Profile，自动先执行官方 `--from-default-profile web --dump-config` 补齐 `@deepseek-ai/dsh-web-app` 模板。
- **交互入口区分**：根目录 [install.sh](../install.sh) / [install.ps1](../install.ps1) 无参数默认进入**交互式安装向导**（取消不落盘）；已安装的 `xiaoxing` 无参数进入**中文管理菜单**。
- **严格只读预览与 JSON 错误**：全部写命令与远程引导的 `--dry-run` 保证零持久化副作用；`--json` 下参数错误与运行错误均输出可解析 JSON。

---

## 3. 运行时解析顺序

`xiaoxing.sh` / `xiaoxing.ps1` 按以下优先级解析 Node.js：

1. `XIAOXING_NODE` 环境变量显式路径
2. 隔离便携版运行时 `${DSH_HOME:-~/.dsh}/xiaoxing/runtime/node`
3. 系统 `PATH` 中的 `node`
4. Desktop 内置可执行文件（兜底，设 `ELECTRON_RUN_AS_NODE=1`）

缺失运行时退出码为 `127` 并输出安装指引。自启动配置同样透传 `XIAOXING_NODE`、`XIAOXING_GATEWAY_STATE_DIR` 与实例/Profile 环境变量。

---

## 4. 三轴状态与进程归属

`status` 独立返回：
- **`desiredState`**：`running` | `stopped`（用户主动停止记录 `lastUserStopAt`，不误判为崩溃）
- **`processState`**：`running` | `stopped` | `service_active` | `service_failed` | `unknown`
- **`healthState`**：`starting` | `healthy` | `degraded` | `unresponsive` | `stopped` | `maintenance` | `start_failed` | `unknown`

进程归属核验检查可执行文件、命令行、安装目录与端口，直接拒绝 `pwsh`/`powershell`/`cmd`/`bash`/`sh` 等壳包装器、小星脚本与内联 `node -e`；HTTP 探活校验 `5xx`/异常 `4xx` 与 DSH 响应指纹，防止将外来服务误判为健康。

---

## 5. 系统原生自启动与异常恢复

网关不运行常驻守护进程或定时健康检查，自启动全部交由平台原生机制：

| 平台 | Web 开机自启 (`boot`) | Web 登录自启 (`login`) | Desktop (`login`) | 异常退出恢复 |
|---|---|---|---|---|
| **Windows** | Windows Service（`sc.exe`，需管理员权限**且**配置 `XIAOXING_WINDOWS_SERVICE_WRAPPER`） | Task Scheduler（优先 PowerShell `Register-ScheduledTask` `Interactive`/`Limited`，失败回退 `schtasks`） | Task Scheduler（依赖图形会话） | 仅 `boot` 服务支持 `sc failure`；`login` 不支持 |
| **Linux** | `systemd` 系统单元（需 root） | `systemd --user` 单元（需活跃用户 D-Bus） | XDG Autostart（依赖图形会话） | `systemd` 使用 `Restart=on-failure`（`systemctl stop` 不触发重启） |
| **macOS** | `launchd` LaunchDaemon（需 root） | `launchd` LaunchAgent | `launchd` LaunchAgent（依赖图形会话） | `KeepAlive.SuccessfulExit=false`（正常退出不重启） |

---

## 6. 制品校验、快照与事务回退

- **校验**：`verifyArtifactChecksum` 支持流式 SHA-256（hex）、SHA-512（base64，用于官方 Desktop `stable.yml`/`nightly.yml`）与字节长度校验，不匹配分别返回 `SHA256_MISMATCH`、`SHA512_MISMATCH`、`SIZE_MISMATCH` 或 `ARTIFACT_MISSING`。
- **更新事务**：兼容性检查 → 制品校验 → 范围配置快照（仅 `package.json`、`cordis.patch.yml` 等受控配置） → 文件锁与事务日志 → 应用 → 就绪验证 → 提交或自动回退。
- **受保护用户数据**：`sessions/`、`workspaces/`、`attachments/`、`personas/`、`xiaoxing/personas/`、`credentials/`、`.credentials.yaml`、`skills/`、`storages/` 在快照与回退中永不覆盖或删除。
- **回退与不可逆保护**：严格按「停故障版本 → 恢复固定旧制品并核验磁盘版本 → 恢复范围快照 → 按原意愿启动并验证」执行。中断事务（持有者 PID 已退出且仍为 `in_progress`）在下次诊断时检出；标记 `irreversibleMigration: true` 时阻止自动回退并保留现场。

---

## 7. 宿主中断类操作与任务恢复

重启当前宿主、停止当前 Web 或更新 `@xiaoxing/gateway` 自身时：

1. 预览中断影响并显式确认（UI 重启在 DSH `agents` 服务可用时支持「等待空闲后重启」或「立即重启」）。
2. 持久化任务（`tasks/<taskId>.json`），交由系统服务管理器或一次性分离进程 `deploy/core/runner.mjs` 执行完毕后立即退出（Windows 经 `--reparent` 跳板脱离 DSH 进程树）。
3. 自更新重启或验证失败/抛异常时，自动触发单次固定旧制品回退并复验（恢复成功仍判定原更新失败）。
4. 若执行器中途意外退出导致任务卡在 `running`，诊断会报告 `DIAG_STALLED_TASK`，可通过 `xiaoxing version` 确认 CLI 能力后运行 `xiaoxing task resume <taskId> --instance <id>` 安全重入恢复。

---

## 8. 常见故障排查

| 错误码 / 现象 | 处理建议 |
|---|---|
| `INSTANCE_REQUIRED` | 多实例环境下显式传入 `--instance <id>`（先运行 `instance list`）。 |
| `PROFILE_IN_USE` / `PROFILE_MIGRATION_UNSUPPORTED` | 为并发实例分配独立 Profile；不支持通过重跑 `setup` 原位切换已有实例的 Profile。 |
| `HOST_MUTATION_FORBIDDEN` | 前端禁止修改或修复 DSH 本体；改用 `xiaoxing` CLI 执行 `dsh` 或 `doctor repair`。 |
| `OFFLINE_PLUGIN_TOGGLE_UNSUPPORTED` | 官方 `dsh plugin` 0.3.x 无离线启禁命令；运行时可在 UI 启禁，故障时改用 `plugin uninstall` 或 `backup restore`。 |
| `SYSTEMD_OFFLINE` | 当前容器/会话无可用 `systemd` 或 `systemd --user` D-Bus；确认用户会话或改用手动启动。 |
| `PRIVILEGE_REQUIRED` / `SERVICE_WRAPPER_REQUIRED` | Windows Web `boot` 服务需管理员权限及 `XIAOXING_WINDOWS_SERVICE_WRAPPER`；一般场景改用 `--scope login`。 |
| `START_TIMEOUT` | 启动未在窗口内就绪；查看 `logs`、实例输出及端口占用，确认 Profile 是否缺 `@deepseek-ai/dsh-web-app`。 |
| `NO_ROLLBACK_ARTIFACT` / `RECOVERY_FAILED` | 无已验证历史制品或旧制品恢复复验失败；保留现场并按提示人工核验版本与快照。 |
| `SNAPSHOT_INSTANCE_MISMATCH` / `TASK_INSTANCE_MISMATCH` | 快照或任务不属于当前 `--instance`；核对 `backup list` / `task list` 归属。 |
| `DIAG_INTERRUPTED_TX:*` | 先执行 `doctor repair recover_tx:<txId> --dry-run` 预览，确认后加 `--yes` 恢复。 |
| `DIAG_STALLED_TASK:*` | 执行 `xiaoxing task resume <taskId> --instance <id>` 安全重入恢复。 |
| `DIAG_WEB_PROFILE_MISSING_WEB_APP` | 自定义 Web Profile 缺 `@deepseek-ai/dsh-web-app`；用 `doctor repair repair_web_profile_template --yes` 或官方 `dsh plugin add` 修复。 |
| `DIAG_COMMANDS_CONFLICTS` | 前往「设置 → 小星网关 → 自定义命令」改名或调整别名，或重建网关托管定义。 |
| Desktop 离线执行 `dsh plugin --profile desktop` 报错 | 先启动一次 DSH Desktop 初始化 `desktop` profile，完全退出后再经 Desktop 自带 CLI 执行。 |
