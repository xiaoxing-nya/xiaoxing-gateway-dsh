# 小星网关 V1｜部署、运维与故障排查指南

本文档覆盖独立管理脚本（`deploy/xiaoxing.ps1`、`deploy/xiaoxing.sh`）与跨平台共享核心（`deploy/core/`）的完整工作流。

---

## 1. 核心数据模型：安装、Profile、实例

| 概念 | 负责表示 | 关键字段 |
|---|---|---|
| **安装（Installation）** | DSH 宿主程序与版本 | `id`, `kind` (`web-cli` / `desktop`), `source` (`managed` / `adopted`), `version`, `installDir`, `executablePath`, `cliPath`, `healthyVersions` |
| **Profile** | 插件与配置目录 | `id`, `name`, `dshHome`, `profileDir`, `writable`, `isDesktopProfile` |
| **实例（Instance）** | 一个可启动运行的目标 | `id`, `displayName`, `mode` (`web` / `desktop`), `installationId`, `profileId`, `launchConfig`, `managementScope`, `desiredState`, `autostartPolicy` |

安全约束：
- **单实例自动选中；多实例写操作必须显式指定 `--instance <id>`**（否则返回 `INSTANCE_REQUIRED`）。
- **默认禁止并发实例共用同一可写 Profile**（否则返回 `PROFILE_IN_USE`）。
- **共享安装更新前先运行 `dsh impact`**，列明所有受影响实例。
- 接入已有 DSH（`instance adopt`）默认 `managementScope: 'adopted-preserve'`，保留原有运行方式，不擅自接管系统服务或替换 Desktop 内置运行时。

---

## 2. 独立部署脚本入口

`deploy/` 目录无外部依赖，可整体拷贝独立分发；仓库根目录同时提供免 `git clone` 的单文件远程引导脚本 [install.sh](../install.sh) 与 [install.ps1](../install.ps1)（自动拉取并原子解压 `deploy/` 到 `~/.dsh/xiaoxing/cli`，支持 `XIAOXING_ARCHIVE_URL` 指向镜像或本地离线包）。在 DSH 未安装、宿主无法启动、或 `@xiaoxing/gateway` 未加载时均可运行：

- **Windows**：`pwsh -File deploy/xiaoxing.ps1 <子命令> [选项]`
- **Linux / macOS**：`sh deploy/xiaoxing.sh <子命令> [选项]`
- **交互式安装向导（默认）与从 0 一键部署**：在终端运行 `install.sh` / `install.ps1`（不带参数）或 `xiaoxing setup --interactive` 时，默认进入交互式安装向导，依次引导选择部署形态、DSH 正式版（`stable` -> `latest`/`stable.yml`）或开发版（`dev` -> `next`/`nightly.yml`）、小星三件套插件组合（`full`/`core`/自定义勾选）以及是否开启「实例启动前插件自动更新」。自动化场景可通过 `setup --mode web --channel stable --plugins full [--auto-update-plugins] [--start] [--dry-run]` 或 `XIAOXING_CLI_ONLY=1` 非交互执行；随时可运行 `xiaoxing plugin update-all` 手动批量更新已安装的 `@xiaoxing/*` 插件。
- **版本与能力核对、严格退出码及只读预览纪律**：运行 `xiaoxing version`（或 `--version` / `-v`）可输出当前独立 CLI 的版本号、实际入口路径与支持的能力清单（配合 `--json` 输出严格可解析 JSON，所有参数错误在 `--json` 下同样输出 JSON）；`xiaoxing doctor check --strict` 在发现错误项（如 `DIAG_STALLED_TASK`）时返回非零退出码，便于自动化巡检；所有带 `--dry-run` 的写命令（含 `install.sh`/`install.ps1` 引导、`init`、`instance add/adopt/select`、`backup create/restore`、`setup`）保证零持久化副作用；`backup list`/`backup restore`/`task resume` 严格校验实例归属并在跨实例冲突时拒绝写入。
- **实例解绑与卸载边界**：`instance detach --instance <id> --yes` 仅取消网关纳管（不删 DSH 程序与用户数据，适用于接入外部安装或 Desktop）；`dsh uninstall --instance <id> --yes` 仅针对受管 Web 前缀执行停机、清理所属自启动并删除程序目录（默认保留全部用户数据与共享安装，严格拒绝删除接入的外部安装）。
- **离线命令管理与插件启禁边界**：离线可通过 `commands enable|disable|rename|aliases|reset|prune` 编辑 Profile 级持久化配置（重启后生效，离线状态始终标为 `unknown`）；DSH 0.3.x 官方 `dsh plugin` CLI 不提供离线启禁命令，网关不篡改 DSH 内部文件，故障时可通过 `plugin uninstall` 或 `backup restore` 安全恢复。

运行时解析顺序：`$env:XIAOXING_NODE` / `XIAOXING_NODE` → 系统 `PATH` 中的 `node` → Desktop 内置可执行文件（仅兜底并配合 `ELECTRON_RUN_AS_NODE=1`）。缺失运行时会退出 `127` 并打印明确引导，不静默失败。

