# 小星 Bot 命令贡献接口规范 V1（`xiaoxingCommands`）

版本：`Protocol v1`（`PROTOCOL_VERSION = 1`） · 适用宿主：DeepSeek Harness `^0.3.0-rc.4`（`@deepseek-ai/dsh-commands`）

> 核心原则：**业务插件拥有业务，网关拥有注册，DSH 拥有发现和执行。**
> 网关不另造命令解析器、不截获普通聊天文本、不修改 IM 插件。无网关时业务插件原有功能正常，仅托管斜杠命令不可用；不做「直接注册 / 网关注册」双模式切换。

---

## 1. 发现、依赖与加载顺序

网关在 Host 侧通过 Cordis 提供可选服务 `xiaoxingCommands`，并在初始化完成后派发事件 `xiaoxing-commands/ready`（载荷 `{ protocolVersion: 1, service }`）。

- **服务键**：`xiaoxingCommands`（包内亦导出 `@xiaoxing/gateway/commands` 提供协议常量与校验工具）
- **不要把 `xiaoxingCommands` 写进业务插件的强依赖 `inject`**，否则卸载网关会导致业务插件无法启动。
- **推荐订阅方式（同时覆盖业务插件先加载、后加载、服务缺失、网关重载）**：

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

  // 情况 A：网关已先加载
  const existing = ctx.get('xiaoxingCommands')
  if (existing) bindGatewayCommands(existing)

  // 情况 B：网关后加载或重载后重新就绪
  ctx.effect(() => ctx.on('xiaoxing-commands/ready', ({ service }) => {
    bindGatewayCommands(service)
  }), 'example-plugin.gateway-commands-ready')

  // 业务插件卸载或禁用时释放
  ctx.effect(() => () => {
    releaseCommands?.()
    releaseCommands = null
  }, 'example-plugin.gateway-commands-cleanup')
}
```

### 提供者上下文校验与防冒认

- `contribute(providerCtx, definition)` / `contribute(providerCtx, pluginId, definition)` 要求 `providerCtx` 为真实 Host Cordis 上下文（必须持有 `ctx.effect` 函数）。
- 若 `providerCtx.fiber?.entry?.name`（或 `fiber.runtime.name`）存在且为合法包名，网关强制校验 `pluginId` 与之一致；企图冒认其他插件会直接抛出 `IMPERSONATION_DENIED`。
- 前端 Remote RPC 严格禁止提交命令代码或处理器函数（`FRONTEND_FORBIDDEN`）。

---

## 2. 命令定义 Schema 与身份映射

### 2.1 稳定身份与原生映射

| 标识 | 格式 | 用途 |
|---|---|---|
| 配置键 (`commandKey`) | `<pluginId>:<id>` | Profile 级持久化配置主键，不随用户改名或显示名变化 |
| 主命令 `definitionId` | `xiaoxing:<pluginId>:<id>` | 注册到 DSH 原生 `ctx.commands` 的稳定身份 |
| 别名 `definitionId` | `xiaoxing:<pluginId>:<id>@<alias>` | 纯别名在原生 `ctx.commands` 中的可追踪身份 |

### 2.2 字段契约（Protocol v1）

| 字段 | 类型 | 必填 | 默认值 | 规则与限制 |
|---|---|---|---|---|
| `id` | `string` | 是 | — | 匹配 `/^[a-z][a-z0-9._-]{0,63}$/u`，插件内唯一 |
| `name` | `string` | 是 | — | 不带 `/`；匹配 `/^[a-z][a-z0-9_-]*$/u`，最长 32 字符，不可含空白 |
| `description` | `string` | 是 | — | 非空字符串，最长 240 字符（支持中文） |
| `category` | `string` | 否 | `'general'` | 匹配 `/^[a-z][a-z0-9_-]{0,31}$/u` |
| `defaultEnabled` | `boolean` | 否 | `true` | 无用户覆盖时是否默认注册到 DSH |
| `aliases` | `string[]` | 否 | `[]` | 最多 8 个；每项必须符合 `name` 规则，不可与主名重复，**不可带空格或预填参数** |
| `input` | `{ hint: string, attachments?: boolean }` | 否 | `undefined` | `hint` 非空且 <= 120 字符；`attachments` 为 `true` 时方允许原生附件准入 |
| `recordInput` | `boolean` | 否 | `!sensitive` | 透传原生 `recordInput`；`false` 时 `command/run` 日志不记录参数 |
| `sensitive` | `boolean` | 否 | `false` | 为 `true` 时强制将 `recordInput` 设为 `false` 并记录告警 |
| `handler` | `(invocation) => CommandResult \| Promise<CommandResult>` | 是 | — | 原生处理器；收到 `{ commandId, agent, rawInput, attachments, signal }` |

- **未知字段前向兼容**：贡献对象包含 Protocol v1 之外的未知字段时，网关会剥离该字段并记录非致命 `warnings`，不破坏新插件向旧网关的降级兼容。
- **不支持预填参数快捷命令**：例如 `aliases: ['xstatus --json']` 会因包含空白被直接拒绝（`INVALID_COMMAND_NAME`）。别名始终调用同一 `handler`。

---

## 3. 生命周期与状态语义

### 3.1 API 列表

- `contribute(providerCtx, [pluginId,] definition) => () => void`：注册单条命令，返回幂等注销函数。重复 `commandKey` 抛出 `DUPLICATE_COMMAND_ID`。
- `contributeMany(providerCtx, [pluginId,] definitions) => () => void`：原子批量注册；若任意一条校验失败，已注册的前置条目全部回滚，零残留。
- `updateContribution(providerCtx, [pluginId,] definition) => CommandView`：仅原贡献上下文可更新；校验通过后原子替换，不遗留旧别名。
- `configureCommand(commandKey, { enabled?, name?, aliases?, allowPartialAliases? })`：更新用户配置并同步到原生注册表。
- `configureCommandsBatch(items)`：批量更新并返回逐条结果 `{ ok, succeeded, failed, results }`。
- `resetCommandConfig(commandKey)`：清除用户显式覆盖，立即恢复跟随插件声明默认值。
- `pruneOrphanOverride(commandKey)`：显式清理已卸载插件遗留的保存偏好（不会在卸载时自动删除）。
- `listCommands(filter)` / `getCommandView(commandKey)` / `inspectConflicts()`：查询托管命令、冲突与遮蔽视图。
- `rebuildManagedRegistrations()`：仅重建网关自身持有的原生定义，不触碰 DSH 内置或第三方命令。

### 3.2 状态区分

每条命令同时暴露两个独立状态：

- **`contributionState`（贡献是否被网关接收）**：`'accepted'` | `'unloaded'`
- **`registrationState`（原生 DSH 注册是否生效）**：
  - `'active'`：主名与全部有效别名均已注册到原生 `ctx.commands`
  - `'partially_active'`：主名已生效，部分别名因冲突被跳过
  - `'disabled'`：插件默认关闭或被用户禁用
  - `'conflict'`：主名与已有原生命令或其他网关命令冲突，未注册
  - `'native_unavailable'`：当前 Profile 未组合原生 `commands` 服务（例如无 UI / Headless Profile）

### 3.3 卸载与重载保证

- 网关在 `providerCtx.effect(...)` 与网关自身 `dispose()` 上双重持有所有真实原生 `disposer`。
- 业务插件禁用/卸载或网关重载时，所属主命令与全部别名立即从 `ctx.commands` 注销，**零残留、不重复注册**；用户持久化偏好保存在 Profile 配置中，插件重新加载后自动恢复。

---

## 4. 用户配置持久化（按 Profile 隔离）

- 路径：`<dataDir>/profiles/<sanitizedProfile>/commands.json`（例如 `$DSH_HOME/xiaoxing/gateway/profiles/web/commands.json`）。
- 不同 Profile（如 `web` 与 `desktop`）配置完全隔离。
- 仅保存用户显式覆盖项（`enabled`、`name`、`aliases`）与偏好（`allowPartialAliases`、`showImChannelDisclaimer`），**绝不持久化函数或处理器引用**。

---

## 5. 冲突处理、Agent 局部遮蔽与渠道限制

1. **绝不覆盖或注销非网关命令**：DSH 内置命令（如 `goal`、`plan`、`feedback`、`compact`、`permission`、`export`）和第三方插件直接注册的原生命令永远不会被网关覆盖或注销。
2. **重命名原子保护**：主名重命名在销毁旧句柄前先预检目标名是否合法且无冲突；若目标名冲突，拒绝变更并保留原可用定义。
3. **部分别名冲突**：
   - `allowPartialAliases: true`（默认）：主名与不冲突别名生效，冲突别名记录到 `conflicts[]`，状态置为 `partially_active`。
   - `allowPartialAliases: false`：任一别名冲突即整体拒绝，原状态不变。
4. **Agent 局部遮蔽**：网关遍历 `ctx.agents.list()` 调用 `ctx.commands.find(agent, activeName)`，若某 Agent 的有效 `definitionId` 不等于网关定义，报告 `agentShadows`（区分于全局冲突）。
5. **第三方 IM 本地拦截（不可探知）**：参考实现（如 IM Connect）会在委托给原生 `commands.execute()` 前先截获自有命令名；网关无法探知第三方 IM 的私有拦截表，并在 API、`/xcommands` 和设置页中显式提示。

---

## 6. 调用边界、安全与错误脱敏

- **参数与附件**：`rawInput` 原样保留分隔空白；附件准入完全交给原生 `CommandRuntime` 校验（未声明 `input.attachments: true` 时原生层直接返回错误，不进入 `handler`）。
- **取消语义**：若 `signal.aborted` 为 `true`，网关原样向上抛出取消错误，保留原生 `command/done` 取消记录。
- **权限边界**：原生 `CommandInvocation` **不携带可信 IM 发送者身份**，不可把 `agent` 等同于主人；业务插件不得仅凭命令名放行敏感操作。网关自身也不通过普通斜杠命令暴露宿主控制、插件安装、密钥或完整诊断。
- **错误脱敏**：处理器抛出未捕获异常或返回文本时，网关自动通过脱敏规则过滤 API Key、Bearer Token、URL Launch Token、密码、PEM 私钥等敏感模式，再返回规范 `{ kind: 'error', text }`。

---

## 7. 接入示例（独立示例，不修改现有兄弟插件）

### 7.1 最小注册与注销

```js
const dispose = ctx.get('xiaoxingCommands')?.contribute(ctx, '@xiaoxing/demo', {
  id: 'ping',
  name: 'xping',
  description: '返回连通性确认',
  handler: () => ({ kind: 'success', text: 'pong' }),
})
// 需要提前注销时调用（幂等）：
dispose?.()
```

### 7.2 可选参数与纯别名

```js
ctx.get('xiaoxingCommands')?.contribute(ctx, '@xiaoxing/demo', {
  id: 'echo',
  name: 'xecho',
  aliases: ['xe'],
  description: '回显输入文本',
  input: { hint: '[text]' },
  handler: ({ rawInput }) => {
    const text = rawInput.trim()
    return { kind: 'success', text: text || '(空输入)' }
  },
})
```

### 7.3 异步取消与敏感输入控制

```js
ctx.get('xiaoxingCommands')?.contribute(ctx, '@xiaoxing/demo', {
  id: 'verify',
  name: 'xverify',
  description: '执行可取消的异步检查（不记录输入参数）',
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

### 7.4 错误返回

```js
ctx.get('xiaoxingCommands')?.contribute(ctx, '@xiaoxing/demo', {
  id: 'lookup',
  name: 'xlookup',
  description: '按编号查询条目',
  input: { hint: '<id>' },
  handler: ({ rawInput }) => {
    const id = rawInput.trim()
    if (!id) return { kind: 'error', text: '用法：/xlookup <id>' }
    return { kind: 'success', text: `已找到条目 ${id}` }
  },
})
```

---

## 8. 网关内置只读命令

`@xiaoxing/gateway` 自身通过 Protocol v1 注册两条只读命令用于开箱验证：

- `/xstatus`（key: `@xiaoxing/gateway:status`）：显示当前实例名称/形态/Profile、DSH 只读版本、健康状态、独立管理器可用性与托管命令统计；不含密钥、凭据或完整诊断转储。
- `/xcommands [all|active|disabled|conflict|关键词]`（key: `@xiaoxing/gateway:commands`）：列出网关托管的原生命令、别名、来源插件与生效/冲突状态，并附带第三方 IM 本地拦截提示。
