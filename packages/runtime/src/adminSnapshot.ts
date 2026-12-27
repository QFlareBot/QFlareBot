/**
 * 运行状态、快照与插件运行时配置端点：
 * - GET /admin/status
 * - GET / PUT / PATCH /admin/snapshot
 * - PATCH /admin/plugins/:name, POST /admin/plugins/:name/bridge
 * - GET /admin/tools, PUT /admin/tools/policy
 * - PUT /admin/services/:name
 */
import { validateToolValue, type PluginToolPolicy } from '@qqbot/sdk'
import type { AdminDeps } from './admin.js'
import { dependentsOf, knownManifests } from './adminManifest.js'
import { issueBridge, type AuthResult } from './auth.js'
import { aliasRows, checkAliases } from './commandAliases.js'
import { effectiveCommandPrefixes } from './commandPrefixes.js'
import { sameValue, validateConfig, withConfigDefaults } from './configSchema.js'
import { maskSecrets, restoreSecrets } from './configSecrets.js'
import { error, isPlainObject, json, readJson } from './http.js'
import { dispatchStats } from './logs.js'
import { listManifestPluginRecords, type ManifestPluginRecord } from './manifestStore.js'
import { isHttpsOrigin } from './publicUrl.js'
import type { PluginRegistry } from './registry.js'
import type { RequestScope } from './scope.js'
import { serviceOverview } from './services.js'
import { botFromSecrets, profileOf, readSnapshot, writeSnapshot } from './store.js'
import type { GroupScope, PluginState, Snapshot } from './types.js'

/**
 * 校验并整理 PATCH 里的 groups：null 表示恢复所有群，返回 undefined 表示格式不对。
 * 群 ID 去掉首尾空白、去重、丢掉空串；deny 名单为空等于没设，直接清掉
 */
function normalizeGroups(value: unknown): GroupScope | null | undefined {
  if (value === null) return null
  const v = value as Partial<GroupScope> | undefined
  if (!v || (v.mode !== 'allow' && v.mode !== 'deny') || !Array.isArray(v.ids)) return undefined
  if (!v.ids.every((id) => typeof id === 'string')) return undefined
  const ids = [...new Set(v.ids.map((id) => id.trim()).filter(Boolean))]
  if (v.mode === 'deny' && ids.length === 0) return null
  return { mode: v.mode, ids }
}

/** PATCH /admin/snapshot 能改的顶层设置字段与各自的形状；plugins、bot、revision 不在其中 */
const SETTINGS_FIELDS: Record<string, (v: unknown) => boolean> = {
  safeMode: (v) => typeof v === 'boolean',
  logContent: (v) => typeof v === 'boolean',
  commandPrefixes: (v) => Array.isArray(v) && v.every((p) => typeof p === 'string'),
  admins: (v) => Array.isArray(v) && v.every((a) => typeof a === 'string'),
  permissionDeniedReply: (v) => typeof v === 'string',
  publicUrl: isHttpsOrigin,
}

/**
 * 把设置页的改动合并到最新快照上：只动请求里出现的字段，null 表示清掉（回到默认）。
 * 返回错误文案表示有字段不认识或形状不对，这时什么都不写。
 *
 * 以前设置页先 GET 整份快照、改几个字段再 PUT 回去，两次往返之间别处（插件详情页的 PATCH、另一个标签页）
 * 保存的东西会被这份旧快照整个盖掉。这里在 Worker 里读最新的再合并，竞争窗口缩到一次请求之内。
 */
function applySettingsPatch(current: Snapshot, patch: Record<string, unknown>): Snapshot | string {
  const next: Record<string, unknown> = { ...current }
  for (const [key, value] of Object.entries(patch)) {
    const valid = Object.hasOwn(SETTINGS_FIELDS, key) ? SETTINGS_FIELDS[key] : undefined
    if (!valid) return `不能用这个接口修改 ${key}`
    if (value === null) delete next[key]
    else if (valid(value)) next[key] = value
    else return `${key} 格式错误`
  }
  return next as unknown as Snapshot
}

/** 面板看到的插件配置：与处理器里的 ctx.config 同一个合并规则（升级后新增的配置项回落默认值） */
function mergedConfig(registry: PluginRegistry, snapshot: Snapshot, name: string): unknown {
  const manifest = registry.get(name)?.manifest
  if (!manifest) return snapshot.plugins[name]?.config
  return withConfigDefaults(snapshot.plugins[name]?.config, manifest.defaultConfig, manifest.configSchema) ?? manifest.defaultConfig
}