---

## 3. 生命周期与三轴状态

`status` 分别报告：
- **`desiredState`**：`running` | `stopped`（用户主动停止记录 `lastUserStopAt`，不会被当作异常崩溃）
- **`processState`**：`running` | `stopped` | `service_active` | `service_failed` | `unknown`
- **`healthState`**：`starting` | `healthy` | `degraded` | `unresponsive` | `stopped` | `maintenance` | `start_failed` | `unknown`

进程归属校验：停止或归属进程前会校验命令行与可执行文件身份，拒绝仅凭 PID 或目录存在判定健康，**绝不误杀无关进程**。

---

## 4. 系统原生自启动与异常恢复

网关不做常驻守护进程或定时健康检查，全部交由各平台原生服务管理器：

| 平台 | Web 开机自启 (`boot`) | Web 登录自启 (`login`) | Desktop (`login`) | 异常退出恢复 |
|---|---|---|---|---|
| **Windows** | Windows Service (`sc.exe`，需管理员权限) | Task Scheduler (`ONLOGON`) | Task Scheduler (`ONLOGON`，依赖图形会话) | 仅 `boot` 服务支持 `sc failure` 恢复；`login` 如实显示不支持 |
| **Linux** | `systemd` 系统单元（需 root） | `systemd --user` 单元 | XDG Autostart（依赖图形会话） | `systemd` 单元采用 `Restart=on-failure`（`systemctl stop` 不会触发故障重启） |
| **macOS** | `launchd` LaunchDaemon（需 root） | `launchd` LaunchAgent | `launchd` LaunchAgent（依赖图形会话） | `KeepAlive.SuccessfulExit=false`（用户正常退出不重启） |

---

## 5. 制品校验、离线部署与事务回退

- **校验清单 (`--manifest <file> --offline-dir <dir>`)**：所有离线制品先执行流式 SHA-256 与字节长度校验，不匹配直接拒绝（`SHA256_MISMATCH`）。不编造写死的全平台版本锁，也不假定兄弟插件已发布到公共仓库。
- **官方插件机制**：通过安装对应的官方 `dsh plugin --profile <name>`（含 Desktop 自带 CLI 载体）执行插件操作，不手改 Profile 的包清单或安装记录。
- **更新事务流程**：兼容性检查 → 制品校验 → 范围明确的快照（仅包含 `package.json`、`cordis.patch.yml` 等受控配置） → 跨进程文件锁与事务日志 → 执行应用 → 健康验证 → 提交或自动回退。
- **用户数据保护**：`sessions/`、`workspaces/`、`attachments/`、`personas/`、`xiaoxing/personas/`、`credentials/`、`.credentials.yaml`、`skills/`、`storages/` 属于受保护路径，**快照与回退绝不覆盖或删除**。
- **断电中断识别与不可逆迁移保护**：下次运行自动检测持有者 PID 已退出且状态仍为 `in_progress` 的事务；若标记 `irreversibleMigration: true`，自动阻止不安全回退并保留现场与手工恢复说明。

---

## 6. 宿主中断类操作（重启、停止、网关自更新）

重启当前宿主、停止当前 Web 或更新 `@xiaoxing/gateway` 自身时：
1. 预览中断影响并由用户显式确认；
2. 持久化任务记录（`tasks/<taskId>.json`）；
3. 交由系统服务管理器或一次性分离进程 `deploy/core/runner.mjs --task <taskId>` 接管执行；
4. `runner.mjs` 执行完毕、校验并写入脱敏结果后**立即退出**（零常驻）；
5. 前端重连后点击「查询任务状态」即可查看执行结果。停止当前 Web 后页面会断开，需使用独立脚本 `start` 重新启动。

---

## 7. 常见故障排查

| 现象 | 诊断建议 |
|---|---|
| `INSTANCE_REQUIRED` | 本机存在多个实例，在命令中加入 `--instance <id>`（先运行 `instance list` 查看）。 |
| `PROFILE_IN_USE` | 两个实例指向同一可写 Profile；请为并发实例分配独立 Profile 名称。 |
| `HOST_MUTATION_FORBIDDEN` | 前端禁止修改或修复 DSH 本体版本；请切换到 `xiaoxing.ps1` / `xiaoxing.sh` 执行 `dsh` 或 `doctor repair`。 |
| `DIAG_INTERRUPTED_TX:*` | 上次更新因断电或强杀中断；先运行 `doctor repair recover_tx:<txId> --dry-run` 预览恢复范围，确认后加 `--yes` 执行。 |
| `DIAG_COMMANDS_CONFLICTS` | 托管命令主名或别名与 DSH 内置/第三方命令冲突；前往「设置 → 小星网关 → 自定义命令」改名或调整别名。 |
| 桌面版离线执行 `dsh plugin --profile desktop` 报错 | 请先打开一次 DSH Desktop 初始化 `desktop` profile，再完全退出 Desktop 后通过 Desktop 自带 CLI 执行。 |
