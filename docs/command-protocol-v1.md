# 小星 Bot 命令贡献接口规范 V1（`xiaoxingCommands`）

版本：`Protocol v1`（`PROTOCOL_VERSION = 1`） · 适用宿主：DeepSeek Harness `^0.3.0-rc.4`（`@deepseek-ai/dsh-commands`）

> **核心原则**：业务插件拥有业务逻辑，网关拥有注册与配置，DSH 拥有发现与执行。网关不截获普通聊天文本，不修改 IM 插件；无网关时业务插件核心功能仍正常运行，仅托管斜杠命令不可用。

---

## 1. 发现、依赖与防冒认

网关在 Host 侧通过 Cordis 提供可选服务 `xiaoxingCommands`（包内导出 `@xiaoxing/gateway/commands` 提供常量与校验函数），初始化完成后派发事件 `xiaoxing-commands/ready`（载荷 `{ protocolVersion: 1, service }`），变更时派发 `xiaoxing-commands/changed`。

- **不要**将 `xiaoxingCommands` 写入业务插件的强依赖 `inject`，否则卸载网关会阻断业务插件启动。
- **推荐订阅模板**（同时覆盖网关先加载、后加载、缺失与重载）：

```js
export function apply(ctx) {
  let releaseCommands = null

  function bindGatewayCommands(gatewayCommands) {
    if (!gatewayCommands || gatewayCommands.protocolVersion !== 1) return
    releaseCommands?.()
    releaseCommands = gatewayCommands.contributeMany(ctx, '@xiaoxing/example-plugin', [
      // 命令定义数组
    ])
  }

  const existing = ctx.get('xiaoxingCommands')
  if (existing) bindGatewayCommands(existing)

  ctx.effect(() => ctx.on('xiaoxing-commands/ready', ({ service }) => {
    bindGatewayCommands(service)
  }), 'example-plugin.gateway-commands-ready')

  ctx.effect(() => () => {
    releaseCommands?.()
    releaseCommands = null
  }, 'example-plugin.gateway-commands-cleanup')
}
```

### 提供者校验

- `providerCtx` 必须是持有 `ctx.effect` 函数的真实 Host Cordis 上下文。
- 网关通过 `fiber.entry?.name` / `fiber.runtime?.name` 读取身份（避免触发 Cordis 4.2 严格 Proxy 对未注入顶层属性的报错）；若存在合法包名，则强制校验 `pluginId` 与之一致，冒认抛出 `IMPERSONATION_DENIED`。
- 前端 Remote RPC 严禁提交处理器函数或脚本代码（`FRONTEND_FORBIDDEN`）。

---

## 2. 身份映射与字段契约

| 标识 | 格式 | 用途 |
|---|---|---|
| 配置键 (`commandKey`) | `<pluginId>:<id>` | Profile 级持久化主键，不随用户改名变化 |
| 主命令 `definitionId` | `xiaoxing:<pluginId>:<id>` | 注册到 DSH 原生 `ctx.commands` 的稳定身份 |
| 别名 `definitionId` | `xiaoxing:<pluginId>:<id>@<alias>` | 纯别名在原生 `ctx.commands` 中的可追踪身份 |

| 字段 | 类型 | 必填 | 默认值 | 规则与限制 |
|---|---|---|---|---|
| `id` | `string` | 是 | — | 匹配 `/^[a-z][a-z0-9._-]{0,63}$/u`，插件内唯一 |
| `name` | `string` | 是 | — | 不带 `/`、无空白；匹配 `/^[a-z][a-z0-9_-]*$/u`，最长 32 字符 |
| `description` | `string` | 是 | — | 非空字符串，最长 240 字符 |
| `localizedDescription` | `Record<string, string>` | 否 | `undefined` | 按语言标签提供描述（如 `{ en, zh }`），单项非空且 <= 240 字符 |
| `category` | `string` | 否 | `'general'` | 匹配 `/^[a-z][a-z0-9_-]{0,31}$/u` |
| `defaultEnabled` | `boolean` | 否 | `true` | 无用户覆盖时是否默认注册 |
| `aliases` | `string[]` | 否 | `[]` | 最多 8 个；符合 `name` 规则且不与主名重复；**不支持空白或预填参数**（别名始终调用同一 `handler`） |
| `input` | `{ hint: string, attachments?: boolean }` | 否 | `undefined` | `hint` 非空且 <= 120 字符；`attachments: true` 才允许原生附件准入 |
| `recordInput` | `boolean` | 否 | `!sensitive` | 透传原生 `recordInput`；`false` 时 `command/run` 日志不记录参数 |
| `sensitive` | `boolean` | 否 | `false` | 为 `true` 时强制 `recordInput = false` 并记录告警 |
| `handler` | `(invocation) => CommandResult \| Promise<CommandResult>` | 是 | — | 由原生层传入 `invocation`（含 `commandId`、`agent`、`rawInput`、`attachments`、`signal`） |

未知字段会被剥离并记录非致命 `warnings`，保证新插件向旧网关的前向兼容。

---

## 3. 服务 API 与状态语义

### 3.1 方法列表