const REDACTED_UNKNOWN_CONFIG = '__qflare_redacted__'

/**
 * 整份快照里的 writeOnly 配置换成占位符（GET /admin/snapshot）。
 * 插件不在当前部署里（如未清数据卸载后留下的配置）时拿不到 configSchema，无法分辨哪些字段是 writeOnly，
 * 整块 config 脱敏为占位符，避免明文泄漏残留密钥；PUT /admin/snapshot 原样交回该占位符时还原当前快照里的真值。
 */
function maskSnapshot(registry: PluginRegistry, snapshot: Snapshot): Snapshot {
  const plugins = Object.fromEntries(
    Object.entries(snapshot.plugins).map(([name, state]) => {
      if (!state || state.config === undefined) return [name, state]
      const registered = registry.get(name)
      if (!registered) return [name, { ...state, config: REDACTED_UNKNOWN_CONFIG }]
      const schema = registered.manifest.configSchema
      return [name, schema ? { ...state, config: maskSecrets(schema, state.config) } : state]
    }),
  )
  return { ...snapshot, plugins }
}

/** PUT /admin/snapshot 交回来的快照：占位符按当前快照换回真值，整份覆盖也不会把密钥写成占位符 */
function restoreSnapshot(registry: PluginRegistry, incoming: Snapshot, current: Snapshot): Snapshot {
  const plugins = Object.fromEntries(
    Object.entries(incoming.plugins).map(([name, state]) => {
      if (!state || state.config === undefined) return [name, state]
      const registered = registry.get(name)
      if (!registered) {
        if (state.config !== REDACTED_UNKNOWN_CONFIG) return [name, state]
        const prev = current.plugins[name]
        if (prev && prev.config !== undefined) return [name, { ...state, config: prev.config }]
        const { config: _dropped, ...rest } = state
        return [name, rest]
      }
      const schema = registered.manifest.configSchema
      if (!schema) return [name, state]
      return [name, { ...state, config: restoreSecrets(schema, state.config, mergedConfig(registry, current, name)) }]
    }),
  )
  return { ...incoming, plugins }
}

function pluginRules(state?: PluginState) {
  return { priority: state?.priority ?? 0, groups: state?.groups ?? null, commandAliases: aliasRows(state?.commandAliases) }
}

export async function handleStatus(scope: RequestScope, deps: AdminDeps): Promise<Response> {
  const stats = await dispatchStats(scope.env, deps.options.fetchImpl, (p) => scope.execCtx.waitUntil(p))
  // 哪些插件是「装进来的」（D1 清单里有记录）：面板据此决定是否显示卸载入口。
  // 仓库内置插件卸载会被 404 挡掉，给个按钮只会误导。D1 读不到就降级为「都不可卸载」并留日志。
  let records: ManifestPluginRecord[] = []
  let d1Readable = !!scope.env.DB
  if (scope.env.DB) {
    records = await listManifestPluginRecords(scope.env.DB).catch((err: unknown) => {
      deps.logger.warn('读取已装插件清单失败，面板将不显示卸载入口', { error: (err as Error).message })
      d1Readable = false
      return []
    })
  }
  const installedNames = new Set(records.map((p) => p.name))
  const manifests = knownManifests(records, deps.registry)
  return json({
    ok: true,
    runtime: deps.runtimeVersion,
    frameworkBuild: deps.options.frameworkBuild,
    projection: deps.options.projection ?? null,
    bot: scope.bot
      ? {
          appId: scope.bot.appId,
          source: botFromSecrets(scope.env) ? 'secret' : 'kv',
          name: profileOf(scope.snapshot, scope.bot.appId)?.name ?? '',
        }
      : null,
    webhookPath: deps.options.webhookPath,
    bindings: { kv: true, d1: !!scope.env.DB, r2: !!scope.env.R2 },
    snapshot: {
      revision: scope.snapshot.revision,
      commandPrefixes: effectiveCommandPrefixes(scope.snapshot, deps.options.commandPrefixes),
      safeMode: scope.snapshot.safeMode ?? false,
      logContent: scope.snapshot.logContent ?? false,
    },
    stats,
    /** 所有有人提供的服务：提供者（按注册顺序）、面板上选了谁、现在由谁提供 */
    services: serviceOverview(deps.registry, scope.snapshot),
    plugins: deps.registry.all().map((p) => {
      const state = scope.snapshot.plugins[p.manifest.name]
      return {
        name: p.manifest.name,
        version: p.manifest.version,
        displayName: p.manifest.displayName ?? p.manifest.name,
        description: p.manifest.description ?? '',
        enabled: state?.enabled ?? true,
        ...pluginRules(state),
        // writeOnly 的值（密钥）不下发，换成占位符
        config: maskSecrets(p.manifest.configSchema, mergedConfig(deps.registry, scope.snapshot, p.manifest.name)) ?? null,
        // 面板拿它给字段做「恢复默认」；默认值里要是写了密钥，同样只给占位
        defaultConfig: maskSecrets(p.manifest.configSchema, p.manifest.defaultConfig) ?? null,
        configSchema: p.manifest.configSchema ?? null,
        permissions: p.manifest.permissions,
        error: p.error?.message ?? null,
        /** 来自 D1 清单（面板装进来的）才能卸载；仓库内置的改 qqbot.manifest.json 重新构建 */
        installed: installedNames.has(p.manifest.name),
        /** 线上这一份的出处（构建机写入）；老部署为 null */
        origin: p.origin ?? null,
        /** 已从 D1 清单移除、线上还在跑：卸载还没生效（重建中或构建失败）。以前这种状态会被误显示成「仓库内置插件」 */
        removing: d1Readable && p.origin?.from === 'd1' && !installedNames.has(p.manifest.name),
        depends: Object.keys(p.manifest.depends ?? {}),
        services: p.manifest.services ?? [],
        /** 卸载它会断掉的插件：它们依赖的服务只有它提供 */
        dependents: dependentsOf(p.manifest.name, manifests),
        commands: p.manifest.commands,
        ...(p.manifest.cards?.length ? { cards: p.manifest.cards } : {}),
        events: p.manifest.events.flatMap((e) => e.event),
        buttons: p.manifest.buttons.map((b) => b.id),
        cron: p.manifest.cron,
        routes: p.manifest.routes,
        ui: p.manifest.ui ?? null,
      }
    }),
  })
}

