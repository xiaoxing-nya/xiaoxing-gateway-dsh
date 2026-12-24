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
      'status.value.running': 'Running',
      'status.value.stopped': 'Stopped',
      'status.value.service_active': 'Service active',
      'status.value.service_failed': 'Service failed',
      'status.value.starting': 'Starting',
      'status.value.healthy': 'Healthy',
      'status.value.degraded': 'Degraded',
      'status.value.unresponsive': 'Unresponsive',
      'status.value.maintenance': 'Maintenance',
      'status.value.start_failed': 'Start failed',
      'status.value.unknown': 'Unknown',
      'status.reason.maintenance': 'An active gateway maintenance transaction or one-shot task is running for this instance.',
      'status.reason.current_host_healthy': 'Current Host process is running and responding.',
      'status.reason.current_host_degraded': 'Current Host process is responding, but one or more components reported degraded diagnostics.',
      'status.reason.service_failed': 'OS service manager reports the managed service failed to start or crashed.',
      'status.reason.web_healthy': 'Process verified and Web endpoint responded (HTTP {statusCode}).',
      'status.reason.web_degraded': 'Endpoint reachable (HTTP {statusCode}), with degraded diagnostics.',
      'status.reason.web_starting': 'Process is running and within startup grace window; endpoint not yet ready.',
      'status.reason.web_unresponsive': 'Process is running but Web endpoint did not respond ({error}).',
      'status.reason.desktop_healthy': 'Desktop process ownership verified.',
      'status.reason.process_running_no_probe': 'Process is running, but no HTTP health endpoint could be probed.',
      'status.reason.stopped_by_user': 'Stopped by user request at {timestamp}.',
      'status.reason.stopped_desired': 'Instance is stopped as desired.',
      'status.reason.start_failed': 'Desired state is running, but no verified process or active service is running.',
      'status.reason.unverified': 'Process ownership or service state could not be verified.',
      'mode.web': 'Web',
      'mode.desktop': 'Desktop',
      'autostart.manager.windows-task-scheduler': 'Windows Task Scheduler',
      'autostart.manager.windows-service': 'Windows Service',
      'autostart.manager.systemd-user': 'systemd user unit',
      'autostart.manager.systemd-system': 'systemd system service',
      'autostart.manager.launchd-agent': 'launchd LaunchAgent',
      'autostart.manager.launchd-daemon': 'launchd LaunchDaemon',
      'autostart.manager.xdg-autostart': 'XDG Autostart',
      'task.status.queued': 'Queued',
      'task.status.running': 'Running',
      'task.status.stalled': 'Interrupted (runner exited)',
      'task.status.succeeded': 'Succeeded',
      'task.status.failed': 'Failed',
      'task.kind.restart_instance': 'Restart instance',
      'task.kind.stop_instance': 'Stop instance',
      'task.kind.gateway_self_update': 'Gateway self-update',
      'task.kind.repair_action': 'Safe repair',
      'action.restart': 'Restart',
      'action.stop': 'Stop',
      'overview.preview.restart': 'Restarting hands off to the OS service manager or one-shot external runner. This page will briefly disconnect and can query the task result after reconnecting.',
      'overview.preview.stop_web': 'Stopping the current Web instance disconnects this browser page immediately. Start it again with xiaoxing.ps1 / xiaoxing.sh start.',
      'overview.preview.stop_desktop': 'Stopping the current Desktop instance will close the Desktop host.',
      'overview.instance': 'Current instance',
      'overview.mode': 'Mode',
      'overview.profile': 'Profile',
      'overview.dshVersion': 'DSH version (read-only)',
      'overview.dshVersionNote': 'DSH host installation, upgrade, rollback, and uninstall are available only in the standalone deploy script (xiaoxing.ps1 / xiaoxing.sh).',
      'overview.autostart': 'OS autostart',
      'overview.autostartEnabled': 'Enabled',
      'overview.autostartDisabled': 'Disabled',
      'overview.commandsSummary': 'Managed commands',
      'overview.commandsValue': '{active} / {total} ({conflicts} conflict(s))',
      'overview.pluginsSummary': 'Xiaoxing plugins',
      'overview.actions': 'Instance controls',
      'overview.restart': 'Restart instance',
      'overview.stop': 'Stop instance',
      'overview.confirmAction': 'Confirm disruption and dispatch task',
      'overview.confirmRestart': 'Restart {instanceId}',
      'overview.confirmStop': 'Stop {instanceId}',
      'overview.stopServerHint': 'Run on the server hosting DSH ({os}/{arch}): {cmd}',
      'overview.stalledTitle': 'Instance reachable; previous {kind} was interrupted',
      'overview.stalledBody': 'The external runner exited before verification completed. Continuing may briefly restart {instanceId} and disconnect this page.',
      'overview.previewRecovery': 'Preview repair plan',
      'overview.viewTasks': 'View task details',
      'overview.tasksCheckedAt': 'Last checked: {time}',
      'overview.waitForIdleRestart': 'Wait until idle & restart',
      'overview.restartNow': 'Restart now (interrupt active turns)',
      'overview.busyAgentsNotice': '{count} active session(s) are currently running.',
      'overview.cannotDetectBusy': 'Active-turn detection is unavailable; restarting may interrupt running tasks.',
      'overview.waitingForIdleDispatched': 'Queued restart {taskId}: waiting for {count} active session(s) to become idle.',
      'task.verify.verified_running': 'Verified running',
      'task.verify.installed_pending_restart': 'Installed (pending restart)',
      'task.verify.installed_pending_first_start': 'Installed (pending first start)',
      'task.verify.rolled_back': 'Rolled back',
      'task.verify.failed_recovery': 'Recovery failed',
      'task.verify.no_recovery_point': 'No recovery point',
      'task.verify.verified': 'Verified',
      'task.verify.failed': 'Failed',
      'task.verify.preview': 'Preview',
      'task.verify.stopped': 'Stopped',
      'task.outcome.succeeded': 'Succeeded',
      'task.outcome.restart_succeeded': 'Restart succeeded',
      'task.outcome.update_succeeded': 'Update succeeded',
      'task.outcome.repair_succeeded': 'Repair succeeded',
      'task.outcome.rolled_back_recovered': 'Failed (recovered previous version)',
      'task.outcome.recovery_failed': 'Failed (recovery failed)',
      'task.outcome.no_recovery_point': 'Failed (no recovery point)',
      'task.outcome.installed_pending_restart': 'Installed (pending restart)',
      'task.outcome.stopped': 'Stopped',
      'task.outcome.preview': 'Preview',
      'task.outcome.failed': 'Failed',
      'task.outcome.idle_wait_timeout': 'Idle wait timed out',
      'overview.managerAbsent': 'Standalone manager not configured for this instance',
      'overview.unavailable.manager_not_initialized': 'Standalone manager is not initialized for this host. Run xiaoxing init and instance adopt via the standalone CLI to enable OS-managed restart, stop, autostart, and external self-update.',
      'overview.unavailable.registry_unreadable': 'Standalone manager registry is unreadable. Run xiaoxing doctor check via the standalone CLI.',
      'overview.unavailable.instance_not_registered': 'Standalone manager exists, but this running instance is not registered yet. Adopt it via the standalone CLI to enable controlled system actions.',
      'overview.taskDispatched': 'Task {taskId} dispatched ({action}).',
      'overview.tasks': 'One-shot external tasks',
      'overview.refreshTasks': 'Refresh task status',
      'overview.events': 'Recent events',
      'overview.noEvents': 'No recent events recorded.',
      'event.category.lifecycle': 'Lifecycle',
      'event.category.task': 'Task',
      'event.category.plugin': 'Plugin',
      'event.category.autostart': 'Autostart',
      'event.category.setup': 'Setup',
      'event.category.dsh': 'Host DSH',
      'event.category.backup': 'Snapshot',
      'event.category.transaction': 'Transaction',
      'event.category.diagnostics': 'Diagnostics',
      'event.msg.start': 'Started instance "{instanceId}"{detail}.',
      'event.msg.stop': 'User stopped instance "{instanceId}".',
      'event.msg.maintenance_stop': 'Maintenance-stopped instance "{instanceId}" (preserving desired state).',
      'event.msg.restart': 'Restarted instance "{instanceId}"{detail}.',
      'event.msg.queue_task': 'Queued one-shot external task {taskId} ({kind}).',
      'event.msg.finish_task': 'One-shot task {taskId} finished ({status}).',
      'event.msg.error_task': 'One-shot task {taskId} failed: {detail}',
      'event.msg.autostart_enable': 'Enabled OS autostart for "{instanceId}".',
      'event.msg.autostart_disable': 'Disabled OS autostart for "{instanceId}".',
      'event.msg.plugin_install': 'Installed Xiaoxing plugin {detail}.',
      'event.msg.plugin_update': 'Updated Xiaoxing plugin {detail}.',
      'event.msg.plugin_rollback': 'Rolled back Xiaoxing plugin {detail}.',
      'event.msg.plugin_uninstall': 'Uninstalled Xiaoxing plugin {detail}.',
      'event.msg.setup': 'Completed initial setup for "{instanceId}".',
      'event.msg.backup': 'Created configuration snapshot {detail}.',
      'event.msg.dsh_upgrade': 'Upgraded host DSH for "{instanceId}"{detail}.',
      'event.msg.dsh_rollback': 'Rolled back host DSH for "{instanceId}"{detail}.',
      'plugins.title': 'Xiaoxing suite plugins',
      'plugins.note': 'Only @xiaoxing/* packages are managed here. Non-Xiaoxing plugins remain under DSH native Plugins.',
      'plugins.nonXiaoxingCount': 'Non-Xiaoxing bundles in this profile (not managed here):',
      'plugins.installLabel': 'Install @xiaoxing/* package or artifact path on the DSH host',
      'plugins.installPlaceholder': '@xiaoxing/persona-manager or /path/on/dsh-host/package.tgz',
      'plugins.installBtn': 'Install',
      'plugins.enable': 'Enable',
      'plugins.disable': 'Disable',
      'plugins.update': 'Update',
      'plugins.selfUpdate': 'Self-update (external task)',
      'plugins.rollback': 'Rollback',
      'plugins.uninstall': 'Uninstall',
      'plugins.rollbackPlaceholder': 'Target version or .tgz path on DSH host',
      'plugins.confirmDisableGateway': 'Confirm disable @xiaoxing/gateway',
      'plugins.disableGatewayWarn': 'Disabling @xiaoxing/gateway closes this settings page and unregisters {count} managed command(s). Re-enable later in Plugins -> Installed -> @xiaoxing/gateway.',
      'plugins.selfUpdatePreviewDetail': 'Update @xiaoxing/gateway ({current} -> {target}) on {instanceId}. Active sessions will briefly disconnect.',
      'plugins.selfRollbackPreviewDetail': 'Roll back @xiaoxing/gateway ({current} -> {target}) on {instanceId}. Active sessions will briefly disconnect.',
      'plugins.confirmSelfUpdate': 'Confirm self-update',
      'plugins.confirmSelfRollback': 'Confirm rollback',
      'plugins.selfRollbackDispatched': 'Gateway rollback handed off to external task {taskId} ({target}).',
      'plugins.rollbackVerifiedBtn': 'Roll back to last verified ({target})',
      'plugins.interruptedUpdateBanner': 'A previous @xiaoxing/gateway update task ({taskId}) was interrupted. Review or resume it in Diagnostics before queuing another update.',
      'plugins.boundaryDetails': 'Management scope & non-Xiaoxing plugins ({count} unmanaged)',
      'plugins.compatible': 'Compatible',
      'plugins.incompatible': 'Incompatible',
      'plugins.enginesRange': 'engines.dsh: {range}',
      'plugins.state.running': 'Running',
      'plugins.state.disabled': 'Disabled',
      'plugins.state.failed': 'Failed',
      'plugins.state.not-installed': 'Not installed',
      'plugins.state.restart-required': 'Restart required',
      'plugins.badge.installed': 'Installed',
      'plugins.badge.notInstalled': 'Not installed',
      'plugins.badge.enabled': 'Enabled',
      'plugins.badge.disabled': 'Disabled',
      'plugins.installed': 'Installed {spec}.',
      'plugins.updated': '{name} updated.',
      'plugins.rolledBack': '{name} rolled back.',
      'plugins.uninstalled': '{name} uninstalled.',
      'plugins.selfUpdateDispatched': 'Gateway self-update handed off to external task {taskId}.',
      'plugins.selfUpdatePreview': 'Updating or rolling back @xiaoxing/gateway will hand off to a one-shot external task and briefly restart this instance.',
      'plugins.empty': 'No @xiaoxing/* bundles found in this profile.',
      'commands.title': 'Gateway-managed slash commands',
      'commands.filterPlugin': 'Source plugin',
      'commands.filterStatus': 'Status',
      'commands.search': 'Search',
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
      'commands.regState.active': 'Active',
      'commands.regState.partially_active': 'Partially active',
      'commands.regState.disabled': 'Disabled',
      'commands.regState.conflict': 'Conflict',
      'commands.regState.native_unavailable': 'Native unavailable',
      'commands.regState.pending': 'Pending',
      'commands.saved': 'Saved {commandKey}.',
      'commands.resetDone': 'Reset {commandKey} to defaults.',
      'commands.pruned': 'Pruned orphan override {commandKey}.',
      'commands.empty': 'No managed commands match the current filter.',
      'commands.noCommands': 'No managed commands are registered in this profile yet.',
      'commands.reloadBtn': 'Reload commands',
      'commands.clearFilters': 'Clear filters',
      'commands.livePreview': 'Slash preview: {preview}',
      'commands.inlineNameInvalid': 'Must start with a lowercase ASCII letter and use only a-z, 0-9, "_", "-".',
      'commands.inlineNameConflict': 'Conflicts with existing command /{name} ({source}).',
      'commands.inlineAliasInvalid': 'Invalid alias(es): {aliases}. Aliases must start with a lowercase ASCII letter (a-z, 0-9, "_", "-") and be separated by ASCII commas.',
      'commands.inlineAliasConflict': 'Alias conflict: {conflicts}. {partialNote}',
      'commands.inlineAliasPartialOn': 'Partial aliases are enabled, so non-conflicting aliases can still activate.',
      'commands.inlineAliasPartialOff': 'Partial aliases are disabled, so saving will be rejected while any alias conflicts.',
      'diag.title': 'On-demand diagnostics & safe repair',
      'diag.quickCheck': 'Quick check',
      'diag.fullCheck': 'Full check',
      'diag.exportReport': 'Generate diagnostic report',
      'diag.redactPathsForExport': 'Hide local paths & usernames in this report',
      'diag.downloadJson': 'Download JSON',
      'diag.clipboardFallback': 'Clipboard unavailable; copy the report text below or click Download JSON.',
      'diag.reportScopeNote': 'Redacts tokens, API keys, and secrets{pathsNote}.',
      'diag.reportScopePaths': ', plus local paths and usernames',
      'diag.passedChecksSummary': 'Passed checks ({count})',
      'diag.techDetails': 'Technical details',
      'diag.repairDispatched': 'Repair task {taskId} dispatched; awaiting execution and verification.',
      'diag.restoreScopeNote': 'Preserves user sessions, workspaces, personas, and credentials. Restoring a config snapshot does not roll back plugin binary versions.',
      'diag.findingTitle.DIAG_STALLED_TASK': 'External task interrupted (runner exited)',
      'diag.findingTitle.DIAG_INSTANCE_UNHEALTHY': 'Instance health requires attention',
      'diag.findingTitle.DIAG_WEB_PROFILE_MISSING_WEB_APP': 'Web profile is missing @deepseek-ai/dsh-web-app',
      'diag.createBackup': 'Create scoped backup',
      'diag.healthy': 'No errors detected',
      'diag.issuesFound': 'Attention needed',
      'diag.checksTitle': 'Checks performed ({mode})',
      'diag.checksSummary': '{passed} / {total} passed',
      'diag.mode.quick': 'Quick check',
      'diag.mode.full': 'Full check',
      'diag.checkStatus.pass': 'Pass',
      'diag.checkStatus.warn': 'Warning',
      'diag.checkStatus.fail': 'Failed',
      'diag.checkStatus.info': 'Info',
      'diag.checkTitle.CHECK_NODE_RUNTIME': 'Node.js runtime version',
      'diag.checkTitle.CHECK_HOST_EXECUTABLE': 'DSH host executable',
      'diag.checkTitle.CHECK_PROFILE_DIR': 'DSH profile directory',
      'diag.checkTitle.CHECK_INSTANCE_HEALTH': 'Instance process & health',
      'diag.checkTitle.CHECK_SUITE_PLUGINS': 'Installed plugins & engines.dsh',
      'diag.checkTitle.CHECK_COMMAND_CONFIG': 'Managed commands & conflicts',
      'diag.checkTitle.CHECK_TRANSACTIONS': 'Update transaction journal',
      'diag.checkTitle.CHECK_EXTERNAL_TASKS': 'One-shot external tasks',
      'diag.checkTitle.CHECK_AUTOSTART': 'OS autostart registration',
      'diag.checkTitle.CHECK_MULTI_INSTANCE': 'Profile & port isolation',
      'diag.checkTitle.CHECK_COMMAND_SHADOWS_ORPHANS': 'Agent shadows & preserved overrides',
      'diag.checkTitle.CHECK_SNAPSHOTS': 'Scoped configuration snapshots',
      'diag.checkDetail.CHECK_NODE_RUNTIME.pass': 'Node.js v{version} satisfies {requiredRange}.',
      'diag.checkDetail.CHECK_NODE_RUNTIME.bad': 'Node.js v{version} does not satisfy {requiredRange}.',
      'diag.checkDetail.CHECK_HOST_EXECUTABLE.pass': 'Verified {kind} binary (DSH {version}).',
      'diag.checkDetail.CHECK_HOST_EXECUTABLE.fail': 'Configured DSH binary was not found on disk.',
      'diag.checkDetail.CHECK_HOST_EXECUTABLE.info': 'Running inside current Host (DSH {version}).',
      'diag.checkDetail.CHECK_PROFILE_DIR.pass': 'Profile "{profile}" directory exists.',
      'diag.checkDetail.CHECK_PROFILE_DIR.warn': 'Profile "{profile}" directory does not exist yet.',
      'diag.checkDetail.CHECK_INSTANCE_HEALTH': 'Desired: {desired}, Process: {process}, Health: {health}',
      'diag.checkDetail.CHECK_SUITE_PLUGINS.pass': '{total} plugin(s) inspected against DSH {runtimeVersion}; all compatible.',
      'diag.checkDetail.CHECK_SUITE_PLUGINS.fail': '{total} inspected: {errors} load error(s), {incompatible} incompatible.',
      'diag.checkDetail.CHECK_COMMAND_CONFIG.pass': 'Native commands active with 0 conflicts.',
      'diag.checkDetail.CHECK_COMMAND_CONFIG.warn': '{conflicts} command conflict(s) or native commands service unavailable.',
      'diag.checkDetail.CHECK_COMMAND_CONFIG.fail': 'Command configuration JSON is corrupted or unreadable.',
      'diag.checkDetail.CHECK_TRANSACTIONS.pass': 'No interrupted update transactions found.',
      'diag.checkDetail.CHECK_TRANSACTIONS.fail': '{interrupted} interrupted transaction(s) require recovery.',
      'diag.checkDetail.CHECK_EXTERNAL_TASKS.pass': 'No stalled external tasks found.',
      'diag.checkDetail.CHECK_EXTERNAL_TASKS.fail': '{stalled} running external task(s) lost their holder process and require recovery.',
      'diag.checkDetail.CHECK_AUTOSTART.enabled': 'Configured ({manager}).',
      'diag.checkDetail.CHECK_AUTOSTART.disabled': 'Disabled (manual launch).',
      'diag.checkDetail.CHECK_MULTI_INSTANCE.pass': 'No profile or listener port conflicts ({instanceCount} instance(s)).',
      'diag.checkDetail.CHECK_MULTI_INSTANCE.warn': '{conflicts} profile or listener port conflict(s) detected.',
      'diag.checkDetail.CHECK_COMMAND_SHADOWS_ORPHANS': '{shadows} agent shadow(s), {orphans} preserved orphan override(s).',
      'diag.checkDetail.CHECK_SNAPSHOTS.pass': '{usable} restorable snapshot(s) available (user data excluded).',
      'diag.checkDetail.CHECK_SNAPSHOTS.info': 'No restorable configuration snapshots created yet.',
      'diag.severity.error': 'Error',
      'diag.severity.warning': 'Warning',
      'diag.severity.info': 'Info',
      'diag.cliOnly': 'CLI-only (use deploy script)',
      'diag.requiresPrivilege': 'Requires privilege',
      'diag.requiresRestart': 'Requires restart',
      'diag.evidenceLabel': 'Evidence',
      'diag.nextCommandLabel': 'Next command',
      'diag.previewRepair': 'Preview repair',
      'diag.applyRepair': 'Confirm & repair',
      'diag.repairPreview': 'Repair preview: {actionId}',
      'diag.repairApplied': 'Repair applied.',
      'diag.backups': 'Scoped configuration backups (user data excluded)',
      'diag.fileCount': '{count} file(s)',
      'diag.backupCreated': 'Created backup {snapshotId}.',
      'diag.restoreConfirmText': 'Restore {snapshotId}: {files}',
      'diag.restoredSnapshot': 'Restored snapshot {snapshotId}.',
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
      'settings.recoveryNote.win32_web_login': 'Windows Task Scheduler logon tasks launch at sign-in without continuous crash-restart supervision.',
      'settings.recoveryNote.win32_web_boot': 'Windows Service Control Manager supports native failure restart actions (sc failure).',
      'settings.recoveryNote.win32_desktop_login': 'Desktop relies on interactive user graphical session; Windows does not auto-restart GUI apps.',
      'settings.recoveryNote.linux_web_login_systemd': 'systemd --user unit uses Restart=on-failure (user stop via systemctl stop is not treated as failure).',
      'settings.recoveryNote.linux_web_login_offline': 'systemd is offline in this environment (for example, inside a container without PID 1 systemd); unit files can be previewed, but live supervision is unavailable.',
      'settings.recoveryNote.linux_web_boot_systemd': 'systemd system unit uses Restart=on-failure (user stop via systemctl stop is not treated as failure).',
      'settings.recoveryNote.linux_web_boot_offline': 'systemd is offline in this environment (container without PID 1 systemd); live boot-service activation is unavailable.',
      'settings.recoveryNote.linux_desktop_login': 'XDG desktop autostart starts once on graphical login without crash-restart supervision.',
      'settings.recoveryNote.darwin_web_login': 'launchd LaunchAgent supports KeepAlive.SuccessfulExit=false so clean user stop is not restarted.',
      'settings.recoveryNote.darwin_web_boot': 'launchd LaunchDaemon supports KeepAlive.SuccessfulExit=false.',
      'settings.recoveryNote.darwin_desktop_login': 'macOS GUI Desktop launchd agent runs on user login without forced restart after user quit.',
      'settings.backupLogTitle': 'Backups & redacted logs',
      'settings.backupRetention': 'Backup retention count',
      'settings.logRetention': 'Audit log line limit',
      'settings.redactPaths': 'Redact local paths in exported reports',
      'settings.autoUpgradePlugins': 'Auto-update Xiaoxing plugins before instance start',
      'settings.autoUpgradeNote': 'DSH host upgrades remain manual & CLI-only. Plugin auto-update (off by default) checks installed @xiaoxing/* plugins once before launching via the Xiaoxing script, with snapshot protection and zero background daemon.',
      'settings.commandsTitle': 'Command preferences',
      'settings.allowPartialAliases': 'Allow primary activation when only an alias conflicts',
      'settings.showImDisclaimer': 'Show third-party IM interception notice',
      'settings.saved': 'Settings saved.',
      'settings.unsavedBadge': 'Unsaved changes',
      'settings.discardChanges': 'Discard changes',
      'settings.noChanges': 'No changes to save.',
      'settings.partialSave': 'Saved: {saved}. Failed: {failed} ({reason}). Previous setting kept for failed item(s).',
      'settings.group.commandPreferences': 'Command preferences',
      'settings.group.managerSettings': 'Backup & log settings',
      'settings.group.autostart': 'OS autostart',
      'settings.invalidBackupRetention': 'Backup retention count must be an integer between 1 and 100.',
      'settings.invalidLogRetention': 'Audit log line limit must be an integer between 50 and 10000.',
      'err.cmd.command_name_empty': 'Command name cannot be empty and must not start with "/".',
      'err.cmd.command_name_leading_slash': 'Command name "{value}" must not include a leading "/".',
      'err.cmd.command_name_whitespace': 'Command name "{value}" cannot contain whitespace or prefilled arguments.',
      'err.cmd.command_name_too_long': 'Command name "{value}" exceeds the maximum length ({max} characters).',
      'err.cmd.command_name_invalid_chars': 'Command name "{value}" is invalid: must start with a lowercase ASCII letter and contain only lowercase letters, digits, "_" or "-".',
      'err.cmd.alias_empty': 'Alias cannot be empty and must not start with "/".',
      'err.cmd.alias_leading_slash': 'Alias "{value}" must not include a leading "/".',
      'err.cmd.alias_whitespace': 'Alias "{value}" cannot contain whitespace or prefilled arguments.',
      'err.cmd.alias_too_long': 'Alias "{value}" exceeds the maximum length ({max} characters).',
      'err.cmd.alias_invalid_chars': 'Alias "{value}" is invalid: must start with a lowercase ASCII letter and contain only lowercase letters, digits, "_" or "-".',
      'err.cmd.aliases_not_array': 'Aliases must be a list of pure command names.',
      'err.cmd.aliases_too_many': 'Too many aliases ({count}): at most {max} aliases are allowed.',
      'err.cmd.alias_duplicates_primary': 'Alias "{value}" duplicates the command\'s own primary name.',
      'err.cmd.alias_duplicate': 'Duplicate alias "{value}".',
      'err.cmd.name_conflict': 'Command name "/{name}" conflicts with an existing command.',
      'err.code.HOST_MUTATION_FORBIDDEN': 'DSH host version installation, upgrade, rollback, and uninstall are available only in the standalone CLI script.',
      'err.code.MULTI_INSTANCE_FORBIDDEN': 'The web panel manages only the current running instance; use the standalone CLI script for multi-instance operations.',
      'err.code.NON_XIAOXING_PLUGIN_FORBIDDEN': 'Only @xiaoxing/* plugins are managed here.',
      'err.code.MANAGER_UNAVAILABLE': 'Standalone manager is not initialized or registered for this instance.',
      'err.code.PRIVILEGE_REQUIRED': 'This operation requires elevated Administrator/root privileges.',
      'err.code.SERVICE_WRAPPER_REQUIRED': 'Windows boot services require a Win32 SCM service wrapper (XIAOXING_WINDOWS_SERVICE_WRAPPER). Use user login autostart instead.',
      'err.code.CONFIRMATION_REQUIRED': 'Explicit confirmation is required before running this operation.',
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
      'status.value.running': '运行中',
      'status.value.stopped': '已停止',
      'status.value.service_active': '服务活跃',
      'status.value.service_failed': '服务异常',
      'status.value.starting': '启动中',
      'status.value.healthy': '健康',
      'status.value.degraded': '降级',
      'status.value.unresponsive': '无响应',
      'status.value.maintenance': '维护中',
      'status.value.start_failed': '启动失败',
      'status.value.unknown': '未知',
      'status.reason.maintenance': '当前实例正在执行维护事务或一次性外部任务。',
      'status.reason.current_host_healthy': '当前宿主进程运行正常并可响应。',
      'status.reason.current_host_degraded': '当前宿主进程可响应，但存在降级诊断项。',
      'status.reason.service_failed': '系统服务管理器报告受管服务启动失败或异常退出。',
      'status.reason.web_healthy': '进程已核验，Web 端点正常响应（HTTP {statusCode}）。',
      'status.reason.web_degraded': 'Web 端点可达（HTTP {statusCode}），但存在降级诊断项。',
      'status.reason.web_starting': '进程已启动，处于启动缓冲窗口内，Web 端点尚未就绪。',
      'status.reason.web_unresponsive': '进程运行中，但 Web 端点未响应（{error}）。',
      'status.reason.desktop_healthy': '桌面端进程归属已核验。',
      'status.reason.process_running_no_probe': '进程运行中，但无法探测 HTTP 健康端点。',
      'status.reason.stopped_by_user': '已按用户请求于 {timestamp} 停止。',
      'status.reason.stopped_desired': '实例按预期处于停止状态。',
      'status.reason.start_failed': '期望状态为运行中，但未检测到已核验的进程或活跃服务。',
      'status.reason.unverified': '无法核验进程归属或服务状态。',
      'mode.web': 'Web',
      'mode.desktop': '桌面端',
      'autostart.manager.windows-task-scheduler': 'Windows 任务计划程序',
      'autostart.manager.windows-service': 'Windows 服务',
      'autostart.manager.systemd-user': 'systemd 用户服务',
      'autostart.manager.systemd-system': 'systemd 系统服务',
      'autostart.manager.launchd-agent': 'launchd 用户代理',
      'autostart.manager.launchd-daemon': 'launchd 系统守护',
      'autostart.manager.xdg-autostart': 'XDG 桌面自启',
      'task.status.queued': '排队中',
      'task.status.running': '执行中',
      'task.status.stalled': '执行中断（进程已退出）',
      'task.status.succeeded': '已完成',
      'task.status.failed': '失败',
      'task.kind.restart_instance': '重启实例',
      'task.kind.stop_instance': '停止实例',
      'task.kind.gateway_self_update': '网关自更新',
      'task.kind.repair_action': '安全修复',
      'action.restart': '重启',
      'action.stop': '停止',
      'overview.preview.restart': '重启将交由系统服务管理器或一次性外部执行器完成。本页面会短暂断开，重连后可查看任务结果。',
      'overview.preview.stop_web': '停止当前 Web 实例会立即断开本浏览器页面。后续请通过独立脚本 xiaoxing.ps1 / xiaoxing.sh start 重新启动。',
      'overview.preview.stop_desktop': '停止当前桌面端实例将关闭 DeepSeek Harness 桌面端宿主进程。',
      'overview.instance': '当前实例',
      'overview.mode': '部署形态',
      'overview.profile': 'Profile',
      'overview.dshVersion': 'DSH 宿主版本（只读）',
      'overview.dshVersionNote': 'DSH 本体安装、升级、切换版本、回退与卸载仅在独立部署脚本（xiaoxing.ps1 / xiaoxing.sh）中提供。',
      'overview.autostart': '系统自启动',
      'overview.autostartEnabled': '已启用',
      'overview.autostartDisabled': '未启用',
      'overview.commandsSummary': '托管命令',
      'overview.commandsValue': '{active} / {total}（{conflicts} 个冲突）',
      'overview.pluginsSummary': '小星插件',
      'overview.actions': '当前实例操作',
      'overview.restart': '重启当前实例',
      'overview.stop': '停止当前实例',
      'overview.confirmAction': '确认中断影响并交由外部任务执行',
      'overview.confirmRestart': '重启 {instanceId}',
      'overview.confirmStop': '停止 {instanceId}',
      'overview.stopServerHint': '请在运行 DSH 的服务器（{os}/{arch}）上执行：{cmd}',
      'overview.stalledTitle': '实例可访问，上次{kind}中断',
      'overview.stalledBody': '外部执行进程已退出，目标是否生效仍需核验。继续处理可能短暂重启 {instanceId} 并断开当前页面。',
      'overview.previewRecovery': '预览修复方案',
      'overview.viewTasks': '查看任务详情',
      'overview.tasksCheckedAt': '上次检查：{time}',
      'overview.waitForIdleRestart': '等待空闲后重启',
      'overview.restartNow': '立即重启（可能中断当前任务）',
      'overview.busyAgentsNotice': '当前有 {count} 个会话正在运行任务。',
      'overview.cannotDetectBusy': '当前无法可靠探测运行中任务，重启可能会中断正在进行的会话。',
      'overview.waitingForIdleDispatched': '已排队重启任务 {taskId}：正等待 {count} 个运行中会话变为空闲。',
      'task.verify.verified_running': '已验证生效',
      'task.verify.installed_pending_restart': '已安装（待重启生效）',
      'task.verify.installed_pending_first_start': '已安装（待首次启动验证）',
      'task.verify.rolled_back': '已回退',
      'task.verify.failed_recovery': '恢复失败（已保留现场）',
      'task.verify.no_recovery_point': '无恢复点（需人工处理）',
      'task.verify.verified': '已验证',
      'task.verify.failed': '失败',
      'task.verify.preview': '仅预览',
      'task.verify.stopped': '已停止',
      'task.outcome.succeeded': '执行成功',
      'task.outcome.restart_succeeded': '重启成功',
      'task.outcome.update_succeeded': '更新成功',
      'task.outcome.repair_succeeded': '修复成功',
      'task.outcome.rolled_back_recovered': '更新失败，已自动恢复旧版',
      'task.outcome.recovery_failed': '更新失败，恢复失败',
      'task.outcome.no_recovery_point': '无恢复点，需人工处理',
      'task.outcome.installed_pending_restart': '已安装（待重启生效）',
      'task.outcome.stopped': '已停止',
      'task.outcome.preview': '仅预览',
      'task.outcome.failed': '失败',
      'task.outcome.idle_wait_timeout': '等待空闲超时',
      'overview.managerAbsent': '当前实例尚未接入独立管理器（保留命令与只读诊断）',
      'overview.unavailable.manager_not_initialized': '本机尚未初始化独立管理器。请通过独立 CLI 运行 xiaoxing init 与 instance adopt，以启用系统级重启、停止、自启动与外部自更新。',
      'overview.unavailable.registry_unreadable': '独立管理器注册表无法读取，请通过独立 CLI 运行 xiaoxing doctor check 检查。',
      'overview.unavailable.instance_not_registered': '独立管理器已存在，但当前运行实例尚未登记。请通过独立 CLI 接管该实例以启用受控系统操作。',
      'overview.taskDispatched': '已派发一次性任务 {taskId}（{action}）。',
      'overview.tasks': '一次性外部任务',
      'overview.refreshTasks': '查询任务状态',
      'overview.events': '最近事件',
      'overview.noEvents': '暂无最近事件记录。',
      'event.category.lifecycle': '生命周期',
      'event.category.task': '外部任务',
      'event.category.plugin': '插件',
      'event.category.autostart': '自启动',
      'event.category.setup': '初始化',
      'event.category.dsh': 'DSH 宿主',
      'event.category.backup': '配置快照',
      'event.category.transaction': '事务',
      'event.category.diagnostics': '诊断',
      'event.msg.start': '已启动实例「{instanceId}」{detail}。',
      'event.msg.stop': '用户已停止实例「{instanceId}」。',
      'event.msg.maintenance_stop': '已对实例「{instanceId}」执行维护停机（保留原运行意愿）。',
      'event.msg.restart': '已重启实例「{instanceId}」{detail}。',
      'event.msg.queue_task': '已排队一次性外部任务 {taskId}（{kind}）。',
      'event.msg.finish_task': '一次性外部任务 {taskId} 已结束（{status}）。',
      'event.msg.error_task': '一次性外部任务 {taskId} 执行异常：{detail}',
      'event.msg.autostart_enable': '已为实例「{instanceId}」启用系统自启动。',
      'event.msg.autostart_disable': '已为实例「{instanceId}」停用系统自启动。',
      'event.msg.plugin_install': '已安装小星插件 {detail}。',
      'event.msg.plugin_update': '已更新小星插件 {detail}。',
      'event.msg.plugin_rollback': '已回退小星插件 {detail}。',
      'event.msg.plugin_uninstall': '已卸载小星插件 {detail}。',
      'event.msg.setup': '已完成实例「{instanceId}」初始化配置。',
      'event.msg.backup': '已创建配置快照 {detail}。',
      'event.msg.dsh_upgrade': '已升级实例「{instanceId}」的 DSH 宿主{detail}。',
      'event.msg.dsh_rollback': '已回退实例「{instanceId}」的 DSH 宿主{detail}。',
      'plugins.title': '小星系列插件管理',
      'plugins.note': '仅管理 @xiaoxing/* 插件；非小星插件不在此接管，请前往 DSH 原生插件页管理。',
      'plugins.nonXiaoxingCount': '本 Profile 中的非小星插件数量（未接管）：',
      'plugins.installLabel': '安装 @xiaoxing/* 插件或 DSH 服务器上的制品路径',
      'plugins.installPlaceholder': '@xiaoxing/persona-manager 或运行 DSH 的服务器上的 .tgz / 目录路径',
      'plugins.installBtn': '安装',
      'plugins.enable': '启用',
      'plugins.disable': '禁用',
      'plugins.update': '更新',
      'plugins.selfUpdate': '自更新（外部任务）',
      'plugins.rollback': '回退',
      'plugins.uninstall': '卸载',
      'plugins.rollbackPlaceholder': '目标版本号或运行 DSH 的服务器上的 .tgz 路径',
      'plugins.confirmDisableGateway': '确认禁用小星网关',
      'plugins.disableGatewayWarn': '禁用小星网关后，本设置页与 {count} 条托管命令将一并退出。如需恢复，请前往「插件 → 已安装插件 → 小星网关」重新启用。',
      'plugins.selfUpdatePreviewDetail': '将在实例 {instanceId} 上更新小星网关（{current} → {target}），期间当前页面会短暂断开。',
      'plugins.selfRollbackPreviewDetail': '将在实例 {instanceId} 上回退小星网关（{current} → {target}），期间当前页面会短暂断开。',
      'plugins.confirmSelfUpdate': '确认执行自更新',
      'plugins.confirmSelfRollback': '确认执行回退',
      'plugins.selfRollbackDispatched': '网关回退已交由外部任务 {taskId} 执行（目标：{target}）。',
      'plugins.rollbackVerifiedBtn': '回退到最近已验证版本（{target}）',
      'plugins.interruptedUpdateBanner': '检测到上次小星网关更新任务（{taskId}）已中断，建议先前往“诊断与修复”核对或恢复原任务，避免重复发起自更新。',
      'plugins.boundaryDetails': '管理边界与非小星插件说明（{count} 个未接管）',
      'plugins.compatible': '版本兼容',
      'plugins.incompatible': '版本不兼容',
      'plugins.enginesRange': '兼容声明：{range}',
      'plugins.state.running': '运行中',
      'plugins.state.disabled': '已禁用',
      'plugins.state.failed': '加载失败',
      'plugins.state.not-installed': '未安装',
      'plugins.state.restart-required': '需重启生效',
      'plugins.badge.installed': '已安装',
      'plugins.badge.notInstalled': '未安装',
      'plugins.badge.enabled': '已启用',
      'plugins.badge.disabled': '已禁用',
      'plugins.installed': '已安装 {spec}。',
      'plugins.updated': '已更新 {name}。',
      'plugins.rolledBack': '已回退 {name}。',
      'plugins.uninstalled': '已卸载 {name}。',
      'plugins.selfUpdateDispatched': '网关自更新已交由外部任务 {taskId} 执行。',
      'plugins.selfUpdatePreview': '更新或回退 @xiaoxing/gateway 将交由一次性外部任务执行，期间当前实例会短暂重启并断开连接。',
      'plugins.empty': '当前 Profile 尚未安装 @xiaoxing/* 插件。',
      'commands.title': '网关托管命令',
      'commands.filterPlugin': '来源插件',
      'commands.filterStatus': '状态筛选',
      'commands.search': '搜索',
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
      'commands.regState.active': '已生效',
      'commands.regState.partially_active': '部分生效',
      'commands.regState.disabled': '已禁用',
      'commands.regState.conflict': '存在冲突',
      'commands.regState.native_unavailable': '原生服务不可用',
      'commands.regState.pending': '待注册',
      'commands.saved': '已保存命令配置 {commandKey}。',
      'commands.resetDone': '已将 {commandKey} 恢复为默认配置。',
      'commands.pruned': '已清理遗留配置 {commandKey}。',
      'commands.empty': '没有匹配当前筛选条件的托管命令。',
      'commands.noCommands': '当前 Profile 尚未注册托管命令。',
      'commands.reloadBtn': '重新读取命令',
      'commands.clearFilters': '清空筛选',
      'commands.livePreview': '生效预览：{preview}',
      'commands.inlineNameInvalid': '须以小写英文字母开头，仅允许小写字母、数字、"_" 或 "-"。',
      'commands.inlineNameConflict': '与现有命令 /{name}（{source}）重名。',
      'commands.inlineAliasInvalid': '无效别名：{aliases}。别名须以小写英文字母开头（仅允许 a-z、0-9、"_"、"-"），多个别名请用英文逗号分隔。',
      'commands.inlineAliasConflict': '别名冲突：{conflicts}。{partialNote}',
      'commands.inlineAliasPartialOn': '当前允许别名部分生效，未冲突的别名仍可正常注册。',
      'commands.inlineAliasPartialOff': '当前已关闭别名部分生效，存在任意别名冲突时保存将被拒绝。',
      'diag.title': '按需诊断与安全修复',
      'diag.quickCheck': '快速检查',
      'diag.fullCheck': '完整检查',
      'diag.exportReport': '生成诊断报告',
      'diag.redactPathsForExport': '本次报告隐藏本机路径与用户名',
      'diag.downloadJson': '下载 JSON',
      'diag.clipboardFallback': '剪贴板不可用，请手动复制下方报告内容或点击“下载 JSON”。',
      'diag.reportScopeNote': '自动脱敏 Token、API Key 与密钥{pathsNote}。',
      'diag.reportScopePaths': '及本机路径与用户名',
      'diag.passedChecksSummary': '已通过检查项（{count} 项）',
      'diag.techDetails': '技术详情',
      'diag.repairDispatched': '已提交修复任务 {taskId}，等待执行与运行验证。',
      'diag.restoreScopeNote': '不会修改会话、工作区、人格与凭据；注意：恢复配置快照不会回退插件程序版本。',
      'diag.findingTitle.DIAG_STALLED_TASK': '一次性外部任务中断（执行进程已退出）',
      'diag.findingTitle.DIAG_INSTANCE_UNHEALTHY': '实例运行健康状态异常',
      'diag.findingTitle.DIAG_WEB_PROFILE_MISSING_WEB_APP': 'Web Profile 缺少 @deepseek-ai/dsh-web-app',
      'diag.createBackup': '创建配置快照',
      'diag.healthy': '未发现错误',
      'diag.issuesFound': '存在待处理项',
      'diag.checksTitle': '已执行检查项（{mode}）',
      'diag.checksSummary': '{passed} / {total} 项通过',
      'diag.mode.quick': '快速检查',
      'diag.mode.full': '完整检查',
      'diag.checkStatus.pass': '通过',
      'diag.checkStatus.warn': '警告',
      'diag.checkStatus.fail': '失败',
      'diag.checkStatus.info': '信息',
      'diag.checkTitle.CHECK_NODE_RUNTIME': 'Node.js 运行时版本',
      'diag.checkTitle.CHECK_HOST_EXECUTABLE': 'DSH 宿主可执行文件',
      'diag.checkTitle.CHECK_PROFILE_DIR': 'DSH Profile 目录',
      'diag.checkTitle.CHECK_INSTANCE_HEALTH': '实例进程与健康状态',
      'diag.checkTitle.CHECK_SUITE_PLUGINS': '已装插件与 engines.dsh 兼容性',
      'diag.checkTitle.CHECK_COMMAND_CONFIG': '托管命令与冲突检查',
      'diag.checkTitle.CHECK_TRANSACTIONS': '更新事务日志',
      'diag.checkTitle.CHECK_EXTERNAL_TASKS': '一次性外部任务',
      'diag.checkTitle.CHECK_AUTOSTART': '系统自启动注册',
      'diag.checkTitle.CHECK_MULTI_INSTANCE': 'Profile 与监听端口隔离',
      'diag.checkTitle.CHECK_COMMAND_SHADOWS_ORPHANS': 'Agent 局部遮蔽与遗留配置',
      'diag.checkTitle.CHECK_SNAPSHOTS': '配置快照可用性',
      'diag.checkDetail.CHECK_NODE_RUNTIME.pass': 'Node.js v{version} 满足要求（{requiredRange}）。',
      'diag.checkDetail.CHECK_NODE_RUNTIME.bad': 'Node.js v{version} 不满足要求（{requiredRange}）。',
      'diag.checkDetail.CHECK_HOST_EXECUTABLE.pass': '已核验 {kind} 二进制（DSH {version}）。',
      'diag.checkDetail.CHECK_HOST_EXECUTABLE.fail': '磁盘上未找到已登记的 DSH 可执行文件。',
      'diag.checkDetail.CHECK_HOST_EXECUTABLE.info': '当前运行于宿主进程内（DSH {version}）。',
      'diag.checkDetail.CHECK_PROFILE_DIR.pass': 'Profile「{profile}」目录存在。',
      'diag.checkDetail.CHECK_PROFILE_DIR.warn': 'Profile「{profile}」目录尚未初始化。',
      'diag.checkDetail.CHECK_INSTANCE_HEALTH': '期望：{desired}，进程：{process}，健康：{health}',
      'diag.checkDetail.CHECK_SUITE_PLUGINS.pass': '已核验 {total} 个插件与 DSH {runtimeVersion} 的兼容性，均兼容。',
      'diag.checkDetail.CHECK_SUITE_PLUGINS.fail': '共检查 {total} 个插件：{errors} 个加载失败，{incompatible} 个版本不兼容。',
      'diag.checkDetail.CHECK_COMMAND_CONFIG.pass': '原生命令服务正常，0 个冲突。',
      'diag.checkDetail.CHECK_COMMAND_CONFIG.warn': '存在 {conflicts} 个命令冲突，或原生命令服务未启用。',
      'diag.checkDetail.CHECK_COMMAND_CONFIG.fail': '命令配置文件 JSON 已损坏或不可读。',
      'diag.checkDetail.CHECK_TRANSACTIONS.pass': '无异常中断的更新事务。',
      'diag.checkDetail.CHECK_TRANSACTIONS.fail': '发现 {interrupted} 个异常中断的事务，待恢复。',
      'diag.checkDetail.CHECK_EXTERNAL_TASKS.pass': '无异常卡滞的外部任务。',
      'diag.checkDetail.CHECK_EXTERNAL_TASKS.fail': '发现 {stalled} 个外部任务执行进程已退出，需恢复处理。',
      'diag.checkDetail.CHECK_AUTOSTART.enabled': '已配置（{manager}）。',
      'diag.checkDetail.CHECK_AUTOSTART.disabled': '未启用（手动启动）。',
      'diag.checkDetail.CHECK_MULTI_INSTANCE.pass': '无 Profile 或监听端口冲突（共 {instanceCount} 个实例）。',
      'diag.checkDetail.CHECK_MULTI_INSTANCE.warn': '检测到 {conflicts} 处 Profile 或端口冲突。',
      'diag.checkDetail.CHECK_COMMAND_SHADOWS_ORPHANS': '{shadows} 处 Agent 局部遮蔽，{orphans} 条保留的遗留配置。',
      'diag.checkDetail.CHECK_SNAPSHOTS.pass': '已有 {usable} 份可恢复的配置快照（不含用户数据）。',
      'diag.checkDetail.CHECK_SNAPSHOTS.info': '尚未创建可恢复的配置快照。',
      'diag.severity.error': '错误',
      'diag.severity.warning': '警告',
      'diag.severity.info': '信息',
      'diag.cliOnly': '仅限独立脚本',
      'diag.requiresPrivilege': '需要提权',
      'diag.requiresRestart': '需要重启',
      'diag.evidenceLabel': '诊断证据',
      'diag.nextCommandLabel': '建议下一步命令',
      'diag.previewRepair': '预览修复',
      'diag.applyRepair': '确认并修复',
      'diag.repairPreview': '修复预览：{actionId}',
      'diag.repairApplied': '已执行修复。',
      'diag.backups': '范围明确的配置快照（不含会话、工作区、人格与凭据）',
      'diag.fileCount': '{count} 个文件',
      'diag.backupCreated': '已创建快照 {snapshotId}。',
      'diag.restoreConfirmText': '恢复快照 {snapshotId}：{files}',
      'diag.restoredSnapshot': '已恢复快照 {snapshotId}。',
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
      'settings.recoveryNote.win32_web_login': 'Windows 任务计划程序登录任务仅在登录时拉起，不提供持续崩溃自动拉起监管。',
      'settings.recoveryNote.win32_web_boot': 'Windows 服务控制管理器支持原生异常重启策略（sc failure）。',
      'settings.recoveryNote.win32_desktop_login': '桌面端依赖交互式图形登录会话，Windows 不会自动重启 GUI 应用。',
      'settings.recoveryNote.linux_web_login_systemd': 'systemd --user 单元使用 Restart=on-failure（用户通过 systemctl stop 主动停止不会被误判为故障）。',
      'settings.recoveryNote.linux_web_login_offline': '当前环境 systemd 未运行（例如无 PID 1 systemd 的容器内）；可预览单元文件，但无法实时启用 systemd 托管。',
      'settings.recoveryNote.linux_web_boot_systemd': 'systemd 系统服务单元使用 Restart=on-failure（用户主动停止不会触发误拉起）。',
      'settings.recoveryNote.linux_web_boot_offline': '当前环境 systemd 未运行（容器内无 PID 1 systemd）；无法实时激活开机服务。',
      'settings.recoveryNote.linux_desktop_login': 'XDG 桌面自启在图形会话登录时启动一次，不提供崩溃自动重启监管。',
      'settings.recoveryNote.darwin_web_login': 'launchd LaunchAgent 支持 KeepAlive.SuccessfulExit=false，用户主动正常停止时不会自动拉起。',
      'settings.recoveryNote.darwin_web_boot': 'launchd LaunchDaemon 支持 KeepAlive.SuccessfulExit=false。',
      'settings.recoveryNote.darwin_desktop_login': 'macOS 桌面端 launchd 代理在用户登录时启动，用户主动退出后不会强制拉起。',
      'settings.backupLogTitle': '备份与脱敏日志',
      'settings.backupRetention': '快照保留数量',
      'settings.logRetention': '审计日志保留条数',
      'settings.redactPaths': '导出报告时脱敏本机路径',
      'settings.autoUpgradePlugins': '实例启动前自动检查并更新小星插件',
      'settings.autoUpgradeNote': 'DSH 宿主升级仅支持在独立脚本手动执行；插件自动更新默认关闭，开启后仅在通过小星脚本启动实例前检查更新已安装的 @xiaoxing/* 插件（带配置快照保护），无后台常驻进程。',
      'settings.commandsTitle': '命令偏好',
      'settings.allowPartialAliases': '仅别名冲突时允许主命令先正常生效',
      'settings.showImDisclaimer': '在命令页显示第三方 IM 本地拦截提示',
      'settings.saved': '设置已保存。',
      'settings.unsavedBadge': '有未保存更改',
      'settings.discardChanges': '放弃更改',
      'settings.noChanges': '当前没有待保存的更改。',
      'settings.partialSave': '已保存：{saved}；未生效：{failed}（{reason}），仍沿用原策略。',
      'settings.group.commandPreferences': '命令偏好',
      'settings.group.managerSettings': '备份与日志设置',
      'settings.group.autostart': '系统自启动',
      'settings.invalidBackupRetention': '快照保留数量须为 1–100 之间的整数。',
      'settings.invalidLogRetention': '审计日志保留条数须为 50–10000 之间的整数。',
      'err.cmd.command_name_empty': '命令名不能为空，且不要包含前导 "/"。',
      'err.cmd.command_name_leading_slash': '命令名「{value}」不应包含前导 "/"，请直接输入名称。',
      'err.cmd.command_name_whitespace': '命令名「{value}」不能包含空格或预填参数。',
      'err.cmd.command_name_too_long': '命令名「{value}」超出最大长度限制（最多 {max} 个字符）。',
      'err.cmd.command_name_invalid_chars': '命令名「{value}」格式无效：须以小写英文字母开头，仅允许小写字母、数字、"_" 或 "-"。',
      'err.cmd.alias_empty': '别名不能为空，且不要包含前导 "/"。',
      'err.cmd.alias_leading_slash': '别名「{value}」不应包含前导 "/"，请直接输入名称。',
      'err.cmd.alias_whitespace': '别名「{value}」不能包含空格或预填参数。',
      'err.cmd.alias_too_long': '别名「{value}」超出最大长度限制（最多 {max} 个字符）。',
      'err.cmd.alias_invalid_chars': '别名「{value}」格式无效：须以小写英文字母开头，仅允许小写字母、数字、"_" 或 "-"。',
      'err.cmd.aliases_not_array': '别名必须是纯命令名列表。',
      'err.cmd.aliases_too_many': '别名数量过多（{count} 个）：每条命令最多允许 {max} 个别名。',
      'err.cmd.alias_duplicates_primary': '别名「{value}」与当前主命令名重复。',
      'err.cmd.alias_duplicate': '存在重复别名「{value}」。',
      'err.cmd.name_conflict': '命令名「/{name}」与现有命令冲突。',
      'err.code.HOST_MUTATION_FORBIDDEN': 'DSH 宿主安装、升级、回退与卸载仅支持在独立部署脚本（CLI）中执行。',
      'err.code.MULTI_INSTANCE_FORBIDDEN': '网页端仅管理当前运行实例；多实例操作请使用独立部署脚本。',
      'err.code.NON_XIAOXING_PLUGIN_FORBIDDEN': '此处仅管理 @xiaoxing/* 系列插件。',
      'err.code.MANAGER_UNAVAILABLE': '当前实例尚未初始化或接入独立管理器。',
      'err.code.PRIVILEGE_REQUIRED': '此操作需要管理员/root 权限。',
      'err.code.SERVICE_WRAPPER_REQUIRED': 'Windows 开机服务需要 Win32 SCM 服务包装器（XIAOXING_WINDOWS_SERVICE_WRAPPER）；建议改用“用户登录时”自启动。',
      'err.code.CONFIRMATION_REQUIRED': '执行此操作前需要明确确认。',
    }

    const STYLES = `
.xxg-root { box-sizing: border-box; display: flex; flex-direction: column; gap: 14px; width: 100%; max-width: 780px; min-width: 0; overflow-x: clip; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; }
.xxg-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 12px; }
.xxg-headMain { display: flex; flex: 1 1 280px; flex-direction: column; gap: 4px; min-width: 0; }
.xxg-heading { margin: 0; font-size: 15px; line-height: 24px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.xxg-intro { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.xxg-tabs { display: flex; flex-wrap: wrap; gap: 6px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); padding-bottom: 8px; }
.xxg-tab { border: 0.5px solid transparent; border-radius: var(--dsw-radius-sm, 8px); padding: 5px 11px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; }
.xxg-tab:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.xxg-tabActive { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-weight: 600; }
.xxg-card { display: flex; flex-direction: column; gap: 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg, 12px); padding: 12px 14px; background: var(--dsw-alias-bg-layer-1); min-width: 0; }
.xxg-cardSub { background: var(--dsw-alias-bg-layer-2); }
.xxg-cardHead { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.xxg-cardHead > * { min-width: 0; max-width: 100%; }
.xxg-cardTitle { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.xxg-hint { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.xxg-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(170px, 100%), 1fr)); gap: 10px 12px; }
.xxg-stat { display: flex; flex-direction: column; gap: 2px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-sm, 8px); padding: 8px 10px; background: var(--dsw-alias-bg-layer-2); min-width: 0; }
.xxg-statLabel { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.xxg-statValue { font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.xxg-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; max-width: 100%; }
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
.xxg-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding-top: 8px; border-top: 0.5px solid var(--dsw-alias-border-l1); min-width: 0; }
.xxg-row > * { min-width: 0; max-width: 100%; }
.xxg-list { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.xxg-switch { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; font-size: 12px; color: var(--dsw-alias-label-primary); }
@media (max-width: 520px) {
  .xxg-tabs { gap: 4px; }
  .xxg-tab { padding: 4px 8px; font-size: 12px; }
  .xxg-card { padding: 10px 11px; }
  .xxg-actions { gap: 6px; }
  .xxg-btn { padding: 5px 9px; }
}
`

    function messageOfError(error) {
      if (!error) return 'Unknown error'
      if (typeof error === 'string') return error
      if (typeof error.message === 'string' && error.message) return error.message
      return String(error)
    }

    function displayText(value, fallback = '', activeLocale = '') {
      if (typeof value === 'string') return value
      if (value && typeof value === 'object') {
        const rawLang = activeLocale
          || (typeof document !== 'undefined' && typeof document.documentElement?.lang === 'string' ? document.documentElement.lang : '')
        const lang = String(rawLang || '').toLowerCase()
        if (lang && typeof value[lang] === 'string' && value[lang].trim()) return value[lang]
        const base = lang.split('-')[0]
        if (base && typeof value[base] === 'string' && value[base].trim()) return value[base]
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
                ...(res.error.details !== undefined ? { details: res.error.details } : {}),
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
      const tf = (key, params) => {
        let str = t(key)
        if (typeof str !== 'string') str = String(str ?? key)
        if (params && typeof params === 'object') {
          for (const [k, v] of Object.entries(params)) {
            str = str.replaceAll(`{${k}}`, String(v ?? ''))
          }
        }
        return str
      }
      const labelEnum = (prefix, value) => {
        const key = `${prefix}.${value ?? 'unknown'}`
        const translated = t(key)
        return translated && translated !== key ? translated : String(value ?? 'unknown')
      }
      const formatStatusReason = st => {
        if (st?.reasonCode) {
          const key = `status.reason.${st.reasonCode}`
          const translated = tf(key, st.reasonParams)
          if (translated && translated !== key) return translated
        }
        return st?.reason ?? ''
      }
      const formatUnavailableReason = (code, fallback) => {
        if (code) {
          const key = `overview.unavailable.${code}`
          const translated = t(key)
          if (translated && translated !== key) return translated
        }
        return fallback ?? ''
      }
      const formatCheckDetail = c => {
        const p = c?.params ?? {}
        if (c?.id === 'CHECK_NODE_RUNTIME') {
          return tf(c.status === 'pass' ? 'diag.checkDetail.CHECK_NODE_RUNTIME.pass' : 'diag.checkDetail.CHECK_NODE_RUNTIME.bad', p)
        }
        if (c?.id === 'CHECK_HOST_EXECUTABLE') {
          return tf(`diag.checkDetail.CHECK_HOST_EXECUTABLE.${c.status === 'fail' ? 'fail' : (c.status === 'info' ? 'info' : 'pass')}`, p)
        }
        if (c?.id === 'CHECK_PROFILE_DIR') {
          return tf(c.status === 'pass' ? 'diag.checkDetail.CHECK_PROFILE_DIR.pass' : 'diag.checkDetail.CHECK_PROFILE_DIR.warn', p)
        }
        if (c?.id === 'CHECK_INSTANCE_HEALTH') {
          return tf('diag.checkDetail.CHECK_INSTANCE_HEALTH', {
            desired: labelEnum('status.value', p.desiredState),
            process: labelEnum('status.value', p.processState),
            health: labelEnum('status.value', p.healthState),
          })
        }
        if (c?.id === 'CHECK_SUITE_PLUGINS') {
          return tf(c.status === 'pass' ? 'diag.checkDetail.CHECK_SUITE_PLUGINS.pass' : 'diag.checkDetail.CHECK_SUITE_PLUGINS.fail', p)
        }
        if (c?.id === 'CHECK_COMMAND_CONFIG') {
          return tf(`diag.checkDetail.CHECK_COMMAND_CONFIG.${c.status === 'fail' ? 'fail' : (c.status === 'warn' ? 'warn' : 'pass')}`, p)
        }
        if (c?.id === 'CHECK_TRANSACTIONS') {
          return tf(c.status === 'pass' ? 'diag.checkDetail.CHECK_TRANSACTIONS.pass' : 'diag.checkDetail.CHECK_TRANSACTIONS.fail', p)
        }
        if (c?.id === 'CHECK_EXTERNAL_TASKS') {
          return tf(c.status === 'pass' ? 'diag.checkDetail.CHECK_EXTERNAL_TASKS.pass' : 'diag.checkDetail.CHECK_EXTERNAL_TASKS.fail', p)
        }
        if (c?.id === 'CHECK_AUTOSTART') {
          return p.enabled
            ? tf('diag.checkDetail.CHECK_AUTOSTART.enabled', { manager: labelEnum('autostart.manager', p.managerKind) })
            : t('diag.checkDetail.CHECK_AUTOSTART.disabled')
        }
        if (c?.id === 'CHECK_MULTI_INSTANCE') {
          return tf(c.status === 'pass' ? 'diag.checkDetail.CHECK_MULTI_INSTANCE.pass' : 'diag.checkDetail.CHECK_MULTI_INSTANCE.warn', p)
        }
        if (c?.id === 'CHECK_COMMAND_SHADOWS_ORPHANS') {
          return tf('diag.checkDetail.CHECK_COMMAND_SHADOWS_ORPHANS', p)
        }
        if (c?.id === 'CHECK_SNAPSHOTS') {
          return tf(c.status === 'pass' ? 'diag.checkDetail.CHECK_SNAPSHOTS.pass' : 'diag.checkDetail.CHECK_SNAPSHOTS.info', p)
        }
        return c?.detail ?? ''
      }
      const formatTaskOutcome = tk => {
        const outcome = tk?.result?.outcome
        if (!outcome) return ''
        if (outcome === 'succeeded') {
          if (tk.kind === 'restart_instance') return t('task.outcome.restart_succeeded')
          if (tk.kind === 'gateway_self_update') return t('task.outcome.update_succeeded')
          if (tk.kind === 'repair_action') return t('task.outcome.repair_succeeded')
        }
        return labelEnum('task.outcome', outcome)
      }
      const formatRpcError = res => {
        const details = res?.details
        if (details && typeof details === 'object' && typeof details.reasonKey === 'string') {
          const key = `err.cmd.${details.reasonKey}`
          const translated = tf(key, details)
          if (translated && translated !== key) return translated
        }
        if (res?.code === 'NAME_CONFLICT' && details?.conflict?.name) {
          return tf('err.cmd.name_conflict', { name: details.conflict.name })
        }
        if (typeof res?.code === 'string') {
          const key = `err.code.${res.code}`
          const translated = t(key)
          if (translated && translated !== key) return translated
        }
        return res?.message || t('task.status.failed')
      }
      const formatEventMessage = ev => {
        if (!ev) return ''
        const cat = String(ev.category ?? '')
        const action = String(ev.action ?? '')
        const msg = String(ev.message ?? '')
        const instanceId = ev.instanceId || (/instance\s+"([^"]+)"/iu.exec(msg)?.[1] ?? '')
        if (cat === 'lifecycle') {
          if (action === 'start') {
            const pidM = /pid=(\d+)/iu.exec(msg)
            return tf('event.msg.start', { instanceId, detail: pidM ? ` (PID ${pidM[1]})` : '' })
          }
          if (action === 'stop') return tf('event.msg.stop', { instanceId })
          if (action === 'maintenance_stop') return tf('event.msg.maintenance_stop', { instanceId })
          if (action === 'restart') {
            const pidM = /pid=(\d+)/iu.exec(msg)
            return tf('event.msg.restart', { instanceId, detail: pidM ? ` (PID ${pidM[1]})` : '' })
          }
        }
        if (cat === 'task') {
          const taskM = /task\s+(task-[^\s(.]+)/iu.exec(msg)
          const taskId = taskM?.[1] ?? ''
          if (action.startsWith('queue:')) {
            const kind = action.slice('queue:'.length)
            return tf('event.msg.queue_task', { taskId, kind: labelEnum('task.kind', kind) })
          }
          if (action.startsWith('finish:')) {
            const stM = /settled as\s+([a-z_]+)/iu.exec(msg)
            return tf('event.msg.finish_task', { taskId, status: labelEnum('task.status', stM?.[1] ?? 'succeeded') })
          }
          if (action.startsWith('error:')) {
            const detail = msg.replace(/^One-shot task\s+\S+\s+threw:\s*/iu, '')
            return tf('event.msg.error_task', { taskId, detail })
          }
        }
        if (cat === 'autostart') {
          if (action === 'enable') return tf('event.msg.autostart_enable', { instanceId })
          if (action === 'disable') return tf('event.msg.autostart_disable', { instanceId })
        }
        if (cat === 'plugin') {
          const pkgM = /(@xiaoxing\/[a-z0-9._-]+)/iu.exec(msg)
          const detail = pkgM?.[1] ?? msg
          if (action === 'install') return tf('event.msg.plugin_install', { detail })
          if (action === 'update') return tf('event.msg.plugin_update', { detail })
          if (action === 'rollback') return tf('event.msg.plugin_rollback', { detail })
          if (action === 'uninstall') return tf('event.msg.plugin_uninstall', { detail })
        }
        if (cat === 'setup') return tf('event.msg.setup', { instanceId })
        if (cat === 'backup') {
          const snapM = /(snap-[^\s.,)]+)/iu.exec(msg)
          return tf('event.msg.backup', { detail: snapM?.[1] ?? '' })
        }
        if (cat === 'dsh') {
          if (action === 'upgrade') return tf('event.msg.dsh_upgrade', { instanceId, detail: '' })
          if (action === 'rollback') return tf('event.msg.dsh_rollback', { instanceId, detail: '' })
        }
        return msg
      }
      const formatDisruptionPreview = prev => {
        const key = prev?.disruptionPreview?.reconnectNoteKey
        if (key) {
          const k = `overview.preview.${key}`
          const tr = t(k)
          if (tr && tr !== k) return tr
        }
        return prev?.disruptionPreview?.reconnectNote ?? ''
      }

      function GatewaySettingsSection() {
        const [tab, setTab] = React.useState('overview')
        const [activeLocale, setActiveLocale] = React.useState(() => (typeof ctx.locale?.getLocale === 'function' ? ctx.locale.getLocale()?.active ?? '' : ''))
        const [busy, setBusy] = React.useState(false)
        const [notice, setNotice] = React.useState(null) // { tone, text }

        // Tab data states
        const [overview, setOverview] = React.useState(null)
        const [pendingAction, setPendingAction] = React.useState(null) // { action, disruptionPreview }
        const [tasks, setTasks] = React.useState([])
        const [tasksCheckedAt, setTasksCheckedAt] = React.useState('')

        const [pluginsData, setPluginsData] = React.useState(null)
        const [installSpec, setInstallSpec] = React.useState('')
        const [rollbackSpecs, setRollbackSpecs] = React.useState({})
        const [pendingSelfUpdate, setPendingSelfUpdate] = React.useState(null)
        const [pendingDisableGateway, setPendingDisableGateway] = React.useState(null)

        const [commandsData, setCommandsData] = React.useState(null)
        const [loadingCommands, setLoadingCommands] = React.useState(false)
        const [cmdPluginFilter, setCmdPluginFilter] = React.useState('')
        const [cmdStatusFilter, setCmdStatusFilter] = React.useState('all')
        const [cmdSearch, setCmdSearch] = React.useState('')
        const [editingCmd, setEditingCmd] = React.useState(null) // { commandKey, enabled, name, aliasesText }

        const [diagData, setDiagData] = React.useState(null)
        const [loadingDiag, setLoadingDiag] = React.useState(false)
        const [backups, setBackups] = React.useState([])
        const [repairPreview, setRepairPreview] = React.useState(null)
        const [restorePreview, setRestorePreview] = React.useState(null)
        const [reportJson, setReportJson] = React.useState(null)
        const [reportRedactPaths, setReportRedactPaths] = React.useState(null) // null = follow saved setting
        const [copied, setCopied] = React.useState(false)
        const [stopCmdCopied, setStopCmdCopied] = React.useState(false)

        const [settingsData, setSettingsData] = React.useState(null)
        const [settingsDraft, setSettingsDraft] = React.useState(null)
        const [settingsBaseline, setSettingsBaseline] = React.useState(null)

        const buildSettingsDraft = res => ({
          autostartEnabled: Boolean(res?.autostartPolicy?.enabled),
          autostartScope: res?.autostartPolicy?.scope ?? (res?.autostartCapabilities?.supportedScopes?.[0] || 'login'),
          crashRecovery: res?.autostartPolicy?.crashRecovery ?? 'none',
          autoUpgradePlugins: Boolean(res?.managerSettings?.autoUpgradePlugins),
          backupRetentionCount: res?.managerSettings?.backupRetentionCount ?? 10,
          logRetentionLines: res?.managerSettings?.logRetentionLines ?? 500,
          redactPathsInReports: res?.managerSettings?.redactPathsInReports !== false,
          allowPartialAliases: res?.commandPreferences?.allowPartialAliases !== false,
          showImChannelDisclaimer: res?.commandPreferences?.showImChannelDisclaimer !== false,
        })
        const computeSettingsDirty = (draft, base) => {
          if (!draft || !base) return { any: false, commandPreferences: false, managerSettings: false, autostart: false }
          const commandPreferences = draft.allowPartialAliases !== base.allowPartialAliases
            || draft.showImChannelDisclaimer !== base.showImChannelDisclaimer
          const managerSettings = draft.autoUpgradePlugins !== base.autoUpgradePlugins
            || Number(draft.backupRetentionCount) !== Number(base.backupRetentionCount)
            || Number(draft.logRetentionLines) !== Number(base.logRetentionLines)
            || draft.redactPathsInReports !== base.redactPathsInReports
          const autostart = draft.autostartEnabled !== base.autostartEnabled
            || draft.autostartScope !== base.autostartScope
            || draft.crashRecovery !== base.crashRecovery
          return { any: commandPreferences || managerSettings || autostart, commandPreferences, managerSettings, autostart }
        }
        const formatLocalTime = iso => {
          if (!iso) return ''
          try {
            const dt = new Date(iso)
            if (Number.isNaN(dt.getTime())) return String(iso)
            return dt.toLocaleString(activeLocale.startsWith('zh') ? 'zh-CN' : undefined, { hour12: false, timeZoneName: 'short' })
          } catch {
            return String(iso)
          }
        }
        const formatFindingTitle = f => {
          const baseId = String(f?.id ?? '').split(':')[0]
          const key = `diag.findingTitle.${baseId}`
          const tr = t(key)
          if (tr && tr !== key) return tr
          return f?.title ?? ''
        }

        async function loadOverview() {
          setBusy(true)
          setPendingAction(null)
          const res = await rpc('getOverview')
          setBusy(false)
          if (!res.ok) { setNotice({ tone: 'err', text: formatRpcError(res) }); return }
          setOverview(res)
          setTasks(Array.isArray(res.recentTasks) ? res.recentTasks : [])
          setTasksCheckedAt(formatLocalTime(new Date().toISOString()))
        }

        async function loadPlugins() {
          setBusy(true)
          setPendingSelfUpdate(null)
          setPendingDisableGateway(null)
          const res = await rpc('listSuitePlugins')
          setBusy(false)
          if (!res.ok) { setNotice({ tone: 'err', text: formatRpcError(res) }); return }
          setPluginsData(res)
        }

        async function loadCommands(override = null) {
          const pFilter = override && Object.hasOwn(override, 'pluginId') ? override.pluginId : cmdPluginFilter
          const sFilter = override && Object.hasOwn(override, 'status') ? override.status : cmdStatusFilter
          const rawSearch = override && Object.hasOwn(override, 'search') ? override.search : cmdSearch
          const cleanSearch = String(rawSearch ?? '').trim().replace(/^\/+/u, '')
          setBusy(true)
          setLoadingCommands(true)
          const res = await rpc('listCommands', {
            ...(pFilter ? { pluginId: pFilter } : {}),
            status: sFilter,
            ...(cleanSearch ? { search: cleanSearch } : {}),
          })
          setBusy(false)
          setLoadingCommands(false)
          if (!res.ok) { setNotice({ tone: 'err', text: formatRpcError(res) }); return }
          setCommandsData(res)
        }

        async function loadDiagnostics(mode = 'quick') {
          setBusy(true)
          setLoadingDiag(true)
          setRepairPreview(null)
          setRestorePreview(null)
          const [dRes, bRes] = await Promise.all([
            rpc('runDiagnostics', { mode }),
            rpc('listBackups'),
          ])
          setBusy(false)
          setLoadingDiag(false)
          if (!dRes.ok) setNotice({ tone: 'err', text: formatRpcError(dRes) })
          else setDiagData(dRes)
          if (bRes.ok) setBackups(Array.isArray(bRes.snapshots) ? bRes.snapshots : [])
        }

        async function loadSettings({ preserveDirty = false } = {}) {
          setBusy(true)
          const res = await rpc('getSettings')
          setBusy(false)
          if (!res.ok) { setNotice({ tone: 'err', text: formatRpcError(res) }); return }
          const nextBase = buildSettingsDraft(res)
          const isDirtyNow = preserveDirty && computeSettingsDirty(settingsDraft, settingsBaseline).any
          setSettingsData(res)
          setSettingsBaseline(nextBase)
          if (!isDirtyNow) {
            setSettingsDraft(nextBase)
          }
        }

        React.useEffect(() => {
          if (typeof ctx.locale?.subscribe !== 'function') return undefined
          return ctx.locale.subscribe(() => {
            const next = typeof ctx.locale?.getLocale === 'function' ? ctx.locale.getLocale()?.active ?? '' : ''
            setActiveLocale(next)
          })
        }, [])

        React.useEffect(() => {
          setNotice(null)
          setPendingAction(null)
          setPendingSelfUpdate(null)
          setPendingDisableGateway(null)
          setRepairPreview(null)
          setRestorePreview(null)
          if (tab === 'overview') void loadOverview()
          else if (tab === 'plugins') void loadPlugins()
          else if (tab === 'commands') void loadCommands()
          else if (tab === 'diagnostics') void loadDiagnostics('quick')
          else if (tab === 'settings') void loadSettings({ preserveDirty: true })
        }, [tab])

        function renderOverviewTab() {
          if (!overview) return h('div', { className: 'xxg-card' }, h('p', { className: 'xxg-hint' }, t('loading')))
          const st = overview.status ?? {}
          const stalled = Array.isArray(overview.stalledTasks) && overview.stalledTasks.length > 0
            ? overview.stalledTasks
            : tasks.filter(tk => tk.status === 'running' && tk.holderAlive === false)
          const topStalled = stalled[0] ?? null
          const instLabel = overview.instance?.id ?? overview.instance?.displayName ?? 'instance'
          return h('div', { className: 'xxg-list' },
            !overview.standaloneManagerAvailable
              ? h('div', { className: 'xxg-banner xxg-bannerWarn' },
                h('strong', null, t('overview.managerAbsent')),
                h('div', null, formatUnavailableReason(overview.unavailableReasonCode, overview.unavailableReason)),
              )
              : null,
            topStalled
              ? h('div', { className: 'xxg-banner xxg-bannerErr' },
                h('strong', null, tf('overview.stalledTitle', { kind: labelEnum('task.kind', topStalled.kind) })),
                h('div', { style: { marginTop: '4px' } }, tf('overview.stalledBody', { instanceId: instLabel })),
                h('div', { className: 'xxg-actions', style: { marginTop: '8px' } },
                  h('button', {
                    type: 'button',
                    className: 'xxg-btn xxg-btnPrimary',
                    disabled: busy,
                    onClick: async () => {
                      setTab('diagnostics')
                      setBusy(true)
                      const pRes = await rpc('previewRepair', { repairActionId: `recover_task:${topStalled.taskId}` })
                      setBusy(false)
                      if (!pRes.ok) setNotice({ tone: 'err', text: formatRpcError(pRes) })
                      else setRepairPreview({ repairActionId: `recover_task:${topStalled.taskId}`, preview: pRes.preview })
                    },
                  }, t('overview.previewRecovery')),
                  h('button', {
                    type: 'button',
                    className: 'xxg-btn',
                    onClick: () => setTab('diagnostics'),
                  }, t('overview.viewTasks')),
                ),
              )
              : null,

            h('div', { className: 'xxg-card' },
              h('div', { className: 'xxg-cardHead' },
                h('h3', { className: 'xxg-cardTitle' },
                  overview.instance?.displayName ?? t('overview.instance'),
                  overview.instance?.id && overview.instance.id !== overview.instance.displayName
                    ? h('span', { className: 'xxg-pill xxg-mono', style: { marginLeft: '8px', fontWeight: 400 } }, overview.instance.id)
                    : null,
                ),
                h('div', { className: 'xxg-actions' },
                  h('span', { className: pillClass(healthTone(st.healthState)) }, `${t('status.health')}: ${labelEnum('status.value', st.healthState)}`),
                  h('span', { className: pillClass('neutral') }, `${t('status.desired')}: ${labelEnum('status.value', st.desiredState)}`),
                  h('span', { className: pillClass('neutral') }, `${t('status.process')}: ${labelEnum('status.value', st.processState)}`),
                ),
              ),
              h('p', { className: 'xxg-hint' }, formatStatusReason(st)),
              h('div', { className: 'xxg-grid' },
                h('div', { className: 'xxg-stat' },
                  h('span', { className: 'xxg-statLabel' }, t('overview.mode')),
                  h('span', { className: 'xxg-statValue' }, `${labelEnum('mode', overview.instance?.mode)} (${overview.platform?.os ?? ''}/${overview.platform?.arch ?? ''})`),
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
                  h('span', { className: 'xxg-statValue' }, overview.autostart?.configured ? `${t('overview.autostartEnabled')} (${labelEnum('autostart.manager', overview.autostart.managerKind)})` : t('overview.autostartDisabled')),
                ),
                h('div', { className: 'xxg-stat' },
                  h('span', { className: 'xxg-statLabel' }, t('overview.commandsSummary')),
                  h('span', { className: 'xxg-statValue' }, tf('overview.commandsValue', {
                    active: overview.commands?.active ?? 0,
                    total: overview.commands?.total ?? 0,
                    conflicts: overview.commands?.conflicts ?? 0,
                  })),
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
                      if (!prev.ok) setNotice({ tone: 'err', text: formatRpcError(prev) })
                      else setPendingAction(prev)
                    },
                  }, t('overview.restart')),
                  h('button', {
                    type: 'button',
                    className: 'xxg-btn xxg-btnDanger',
                    disabled: busy || !overview.standaloneManagerAvailable,
                    onClick: async () => {
                      const prev = await rpc('previewInstanceAction', { action: 'stop' })
                      if (!prev.ok) setNotice({ tone: 'err', text: formatRpcError(prev) })
                      else setPendingAction(prev)
                    },
                  }, t('overview.stop')),
                ),
              ),
              pendingAction
                ? h('div', { className: 'xxg-banner xxg-bannerWarn' },
                  h('div', null, formatDisruptionPreview(pendingAction)),
                  pendingAction.action === 'stop' && pendingAction.disruptionPreview?.restartCommandHint
                    ? h('div', { className: 'xxg-actions', style: { marginTop: '6px' } },
                      h('span', { className: 'xxg-hint xxg-mono' }, tf('overview.stopServerHint', {
                        os: pendingAction.disruptionPreview?.platform?.os ?? overview.platform?.os ?? 'host',
                        arch: pendingAction.disruptionPreview?.platform?.arch ?? overview.platform?.arch ?? '',
                        cmd: pendingAction.disruptionPreview.restartCommandHint,
                      })),
                      h('button', {
                        type: 'button',
                        className: 'xxg-btn',
                        onClick: async () => {
                          try {
                            await navigator.clipboard.writeText(pendingAction.disruptionPreview.restartCommandHint)
                            setStopCmdCopied(true)
                            setTimeout(() => setStopCmdCopied(false), 1800)
                          } catch {}
                        },
                      }, stopCmdCopied ? t('copied') : t('copy')),
                    )
                    : null,
                  pendingAction.disruptionPreview?.activity?.canDetect && pendingAction.disruptionPreview.activity.busyCount > 0
                    ? h('div', { className: 'xxg-hint', style: { marginTop: '4px' } }, tf('overview.busyAgentsNotice', { count: pendingAction.disruptionPreview.activity.busyCount }))
                    : (pendingAction.disruptionPreview?.activity?.canDetect === false
                      ? h('div', { className: 'xxg-hint', style: { marginTop: '4px' } }, t('overview.cannotDetectBusy'))
                      : null),
                  h('div', { className: 'xxg-actions', style: { marginTop: '8px' } },
                    pendingAction.action === 'restart' && pendingAction.disruptionPreview?.activity?.waitForIdleSupported && pendingAction.disruptionPreview.activity.busyCount > 0
                      ? h('button', {
                        type: 'button',
                        className: 'xxg-btn xxg-btnPrimary',
                        disabled: busy,
                        onClick: async () => {
                          setBusy(true)
                          const execRes = await rpc('executeInstanceAction', { action: 'restart', confirmed: true, waitForIdle: true })
                          setBusy(false)
                          setPendingAction(null)
                          if (!execRes.ok) setNotice({ tone: 'err', text: formatRpcError(execRes) })
                          else {
                            setNotice({
                              tone: 'ok',
                              text: execRes.waitingForIdle
                                ? tf('overview.waitingForIdleDispatched', { taskId: execRes.taskId, count: execRes.busyCount })
                                : tf('overview.taskDispatched', { taskId: execRes.taskId, action: labelEnum('action', execRes.action) }),
                            })
                            const tRes = await rpc('getTaskStatus')
                            if (tRes.ok && Array.isArray(tRes.tasks)) setTasks(tRes.tasks)
                          }
                        },
                      }, t('overview.waitForIdleRestart'))
                      : null,
                    h('button', {
                      type: 'button',
                      className: pendingAction.action === 'stop' || (pendingAction.action === 'restart' && pendingAction.disruptionPreview?.activity?.busyCount > 0) ? 'xxg-btn xxg-btnDanger' : 'xxg-btn xxg-btnPrimary',
                      disabled: busy,
                      onClick: async () => {
                        setBusy(true)
                        const execRes = await rpc('executeInstanceAction', { action: pendingAction.action, confirmed: true, waitForIdle: false })
                        setBusy(false)
                        setPendingAction(null)
                        if (!execRes.ok) setNotice({ tone: 'err', text: formatRpcError(execRes) })
                        else {
                          setNotice({ tone: 'ok', text: tf('overview.taskDispatched', { taskId: execRes.taskId, action: labelEnum('action', execRes.action) }) })
                          const tRes = await rpc('getTaskStatus')
                          if (tRes.ok && Array.isArray(tRes.tasks)) {
                            setTasks(tRes.tasks)
                            setTasksCheckedAt(formatLocalTime(new Date().toISOString()))
                          }
                        }
                      },
                    }, pendingAction.action === 'stop'
                      ? tf('overview.confirmStop', { instanceId: instLabel })
                      : (pendingAction.disruptionPreview?.activity?.busyCount > 0
                        ? t('overview.restartNow')
                        : tf('overview.confirmRestart', { instanceId: instLabel }))),
                    h('button', { type: 'button', className: 'xxg-btn', onClick: () => setPendingAction(null) }, t('cancel')),
                  ),
                )
                : null,
            ),

            h('div', { className: 'xxg-card' },
              h('div', { className: 'xxg-cardHead' },
                h('h3', { className: 'xxg-cardTitle' }, t('overview.tasks')),
                h('div', { className: 'xxg-actions' },
                  tasksCheckedAt ? h('span', { className: 'xxg-hint' }, tf('overview.tasksCheckedAt', { time: tasksCheckedAt })) : null,
                  h('button', {
                    type: 'button',
                    className: 'xxg-btn',
                    disabled: busy || !overview.standaloneManagerAvailable,
                    onClick: async () => {
                      setBusy(true)
                      const res = await rpc('getTaskStatus')
                      setBusy(false)
                      if (res.ok && Array.isArray(res.tasks)) {
                        setTasks(res.tasks)
                        setTasksCheckedAt(formatLocalTime(new Date().toISOString()))
                      }
                    },
                  }, t('overview.refreshTasks')),
                ),
              ),
              tasks.length === 0
                ? h('p', { className: 'xxg-hint' }, t('none'))
                : h('div', { className: 'xxg-list' }, tasks.map(tk => {
                  const isStalled = tk.status === 'running' && tk.holderAlive === false
                  return h('div', { key: tk.taskId, className: 'xxg-row' },
                    h('div', null,
                      h('div', null,
                        h('span', { className: 'xxg-mono' }, tk.taskId),
                        ' · ',
                        h('span', null, labelEnum('task.kind', tk.kind)),
                      ),
                      tk.error ? h('div', { className: 'xxg-hint' }, tk.error) : null,
                    ),
                    h('div', { className: 'xxg-actions' },
                      tk.result?.outcome ? h('span', { className: 'xxg-pill' }, formatTaskOutcome(tk)) : null,
                      tk.verificationState ? h('span', { className: 'xxg-pill' }, labelEnum('task.verify', tk.verificationState)) : null,
                      h('span', { className: pillClass(tk.status === 'succeeded' ? 'ok' : ((tk.status === 'failed' || isStalled) ? 'err' : 'warn')) }, labelEnum('task.status', isStalled ? 'stalled' : tk.status)),
                    ),
                  )
                })),
            ),

            h('div', { className: 'xxg-card' },
              h('h3', { className: 'xxg-cardTitle' }, t('overview.events')),
              !overview.recentEvents || overview.recentEvents.length === 0
                ? h('p', { className: 'xxg-hint' }, t('overview.noEvents'))
                : h('div', { className: 'xxg-list' }, overview.recentEvents.map(ev =>
                  h('div', { key: ev.id, className: 'xxg-row' },
                    h('span', null, `[${labelEnum('event.category', ev.category)}] ${formatEventMessage(ev)}`),
                    h('span', { className: 'xxg-hint xxg-mono' }, formatLocalTime(ev.timestamp)),
                  ),
                )),
            ),
          )
        }

        function renderPluginsTab() {
          if (!pluginsData) return h('div', { className: 'xxg-card' }, h('p', { className: 'xxg-hint' }, t('loading')))
          const list = pluginsData.plugins ?? []
          const activeGwTask = (pluginsData.gatewayActiveTasks ?? [])[0] ?? null
          const rp = pluginsData.gatewayRecoveryPoint ?? null
          return h('div', { className: 'xxg-list' },
            activeGwTask
              ? h('div', { className: 'xxg-banner xxg-bannerWarn' },
                h('div', null, tf('plugins.interruptedUpdateBanner', { taskId: activeGwTask.taskId })),
                h('div', { className: 'xxg-actions', style: { marginTop: '6px' } },
                  h('button', { type: 'button', className: 'xxg-btn', onClick: () => setTab('diagnostics') }, t('overview.previewRecovery')),
                ),
              )
              : null,
            pendingDisableGateway
              ? h('div', { className: 'xxg-banner xxg-bannerErr' },
                h('div', null, tf('plugins.disableGatewayWarn', {
                  count: pendingDisableGateway.disruptionPreview?.affectedCommandCount ?? 0,
                })),
                h('div', { className: 'xxg-actions', style: { marginTop: '8px' } },
                  h('button', { type: 'button', className: 'xxg-btn xxg-btnPrimary', onClick: () => setPendingDisableGateway(null) }, t('cancel')),
                  h('button', {
                    type: 'button',
                    className: 'xxg-btn xxg-btnDanger',
                    disabled: busy,
                    onClick: async () => {
                      setBusy(true)
                      const res = await rpc('manageSuitePlugin', {
                        action: 'disable',
                        packageName: '@xiaoxing/gateway',
                        confirmed: true,
                      })
                      setBusy(false)
                      setPendingDisableGateway(null)
                      if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                      else { setNotice({ tone: 'ok', text: tf('plugins.updated', { name: '@xiaoxing/gateway' }) }); await loadPlugins() }
                    },
                  }, t('plugins.confirmDisableGateway')),
                ),
              )
              : null,
            pendingSelfUpdate
              ? h('div', { className: 'xxg-banner xxg-bannerWarn' },
                h('div', null, (() => {
                  const plan = pendingSelfUpdate.disruptionPreview?.operationPlan ?? pendingSelfUpdate.disruptionPreview ?? {}
                  const key = pendingSelfUpdate.action === 'rollback' ? 'plugins.selfRollbackPreviewDetail' : 'plugins.selfUpdatePreviewDetail'
                  return tf(key, {
                    instanceId: plan.instanceId ?? overview?.instance?.id ?? 'current',
                    current: plan.currentVersion ?? 'current',
                    target: plan.targetSpec ?? pendingSelfUpdate.spec ?? '(previous verified)',
                  })
                })()),
                h('div', { className: 'xxg-actions', style: { marginTop: '8px' } },
                  h('button', {
                    type: 'button',
                    className: 'xxg-btn xxg-btnPrimary',
                    disabled: busy,
                    onClick: async () => {
                      const plan = pendingSelfUpdate.disruptionPreview?.operationPlan ?? {}
                      const canonicalSpec = plan.targetSpec ?? pendingSelfUpdate.spec
                      const canonicalVersion = plan.targetVersion ?? pendingSelfUpdate.version
                      setBusy(true)
                      const res = await rpc('manageSuitePlugin', {
                        action: pendingSelfUpdate.action,
                        packageName: '@xiaoxing/gateway',
                        ...(canonicalSpec ? { spec: canonicalSpec } : {}),
                        ...(canonicalVersion ? { version: canonicalVersion } : {}),
                        confirmed: true,
                      })
                      setBusy(false)
                      setPendingSelfUpdate(null)
                      if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                      else setNotice({
                        tone: 'ok',
                        text: pendingSelfUpdate.action === 'rollback'
                          ? tf('plugins.selfRollbackDispatched', { taskId: res.taskId, target: canonicalSpec ?? canonicalVersion ?? '' })
                          : tf('plugins.selfUpdateDispatched', { taskId: res.taskId }),
                      })
                    },
                  }, pendingSelfUpdate.action === 'rollback' ? t('plugins.confirmSelfRollback') : t('plugins.confirmSelfUpdate')),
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
                      h('strong', null, displayText(p.localizedTitle ?? p.title, p.name, activeLocale)),
                      ' ',
                      h('span', { className: 'xxg-mono xxg-hint' }, `${p.name}@${p.version}`),
                    ),
                    h('div', { className: 'xxg-actions' },
                      h('span', { className: pillClass(p.installed ? 'neutral' : 'warn') }, p.installed ? t('plugins.badge.installed') : t('plugins.badge.notInstalled')),
                      h('span', { className: pillClass(p.enabled ? 'brand' : 'neutral') }, p.enabled ? t('plugins.badge.enabled') : t('plugins.badge.disabled')),
                      h('span', { className: pillClass(p.effectiveState === 'running' ? 'ok' : (p.effectiveState === 'failed' ? 'err' : 'neutral')) }, labelEnum('plugins.state', p.effectiveState)),
                      h('span', { className: pillClass(p.compatibility?.compatible ? 'ok' : 'err') }, p.compatibility?.compatible ? t('plugins.compatible') : t('plugins.incompatible')),
                      (p.enginesDsh ?? p.compatibility?.enginesDsh)
                        ? h('span', { className: 'xxg-pill xxg-mono' }, tf('plugins.enginesRange', { range: p.enginesDsh ?? p.compatibility?.enginesDsh }))
                        : null,
                    ),
                  ),
                  (p.localizedDescription || p.description) ? h('p', { className: 'xxg-hint' }, displayText(p.localizedDescription ?? p.description, '', activeLocale)) : null,
                  p.error ? h('div', { className: 'xxg-banner xxg-bannerErr' }, messageOfError(p.error)) : null,
                  h('div', { className: 'xxg-actions' },
                    h('button', {
                      type: 'button',
                      className: 'xxg-btn',
                      disabled: busy,
                      onClick: async () => {
                        const action = p.enabled ? 'disable' : 'enable'
                        // 01: Disabling @xiaoxing/gateway itself MUST preview & require explicit confirmation!
                        if (p.isGatewaySelf && action === 'disable') {
                          setBusy(true)
                          const prev = await rpc('manageSuitePlugin', {
                            action: 'disable',
                            packageName: p.name,
                            confirmed: false,
                          })
                          setBusy(false)
                          if (prev.requiresConfirmation) {
                            setPendingDisableGateway(prev)
                          } else if (!prev.ok) {
                            setNotice({ tone: 'err', text: formatRpcError(prev) })
                          }
                          return
                        }
                        setBusy(true)
                        const res = await rpc('manageSuitePlugin', {
                          action,
                          packageName: p.name,
                          confirmed: true,
                        })
                        setBusy(false)
                        if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                        else { setNotice({ tone: 'ok', text: tf('plugins.updated', { name: p.name }) }); await loadPlugins() }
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
                        } else if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                        else { setNotice({ tone: 'ok', text: tf('plugins.updated', { name: p.name }) }); await loadPlugins() }
                      },
                    }, p.isGatewaySelf ? t('plugins.selfUpdate') : t('plugins.update')),
                    h('input', {
                      type: 'text',
                      className: 'xxg-input',
                      style: { flex: '1 1 150px', minWidth: 0, maxWidth: '220px' },
                      placeholder: t('plugins.rollbackPlaceholder'),
                      value: rollbackSpecs[p.name] ?? '',
                      onChange: e => {
                        setRollbackSpecs({ ...rollbackSpecs, [p.name]: e.target.value })
                        if (p.isGatewaySelf && pendingSelfUpdate?.action === 'rollback') setPendingSelfUpdate(null)
                      },
                    }),
                    h('button', {
                      type: 'button',
                      className: 'xxg-btn',
                      disabled: busy || (!(rollbackSpecs[p.name] ?? '').trim() && !(p.isGatewaySelf && rp?.spec)),
                      onClick: async () => {
                        const target = (rollbackSpecs[p.name] ?? '').trim()
                        const isPathOrUrl = target.includes('/') || target.includes('\\') || target.endsWith('.tgz') || target.endsWith('.tar.gz')
                        setBusy(true)
                        const res = await rpc('manageSuitePlugin', {
                          action: 'rollback',
                          packageName: p.name,
                          ...(target ? (isPathOrUrl ? { spec: target } : { version: target }) : {}),
                          confirmed: !p.isGatewaySelf,
                        })
                        setBusy(false)
                        if (res.previewOnly && res.requiresExternalTask) {
                          const plan = res.disruptionPreview?.operationPlan ?? {}
                          setPendingSelfUpdate({
                            action: 'rollback',
                            spec: plan.targetSpec ?? (target && isPathOrUrl ? target : undefined),
                            version: plan.targetVersion ?? (target && !isPathOrUrl ? target : undefined),
                            disruptionPreview: res.disruptionPreview,
                          })
                        } else if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                        else { setNotice({ tone: 'ok', text: tf('plugins.rolledBack', { name: p.name }) }); await loadPlugins() }
                      },
                    }, !(rollbackSpecs[p.name] ?? '').trim() && p.isGatewaySelf && rp?.spec
                      ? tf('plugins.rollbackVerifiedBtn', { target: rp.version || rp.spec })
                      : t('plugins.rollback')),
                    !p.isGatewaySelf
                      ? h('button', {
                        type: 'button',
                        className: 'xxg-btn xxg-btnDanger',
                        disabled: busy || !p.removable,
                        onClick: async () => {
                          setBusy(true)
                          const res = await rpc('manageSuitePlugin', { action: 'uninstall', packageName: p.name })
                          setBusy(false)
                          if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                          else { setNotice({ tone: 'ok', text: tf('plugins.uninstalled', { name: p.name }) }); await loadPlugins() }
                        },
                      }, t('plugins.uninstall'))
                      : null,
                  ),
                ),
              ),
            h('div', { className: 'xxg-card' },
              h('label', { className: 'xxg-label', htmlFor: 'xxg-install-spec' }, t('plugins.installLabel')),
              h('div', { className: 'xxg-actions' },
                h('input', {
                  id: 'xxg-install-spec',
                  type: 'text',
                  className: 'xxg-input',
                  style: { flex: '1 1 180px', minWidth: 0 },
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
                    if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                    else {
                      const installedSpec = installSpec.trim()
                      setInstallSpec('')
                      setNotice({ tone: 'ok', text: tf('plugins.installed', { spec: installedSpec }) })
                      await loadPlugins()
                    }
                  },
                }, t('plugins.installBtn')),
              ),
            ),
            h('details', { className: 'xxg-card' },
              h('summary', { className: 'xxg-hint', style: { cursor: 'pointer' } }, tf('plugins.boundaryDetails', { count: pluginsData.nonXiaoxingCount ?? 0 })),
              h('p', { className: 'xxg-hint', style: { marginTop: '6px' } }, t('plugins.note')),
            ),
          )
        }

        function renderCommandsTab() {
          if (loadingCommands && !commandsData) {
            return h('div', { className: 'xxg-card' }, h('p', { className: 'xxg-hint' }, t('loading')))
          }
          const allCommands = commandsData?.commands ?? []
          const searchNeedle = cmdSearch.trim().replace(/^\/+/u, '').toLowerCase()
          const list = allCommands.filter(cmd => {
            if (!searchNeedle) return true
            const hay = [
              cmd.commandKey,
              cmd.pluginId,
              cmd.effectiveName ?? '',
              cmd.defaultName ?? '',
              ...(cmd.effectiveAliases ?? []),
              cmd.description ?? '',
              ...Object.values(cmd.localizedDescription ?? {}),
            ].join(' ').toLowerCase()
            return hay.includes(searchNeedle)
          })
          const plugins = commandsData?.plugins ?? []
          const showImBanner = commandsData?.preferences?.showImChannelDisclaimer !== false
          const hasActiveFilter = Boolean(cmdPluginFilter || cmdStatusFilter !== 'all' || cmdSearch.trim())

          return h('div', { className: 'xxg-list' },
            h('div', { className: 'xxg-card' },
              h('div', { className: 'xxg-grid' },
                h('div', { className: 'xxg-field' },
                  h('label', { className: 'xxg-label', htmlFor: 'xxg-cmd-filter-plugin' }, t('commands.filterPlugin')),
                  h('select', {
                    id: 'xxg-cmd-filter-plugin',
                    className: 'xxg-select',
                    value: cmdPluginFilter,
                    onChange: e => {
                      const val = e.target.value
                      setCmdPluginFilter(val)
                      void loadCommands({ pluginId: val })
                    },
                  },
                    h('option', { value: '' }, t('commands.allPlugins')),
                    plugins.map(pl => h('option', { key: pl, value: pl }, pl)),
                  ),
                ),
                h('div', { className: 'xxg-field' },
                  h('label', { className: 'xxg-label', htmlFor: 'xxg-cmd-filter-status' }, t('commands.filterStatus')),
                  h('select', {
                    id: 'xxg-cmd-filter-status',
                    className: 'xxg-select',
                    value: cmdStatusFilter,
                    onChange: e => {
                      const val = e.target.value
                      setCmdStatusFilter(val)
                      void loadCommands({ status: val })
                    },
                  },
                    h('option', { value: 'all' }, t('commands.statusAll')),
                    h('option', { value: 'active' }, t('commands.statusActive')),
                    h('option', { value: 'partially_active' }, t('commands.statusPartial')),
                    h('option', { value: 'disabled' }, t('commands.statusDisabled')),
                    h('option', { value: 'conflict' }, t('commands.statusConflict')),
                  ),
                ),
                h('div', { className: 'xxg-field' },
                  h('label', { className: 'xxg-label', htmlFor: 'xxg-cmd-search' }, t('commands.search')),
                  h('input', {
                    id: 'xxg-cmd-search',
                    type: 'text',
                    className: 'xxg-input',
                    value: cmdSearch,
                    placeholder: t('commands.searchPlaceholder'),
                    onChange: e => setCmdSearch(e.target.value),
                    onKeyDown: e => {
                      if (e.key === 'Enter') void loadCommands({ search: e.target.value })
                    },
                  }),
                ),
              ),
              h('div', { className: 'xxg-actions' },
                h('button', { type: 'button', className: 'xxg-btn', disabled: busy, onClick: () => { void loadCommands() } }, t('commands.reloadBtn')),
                hasActiveFilter
                  ? h('button', {
                    type: 'button',
                    className: 'xxg-btn',
                    disabled: busy,
                    onClick: () => {
                      setCmdPluginFilter('')
                      setCmdStatusFilter('all')
                      setCmdSearch('')
                      void loadCommands({ pluginId: '', status: 'all', search: '' })
                    },
                  }, t('commands.clearFilters'))
                  : null,
              ),
            ),

            list.length === 0
              ? h('div', { className: 'xxg-card' }, h('p', { className: 'xxg-hint' }, hasActiveFilter ? t('commands.empty') : t('commands.noCommands')))
              : list.map(cmd => {
                const isEditing = editingCmd && editingCmd.commandKey === cmd.commandKey
                const stateTone = cmd.registrationState === 'active' ? 'ok'
                  : (cmd.registrationState === 'partially_active' ? 'warn'
                    : (cmd.registrationState === 'conflict' ? 'err' : 'neutral'))
                const nameRe = /^[a-z][a-z0-9_-]{0,31}$/u
                const draftPrimary = isEditing ? editingCmd.name.trim() : ''
                const draftAliases = isEditing ? editingCmd.aliasesText.split(',').map(s => s.trim()).filter(Boolean) : []
                const inlineInvalid = isEditing && draftPrimary && !nameRe.test(draftPrimary)
                const inlineConflictOwner = isEditing && draftPrimary && nameRe.test(draftPrimary)
                  ? allCommands.find(other =>
                    other.commandKey !== cmd.commandKey
                    && other.effectiveEnabled
                    && (other.effectiveName === draftPrimary || (other.effectiveAliases ?? []).includes(draftPrimary)),
                  )
                  : null
                const invalidAliases = isEditing ? draftAliases.filter(a => !nameRe.test(a)) : []
                const aliasConflicts = isEditing
                  ? draftAliases
                    .filter(a => nameRe.test(a))
                    .map(a => {
                      if (draftPrimary && a === draftPrimary) return `/${a} (${cmd.commandKey})`
                      const owner = allCommands.find(other =>
                        other.commandKey !== cmd.commandKey
                        && other.effectiveEnabled
                        && (other.effectiveName === a || (other.effectiveAliases ?? []).includes(a)),
                      )
                      return owner ? `/${a} (${owner.commandKey})` : null
                    })
                    .filter(Boolean)
                  : []
                const allowPartialAliases = commandsData?.preferences?.allowPartialAliases !== false
                const primaryInputId = `xxg-cmd-primary-${cmd.commandKey.replace(/[^a-z0-9_-]/giu, '-')}`
                const aliasesInputId = `xxg-cmd-aliases-${cmd.commandKey.replace(/[^a-z0-9_-]/giu, '-')}`
                return h('div', { key: cmd.commandKey, className: 'xxg-card' },
                  h('div', { className: 'xxg-cardHead' },
                    h('div', null,
                      h('strong', { className: 'xxg-mono' }, cmd.effectiveName ? `/${cmd.effectiveName}` : cmd.commandKey),
                      ' ',
                      (cmd.effectiveAliases ?? []).map(a => h('span', { key: a, className: 'xxg-pill xxg-mono', style: { marginRight: '4px' } }, `/${a}`)),
                    ),
                    h('div', { className: 'xxg-actions' },
                      h('span', { className: pillClass(stateTone) }, labelEnum('commands.regState', cmd.registrationState)),
                      h('span', { className: pillClass('neutral') }, cmd.pluginId),
                    ),
                  ),
                  (cmd.localizedDescription || cmd.description)
                    ? h('p', { className: 'xxg-hint' }, displayText(cmd.localizedDescription ?? cmd.description, cmd.description ?? '', activeLocale))
                    : null,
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
                          h('label', { className: 'xxg-label', htmlFor: primaryInputId }, t('commands.primaryName')),
                          h('input', {
                            id: primaryInputId,
                            type: 'text',
                            className: 'xxg-input xxg-mono',
                            value: editingCmd.name,
                            onChange: e => setEditingCmd({ ...editingCmd, name: e.target.value }),
                          }),
                        ),
                        h('div', { className: 'xxg-field' },
                          h('label', { className: 'xxg-label', htmlFor: aliasesInputId }, t('commands.aliases')),
                          h('input', {
                            id: aliasesInputId,
                            type: 'text',
                            className: 'xxg-input xxg-mono',
                            value: editingCmd.aliasesText,
                            onChange: e => setEditingCmd({ ...editingCmd, aliasesText: e.target.value }),
                          }),
                        ),
                      ),
                      draftPrimary
                        ? h('p', { className: 'xxg-hint xxg-mono' }, tf('commands.livePreview', {
                          preview: [`/${draftPrimary}`, ...draftAliases.map(a => `/${a}`)].join(' · '),
                        }))
                        : null,
                      inlineInvalid ? h('div', { className: 'xxg-banner xxg-bannerErr' }, t('commands.inlineNameInvalid')) : null,
                      inlineConflictOwner ? h('div', { className: 'xxg-banner xxg-bannerWarn' }, tf('commands.inlineNameConflict', { name: draftPrimary, source: inlineConflictOwner.commandKey })) : null,
                      invalidAliases.length > 0
                        ? h('div', { className: 'xxg-banner xxg-bannerErr' }, tf('commands.inlineAliasInvalid', { aliases: invalidAliases.join(', ') }))
                        : null,
                      aliasConflicts.length > 0
                        ? h('div', { className: 'xxg-banner xxg-bannerWarn' }, tf('commands.inlineAliasConflict', {
                          conflicts: aliasConflicts.join(', '),
                          partialNote: allowPartialAliases ? t('commands.inlineAliasPartialOn') : t('commands.inlineAliasPartialOff'),
                        }))
                        : null,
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
                            if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                            else {
                              setEditingCmd(null)
                              setNotice({ tone: 'ok', text: tf('commands.saved', { commandKey: cmd.commandKey }) })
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
                            if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                            else { setNotice({ tone: 'ok', text: tf('commands.resetDone', { commandKey: cmd.commandKey }) }); await loadCommands() }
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
                            if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                            else { setNotice({ tone: 'ok', text: tf('commands.pruned', { commandKey: cmd.commandKey }) }); await loadCommands() }
                          },
                        }, t('commands.prune'))
                        : null,
                    ),
                )
              }),
            showImBanner ? h('div', { className: 'xxg-banner' }, t('commands.imDisclaimer')) : null,
          )
        }

        function renderDiagnosticsTab() {
          if (loadingDiag && !diagData) {
            return h('div', { className: 'xxg-card' }, h('p', { className: 'xxg-hint' }, t('loading')))
          }
          const findings = diagData?.findings ?? []
          const checks = Array.isArray(diagData?.checks) ? diagData.checks : []
          const attentionChecks = checks.filter(c => c.status !== 'pass')
          const passedChecks = checks.filter(c => c.status === 'pass')
          const effectiveReportRedactPaths = typeof reportRedactPaths === 'boolean'
            ? reportRedactPaths
            : (settingsDraft?.redactPathsInReports !== false)
          const renderCheckRow = c => {
            const tone = c.status === 'pass' ? 'ok' : (c.status === 'fail' ? 'err' : (c.status === 'warn' ? 'warn' : 'neutral'))
            const titleKey = `diag.checkTitle.${c.id}`
            const titleText = t(titleKey)
            return h('div', { key: c.id, className: 'xxg-row' },
              h('div', null,
                h('div', null, titleText && titleText !== titleKey ? titleText : c.title),
                h('div', { className: 'xxg-hint' }, formatCheckDetail(c)),
              ),
              h('span', { className: pillClass(tone) }, labelEnum('diag.checkStatus', c.status)),
            )
          }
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
                    const res = await rpc('exportDiagnosticReport', { redactPaths: effectiveReportRedactPaths })
                    setBusy(false)
                    if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                    else {
                      setReportJson(JSON.stringify(res.report, null, 2))
                      setTimeout(() => {
                        try {
                          if (typeof document !== 'undefined') {
                            document.getElementById('xxg-report-card')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
                          }
                        } catch {}
                      }, 40)
                    }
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
                    if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                    else { setNotice({ tone: 'ok', text: tf('diag.backupCreated', { snapshotId: res.snapshot.snapshotId }) }); await loadDiagnostics(diagData?.mode || 'quick') }
                  },
                }, t('diag.createBackup')),
              ),
              h('label', { className: 'xxg-switch', style: { marginTop: '8px' } },
                h('input', {
                  type: 'checkbox',
                  role: 'switch',
                  'aria-checked': effectiveReportRedactPaths,
                  checked: effectiveReportRedactPaths,
                  onChange: e => setReportRedactPaths(e.target.checked),
                }),
                h('span', null, t('diag.redactPathsForExport')),
              ),
              h('p', { className: 'xxg-hint', style: { marginTop: '6px' } }, tf('diag.reportScopeNote', {
                pathsNote: effectiveReportRedactPaths ? t('diag.reportScopePaths') : '',
              })),
            ),

            repairPreview
              ? h('div', { className: 'xxg-banner xxg-bannerWarn' },
                h('div', null, tf('diag.repairPreview', { actionId: repairPreview.repairActionId })),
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
                      if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                      else if (res.dispatched && !res.alreadyFinished) {
                        setNotice({ tone: 'ok', text: tf('diag.repairDispatched', { taskId: res.taskId ?? '' }) })
                      } else {
                        setNotice({ tone: 'ok', text: t('diag.repairApplied') })
                        await loadDiagnostics('full')
                      }
                    },
                  }, t('diag.applyRepair')),
                  h('button', { type: 'button', className: 'xxg-btn', onClick: () => setRepairPreview(null) }, t('cancel')),
                ),
              )
              : null,

            findings.map(f =>
              h('div', { key: f.id, className: 'xxg-card' },
                h('div', { className: 'xxg-cardHead' },
                  h('strong', null, formatFindingTitle(f)),
                  h('div', { className: 'xxg-actions' },
                    h('span', { className: pillClass(f.severity === 'error' ? 'err' : (f.severity === 'warning' ? 'warn' : 'neutral')) }, labelEnum('diag.severity', f.severity)),
                    f.cliOnly ? h('span', { className: pillClass('brand') }, t('diag.cliOnly')) : null,
                    f.requiresPrivilege ? h('span', { className: pillClass('warn') }, t('diag.requiresPrivilege')) : null,
                    f.requiresRestart ? h('span', { className: pillClass('warn') }, t('diag.requiresRestart')) : null,
                  ),
                ),
                h('p', { className: 'xxg-hint' }, f.impact),
                h('p', { className: 'xxg-hint' }, f.recommendation),
                f.autoFixable && f.allowedForCaller && f.repairActionId
                  ? h('div', { className: 'xxg-actions' },
                    h('button', {
                      type: 'button',
                      className: 'xxg-btn xxg-btnPrimary',
                      disabled: busy,
                      onClick: async () => {
                        setBusy(true)
                        const res = await rpc('previewRepair', { repairActionId: f.repairActionId })
                        setBusy(false)
                        if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                        else setRepairPreview({ repairActionId: f.repairActionId, preview: res.preview })
                      },
                    }, t('diag.previewRepair')),
                  )
                  : null,
                h('details', { style: { marginTop: '6px' } },
                  h('summary', { className: 'xxg-hint', style: { cursor: 'pointer' } }, t('diag.techDetails')),
                  h('p', { className: 'xxg-hint xxg-mono' }, `${f.id} · ${f.title}`),
                  f.evidence && Object.keys(f.evidence).length > 0
                    ? h('p', { className: 'xxg-hint xxg-mono' }, `${t('diag.evidenceLabel')}: ${JSON.stringify(f.evidence)}`)
                    : null,
                  f.nextCommand
                    ? h('p', { className: 'xxg-hint xxg-mono' }, `${t('diag.nextCommandLabel')}: ${f.nextCommand}`)
                    : null,
                ),
              ),
            ),

            checks.length > 0
              ? h('div', { className: 'xxg-card' },
                h('div', { className: 'xxg-cardHead' },
                  h('h3', { className: 'xxg-cardTitle' }, tf('diag.checksTitle', { mode: labelEnum('diag.mode', diagData?.mode || 'quick') })),
                  h('span', { className: 'xxg-pill' }, tf('diag.checksSummary', {
                    passed: diagData?.counts?.checksPassed ?? passedChecks.length,
                    total: diagData?.counts?.checksTotal ?? checks.length,
                  })),
                ),
                attentionChecks.length > 0 ? h('div', { className: 'xxg-list' }, attentionChecks.map(renderCheckRow)) : null,
                passedChecks.length > 0
                  ? h('details', { open: attentionChecks.length === 0, style: { marginTop: attentionChecks.length > 0 ? '8px' : 0 } },
                    h('summary', { className: 'xxg-hint', style: { cursor: 'pointer' } }, tf('diag.passedChecksSummary', { count: passedChecks.length })),
                    h('div', { className: 'xxg-list', style: { marginTop: '6px' } }, passedChecks.map(renderCheckRow)),
                  )
                  : null,
              )
              : null,

            reportJson
              ? h('div', { id: 'xxg-report-card', className: 'xxg-card' },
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
                        } catch {
                          setNotice({ tone: 'warn', text: t('diag.clipboardFallback') })
                        }
                      },
                    }, copied ? t('copied') : t('copy')),
                    h('button', {
                      type: 'button',
                      className: 'xxg-btn',
                      onClick: () => {
                        try {
                          if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof document !== 'undefined') {
                            const blob = new Blob([reportJson], { type: 'application/json;charset=utf-8' })
                            const href = URL.createObjectURL(blob)
                            const a = document.createElement('a')
                            a.href = href
                            a.download = `xiaoxing-gateway-report-${new Date().toISOString().replace(/[:.]/gu, '-')}.json`
                            a.click()
                            setTimeout(() => URL.revokeObjectURL(href), 1000)
                          }
                        } catch {
                          setNotice({ tone: 'warn', text: t('diag.clipboardFallback') })
                        }
                      },
                    }, t('diag.downloadJson')),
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
                  h('div', null, tf('diag.restoreConfirmText', {
                    snapshotId: restorePreview.snapshotId,
                    files: (restorePreview.wouldRestore ?? []).join(', ') || t('none'),
                  })),
                  h('div', { className: 'xxg-hint', style: { marginTop: '4px' } }, t('diag.restoreScopeNote')),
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
                        if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
                        else setNotice({ tone: 'ok', text: tf('diag.restoredSnapshot', { snapshotId: res.snapshotId }) })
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
                      h('div', null, `${b.reason || b.snapshotId} · ${tf('diag.fileCount', { count: (b.copiedFiles ?? []).length })}`),
                      h('div', { className: 'xxg-hint xxg-mono' }, `${formatLocalTime(b.createdAt)} · ${b.snapshotId}`),
                    ),
                    h('button', {
                      type: 'button',
                      className: 'xxg-btn',
                      disabled: busy || b.irreversibleAfter || (b.copiedFiles ?? []).length === 0,
                      onClick: async () => {
                        setBusy(true)
                        const res = await rpc('restoreBackup', { snapshotId: b.snapshotId, dryRun: true })
                        setBusy(false)
                        if (!res.ok) setNotice({ tone: 'err', text: formatRpcError(res) })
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
          const dirty = computeSettingsDirty(settingsDraft, settingsBaseline)

          return h('div', { className: 'xxg-list' },
            dirty.any
              ? h('div', { className: 'xxg-banner xxg-bannerWarn' },
                h('strong', null, t('settings.unsavedBadge')),
              )
              : null,
            h('div', { className: 'xxg-card' },
              h('h3', { className: 'xxg-cardTitle' }, t('settings.autostartTitle')),
              !settingsData.standaloneManagerAvailable
                ? h('p', { className: 'xxg-hint' }, formatUnavailableReason(settingsData.unavailableReasonCode, settingsData.unavailableReason))
                : h('div', { className: 'xxg-list' },
                  h('label', { className: 'xxg-switch' },
                    h('input', {
                      type: 'checkbox',
                      role: 'switch',
                      'aria-checked': settingsDraft.autostartEnabled,
                      disabled: supportedScopes.length === 0,
                      checked: settingsDraft.autostartEnabled,
                      onChange: e => setSettingsDraft(prev => ({ ...prev, autostartEnabled: e.target.checked })),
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
                          onChange: e => setSettingsDraft(prev => ({ ...prev, autostartScope: e.target.value, crashRecovery: 'none' })),
                        }, supportedScopes.map(sc => h('option', { key: sc, value: sc }, sc === 'boot' ? t('settings.scopeBoot') : t('settings.scopeLogin')))),
                      ),
                      osRecoverySupported
                        ? h('div', { className: 'xxg-field' },
                          h('label', { className: 'xxg-label' }, t('settings.crashRecovery')),
                          h('select', {
                            className: 'xxg-select',
                            value: settingsDraft.crashRecovery,
                            onChange: e => setSettingsDraft(prev => ({ ...prev, crashRecovery: e.target.value })),
                          },
                            h('option', { value: 'none' }, t('settings.recoveryNone')),
                            h('option', { value: 'os-managed' }, t('settings.recoveryOs')),
                          ),
                        )
                        : null,
                    )
                    : null,
                  (recoveryInfo?.noteKey || recoveryInfo?.note)
                    ? h('p', { className: 'xxg-hint' }, (() => {
                      if (recoveryInfo?.noteKey) {
                        const k = `settings.recoveryNote.${recoveryInfo.noteKey}`
                        const tr = t(k)
                        if (tr && tr !== k) return tr
                      }
                      return recoveryInfo?.note ?? ''
                    })())
                    : null,
                ),
            ),

            h('div', { className: 'xxg-card' },
              h('h3', { className: 'xxg-cardTitle' }, t('settings.backupLogTitle')),
              h('p', { className: 'xxg-hint' }, t('settings.autoUpgradeNote')),
              settingsData.standaloneManagerAvailable
                ? h('label', { className: 'xxg-switch' },
                  h('input', {
                    type: 'checkbox',
                    role: 'switch',
                    'aria-checked': settingsDraft.autoUpgradePlugins,
                    checked: settingsDraft.autoUpgradePlugins,
                    onChange: e => setSettingsDraft(prev => ({ ...prev, autoUpgradePlugins: e.target.checked })),
                  }),
                  h('span', null, t('settings.autoUpgradePlugins')),
                )
                : null,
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
                      onChange: e => setSettingsDraft(prev => ({ ...prev, backupRetentionCount: Number(e.target.value) })),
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
                      onChange: e => setSettingsDraft(prev => ({ ...prev, logRetentionLines: Number(e.target.value) })),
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
                    onChange: e => setSettingsDraft(prev => ({ ...prev, redactPathsInReports: e.target.checked })),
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
                  onChange: e => setSettingsDraft(prev => ({ ...prev, allowPartialAliases: e.target.checked })),
                }),
                h('span', null, t('settings.allowPartialAliases')),
              ),
              h('label', { className: 'xxg-switch' },
                h('input', {
                  type: 'checkbox',
                  role: 'switch',
                  'aria-checked': settingsDraft.showImChannelDisclaimer,
                  checked: settingsDraft.showImChannelDisclaimer,
                  onChange: e => setSettingsDraft(prev => ({ ...prev, showImChannelDisclaimer: e.target.checked })),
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
                  if (!dirty.any) {
                    setNotice({ tone: 'ok', text: t('settings.noChanges') })
                    return
                  }
                  if (dirty.managerSettings) {
                    const bRet = Number(settingsDraft.backupRetentionCount)
                    const lRet = Number(settingsDraft.logRetentionLines)
                    if (!Number.isInteger(bRet) || bRet < 1 || bRet > 100) {
                      setNotice({ tone: 'err', text: t('settings.invalidBackupRetention') })
                      return
                    }
                    if (!Number.isInteger(lRet) || lRet < 50 || lRet > 10000) {
                      setNotice({ tone: 'err', text: t('settings.invalidLogRetention') })
                      return
                    }
                  }
                  // 03: Submit ONLY the settings group(s) the user actually modified!
                  const payload = {}
                  if (dirty.commandPreferences) {
                    payload.commandPreferences = {
                      allowPartialAliases: settingsDraft.allowPartialAliases,
                      showImChannelDisclaimer: settingsDraft.showImChannelDisclaimer,
                    }
                  }
                  if (settingsData.standaloneManagerAvailable && dirty.managerSettings) {
                    payload.managerSettings = {
                      autoUpgradePlugins: settingsDraft.autoUpgradePlugins,
                      backupRetentionCount: Number(settingsDraft.backupRetentionCount),
                      logRetentionLines: Number(settingsDraft.logRetentionLines),
                      redactPathsInReports: settingsDraft.redactPathsInReports,
                    }
                  }
                  if (settingsData.standaloneManagerAvailable && dirty.autostart) {
                    payload.autostartPolicy = {
                      enabled: settingsDraft.autostartEnabled,
                      scope: settingsDraft.autostartScope,
                      crashRecovery: osRecoverySupported ? settingsDraft.crashRecovery : 'none',
                    }
                    payload.dryRun = false
                  }
                  setBusy(true)
                  const res = await rpc('saveSettings', payload)
                  setBusy(false)
                  if (!res.ok) {
                    if (res.partialSuccess) {
                      const savedText = (res.succeededGroups ?? []).map(g => labelEnum('settings.group', g)).join(', ')
                      const failedText = (res.failedGroups ?? []).map(f => labelEnum('settings.group', f.group)).join(', ')
                      setNotice({
                        tone: 'err',
                        text: tf('settings.partialSave', {
                          saved: savedText,
                          failed: failedText,
                          reason: formatRpcError(res),
                        }),
                      })
                      await loadSettings({ preserveDirty: true })
                    } else {
                      setNotice({ tone: 'err', text: formatRpcError(res) })
                    }
                  } else {
                    setNotice({ tone: 'ok', text: t('settings.saved') })
                    await loadSettings({ preserveDirty: false })
                  }
                },
              }, t('save')),
              dirty.any
                ? h('button', {
                  type: 'button',
                  className: 'xxg-btn',
                  disabled: busy,
                  onClick: () => { if (settingsBaseline) setSettingsDraft({ ...settingsBaseline }) },
                }, t('settings.discardChanges'))
                : null,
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