- `contribute(providerCtx, [pluginId,] definition) => () => void`：注册单条命令，重复 `commandKey` 抛 `DUPLICATE_COMMAND_ID`。
- `contributeMany(providerCtx, [pluginId,] definitions) => () => void`：原子批量注册，任意一条失败则整批回滚。
- `updateContribution(providerCtx, [pluginId,] definition) => CommandView`：仅原贡献上下文可原子更新，不遗留旧别名。
- `configureCommand(commandKey, { enabled?, name?, aliases?, allowPartialAliases? })`：更新用户覆盖并同步到原生注册表（`enabled`/`name`/`aliases` 传 `null` 可清除对应覆盖）。
- `configureCommandsBatch(items)`：逐条应用并返回 `{ ok, succeeded, failed, results }`。
- `resetCommandConfig(commandKey)`：清除全部显式覆盖，恢复插件默认值。
- `pruneOrphanOverride(commandKey)`：显式清理已卸载插件遗留的保存偏好（卸载时不会自动删除）。
- `listCommands({ pluginId?, status?, search? })`：查询托管命令与保留的孤儿覆盖；`status: 'conflict'` 同时匹配全局冲突与局部遮蔽；`search` 自动忽略前导 `/`。
- `getCommandView(commandKey)` / `inspectConflicts()` / `rebuildManagedRegistrations()`：查询单条视图、冲突与遮蔽，或仅重建网关自身持有的原生定义。

### 3.2 状态字段

- **`contributionState`**：`'accepted'` | `'unloaded'`
- **`registrationState`**：
  - `'active'`：主名与全部有效别名已注册
  - `'partially_active'`：主名已生效，部分别名因冲突被跳过
  - `'disabled'`：插件默认关闭或被用户禁用
  - `'conflict'`：主名冲突，未注册
  - `'native_unavailable'`：当前 Profile 未组合原生 `commands` 服务

网关在 `providerCtx.effect(...)` 与自身 `dispose()` 上双重持有原生 `disposer`，确保禁用、卸载或重载时零残留、不重复注册；用户覆盖按 Profile 保留，重载后自动恢复。

---

## 4. 配置持久化、冲突处理与安全边界

- **持久化路径**：`<dataDir>/profiles/<sanitizedProfile>/commands.json`（按 Profile 隔离）。仅保存用户覆盖项（`enabled`、`name`、`aliases`）与偏好（`preferences.allowPartialAliases`、`preferences.showImChannelDisclaimer`，默认均为 `true`），绝不保存函数引用。
- **不覆盖非网关命令**：DSH 内置命令与第三方插件直接注册的原生命令永远不会被覆盖或注销。
- **重命名与别名冲突**：主名重命名先预检目标名，冲突则拒绝并保留原注册。别名冲突在 `allowPartialAliases: true` 时跳过冲突别名并标 `partially_active`，为 `false` 时整体拒绝。
- **Agent 局部遮蔽**：遍历 `ctx.agents.list()` 对比 `ctx.commands.find(agent, activeName)`，若有效 `definitionId` 不等于网关定义则报告 `agentShadows`。
- **第三方 IM 本地拦截**：部分 IM 插件会在调用原生 `commands.execute()` 前截获自有命令名；网关无法探知其私有拦截表，并在 API、`/xcommands` 与设置页明确提示。
- **调用与安全**：`rawInput` 保留原空白；附件准入交由原生 `CommandRuntime` 校验；`signal.aborted` 原样抛出以保留取消记录；异常与返回文本自动脱敏（API Key、Token、URL Launch Token、密码、PEM 私钥等）。原生 `CommandInvocation` **不携带可信 IM 发送者身份**，业务插件不得仅凭命令名放行敏感操作。

---

## 5. 接入示例

### 5.1 最小注册与注销

```js
const dispose = ctx.get('xiaoxingCommands')?.contribute(ctx, '@xiaoxing/demo', {
  id: 'ping',
  name: 'xping',
  description: '返回连通性确认',
  handler: () => ({ kind: 'success', text: 'pong' }),
})
dispose?.()
```

### 5.2 可选参数与纯别名

```js
ctx.get('xiaoxingCommands')?.contribute(ctx, '@xiaoxing/demo', {
  id: 'echo',
  name: 'xecho',
  aliases: ['xe'],
  description: '回显输入文本',
  input: { hint: '[text]' },
  handler: ({ rawInput }) => ({ kind: 'success', text: rawInput.trim() || '(空输入)' }),
})
```

### 5.3 异步取消与敏感输入

```js
ctx.get('xiaoxingCommands')?.contribute(ctx, '@xiaoxing/demo', {
  id: 'verify',
  name: 'xverify',
  description: '可取消的异步检查（不记录输入参数）',
  sensitive: true, // 自动强制 recordInput: false
  async handler({ signal }) {
    if (signal.aborted) throw signal.reason ?? new Error('aborted')
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 100)
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
    })
    return { kind: 'success', text: '检查完成' }
  },
})
```

### 5.4 错误返回

```js
ctx.get('xiaoxingCommands')?.contribute(ctx, '@xiaoxing/demo', {
  id: 'lookup',
  name: 'xlookup',
  description: '按编号查询条目',
  input: { hint: '<id>' },
  handler: ({ rawInput }) => {
    const id = rawInput.trim()
    return id ? { kind: 'success', text: `已找到条目 ${id}` } : { kind: 'error', text: '用法：/xlookup <id>' }
  },
})
```

---

## 6. 内置只读命令

- `/xstatus`（`@xiaoxing/gateway:status`）：显示当前实例名称/形态/Profile、只读 DSH 版本、健康状态、独立管理器可用性、托管命令与小星插件统计；不含密钥或完整诊断转储。
- `/xcommands [all|active|disabled|conflict|partially_active|关键词]`（`@xiaoxing/gateway:commands`）：列出托管命令、别名、来源插件与生效/冲突状态，并附带第三方 IM 本地拦截提示。