export async function handleGetSnapshot(scope: RequestScope, deps: AdminDeps): Promise<Response> {
  return json({ ok: true, snapshot: maskSnapshot(deps.registry, await readSnapshot(scope.env, true)) })
}

export async function handlePutSnapshot(request: Request, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  const body = await readJson<unknown>(request)
  if (!isPlainObject(body) || !isPlainObject(body.plugins)) return error('快照格式错误', 400)
  const current = await readSnapshot(scope.env, true)
  const next = await writeSnapshot(scope.env, {
    ...restoreSnapshot(deps.registry, body as unknown as Snapshot, current),
    revision: current.revision,
  })
  return json({ ok: true, snapshot: maskSnapshot(deps.registry, next) })
}

export async function handlePatchSnapshot(
  request: Request,
  scope: RequestScope,
  deps: AdminDeps,
  auth?: AuthResult,
): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(request)
  if (!isPlainObject(body)) return error('请求体格式错误', 400)
  const { expectedRevision, ...patch } = body
  if (auth && !auth.admin && 'admins' in patch) {
    return error('API 令牌无权修改 Bot 管理员名单', 403, 'admin_only')
  }
  const current = await readSnapshot(scope.env, true)
  // 可选的乐观锁：带了 expectedRevision 且快照已被别处改过就不写，让调用方重新读了再改
  if (typeof expectedRevision === 'number' && expectedRevision !== current.revision) {
    return json({ ok: false, error: '快照已被修改，请刷新后重试', revision: current.revision }, 409)
  }
  const merged = applySettingsPatch(current, patch)
  if (typeof merged === 'string') return error(merged, 400)
  const next = await writeSnapshot(scope.env, merged)
  return json({ ok: true, snapshot: maskSnapshot(deps.registry, next) })
}

