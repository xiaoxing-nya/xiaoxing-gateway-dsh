/**
 * Client half of `@xiaoxing/gateway` (Settings -> 小星网关).
 *
 * Manages ONLY the current running DSH instance (Plan C). Uses DSH native
 * `--dsw-alias-*` theme tokens, EN/ZH `ctx.locale`, and `settings.section` +
 * `settings.section.icon` slots without importing DSH internal UI primitives.
 *
 * Five views matching V1 scope:
 * 1. Overview (运行概览) — current instance status, read-only DSH version, controlled restart/stop
 * 2. Plugins (插件管理) — `@xiaoxing/*` suite plugins only; gateway self-update hands off to one-shot task
 * 3. Commands (自定义命令) — source/status filtering, primary rename, pure aliases, conflicts/shadows, reset
 * 4. Diagnostics & Repair (诊断与修复) — quick/full checks, preview & safe repairs, CLI-only guard, backups, redacted report
 * 5. Settings (设置) — only platform-supported autostart/recovery, backup/log, and command preferences
 */

window.__ModuleLoader__.load({
  id: '@xiaoxing/gateway',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PACKAGE = '@xiaoxing/gateway'
    const NS = 'xiaoxing-gateway'
    const REMOTE_NAMESPACE = 'xiaoxingGateway'
    const SLOT_ID = 'xiaoxing-gateway'

    /** Mirrors `lib/host/service.js` `REMOTE_METHODS` in exact declaration order. */
    const REMOTE_METHODS = [
      'getOverview',
      'previewInstanceAction',
      'executeInstanceAction',
      'getTaskStatus',
      'listSuitePlugins',
      'manageSuitePlugin',
      'listCommands',
      'configureCommand',
      'resetCommand',
      'pruneOrphanCommand',
      'inspectCommandConflicts',
      'runDiagnostics',
      'previewRepair',
      'applyRepair',
      'exportDiagnosticReport',
      'getSettings',
      'saveSettings',
      'createBackup',
      'listBackups',
      'restoreBackup',
    ]

    const EN = {
      title: 'Xiaoxing gateway',
      subtitle: 'Manage the current local DSH instance, Xiaoxing suite plugins, unified slash commands, and on-demand diagnostics.',
      'tab.overview': 'Overview',
      'tab.plugins': 'Plugins',
      'tab.commands': 'Commands',
      'tab.diagnostics': 'Diagnostics',
      'tab.settings': 'Settings',
      refresh: 'Refresh',
      loading: 'Loading...',
      save: 'Save',
      cancel: 'Cancel',
      confirm: 'Confirm',
      preview: 'Preview',
      apply: 'Apply',
      copy: 'Copy',
      copied: 'Copied',
      close: 'Close',
      none: 'None',
      'status.desired': 'Desired',
      'status.process': 'Process',
      'status.health': 'Health',
      'overview.instance': 'Current instance',
      'overview.mode': 'Mode',
      'overview.profile': 'Profile',
      'overview.dshVersion': 'DSH version (read-only)',
      'overview.dshVersionNote': 'DSH host installation, upgrade, rollback, and uninstall are available only in the standalone deploy script (xiaoxing.ps1 / xiaoxing.sh).',
      'overview.autostart': 'OS autostart',
      'overview.autostartEnabled': 'Enabled',
      'overview.autostartDisabled': 'Disabled',
      'overview.commandsSummary': 'Managed commands',
      'overview.pluginsSummary': 'Xiaoxing plugins',
      'overview.actions': 'Instance controls',
      'overview.restart': 'Restart instance',
      'overview.stop': 'Stop instance',
      'overview.confirmAction': 'Confirm disruption and dispatch task',
      'overview.managerAbsent': 'Standalone manager not configured for this instance',
      'overview.tasks': 'One-shot external tasks',
      'overview.refreshTasks': 'Refresh task status',
      'overview.events': 'Recent events',
      'overview.noEvents': 'No recent events recorded.',
      'plugins.title': 'Xiaoxing suite plugins',
      'plugins.note': 'Only @xiaoxing/* packages are managed here. Non-Xiaoxing plugins remain under DSH native Plugins.',
      'plugins.nonXiaoxingCount': 'Non-Xiaoxing bundles in this profile (not managed here):',
      'plugins.installLabel': 'Install @xiaoxing/* package or local artifact path',
      'plugins.installPlaceholder': '@xiaoxing/persona-manager or /path/to/package.tgz',
      'plugins.installBtn': 'Install',
      'plugins.enable': 'Enable',
      'plugins.disable': 'Disable',
      'plugins.update': 'Update',
      'plugins.selfUpdate': 'Self-update (external task)',
      'plugins.rollback': 'Rollback',
      'plugins.uninstall': 'Uninstall',
      'plugins.rollbackPlaceholder': 'Target version or .tgz path',
      'plugins.compatible': 'Compatible',
      'plugins.incompatible': 'Incompatible',
      'plugins.empty': 'No @xiaoxing/* bundles found in this profile.',
      'commands.title': 'Gateway-managed slash commands',
      'commands.filterPlugin': 'Source plugin',
      'commands.filterStatus': 'Status',
      'commands.allPlugins': 'All plugins',
      'commands.statusAll': 'All',
      'commands.statusActive': 'Active',
      'commands.statusPartial': 'Partial',
      'commands.statusDisabled': 'Disabled',
      'commands.statusConflict': 'Conflicts / shadows',
      'commands.searchPlaceholder': 'Filter by name, alias, or description...',
      'commands.imDisclaimer': 'Third-party IM channels may intercept their own built-in command names locally before reaching DSH native commands.',
      'commands.edit': 'Edit',
      'commands.reset': 'Reset default',
      'commands.prune': 'Prune saved override',
      'commands.primaryName': 'Primary name (without /)',
      'commands.aliases': 'Pure aliases (comma-separated, no arguments)',
      'commands.aliasesHint': 'Aliases call the same handler directly. Prefilled arguments and scripts are not supported.',
      'commands.enabled': 'Enabled',
      'commands.conflicts': 'Conflicts',
      'commands.shadows': 'Agent-scoped shadows',
      'commands.empty': 'No managed commands match the current filter.',
      'diag.title': 'On-demand diagnostics & safe repair',
      'diag.quickCheck': 'Quick check',
      'diag.fullCheck': 'Full check',
      'diag.exportReport': 'Export redacted report',
      'diag.createBackup': 'Create scoped backup',
      'diag.healthy': 'No errors detected',
      'diag.issuesFound': 'Attention needed',
      'diag.cliOnly': 'CLI-only (use deploy script)',
      'diag.previewRepair': 'Preview repair',
      'diag.applyRepair': 'Confirm & repair',
      'diag.backups': 'Scoped configuration backups (user data excluded)',
      'diag.restorePreview': 'Preview restore',
      'diag.restoreApply': 'Confirm restore',
      'diag.noBackups': 'No scoped backups yet.',
      'diag.reportTitle': 'Redacted diagnostic report',
      'settings.title': 'Gateway preferences',
      'settings.autostartTitle': 'OS autostart & crash recovery (current platform)',
      'settings.autostartEnable': 'Enable OS autostart',
      'settings.autostartScope': 'Start scope',
      'settings.scopeLogin': 'User login',
      'settings.scopeBoot': 'System boot (requires elevated privilege)',
      'settings.crashRecovery': 'OS crash recovery',
      'settings.recoveryNone': 'None',
      'settings.recoveryOs': 'OS service manager restart on failure',
      'settings.backupLogTitle': 'Backups & redacted logs',
      'settings.backupRetention': 'Backup retention count',
      'settings.logRetention': 'Audit log line limit',
      'settings.redactPaths': 'Redact local paths in exported reports',
      'settings.autoUpgradeNote': 'DSH host and suite plugins stay manual-upgrade by default; silent auto-upgrade is disabled.',
      'settings.commandsTitle': 'Command preferences',
      'settings.allowPartialAliases': 'Allow primary activation when only an alias conflicts',
      'settings.showImDisclaimer': 'Show third-party IM interception notice',
      'settings.saved': 'Settings saved.',
    }

    const ZH = {
      title: '小星网关',
      subtitle: '管理当前本机 DSH 实例、小星系列插件、业务插件贡献的原生命令与按需诊断修复。',
      'tab.overview': '运行概览',
      'tab.plugins': '插件管理',
      'tab.commands': '自定义命令',
      'tab.diagnostics': '诊断与修复',
      'tab.settings': '设置',
      refresh: '刷新',
      loading: '加载中…',
      save: '保存',
      cancel: '取消',
      confirm: '确认',
      preview: '预览',
      apply: '执行',
      copy: '复制',
      copied: '已复制',
      close: '关闭',
      none: '无',
      'status.desired': '期望状态',
      'status.process': '进程/服务',
      'status.health': '健康状态',
      'overview.instance': '当前实例',
      'overview.mode': '部署形态',
      'overview.profile': 'Profile',
      'overview.dshVersion': 'DSH 宿主版本（只读）',
      'overview.dshVersionNote': 'DSH 本体安装、升级、切换版本、回退与卸载仅在独立部署脚本（xiaoxing.ps1 / xiaoxing.sh）中提供。',
      'overview.autostart': '系统自启动',
      'overview.autostartEnabled': '已启用',
      'overview.autostartDisabled': '未启用',
      'overview.commandsSummary': '托管命令',
      'overview.pluginsSummary': '小星插件',
      'overview.actions': '当前实例操作',
      'overview.restart': '重启当前实例',
      'overview.stop': '停止当前实例',
      'overview.confirmAction': '确认中断影响并交由外部任务执行',
      'overview.managerAbsent': '当前实例尚未接入独立管理器（保留命令与只读诊断）',
      'overview.tasks': '一次性外部任务',
      'overview.refreshTasks': '查询任务状态',
      'overview.events': '最近事件',
      'overview.noEvents': '暂无最近事件记录。',
      'plugins.title': '小星系列插件管理',
      'plugins.note': '仅管理 @xiaoxing/* 插件；非小星插件不在此接管，请前往 DSH 原生插件页管理。',
      'plugins.nonXiaoxingCount': '本 Profile 中的非小星插件数量（未接管）：',
      'plugins.installLabel': '安装 @xiaoxing/* 插件或本地制品路径',
      'plugins.installPlaceholder': '@xiaoxing/persona-manager 或本地 .tgz / 目录路径',
      'plugins.installBtn': '安装',
      'plugins.enable': '启用',
      'plugins.disable': '禁用',
      'plugins.update': '更新',
      'plugins.selfUpdate': '自更新（外部任务）',
      'plugins.rollback': '回退',
      'plugins.uninstall': '卸载',
      'plugins.rollbackPlaceholder': '目标版本号或本地 .tgz 路径',
      'plugins.compatible': '版本兼容',
      'plugins.incompatible': '版本不兼容',
      'plugins.empty': '当前 Profile 尚未安装 @xiaoxing/* 插件。',
      'commands.title': '网关托管命令',
      'commands.filterPlugin': '来源插件',
      'commands.filterStatus': '状态筛选',
      'commands.allPlugins': '全部来源',
      'commands.statusAll': '全部',
      'commands.statusActive': '已生效',
      'commands.statusPartial': '部分生效',
      'commands.statusDisabled': '已禁用',
      'commands.statusConflict': '存在冲突/遮蔽',
      'commands.searchPlaceholder': '按命令名、别名或说明筛选…',
      'commands.imDisclaimer': '第三方 IM 渠道可能先在本地拦截其自有命令名，网关无法探知 IM 私有命令表。',
      'commands.edit': '编辑',
      'commands.reset': '恢复默认',
      'commands.prune': '清理遗留配置',
      'commands.primaryName': '主命令名（不含 /）',
      'commands.aliases': '纯别名（英文逗号分隔，不可带参数）',
      'commands.aliasesHint': '别名直接调用同一处理器，不支持预填参数快捷命令或脚本编排。',
      'commands.enabled': '启用此命令',
      'commands.conflicts': '命名冲突',
      'commands.shadows': 'Agent 局部遮蔽',
      'commands.empty': '没有匹配当前筛选条件的托管命令。',
      'diag.title': '按需诊断与安全修复',
      'diag.quickCheck': '快速检查',
      'diag.fullCheck': '完整检查',
      'diag.exportReport': '导出脱敏报告',
      'diag.createBackup': '创建配置快照',
      'diag.healthy': '未发现错误',
      'diag.issuesFound': '存在待处理项',
      'diag.cliOnly': '仅限独立脚本',
      'diag.previewRepair': '预览修复',
      'diag.applyRepair': '确认并修复',
      'diag.backups': '范围明确的配置快照（不含会话、工作区、人格与凭据）',
      'diag.restorePreview': '预览恢复',
      'diag.restoreApply': '确认恢复',
      'diag.noBackups': '暂无配置快照。',
      'diag.reportTitle': '脱敏诊断报告',
      'settings.title': '网关设置',
      'settings.autostartTitle': '系统自启动与异常恢复（按当前平台实际能力显示）',
      'settings.autostartEnable': '启用系统自启动',
      'settings.autostartScope': '启动时机',
      'settings.scopeLogin': '用户登录时',
      'settings.scopeBoot': '开机自启（需管理员/root 权限）',
      'settings.crashRecovery': '异常退出恢复策略',
      'settings.recoveryNone': '不自动重启',
      'settings.recoveryOs': '复用系统服务管理器异常重启',
      'settings.backupLogTitle': '备份与脱敏日志',
      'settings.backupRetention': '快照保留数量',
      'settings.logRetention': '审计日志保留条数',
      'settings.redactPaths': '导出报告时脱敏本机路径',
      'settings.autoUpgradeNote': '默认不自动升级 DSH 宿主或小星插件，不提供后台常驻守护进程或周期探活。',
      'settings.commandsTitle': '命令偏好',
      'settings.allowPartialAliases': '仅别名冲突时允许主命令先正常生效',
      'settings.showImDisclaimer': '在命令页显示第三方 IM 本地拦截提示',
      'settings.saved': '设置已保存。',
    }

    const STYLES = `
.xxg-root { display: flex; flex-direction: column; gap: 14px; width: 100%; max-width: 780px; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; }
.xxg-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 12px; }
.xxg-headMain { display: flex; flex: 1 1 280px; flex-direction: column; gap: 4px; min-width: 0; }
.xxg-heading { margin: 0; font-size: 15px; line-height: 24px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.xxg-intro { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.xxg-tabs { display: flex; flex-wrap: wrap; gap: 6px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); padding-bottom: 8px; }
.xxg-tab { border: 0.5px solid transparent; border-radius: var(--dsw-radius-sm, 8px); padding: 5px 11px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; }
.xxg-tab:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.xxg-tabActive { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-weight: 600; }
.xxg-card { display: flex; flex-direction: column; gap: 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg, 12px); padding: 12px 14px; background: var(--dsw-alias-bg-layer-1); }
.xxg-cardSub { background: var(--dsw-alias-bg-layer-2); }
.xxg-cardHead { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.xxg-cardTitle { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.xxg-hint { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.xxg-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px 12px; }
.xxg-stat { display: flex; flex-direction: column; gap: 2px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-sm, 8px); padding: 8px 10px; background: var(--dsw-alias-bg-layer-2); }
.xxg-statLabel { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.xxg-statValue { font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.xxg-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.xxg-btn { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 5px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm, 8px); padding: 5px 11px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; white-space: nowrap; }
.xxg-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.xxg-btn:disabled { cursor: default; opacity: 0.55; }
.xxg-btnPrimary { border-color: transparent; background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary-inverted, #fff); }
.xxg-btnDanger { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent); }
.xxg-pill { display: inline-flex; align-items: center; border-radius: 999px; padding: 1px 8px; font-size: 11px; line-height: 16px; font-weight: 500; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); border: 0.5px solid var(--dsw-alias-border-l1); }
.xxg-pillOk { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, transparent); }
.xxg-pillWarn { color: var(--dsw-alias-state-warn-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, transparent); }
.xxg-pillErr { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent); }
.xxg-pillBrand { color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 40%, transparent); }
.xxg-banner { border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm, 8px); padding: 9px 11px; background: var(--dsw-alias-bg-layer-2); font-size: 12px; line-height: 18px; }
.xxg-bannerWarn { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent); color: var(--dsw-alias-state-warn-primary); }
.xxg-bannerErr { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent); color: var(--dsw-alias-state-error-primary); }
.xxg-bannerOk { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, transparent); color: var(--dsw-alias-state-success-primary); }
.xxg-input, .xxg-select { box-sizing: border-box; width: 100%; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm, 8px); padding: 6px 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 18px; }
.xxg-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.xxg-label { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.xxg-mono { font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 12px; overflow-wrap: anywhere; }
.xxg-pre { margin: 0; max-height: 280px; overflow: auto; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-sm, 8px); padding: 8px 10px; background: var(--dsw-alias-bg-base); font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 11px; line-height: 16px; white-space: pre-wrap; word-break: break-word; }
.xxg-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding-top: 8px; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.xxg-list { display: flex; flex-direction: column; gap: 8px; }
.xxg-switch { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; font-size: 12px; color: var(--dsw-alias-label-primary); }
`

    function messageOfError(error) {
      if (!error) return 'Unknown error'
      if (typeof error === 'string') return error
      if (typeof error.message === 'string' && error.message) return error.message
      return String(error)
    }

    function displayText(value, fallback = '') {
      if (typeof value === 'string') return value
      if (value && typeof value === 'object') {
        const lang = typeof document !== 'undefined' && typeof document.documentElement?.lang === 'string'
          ? document.documentElement.lang.toLowerCase()
          : ''
        if (lang.startsWith('zh') && typeof value.zh === 'string') return value.zh
        if (typeof value.en === 'string') return value.en
        const first = Object.values(value).find(v => typeof v === 'string' && v.trim())
        if (first) return first
      }
      return fallback
    }

    function pillClass(tone) {
      if (tone === 'ok') return 'xxg-pill xxg-pillOk'
      if (tone === 'warn') return 'xxg-pill xxg-pillWarn'
      if (tone === 'err') return 'xxg-pill xxg-pillErr'
      if (tone === 'brand') return 'xxg-pill xxg-pillBrand'
      return 'xxg-pill'
    }

    function healthTone(state) {
      if (state === 'healthy') return 'ok'
      if (state === 'degraded' || state === 'starting' || state === 'maintenance') return 'warn'
      if (state === 'unresponsive' || state === 'start_failed') return 'err'
      return 'neutral'
    }

    function createRpcClient(ctx) {
      return async function call(method, request = {}) {
        const ns = (typeof ctx.get === 'function' ? ctx.get(`remote.${REMOTE_NAMESPACE}`) : undefined)
          ?? ctx.remote?.[REMOTE_NAMESPACE]
        if (!ns || typeof ns[method] !== 'function') {
          return { ok: false, code: 'REMOTE_UNAVAILABLE', message: `Remote method ${REMOTE_NAMESPACE}.${method} is unavailable` }
        }
        try {
          const res = await ns[method](request)
          if (res && typeof res === 'object') {
            // Unwrap DSH Typert RemoteResult<T> ({ ok: true, value } | { ok: false, error }).
            if (res.ok === false && res.error && typeof res.error === 'object') {
              return {
                ok: false,
                code: typeof res.error.code === 'string' ? res.error.code : 'REMOTE_ERROR',
                message: messageOfError(res.error),
              }
            }
            if (res.ok === true && Object.hasOwn(res, 'value') && res.value && typeof res.value === 'object') {
              return res.value
            }
            return res
          }
          return { ok: true, value: res }
        } catch (error) {
          return { ok: false, code: 'REMOTE_ERROR', message: messageOfError(error) }
        }
      }
    }

    /** Settings navigation icon: geometric gateway arch + slash + star. */
    function GatewayIcon(props) {
      const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
      return h('svg', {
        viewBox: '0 0 36 36',
        width: size,
        height: size,
        fill: 'currentColor',
        'aria-hidden': true,
        focusable: 'false',
        style: { display: 'block', opacity: props?.active === true ? 1 : 0.78 },
      },
        h('path', {
          d: 'M9.5 11.5C9.5 9.84 10.84 8.5 12.5 8.5H23.5C25.16 8.5 26.5 9.84 26.5 11.5V24.5C26.5 26.16 25.16 27.5 23.5 27.5H12.5C10.84 27.5 9.5 26.16 9.5 24.5V11.5ZM12.5 11C12.22 11 12 11.22 12 11.5V24.5C12 24.78 12.22 25 12.5 25H23.5C23.78 25 24 24.78 24 24.5V11.5C24 11.22 23.78 11 23.5 11H12.5Z',
          fillRule: 'evenodd',
          clipRule: 'evenodd',
        }),
        h('path', { d: 'M16.1 22.8L18.9 13.2H21.1L18.3 22.8H16.1Z' }),
        h('path', { d: 'M26.8 6.4L27.8 8.4L29.8 9.4L27.8 10.4L26.8 12.4L25.8 10.4L23.8 9.4L25.8 8.4L26.8 6.4Z' }),
      )
    }

    function createSection(ctx, t) {
      const rpc = createRpcClient(ctx)

      function GatewaySettingsSection() {
        const [tab, setTab] = React.useState('overview')
        const [busy, setBusy] = React.useState(false)
        const [notice, setNotice] = React.useState(null) // { tone, text }

        // Tab data states
        const [overview, setOverview] = React.useState(null)
        const [pendingAction, setPendingAction] = React.useState(null) // { action, disruptionPreview }
        const [tasks, setTasks] = React.useState([])

        const [pluginsData, setPluginsData] = React.useState(null)
        const [installSpec, setInstallSpec] = React.useState('')
        const [rollbackSpecs, setRollbackSpecs] = React.useState({})
        const [pendingSelfUpdate, setPendingSelfUpdate] = React.useState(null)

        const [commandsData, setCommandsData] = React.useState(null)
        const [cmdPluginFilter, setCmdPluginFilter] = React.useState('')
        const [cmdStatusFilter, setCmdStatusFilter] = React.useState('all')
        const [cmdSearch, setCmdSearch] = React.useState('')
        const [editingCmd, setEditingCmd] = React.useState(null) // { commandKey, enabled, name, aliasesText }

        const [diagData, setDiagData] = React.useState(null)
        const [backups, setBackups] = React.useState([])
        const [repairPreview, setRepairPreview] = React.useState(null)
        const [restorePreview, setRestorePreview] = React.useState(null)
        const [reportJson, setReportJson] = React.useState(null)
        const [copied, setCopied] = React.useState(false)

        const [settingsData, setSettingsData] = React.useState(null)
        const [settingsDraft, setSettingsDraft] = React.useState(null)

        async function loadOverview() {
          setBusy(true)
          const res = await rpc('getOverview')
          setBusy(false)
          if (!res.ok) { setNotice({ tone: 'err', text: res.message }); return }
          setOverview(res)
          setTasks(Array.isArray(res.recentTasks) ? res.recentTasks : [])
        }

        async function loadPlugins() {
          setBusy(true)
          const res = await rpc('listSuitePlugins')
          setBusy(false)
          if (!res.ok) { setNotice({ tone: 'err', text: res.message }); return }
          setPluginsData(res)
        }

        async function loadCommands() {
          setBusy(true)
          const res = await rpc('listCommands', {
            ...(cmdPluginFilter ? { pluginId: cmdPluginFilter } : {}),
            status: cmdStatusFilter,
            ...(cmdSearch.trim() ? { search: cmdSearch.trim() } : {}),
          })
          setBusy(false)
          if (!res.ok) { setNotice({ tone: 'err', text: res.message }); return }
          setCommandsData(res)
        }

        async function loadDiagnostics(mode = 'quick') {
          setBusy(true)
          const [dRes, bRes] = await Promise.all([
            rpc('runDiagnostics', { mode }),
            rpc('listBackups'),
          ])
          setBusy(false)
          if (!dRes.ok) setNotice({ tone: 'err', text: dRes.message })
          else setDiagData(dRes)
          if (bRes.ok) setBackups(Array.isArray(bRes.snapshots) ? bRes.snapshots : [])
        }

        async function loadSettings() {
          setBusy(true)
          const res = await rpc('getSettings')
          setBusy(false)
          if (!res.ok) { setNotice({ tone: 'err', text: res.message }); return }
          setSettingsData(res)
          setSettingsDraft({
            autostartEnabled: Boolean(res.autostartPolicy?.enabled),
            autostartScope: res.autostartPolicy?.scope ?? (res.autostartCapabilities?.supportedScopes?.[0] || 'login'),
            crashRecovery: res.autostartPolicy?.crashRecovery ?? 'none',
            backupRetentionCount: res.managerSettings?.backupRetentionCount ?? 10,
            logRetentionLines: res.managerSettings?.logRetentionLines ?? 500,
            redactPathsInReports: Boolean(res.managerSettings?.redactPathsInReports),
            allowPartialAliases: res.commandPreferences?.allowPartialAliases !== false,
            showImChannelDisclaimer: res.commandPreferences?.showImChannelDisclaimer !== false,
          })
        }

        React.useEffect(() => {
          setNotice(null)
          if (tab === 'overview') void loadOverview()
          else if (tab === 'plugins') void loadPlugins()
          else if (tab === 'commands') void loadCommands()
          else if (tab === 'diagnostics') void loadDiagnostics('quick')
          else if (tab === 'settings') void loadSettings()
        }, [tab])

        function renderOverviewTab() {
          if (!overview) return h('div', { className: 'xxg-card' }, h('p', { className: 'xxg-hint' }, t('loading')))
          const st = overview.status ?? {}
          return h('div', { className: 'xxg-list' },
            !overview.standaloneManagerAvailable
              ? h('div', { className: 'xxg-banner xxg-bannerWarn' },
                h('strong', null, t('overview.managerAbsent')),
                h('div', null, overview.unavailableReason),
              )
              : null,

            h('div', { className: 'xxg-card' },
              h('div', { className: 'xxg-cardHead' },
                h('h3', { className: 'xxg-cardTitle' }, overview.instance?.displayName ?? t('overview.instance')),
                h('div', { className: 'xxg-actions' },
                  h('span', { className: pillClass(healthTone(st.healthState)) }, `${t('status.health')}: ${st.healthState ?? 'unknown'}`),
                  h('span', { className: pillClass('neutral') }, `${t('status.desired')}: ${st.desiredState ?? 'unknown'}`),
                  h('span', { className: pillClass('neutral') }, `${t('status.process')}: ${st.processState ?? 'unknown'}`),
                ),
              ),
              h('p', { className: 'xxg-hint' }, st.reason ?? ''),
              h('div', { className: 'xxg-grid' },
                h('div', { className: 'xxg-stat' },
                  h('span', { className: 'xxg-statLabel' }, t('overview.mode')),
                  h('span', { className: 'xxg-statValue' }, `${overview.instance?.mode ?? 'unknown'} (${overview.platform?.os ?? ''}/${overview.platform?.arch ?? ''})`),
                ),
                h('div', { className: 'xxg-stat' },
                  h('span', { className: 'xxg-statLabel' }, t('overview.profile')),
                  h('span', { className: 'xxg-statValue xxg-mono' }, overview.instance?.profile ?? 'default'),
                ),
                h('div', { className: 'xxg-stat' },
                  h('span', { className: 'xxg-statLabel' }, t('overview.dshVersion')),
                  h('span', { className: 'xxg-statValue xxg-mono' }, overview.dshVersion ?? 'unknown'),
                ),
                h('div', { className: 'xxg-stat' },
                  h('span', { className: 'xxg-statLabel' }, t('overview.autostart')),
                  h('span', { className: 'xxg-statValue' }, overview.autostart?.configured ? `${t('overview.autostartEnabled')} (${overview.autostart.managerKind})` : t('overview.autostartDisabled')),
                ),
                h('div', { className: 'xxg-stat' },
                  h('span', { className: 'xxg-statLabel' }, t('overview.commandsSummary')),
                  h('span', { className: 'xxg-statValue' }, `${overview.commands?.active ?? 0} / ${overview.commands?.total ?? 0} (${overview.commands?.conflicts ?? 0} conflict)`),
                ),
                h('div', { className: 'xxg-stat' },
                  h('span', { className: 'xxg-statLabel' }, t('overview.pluginsSummary')),
                  h('span', { className: 'xxg-statValue' }, `${overview.suitePlugins?.active ?? 0} / ${overview.suitePlugins?.total ?? 0}`),
                ),
              ),
              h('p', { className: 'xxg-hint' }, t('overview.dshVersionNote')),
            ),

            h('div', { className: 'xxg-card' },
              h('div', { className: 'xxg-cardHead' },
                h('h3', { className: 'xxg-cardTitle' }, t('overview.actions')),
                h('div', { className: 'xxg-actions' },
                  h('button', {
                    type: 'button',
                    className: 'xxg-btn',
                    disabled: busy || !overview.standaloneManagerAvailable,
                    onClick: async () => {
                      const prev = await rpc('previewInstanceAction', { action: 'restart' })
                      if (!prev.ok) setNotice({ tone: 'err', text: prev.message })
                      else setPendingAction(prev)
                    },
                  }, t('overview.restart')),
                  h('button', {
                    type: 'button',
                    className: 'xxg-btn xxg-btnDanger',
                    disabled: busy || !overview.standaloneManagerAvailable,
                    onClick: async () => {
                      const prev = await rpc('previewInstanceAction', { action: 'stop' })
                      if (!prev.ok) setNotice({ tone: 'err', text: prev.message })
                      else setPendingAction(prev)
                    },
                  }, t('overview.stop')),
                ),
              ),
              pendingAction
                ? h('div', { className: 'xxg-banner xxg-bannerWarn' },
                  h('div', null, pendingAction.disruptionPreview?.reconnectNote ?? ''),
                  h('div', { className: 'xxg-actions', style: { marginTop: '8px' } },
                    h('button', {
                      type: 'button',
                      className: 'xxg-btn xxg-btnPrimary',
                      disabled: busy,
                      onClick: async () => {
                        setBusy(true)
                        const execRes = await rpc('executeInstanceAction', { action: pendingAction.action, confirmed: true })
                        setBusy(false)
                        setPendingAction(null)
                        if (!execRes.ok) setNotice({ tone: 'err', text: execRes.message })
                        else {
                          setNotice({ tone: 'ok', text: `Task ${execRes.taskId} dispatched (${execRes.action}).` })
                          const tRes = await rpc('getTaskStatus')
                          if (tRes.ok && Array.isArray(tRes.tasks)) setTasks(tRes.tasks)
                        }
                      },
                    }, t('overview.confirmAction')),
                    h('button', { type: 'button', className: 'xxg-btn', onClick: () => setPendingAction(null) }, t('cancel')),
                  ),
                )
                : null,
            ),

            h('div', { className: 'xxg-card' },
              h('div', { className: 'xxg-cardHead' },
                h('h3', { className: 'xxg-cardTitle' }, t('overview.tasks')),
                h('button', {
                  type: 'button',
                  className: 'xxg-btn',
                  disabled: busy || !overview.standaloneManagerAvailable,
                  onClick: async () => {
                    const res = await rpc('getTaskStatus')
                    if (res.ok && Array.isArray(res.tasks)) setTasks(res.tasks)
                  },
                }, t('overview.refreshTasks')),
              ),
              tasks.length === 0
                ? h('p', { className: 'xxg-hint' }, t('none'))
                : h('div', { className: 'xxg-list' }, tasks.map(tk =>
                  h('div', { key: tk.taskId, className: 'xxg-row' },
                    h('span', { className: 'xxg-mono' }, `${tk.taskId} · ${tk.kind}`),
                    h('span', { className: pillClass(tk.status === 'succeeded' ? 'ok' : (tk.status === 'failed' ? 'err' : 'warn')) }, tk.status),
                  ),
                )),
            ),

            h('div', { className: 'xxg-card' },
              h('h3', { className: 'xxg-cardTitle' }, t('overview.events')),
              !overview.recentEvents || overview.recentEvents.length === 0
                ? h('p', { className: 'xxg-hint' }, t('overview.noEvents'))
                : h('div', { className: 'xxg-list' }, overview.recentEvents.map(ev =>
                  h('div', { key: ev.id, className: 'xxg-row' },
                    h('span', null, `[${ev.category}] ${ev.message}`),
                    h('span', { className: 'xxg-hint xxg-mono' }, ev.timestamp),
                  ),
                )),
            ),
          )
        }

        function renderPluginsTab() {
          if (!pluginsData) return h('div', { className: 'xxg-card' }, h('p', { className: 'xxg-hint' }, t('loading')))
          const list = pluginsData.plugins ?? []
          return h('div', { className: 'xxg-list' },
            h('div', { className: 'xxg-banner' },
              h('div', null, t('plugins.note')),
              h('div', { className: 'xxg-hint' }, `${t('plugins.nonXiaoxingCount')} ${pluginsData.nonXiaoxingCount ?? 0}`),
            ),
            h('div', { className: 'xxg-card' },
              h('label', { className: 'xxg-label' }, t('plugins.installLabel')),
              h('div', { className: 'xxg-actions' },
                h('input', {
                  type: 'text',
                  className: 'xxg-input',
                  style: { flex: '1 1 260px' },
                  value: installSpec,
                  placeholder: t('plugins.installPlaceholder'),
                  onChange: e => setInstallSpec(e.target.value),
                }),
                h('button', {
                  type: 'button',
                  className: 'xxg-btn xxg-btnPrimary',
                  disabled: busy || !installSpec.trim(),
                  onClick: async () => {
                    setBusy(true)
                    const res = await rpc('manageSuitePlugin', { action: 'install', spec: installSpec.trim() })
                    setBusy(false)
                    if (!res.ok) setNotice({ tone: 'err', text: res.message })
                    else {
                      setInstallSpec('')
                      setNotice({ tone: 'ok', text: `Installed ${installSpec.trim()}.` })
                      await loadPlugins()
                    }
                  },
                }, t('plugins.installBtn')),
              ),
            ),
            pendingSelfUpdate
              ? h('div', { className: 'xxg-banner xxg-bannerWarn' },
                h('div', null, pendingSelfUpdate.disruptionPreview?.message ?? ''),
                h('div', { className: 'xxg-actions', style: { marginTop: '8px' } },
                  h('button', {
                    type: 'button',
                    className: 'xxg-btn xxg-btnPrimary',
                    disabled: busy,
                    onClick: async () => {
                      setBusy(true)
                      const res = await rpc('manageSuitePlugin', {
                        action: pendingSelfUpdate.action,
                        packageName: '@xiaoxing/gateway',
                        spec: pendingSelfUpdate.spec,
                        confirmed: true,
                      })
                      setBusy(false)
                      setPendingSelfUpdate(null)
                      if (!res.ok) setNotice({ tone: 'err', text: res.message })
                      else setNotice({ tone: 'ok', text: `Gateway self-update handed off to external task ${res.taskId}.` })
                    },
                  }, t('confirm')),
                  h('button', { type: 'button', className: 'xxg-btn', onClick: () => setPendingSelfUpdate(null) }, t('cancel')),
                ),
              )
              : null,
            list.length === 0
              ? h('div', { className: 'xxg-card' }, h('p', { className: 'xxg-hint' }, t('plugins.empty')))
              : list.map(p =>
                h('div', { key: p.name, className: 'xxg-card' },
                  h('div', { className: 'xxg-cardHead' },
                    h('div', null,
                      h('strong', null, displayText(p.localizedTitle ?? p.title, p.name)),
                      ' ',
                      h('span', { className: 'xxg-mono xxg-hint' }, `${p.name}@${p.version}`),
                    ),
                    h('div', { className: 'xxg-actions' },
                      h('span', { className: pillClass(p.effectiveState === 'running' ? 'ok' : (p.effectiveState === 'failed' ? 'err' : 'neutral')) }, p.effectiveState),
                      h('span', { className: pillClass(p.compatibility?.compatible ? 'ok' : 'err') }, p.compatibility?.compatible ? t('plugins.compatible') : t('plugins.incompatible')),
                    ),
                  ),
                  (p.localizedDescription || p.description) ? h('p', { className: 'xxg-hint' }, displayText(p.localizedDescription ?? p.description, '')) : null,
                  p.error ? h('div', { className: 'xxg-banner xxg-bannerErr' }, messageOfError(p.error)) : null,
                  h('div', { className: 'xxg-actions' },
                    h('button', {
                      type: 'button',
                      className: 'xxg-btn',
                      disabled: busy,
                      onClick: async () => {
                        setBusy(true)
                        const res = await rpc('manageSuitePlugin', {
                          action: p.enabled ? 'disable' : 'enable',
                          packageName: p.name,
                          confirmed: true,
                        })
                        setBusy(false)
                        if (!res.ok) setNotice({ tone: 'err', text: res.message })
                        else { setNotice({ tone: 'ok', text: `${p.name} updated.` }); await loadPlugins() }
                      },
                    }, p.enabled ? t('plugins.disable') : t('plugins.enable')),
                    h('button', {
                      type: 'button',
                      className: 'xxg-btn',
                      disabled: busy,
                      onClick: async () => {
                        setBusy(true)
                        const res = await rpc('manageSuitePlugin', { action: 'update', packageName: p.name, confirmed: !p.isGatewaySelf })
                        setBusy(false)
                        if (res.previewOnly && res.requiresExternalTask) {
                          setPendingSelfUpdate({ action: 'update', disruptionPreview: res.disruptionPreview })
                        } else if (!res.ok) setNotice({ tone: 'err', text: res.message })
                        else { setNotice({ tone: 'ok', text: `${p.name} updated.` }); await loadPlugins() }
                      },
                    }, p.isGatewaySelf ? t('plugins.selfUpdate') : t('plugins.update')),
                    h('input', {
                      type: 'text',
                      className: 'xxg-input',
                      style: { width: '170px' },
                      placeholder: t('plugins.rollbackPlaceholder'),
                      value: rollbackSpecs[p.name] ?? '',
                      onChange: e => setRollbackSpecs({ ...rollbackSpecs, [p.name]: e.target.value }),
                    }),
                    h('button', {
                      type: 'button',
                      className: 'xxg-btn',
                      disabled: busy || !(rollbackSpecs[p.name] ?? '').trim(),
                      onClick: async () => {
                        const target = (rollbackSpecs[p.name] ?? '').trim()
                        setBusy(true)
                        const res = await rpc('manageSuitePlugin', { action: 'rollback', packageName: p.name, spec: target.includes('/') || target.endsWith('.tgz') ? target : undefined, version: target.includes('/') || target.endsWith('.tgz') ? undefined : target, confirmed: !p.isGatewaySelf })
                        setBusy(false)
                        if (res.previewOnly && res.requiresExternalTask) {
                          setPendingSelfUpdate({ action: 'rollback', spec: target, disruptionPreview: res.disruptionPreview })
                        } else if (!res.ok) setNotice({ tone: 'err', text: res.message })
                        else { setNotice({ tone: 'ok', text: `${p.name} rolled back.` }); await loadPlugins() }
                      },
                    }, t('plugins.rollback')),
                    !p.isGatewaySelf
                      ? h('button', {
                        type: 'button',
                        className: 'xxg-btn xxg-btnDanger',
                        disabled: busy || !p.removable,
                        onClick: async () => {
                          setBusy(true)
                          const res = await rpc('manageSuitePlugin', { action: 'uninstall', packageName: p.name })
                          setBusy(false)
                          if (!res.ok) setNotice({ tone: 'err', text: res.message })
                          else { setNotice({ tone: 'ok', text: `${p.name} uninstalled.` }); await loadPlugins() }
                        },
                      }, t('plugins.uninstall'))
                      : null,
                  ),
                ),
              ),
          )
        }

        function renderCommandsTab() {
          const list = commandsData?.commands ?? []
          const plugins = commandsData?.plugins ?? []
          const showImBanner = commandsData?.preferences?.showImChannelDisclaimer !== false

          return h('div', { className: 'xxg-list' },
            showImBanner ? h('div', { className: 'xxg-banner' }, t('commands.imDisclaimer')) : null,
            h('div', { className: 'xxg-card' },
              h('div', { className: 'xxg-grid' },
                h('div', { className: 'xxg-field' },
                  h('label', { className: 'xxg-label' }, t('commands.filterPlugin')),
                  h('select', {
                    className: 'xxg-select',
                    value: cmdPluginFilter,
                    onChange: e => setCmdPluginFilter(e.target.value),
                  },
                    h('option', { value: '' }, t('commands.allPlugins')),
                    plugins.map(pl => h('option', { key: pl, value: pl }, pl)),
                  ),
                ),
                h('div', { className: 'xxg-field' },
                  h('label', { className: 'xxg-label' }, t('commands.filterStatus')),
                  h('select', {
                    className: 'xxg-select',
                    value: cmdStatusFilter,
                    onChange: e => setCmdStatusFilter(e.target.value),
                  },
                    h('option', { value: 'all' }, t('commands.statusAll')),
                    h('option', { value: 'active' }, t('commands.statusActive')),
                    h('option', { value: 'partially_active' }, t('commands.statusPartial')),
                    h('option', { value: 'disabled' }, t('commands.statusDisabled')),
                    h('option', { value: 'conflict' }, t('commands.statusConflict')),
                  ),
                ),
                h('div', { className: 'xxg-field' },
                  h('label', { className: 'xxg-label' }, 'Search'),
                  h('input', {
                    type: 'text',
                    className: 'xxg-input',
                    value: cmdSearch,
                    placeholder: t('commands.searchPlaceholder'),
                    onChange: e => setCmdSearch(e.target.value),
                  }),
                ),
              ),
              h('div', { className: 'xxg-actions' },
                h('button', { type: 'button', className: 'xxg-btn', disabled: busy, onClick: () => { void loadCommands() } }, t('refresh')),
              ),
            ),

            list.length === 0
              ? h('div', { className: 'xxg-card' }, h('p', { className: 'xxg-hint' }, t('commands.empty')))
              : list.map(cmd => {
                const isEditing = editingCmd && editingCmd.commandKey === cmd.commandKey
                const stateTone = cmd.registrationState === 'active' ? 'ok'
                  : (cmd.registrationState === 'partially_active' ? 'warn'
                    : (cmd.registrationState === 'conflict' ? 'err' : 'neutral'))
                return h('div', { key: cmd.commandKey, className: 'xxg-card' },
                  h('div', { className: 'xxg-cardHead' },
                    h('div', null,
                      h('strong', { className: 'xxg-mono' }, cmd.effectiveName ? `/${cmd.effectiveName}` : cmd.commandKey),
                      ' ',
                      (cmd.effectiveAliases ?? []).map(a => h('span', { key: a, className: 'xxg-pill xxg-mono', style: { marginRight: '4px' } }, `/${a}`)),
                    ),
                    h('div', { className: 'xxg-actions' },
                      h('span', { className: pillClass(stateTone) }, cmd.registrationState),
                      h('span', { className: pillClass('neutral') }, cmd.pluginId),
                    ),
                  ),
                  cmd.description ? h('p', { className: 'xxg-hint' }, cmd.description) : null,
                  cmd.conflicts?.length > 0
                    ? h('div', { className: 'xxg-banner xxg-bannerErr' },
                      h('strong', null, `${t('commands.conflicts')}: `),
                      cmd.conflicts.map(c => `/${c.name} (${c.reason})`).join('; '),
                    )
                    : null,
                  cmd.agentShadows?.length > 0
                    ? h('div', { className: 'xxg-banner xxg-bannerWarn' },
                      h('strong', null, `${t('commands.shadows')}: `),
                      cmd.agentShadows.map(s => `/${s.name} @ ${s.agentId}`).join('; '),
                    )
                    : null,
                  isEditing
                    ? h('div', { className: 'xxg-card xxg-cardSub' },
                      h('label', { className: 'xxg-switch' },
                        h('input', {
                          type: 'checkbox',
                          role: 'switch',
                          'aria-checked': editingCmd.enabled,
                          checked: editingCmd.enabled,
                          onChange: e => setEditingCmd({ ...editingCmd, enabled: e.target.checked }),
                        }),
                        h('span', null, t('commands.enabled')),
                      ),
                      h('div', { className: 'xxg-grid' },
                        h('div', { className: 'xxg-field' },
                          h('label', { className: 'xxg-label' }, t('commands.primaryName')),
                          h('input', {
                            type: 'text',
                            className: 'xxg-input xxg-mono',
                            value: editingCmd.name,
                            onChange: e => setEditingCmd({ ...editingCmd, name: e.target.value }),
                          }),
                        ),
                        h('div', { className: 'xxg-field' },
                          h('label', { className: 'xxg-label' }, t('commands.aliases')),
                          h('input', {
                            type: 'text',
                            className: 'xxg-input xxg-mono',
                            value: editingCmd.aliasesText,
                            onChange: e => setEditingCmd({ ...editingCmd, aliasesText: e.target.value }),
                          }),
                        ),
                      ),
                      h('p', { className: 'xxg-hint' }, t('commands.aliasesHint')),
                      h('div', { className: 'xxg-actions' },
                        h('button', {
                          type: 'button',
                          className: 'xxg-btn xxg-btnPrimary',
                          disabled: busy,
                          onClick: async () => {
                            const aliases = editingCmd.aliasesText.split(',').map(s => s.trim()).filter(Boolean)
                            setBusy(true)
                            const res = await rpc('configureCommand', {
                              commandKey: cmd.commandKey,
                              enabled: editingCmd.enabled,
                              name: editingCmd.name.trim(),
                              aliases,
                            })
                            setBusy(false)
                            if (!res.ok) setNotice({ tone: 'err', text: res.message })
                            else {
                              setEditingCmd(null)
                              setNotice({ tone: 'ok', text: `Saved ${cmd.commandKey}.` })
                              await loadCommands()
                            }
                          },
                        }, t('save')),
                        h('button', { type: 'button', className: 'xxg-btn', onClick: () => setEditingCmd(null) }, t('cancel')),
                      ),
                    )
                    : h('div', { className: 'xxg-actions' },
                      h('button', {
                        type: 'button',
                        className: 'xxg-btn',
                        disabled: busy || cmd.contributionState === 'unloaded',
                        onClick: () => setEditingCmd({
                          commandKey: cmd.commandKey,
                          enabled: Boolean(cmd.effectiveEnabled),
                          name: cmd.effectiveName ?? cmd.defaultName ?? '',
                          aliasesText: (cmd.effectiveAliases ?? []).join(', '),
                        }),
                      }, t('commands.edit')),
                      cmd.hasOverride && cmd.contributionState !== 'unloaded'
                        ? h('button', {
                          type: 'button',
                          className: 'xxg-btn',
                          disabled: busy,
                          onClick: async () => {
                            setBusy(true)
                            const res = await rpc('resetCommand', { commandKey: cmd.commandKey })
                            setBusy(false)
                            if (!res.ok) setNotice({ tone: 'err', text: res.message })
                            else { setNotice({ tone: 'ok', text: `Reset ${cmd.commandKey} to defaults.` }); await loadCommands() }
                          },
                        }, t('commands.reset'))
                        : null,
                      cmd.contributionState === 'unloaded'
                        ? h('button', {
                          type: 'button',
                          className: 'xxg-btn xxg-btnDanger',
                          disabled: busy,
                          onClick: async () => {
                            setBusy(true)
                            const res = await rpc('pruneOrphanCommand', { commandKey: cmd.commandKey })
                            setBusy(false)
                            if (!res.ok) setNotice({ tone: 'err', text: res.message })
                            else { setNotice({ tone: 'ok', text: `Pruned orphan override ${cmd.commandKey}.` }); await loadCommands() }
                          },
                        }, t('commands.prune'))
                        : null,
                    ),
                )
              }),
          )
        }

        function renderDiagnosticsTab() {
          const findings = diagData?.findings ?? []
          return h('div', { className: 'xxg-list' },
            h('div', { className: 'xxg-card' },
              h('div', { className: 'xxg-cardHead' },
                h('h3', { className: 'xxg-cardTitle' }, t('diag.title')),
                diagData ? h('span', { className: pillClass(diagData.healthy ? 'ok' : 'err') }, diagData.healthy ? t('diag.healthy') : t('diag.issuesFound')) : null,
              ),
              h('div', { className: 'xxg-actions' },
                h('button', { type: 'button', className: 'xxg-btn xxg-btnPrimary', disabled: busy, onClick: () => { void loadDiagnostics('quick') } }, t('diag.quickCheck')),
                h('button', { type: 'button', className: 'xxg-btn', disabled: busy, onClick: () => { void loadDiagnostics('full') } }, t('diag.fullCheck')),
                h('button', {
                  type: 'button',
                  className: 'xxg-btn',
                  disabled: busy,
                  onClick: async () => {
                    setBusy(true)
                    const res = await rpc('exportDiagnosticReport')
                    setBusy(false)
                    if (!res.ok) setNotice({ tone: 'err', text: res.message })
                    else setReportJson(JSON.stringify(res.report, null, 2))
                  },
                }, t('diag.exportReport')),
                h('button', {
                  type: 'button',
                  className: 'xxg-btn',
                  disabled: busy,
                  onClick: async () => {
                    setBusy(true)
                    const res = await rpc('createBackup', { reason: 'ui diagnostics snapshot' })
                    setBusy(false)
                    if (!res.ok) setNotice({ tone: 'err', text: res.message })
                    else { setNotice({ tone: 'ok', text: `Created backup ${res.snapshot.snapshotId}.` }); await loadDiagnostics(diagData?.mode || 'quick') }
                  },
                }, t('diag.createBackup')),
              ),
            ),

            repairPreview
              ? h('div', { className: 'xxg-banner xxg-bannerWarn' },
                h('div', null, `Repair preview: ${repairPreview.repairActionId}`),
                h('div', { className: 'xxg-hint' }, repairPreview.preview?.recoveryConditions ?? ''),
                h('div', { className: 'xxg-actions', style: { marginTop: '8px' } },
                  h('button', {
                    type: 'button',
                    className: 'xxg-btn xxg-btnPrimary',
                    disabled: busy,
                    onClick: async () => {
                      setBusy(true)
                      const res = await rpc('applyRepair', { repairActionId: repairPreview.repairActionId, confirmed: true })
                      setBusy(false)
                      setRepairPreview(null)
                      if (!res.ok) setNotice({ tone: 'err', text: res.message })
                      else { setNotice({ tone: 'ok', text: 'Repair applied.' }); await loadDiagnostics('full') }
                    },
                  }, t('diag.applyRepair')),
                  h('button', { type: 'button', className: 'xxg-btn', onClick: () => setRepairPreview(null) }, t('cancel')),
                ),
              )
              : null,

            findings.map(f =>
              h('div', { key: f.id, className: 'xxg-card' },
                h('div', { className: 'xxg-cardHead' },
                  h('strong', null, f.title),
                  h('div', { className: 'xxg-actions' },
                    h('span', { className: pillClass(f.severity === 'error' ? 'err' : (f.severity === 'warning' ? 'warn' : 'neutral')) }, f.severity),
                    h('span', { className: 'xxg-pill xxg-mono' }, f.id),
                    f.cliOnly ? h('span', { className: pillClass('brand') }, t('diag.cliOnly')) : null,
                  ),
                ),
                h('p', { className: 'xxg-hint' }, f.impact),
                h('p', { className: 'xxg-hint' }, f.recommendation),
                f.autoFixable && f.allowedForCaller && f.repairActionId
                  ? h('div', { className: 'xxg-actions' },
                    h('button', {
                      type: 'button',
                      className: 'xxg-btn',
                      disabled: busy,
                      onClick: async () => {
                        setBusy(true)
                        const res = await rpc('previewRepair', { repairActionId: f.repairActionId })
                        setBusy(false)
                        if (!res.ok) setNotice({ tone: 'err', text: res.message })
                        else setRepairPreview({ repairActionId: f.repairActionId, preview: res.preview })
                      },
                    }, t('diag.previewRepair')),
                  )
                  : null,
              ),
            ),

            reportJson
              ? h('div', { className: 'xxg-card' },
                h('div', { className: 'xxg-cardHead' },
                  h('h3', { className: 'xxg-cardTitle' }, t('diag.reportTitle')),
                  h('div', { className: 'xxg-actions' },
                    h('button', {
                      type: 'button',
                      className: 'xxg-btn',
                      onClick: async () => {
                        try {
                          await navigator.clipboard.writeText(reportJson)
                          setCopied(true)
                          setTimeout(() => setCopied(false), 1800)
                        } catch {}
                      },
                    }, copied ? t('copied') : t('copy')),
                    h('button', { type: 'button', className: 'xxg-btn', onClick: () => setReportJson(null) }, t('close')),
                  ),
                ),
                h('pre', { className: 'xxg-pre' }, reportJson),
              )
              : null,

            h('div', { className: 'xxg-card' },
              h('h3', { className: 'xxg-cardTitle' }, t('diag.backups')),
              restorePreview
                ? h('div', { className: 'xxg-banner xxg-bannerWarn' },
                  h('div', null, `Restore ${restorePreview.snapshotId}: ${(restorePreview.wouldRestore ?? []).join(', ')}`),
                  h('div', { className: 'xxg-actions', style: { marginTop: '8px' } },
                    h('button', {
                      type: 'button',
                      className: 'xxg-btn xxg-btnPrimary',
                      disabled: busy,
                      onClick: async () => {
                        setBusy(true)
                        const res = await rpc('restoreBackup', { snapshotId: restorePreview.snapshotId, confirmed: true })
                        setBusy(false)
                        setRestorePreview(null)
                        if (!res.ok) setNotice({ tone: 'err', text: res.message })
                        else setNotice({ tone: 'ok', text: `Restored snapshot ${res.snapshotId}.` })
                      },
                    }, t('diag.restoreApply')),
                    h('button', { type: 'button', className: 'xxg-btn', onClick: () => setRestorePreview(null) }, t('cancel')),
                  ),
                )
                : null,
              backups.length === 0
                ? h('p', { className: 'xxg-hint' }, t('diag.noBackups'))
                : backups.map(b =>
                  h('div', { key: b.snapshotId, className: 'xxg-row' },
                    h('div', null,
                      h('div', { className: 'xxg-mono' }, b.snapshotId),
                      h('div', { className: 'xxg-hint' }, `${b.reason ?? ''} · ${(b.copiedFiles ?? []).length} file(s)`),
                    ),
                    h('button', {
                      type: 'button',
                      className: 'xxg-btn',
                      disabled: busy || b.irreversibleAfter,
                      onClick: async () => {
                        setBusy(true)
                        const res = await rpc('restoreBackup', { snapshotId: b.snapshotId, dryRun: true })
                        setBusy(false)
                        if (!res.ok) setNotice({ tone: 'err', text: res.message })
                        else setRestorePreview(res)
                      },
                    }, t('diag.restorePreview')),
                  ),
                ),
            ),
          )
        }

        function renderSettingsTab() {
          if (!settingsData || !settingsDraft) return h('div', { className: 'xxg-card' }, h('p', { className: 'xxg-hint' }, t('loading')))
          const supportedScopes = settingsData.autostartCapabilities?.supportedScopes ?? []
          const recoveryInfo = settingsData.autostartCapabilities?.crashRecoveryByScope?.[settingsDraft.autostartScope]
          const osRecoverySupported = Boolean(recoveryInfo?.supported)

          return h('div', { className: 'xxg-list' },
            h('div', { className: 'xxg-card' },
              h('h3', { className: 'xxg-cardTitle' }, t('settings.autostartTitle')),
              !settingsData.standaloneManagerAvailable
                ? h('p', { className: 'xxg-hint' }, settingsData.unavailableReason)
                : h('div', { className: 'xxg-list' },
                  h('label', { className: 'xxg-switch' },
                    h('input', {
                      type: 'checkbox',
                      role: 'switch',
                      'aria-checked': settingsDraft.autostartEnabled,
                      disabled: supportedScopes.length === 0,
                      checked: settingsDraft.autostartEnabled,
                      onChange: e => setSettingsDraft({ ...settingsDraft, autostartEnabled: e.target.checked }),
                    }),
                    h('span', null, t('settings.autostartEnable')),
                  ),
                  supportedScopes.length > 0
                    ? h('div', { className: 'xxg-grid' },
                      h('div', { className: 'xxg-field' },
                        h('label', { className: 'xxg-label' }, t('settings.autostartScope')),
                        h('select', {
                          className: 'xxg-select',
                          value: settingsDraft.autostartScope,
                          onChange: e => setSettingsDraft({ ...settingsDraft, autostartScope: e.target.value, crashRecovery: 'none' }),
                        }, supportedScopes.map(sc => h('option', { key: sc, value: sc }, sc === 'boot' ? t('settings.scopeBoot') : t('settings.scopeLogin')))),
                      ),
                      osRecoverySupported
                        ? h('div', { className: 'xxg-field' },
                          h('label', { className: 'xxg-label' }, t('settings.crashRecovery')),
                          h('select', {
                            className: 'xxg-select',
                            value: settingsDraft.crashRecovery,
                            onChange: e => setSettingsDraft({ ...settingsDraft, crashRecovery: e.target.value }),
                          },
                            h('option', { value: 'none' }, t('settings.recoveryNone')),
                            h('option', { value: 'os-managed' }, t('settings.recoveryOs')),
                          ),
                        )
                        : null,
                    )
                    : null,
                  recoveryInfo?.note ? h('p', { className: 'xxg-hint' }, recoveryInfo.note) : null,
                ),
            ),

            h('div', { className: 'xxg-card' },
              h('h3', { className: 'xxg-cardTitle' }, t('settings.backupLogTitle')),
              h('p', { className: 'xxg-hint' }, t('settings.autoUpgradeNote')),
              settingsData.standaloneManagerAvailable
                ? h('div', { className: 'xxg-grid' },
                  h('div', { className: 'xxg-field' },
                    h('label', { className: 'xxg-label' }, t('settings.backupRetention')),
                    h('input', {
                      type: 'number',
                      min: 1,
                      max: 100,
                      className: 'xxg-input',
                      value: settingsDraft.backupRetentionCount,
                      onChange: e => setSettingsDraft({ ...settingsDraft, backupRetentionCount: Number(e.target.value) || 10 }),
                    }),
                  ),
                  h('div', { className: 'xxg-field' },
                    h('label', { className: 'xxg-label' }, t('settings.logRetention')),
                    h('input', {
                      type: 'number',
                      min: 50,
                      max: 10000,
                      className: 'xxg-input',
                      value: settingsDraft.logRetentionLines,
                      onChange: e => setSettingsDraft({ ...settingsDraft, logRetentionLines: Number(e.target.value) || 500 }),
                    }),
                  ),
                )
                : null,
              settingsData.standaloneManagerAvailable
                ? h('label', { className: 'xxg-switch' },
                  h('input', {
                    type: 'checkbox',
                    role: 'switch',
                    'aria-checked': settingsDraft.redactPathsInReports,
                    checked: settingsDraft.redactPathsInReports,
                    onChange: e => setSettingsDraft({ ...settingsDraft, redactPathsInReports: e.target.checked }),
                  }),
                  h('span', null, t('settings.redactPaths')),
                )
                : null,
            ),

            h('div', { className: 'xxg-card' },
              h('h3', { className: 'xxg-cardTitle' }, t('settings.commandsTitle')),
              h('label', { className: 'xxg-switch' },
                h('input', {
                  type: 'checkbox',
                  role: 'switch',
                  'aria-checked': settingsDraft.allowPartialAliases,
                  checked: settingsDraft.allowPartialAliases,
                  onChange: e => setSettingsDraft({ ...settingsDraft, allowPartialAliases: e.target.checked }),
                }),
                h('span', null, t('settings.allowPartialAliases')),
              ),
              h('label', { className: 'xxg-switch' },
                h('input', {
                  type: 'checkbox',
                  role: 'switch',
                  'aria-checked': settingsDraft.showImChannelDisclaimer,
                  checked: settingsDraft.showImChannelDisclaimer,
                  onChange: e => setSettingsDraft({ ...settingsDraft, showImChannelDisclaimer: e.target.checked }),
                }),
                h('span', null, t('settings.showImDisclaimer')),
              ),
            ),

            h('div', { className: 'xxg-actions' },
              h('button', {
                type: 'button',
                className: 'xxg-btn xxg-btnPrimary',
                disabled: busy,
                onClick: async () => {
                  setBusy(true)
                  const payload = {
                    commandPreferences: {
                      allowPartialAliases: settingsDraft.allowPartialAliases,
                      showImChannelDisclaimer: settingsDraft.showImChannelDisclaimer,
                    },
                    ...(settingsData.standaloneManagerAvailable ? {
                      managerSettings: {
                        backupRetentionCount: settingsDraft.backupRetentionCount,
                        logRetentionLines: settingsDraft.logRetentionLines,
                        redactPathsInReports: settingsDraft.redactPathsInReports,
                      },
                      autostartPolicy: {
                        enabled: settingsDraft.autostartEnabled,
                        scope: settingsDraft.autostartScope,
                        crashRecovery: osRecoverySupported ? settingsDraft.crashRecovery : 'none',
                      },
                      dryRun: false,
                    } : {}),
                  }
                  const res = await rpc('saveSettings', payload)
                  setBusy(false)
                  if (!res.ok) setNotice({ tone: 'err', text: res.message })
                  else { setNotice({ tone: 'ok', text: t('settings.saved') }); await loadSettings() }
                },
              }, t('save')),
            ),
          )
        }

        const tabs = [
          ['overview', t('tab.overview')],
          ['plugins', t('tab.plugins')],
          ['commands', t('tab.commands')],
          ['diagnostics', t('tab.diagnostics')],
          ['settings', t('tab.settings')],
        ]

        return h('div', { className: 'xxg-root' },
          h('style', null, STYLES),
          h('div', { className: 'xxg-head' },
            h('div', { className: 'xxg-headMain' },
              h('h2', { className: 'xxg-heading' }, t('title')),
              h('p', { className: 'xxg-intro' }, t('subtitle')),
            ),
            h('button', {
              type: 'button',
              className: 'xxg-btn',
              disabled: busy,
              onClick: () => {
                if (tab === 'overview') void loadOverview()
                else if (tab === 'plugins') void loadPlugins()
                else if (tab === 'commands') void loadCommands()
                else if (tab === 'diagnostics') void loadDiagnostics(diagData?.mode || 'quick')
                else if (tab === 'settings') void loadSettings()
              },
            }, t('refresh')),
          ),
          h('div', { className: 'xxg-tabs', role: 'tablist' }, tabs.map(([id, label]) =>
            h('button', {
              key: id,
              type: 'button',
              role: 'tab',
              'aria-selected': tab === id,
              className: tab === id ? 'xxg-tab xxg-tabActive' : 'xxg-tab',
              onClick: () => setTab(id),
            }, label),
          )),
          notice
            ? h('div', {
              className: notice.tone === 'err' ? 'xxg-banner xxg-bannerErr' : (notice.tone === 'ok' ? 'xxg-banner xxg-bannerOk' : 'xxg-banner xxg-bannerWarn'),
              role: notice.tone === 'err' ? 'alert' : 'status',
            }, notice.text)
            : null,
          tab === 'overview' ? renderOverviewTab() : null,
          tab === 'plugins' ? renderPluginsTab() : null,
          tab === 'commands' ? renderCommandsTab() : null,
          tab === 'diagnostics' ? renderDiagnosticsTab() : null,
          tab === 'settings' ? renderSettingsTab() : null,
        )
      }

      return GatewaySettingsSection
    }

    return {
      inject: ['slots', 'remote', 'locale'],
      async apply(ctx) {
        const t = typeof ctx.locale?.bind === 'function' ? ctx.locale.bind(NS) : key => EN[key] ?? key
        ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'xiaoxing-gateway.locale')
        const descriptors = REMOTE_METHODS.map(method => ({
          id: `${PACKAGE}#${method}`,
          service: 'xiaoxingGateway',
          namespace: REMOTE_NAMESPACE,
          method,
          parameters: [{ name: 'request', wire: 'request', source: 'json', codec: { mode: 'strict', typeSymbol: `${PACKAGE}#req.${method}`, create: () => null } }],
          result: { mode: 'strict', typeSymbol: `${PACKAGE}#res.${method}`, create: () => null },
          invocation: { kind: 'direct' },
        }))
        try {
          await ctx.remote.$mount({ package: PACKAGE, descriptors })
        } catch (error) {
          ctx.logger?.warn?.(`xiaoxing gateway Remote mount failed: ${messageOfError(error)}`)
        }
        const Section = createSection(ctx, t)
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: SLOT_ID,
          order: 62,
          label: () => t('title'),
          locale: NS,
        }, Section))
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: SLOT_ID,
        }, GatewayIcon))
      },
    }
  },
})
