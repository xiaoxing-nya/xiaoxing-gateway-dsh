/**
 * Built-in read-only slash commands contributed by `@xiaoxing/gateway` itself
 * through the Protocol v1 `xiaoxingCommands` service.
 *
 * Security boundary:
 * - Read-only only; never exposes host control, plugin installation, secrets, or full diagnostic dumps.
 * - Safe to invoke on any interactive surface including IM adapters because no privileged side effect exists.
 *
 * @module @xiaoxing/gateway/lib/commands/builtin-commands
 */

export const GATEWAY_PLUGIN_ID = '@xiaoxing/gateway'

/**
 * Register `/xstatus` and `/xcommands` through `xiaoxingCommands`.
 *
 * @param {{
 *   providerCtx: object,
 *   commandsService: import('./registry.js').XiaoxingCommandsService,
 *   getOverviewSummary: () => Promise<object> | object,
 * }} options
 * @returns {() => void} disposer
 */
export function registerBuiltinGatewayCommands({ providerCtx, commandsService, getOverviewSummary }) {
  return commandsService.contributeMany(providerCtx, GATEWAY_PLUGIN_ID, [
    {
      id: 'status',
      name: 'xstatus',
      description: 'Show read-only status overview and command statistics for the current Xiaoxing gateway instance.',
      localizedDescription: {
        en: 'Show read-only status overview and command statistics for the current Xiaoxing gateway instance (no secrets or raw dumps).',
        zh: '显示当前小星网关实例的只读运行概览与命令统计（不含密钥与敏感诊断）',
      },
      category: 'status',
      defaultEnabled: true,
      aliases: [],
      recordInput: true,
      sensitive: false,
      async handler({ signal }) {
        if (signal?.aborted) throw new Error('command aborted')
        const summary = await getOverviewSummary()
        const lines = [
          `小星网关状态（只读）`,
          `- 实例: ${summary.instanceName ?? '当前实例'} (${summary.mode ?? 'unknown'} / profile=${summary.profile ?? 'unknown'})`,
          `- DSH 版本: ${summary.dshVersion ?? 'unknown'}`,
          `- 健康状态: ${summary.healthState ?? 'unknown'} (期望: ${summary.desiredState ?? 'unknown'})`,
          `- 独立管理器: ${summary.standaloneManagerAvailable ? '已就绪' : '未配置（仅命令与只读诊断可用）'}`,
          `- 托管命令: 共 ${summary.commands?.total ?? 0} 条，生效 ${summary.commands?.active ?? 0}，禁用 ${summary.commands?.disabled ?? 0}，冲突 ${summary.commands?.conflicts ?? 0}`,
        ]
        if (summary.suitePlugins) {
          lines.push(`- 小星插件: 已识别 ${summary.suitePlugins.total} 个，运行中 ${summary.suitePlugins.active} 个`)
        }
        return { kind: 'success', text: lines.join('\n') }
      },
    },
    {
      id: 'commands',
      name: 'xcommands',
      description: 'List gateway-managed native slash commands, aliases, and registration status.',
      localizedDescription: {
        en: 'List gateway-managed native slash commands, aliases, and active status; filter by keyword or status.',
        zh: '列出小星网关托管的原生命令、别名与生效状态，可按关键词或状态筛选',
      },
      category: 'general',
      defaultEnabled: true,
      aliases: [],
      input: { hint: '[all|active|disabled|conflict|关键词]' },
      recordInput: true,
      sensitive: false,
      handler({ rawInput, signal }) {
        if (signal?.aborted) throw new Error('command aborted')
        const query = typeof rawInput === 'string' ? rawInput.trim() : ''
        const statusKeywords = new Set(['all', 'active', 'disabled', 'conflict', 'partially_active'])
        const filter = statusKeywords.has(query.toLowerCase())
          ? { status: query.toLowerCase() }
          : (query ? { search: query } : {})
        const list = commandsService.listCommands(filter)
        if (list.length === 0) {
          return {
            kind: 'success',
            text: query
              ? `未找到匹配 "${query}" 的网关托管命令。`
              : '当前没有网关托管命令。',
          }
        }
        const lines = [`小星网关托管命令（共 ${list.length} 条，Profile: ${commandsService.profile}）：`]
        for (const cmd of list) {
          const primary = cmd.effectiveName ? `/${cmd.effectiveName}` : '(未命名)'
          const aliasText = cmd.effectiveAliases.length > 0
            ? ` [别名: ${cmd.effectiveAliases.map(a => `/${a}`).join(', ')}]`
            : ''
          const statusText = cmd.registrationState
          const conflictNote = cmd.conflicts.length > 0
            ? ` · 冲突: ${cmd.conflicts.map(c => `/${c.name}`).join(', ')}`
            : ''
          const shadowNote = cmd.agentShadows.length > 0
            ? ` · 局部遮蔽(${cmd.agentShadows.length})`
            : ''
          lines.push(`- ${primary}${aliasText} (${statusText}${conflictNote}${shadowNote}) — ${cmd.description || cmd.commandKey} [${cmd.pluginId}]`)
        }
        lines.push('提示：第三方 IM 渠道可能先拦截其自有命令名；修改命令配置请前往「设置 → 小星网关 → 自定义命令」。')
        return { kind: 'success', text: lines.join('\n') }
      },
    },
  ])
}