export async function handlePatchPlugin(name: string, request: Request, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  const plugin = deps.registry.get(name)
  if (!plugin) return error(`插件不存在：${name}`, 404)
  const patch = await readJson<Partial<Omit<PluginState, 'groups'>> & { groups?: unknown; expectedRules?: unknown }>(request)
  if (!isPlainObject(patch)) return error('请求体格式错误', 400)
  const current = await readSnapshot(scope.env, true)
  const state: PluginState = { enabled: true, ...current.plugins[name] }
  // 只比较本次编辑的规则，其他插件和无关字段的更新不妨碍保存。
  if ('expectedRules' in patch) {
    const base = patch.expectedRules
    if (!isPlainObject(base)) return error('expectedRules 应为对象', 400)
    for (const [key, value] of Object.entries(pluginRules(state))) {
      if (key in patch && !sameValue(base[key], value)) {
        return error('运行规则已在别处修改，请核对后再保存', 409, 'plugin_rules_changed')
      }
    }
  }
  if ('config' in patch) {
    // 面板拿到的密钥是占位符，没改就原样交回来：先换回真值，再按 configSchema 校验——否则类型写错要等插件运行时才炸
    patch.config = restoreSecrets(plugin.manifest.configSchema, patch.config, mergedConfig(deps.registry, current, name))
    const fields = validateConfig(plugin.manifest.configSchema, patch.config)
    if (fields.length > 0) return json({ ok: false, error: '配置不符合 schema', fields }, 400)
  }
  const groups = 'groups' in patch ? normalizeGroups(patch.groups) : null
  if (groups === undefined) return error('groups 格式错误：应为 null 或 { mode: "allow" | "deny", ids: string[] }', 400)
  if ('priority' in patch && (typeof patch.priority !== 'number' || !Number.isInteger(patch.priority))) {
    return error('priority 格式错误：应为整数', 400)
  }
  if ('commandAliases' in patch) {
    const context = { registry: deps.registry, snapshot: current, commandPrefixes: deps.options.commandPrefixes }
    const checked = checkAliases(context, name, patch.commandAliases)
    if (checked.error) return error(checked.error, 400)
    if (checked.aliases.length) state.commandAliases = checked.aliases
    else delete state.commandAliases
  }
  if (typeof patch.enabled === 'boolean') state.enabled = patch.enabled
  if ('config' in patch) state.config = patch.config
  if (typeof patch.priority === 'number') state.priority = patch.priority
  if ('groups' in patch) {
    if (groups) state.groups = groups
    else delete state.groups
  }
  const next = await writeSnapshot(scope.env, { ...current, plugins: { ...current.plugins, [name]: state } })
  const view = state.config === undefined ? state : { ...state, config: maskSecrets(plugin.manifest.configSchema, state.config) }
  return json({ ok: true, plugin: name, state: view, revision: next.revision })
}

export async function handleIssuePluginBridge(name: string, token: string, deps: AdminDeps): Promise<Response> {
  if (!deps.registry.get(name)) return error(`插件不存在：${name}`, 404)
  return json({ ok: true, token: await issueBridge(token, name) })
}

export async function handleListTools(scope: RequestScope): Promise<Response> {
  const tools = await scope.contexts.tools.all()
  return json({
    ok: true,
    policy: scope.snapshot.toolPolicy ?? {},
    tools: tools.map((tool) => ({
      ...tool,
      available:
        !scope.snapshot.safeMode &&
        scope.snapshot.plugins[tool.owner]?.enabled !== false &&
        !scope.snapshot.toolPolicy?.disabled?.includes(tool.id),
    })),
  })
}

export async function handlePutToolsPolicy(request: Request, scope: RequestScope): Promise<Response> {
  const body = await readJson<PluginToolPolicy>(request)
  const names = {
    type: 'array',
    items: { type: 'string', minLength: 1 },
    maxItems: 1000,
    uniqueItems: true,
  }
  const problem = validateToolValue(
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        disabled: names,
        consumers: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            additionalProperties: false,
            properties: { enabled: { type: 'boolean' }, allow: names, deny: names },
          },
        },
      },
    },
    body,
  )
  if (problem || !body) return error(problem ?? '工具策略必须是对象', 400)
  const current = await readSnapshot(scope.env, true)
  const written = await writeSnapshot(scope.env, { ...current, toolPolicy: body })
  return json({ ok: true, policy: written.toolPolicy })
}

export async function handlePutServiceProvider(service: string, request: Request, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  const providers = deps.registry.providersOf(service)
  if (providers.length === 0) return error(`没有插件提供服务 ${service}`, 404)
  const body = await readJson<{ provider?: unknown }>(request)
  const provider = body?.provider
  if (provider !== null && (typeof provider !== 'string' || !providers.includes(provider))) {
    return error(`provider 应为 null 或提供 ${service} 的插件之一：${providers.join('、')}`, 400)
  }
  const current = await readSnapshot(scope.env, true)
  const chosen: Record<string, string> = { ...current.serviceProviders }
  if (provider === null) delete chosen[service]
  else chosen[service] = provider
  const next: Snapshot = { ...current }
  if (Object.keys(chosen).length > 0) next.serviceProviders = chosen
  else delete next.serviceProviders
  const written = await writeSnapshot(scope.env, next)
  deps.logger.info('切换服务提供者', { service, provider })
  return json({ ok: true, services: serviceOverview(deps.registry, written) })
}
