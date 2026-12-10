import { QQApiError, QQBotClient, createBindTask, createTokenProvider, pollBindResult, type WebhookPayload } from '@qqbot/api'
import type { Logger, OutgoingMessage, SendOptions, SendResult, SendTarget } from '@qqbot/sdk'
import { validateToolValue, type PluginToolPolicy } from '@qqbot/sdk'
import { authenticateWithRateLimit } from './adminLogin.js'
import { issueBridge } from './auth.js'
import {
  authorizeBuildMachine,
  checkPluginUpdate,
  dependentsOf,
  handleBuildConfig,
  handleBuildManifest,
  handleBuildReport,
  installManifestPlugin,
  knownManifests,
  listBuildsStatus,
  listManagedPlugins,
  triggerBuild,
  uninstallManifestPlugin,
  updatePlugin,
} from './adminManifest.js'
import { purgeOrphan, storageReport } from './adminStorage.js'
import { validateConfig, withConfigDefaults } from './configSchema.js'
import { maskSecrets, restoreSecrets } from './configSecrets.js'
import { clearEvents, listEvents, setLiveDebug } from './events.js'
import { error, json, matchPath, readJson } from './http.js'
import { dispatchStats, listDispatchLogs, LogsUnavailable } from './logs.js'
import { listManifestPluginRecords, type ManifestPluginRecord } from './manifestStore.js'
import { isHttpsOrigin } from './publicUrl.js'
import { parseSavedItems, readSavedPanel, writeSavedPanel } from './qqPanelStore.js'
import type { PluginRegistry } from './registry.js'
import type { RequestScope } from './scope.js'
import { serviceOverview } from './services.js'
import type { Sender } from './session.js'
import {
  botFromSecrets,
  profileOf,
  readSavedBots,
  readSnapshot,
  readStoredBotConfig,
  withSnapshotWrite,
  writeBotConfig,
  writeSavedBots,
  writeSnapshot,
} from './store.js'
import type { GroupScope, PluginState, ResolvedOptions, RuntimeEnv, Snapshot } from './types.js'

export interface AdminDeps {
  registry: PluginRegistry
  options: ResolvedOptions
  logger: Logger
  runtimeVersion: string
}

/** 模拟事件：捕获插件的全部出站动作而不真正调用 QQ */
interface Outbox {
  messages: Array<{ target: SendTarget; message: OutgoingMessage; options?: SendOptions }>
  acks: Array<{ interactionId: string; code: number }>
  recalls: string[]
  streams: Array<{ index: number; content: string; final: boolean }>
}

function recordingSender(): Sender & { outbox: Outbox } {
  const outbox: Outbox = { messages: [], acks: [], recalls: [], streams: [] }
  const ok = (id: string): SendResult => ({ ok: true, status: 200, messageId: id, raw: null })
  return {
    outbox,
    async sendMessage(target, message, options) {
      outbox.messages.push({ target, message, ...(options ? { options } : {}) })
      return ok(`dry-run-${outbox.messages.length}`)
    },
    async typing() {
      return ok('dry-run-typing')
    },
    async streamChunk(_user, content, options) {
      outbox.streams.push({ index: options.index, content, final: options.final })
      return ok('dry-run-stream')
    },
    async recallMessage(_target, id) {
      outbox.recalls.push(id)
      return true
    },
    async ackInteraction(interactionId, code = 0) {
      outbox.acks.push({ interactionId, code })
      return true
    },
  }
}

/**
 * 把面板/curl 传来的简化事件包装成 QQ 原始 payload。
 * 传 `buttonId` 即构造 INTERACTION_CREATE；否则按 scene 构造消息事件。
 */
function fakePayload(body: Record<string, unknown>): WebhookPayload {
  const scene = (body.scene as string) ?? 'group'
  const targetId = (body.targetId as string) ?? 'test-group'
  const userId = (body.userId as string) ?? 'test-user'
  const id = `test-${Date.now()}`
  const timestamp = new Date().toISOString()
  const extra = typeof body.raw === 'object' && body.raw ? (body.raw as object) : {}

  if (typeof body.buttonId === 'string') {
    return {
      op: 0,
      id: `INTERACTION_CREATE:${id}`,
      t: 'INTERACTION_CREATE',
      d: {
        id,
        type: 11,
        scene,
        chat_type: scene === 'group' ? 1 : scene === 'c2c' ? 2 : 0,
        timestamp,
        data: { type: 11, resolved: { button_id: body.buttonId, button_data: (body.buttonData as string) ?? '' } },
        ...(scene === 'group' ? { group_openid: targetId, group_member_openid: userId } : { user_openid: userId }),
        ...extra,
      },
    }
  }

  const rawType =
    (body.rawType as string) ??
    ({ group: 'GROUP_AT_MESSAGE_CREATE', c2c: 'C2C_MESSAGE_CREATE', guild: 'AT_MESSAGE_CREATE' }[scene] ?? 'GROUP_AT_MESSAGE_CREATE')
  return {
    op: 0,
    id: `${rawType}:${id}`,
    t: rawType,
    d: {
      id: `ROBOT-TEST-${id}`,
      content: (body.content as string) ?? '',
      timestamp,
      author: { id: userId, member_openid: userId, user_openid: userId, username: (body.userName as string) ?? '测试用户' },
      ...(scene === 'group' ? { group_openid: targetId } : {}),
      ...(scene === 'guild' ? { channel_id: targetId, guild_id: (body.guildId as string) ?? 'test-guild' } : {}),
      ...extra,
    },
  }
}

/** 验证凭证并取机器人资料后，再一起更新面板保存的账号与归档。 */
async function saveBotCredentials(scope: RequestScope, deps: AdminDeps, appId: string, secret: string): Promise<string | null> {
  const options = { appId, secret, fetchImpl: deps.options.fetchImpl }
  const tokenProvider = createTokenProvider(options)
  try {
    await tokenProvider.get()
  } catch (err) {
    return `QQ 开放平台鉴权失败：${(err as Error).message}`
  }

  let profile: Snapshot['bot']
  try {
    const me = await new QQBotClient({ ...options, tokenProvider }).me()
    profile = {
      appId,
      ...(typeof me.id === 'string' && me.id ? { userId: me.id } : {}),
      name: typeof me.username === 'string' ? me.username : '',
      avatar: typeof me.avatar === 'string' ? me.avatar : '',
    }
  } catch (err) {
    deps.logger.warn('拉取机器人资料失败，用户 ID、名称或头像可能缺失', { error: (err as Error).message })
  }

  const { env } = scope
  // 先拿快照写锁：冲突时凭证和归档都没动。锁内只访问 KV，QQ 请求已完成。
  return withSnapshotWrite(env, async (save) => {
    const [previous, saved, before] = await Promise.all([
      readStoredBotConfig(env, true),
      readSavedBots(env),
      readSnapshot(env, true),
    ])
    const reused = saved.find((b) => b.appId === appId)
    const archive = previous && previous.appId !== appId ? previous : null
    // 换号时只恢复目标账号的归档；老快照没有 appId，它的资料仍属于换下来的账号。
    profile ??= reused
      ? { appId, ...(reused.userId ? { userId: reused.userId } : {}), name: reused.name ?? '', avatar: reused.avatar ?? '' }
      : archive ? undefined : profileOf(before, appId)

    await writeBotConfig(env, { appId, secret })
    if (reused || archive) {
      const rest = saved.filter((b) => b.appId !== appId && b.appId !== archive?.appId)
      if (archive) {
        const oldProfile = profileOf(before, archive.appId)
        rest.unshift({
          ...archive,
          ...(oldProfile?.userId ? { userId: oldProfile.userId } : {}),
          ...(oldProfile?.name ? { name: oldProfile.name } : {}),
          ...(oldProfile?.avatar ? { avatar: oldProfile.avatar } : {}),
          savedAt: Date.now(),
        })
      }
      await writeSavedBots(env, rest)
    }
    const { bot: current, ...snapshot } = before
    if (JSON.stringify(current) !== JSON.stringify(profile)) await save(profile ? { ...snapshot, bot: profile } : snapshot)
    deps.logger.info('机器人凭证已更新', { appId, ...(archive ? { archived: archive.appId } : {}) })
    return null
  })
}

type BotApi = NonNullable<RequestScope['api']>

/**
 * QQ 全局配置接口（指令面板、菜单、分享链接）的透传。换 token 失败（凭证不对、平台抽风）时 raw 会直接抛，
 * 不接住的话面板只看到一个 500「Internal Error」；这里转成和平台报错一样的形状，面板照常显示原因。
 * status 给 0：换 token 失败时平台可能回的是 HTTP 200，不能让面板误以为成功
 */
async function qqRaw(api: BotApi, ...args: Parameters<BotApi['raw']>): Promise<{ status: number; data: unknown }> {
  try {
    return await api.raw(...args)
  } catch (err) {
    const qq = err instanceof QQApiError ? err : null
    const body = qq?.body && typeof qq.body === 'object' ? qq.body : {}
    const status = qq && (qq.status < 200 || qq.status >= 300) ? qq.status : 0
    return { status, data: { ...body, message: (err as Error).message } }
  }
}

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
    const valid = SETTINGS_FIELDS[key]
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

function isBuildMachineRoute(method: string, sub: string): boolean {
  return (
    (method === 'GET' && (sub === '/build-manifest' || sub === '/build-config')) ||
    (method === 'POST' && sub === '/build-report')
  )
}

/**
 * 在建立 RequestScope（读 KV）之前先完成管理 API / 构建机端点的鉴权与限流，
 * 避免未授权或超限请求白白消耗 KV 读取；通过后返回 null。
 */
export async function authorizeAdminRequest(request: Request, env: RuntimeEnv, adminPath: string): Promise<Response | null> {
  const url = new URL(request.url)
  const sub = url.pathname.slice(adminPath.length) || '/'
  if (isBuildMachineRoute(request.method, sub)) {
    return authorizeBuildMachine(request, env)
  }

  const token = env.ADMIN_TOKEN
  if (!token) return error('管理 API 未启用：请设置 ADMIN_TOKEN', 403)

  // 管理 API 只认请求头：面板、构建机、curl 都这么调，`?token=` 只留给插件页（见 routes.ts）
  const { auth, rateLimited } = await authenticateWithRateLimit(request, env, { queryToken: false })
  if (rateLimited) return rateLimited
  if (!auth.admin) return error('未授权', 401)
  return null
}

/**
 * 管理 API（需 `ADMIN_TOKEN`），使用 Bearer 管理密钥或会话令牌。构建机端点另支持 `BUILD_TOKEN`。
 * GET  /admin/status                运行状态、插件列表（含配置 schema / ui）、服务与提供者、24 小时事件统计（来自 Workers Logs）；
 *                                   配置里的 writeOnly 字段换成占位符，保存时原样交回即保留原值
 * GET  /admin/snapshot              读取快照（writeOnly 配置同样换成占位符）
 * PUT  /admin/snapshot              整体覆盖快照（占位符按当前快照换回真值）
 * PATCH /admin/snapshot             只改顶层设置字段（safeMode / logContent / commandPrefixes / admins / permissionDeniedReply / publicUrl，
 *                                   null 表示清掉），在最新快照上合并；可带 expectedRevision，对不上返回 409
 * PATCH /admin/plugins/:name        修改单个插件的 enabled / config / priority / groups（groups: null 恢复所有群）
 * PUT  /admin/services/:name        { provider } 同名服务由哪个插件提供；null 回到默认（先注册、且启用着的那个）
 * POST /admin/plugins/:name/bridge  为插件页面签发 1 小时桥接令牌
 * PUT  /admin/bot                   保存 AppID/AppSecret（先向 QQ 换 token 验证）；换了 AppID 时旧的存进已保存列表
 * POST /admin/bot/bind              扫码创建机器人：建绑定任务，返回 { taskId, key, qrUrl }
 * POST /admin/bot/bind/poll         { taskId, key } 轮询一次；扫码完成即解密凭证、验证并保存（同 PUT /admin/bot）
 * GET  /admin/bot/saved             换下来的机器人（AppID、名字、换下时间；不含 AppSecret）
 * POST /admin/bot/switch            { appId } 切回一个已保存的机器人（重新验证，当前的换进列表）
 * DELETE /admin/bot/saved/:appId    删掉一个已保存的机器人（只删这里的凭证，QQ 开放平台上的机器人不受影响）
 * GET  /admin/events?limit&before   实时调试记下的事件（带正文，最多 50 条）
 * DELETE /admin/events              清空实时调试记录
 * POST /admin/live                  { on } 开启 / 续期 / 关闭实时调试；开着时事件才写进 D1，60 秒不续期自动停
 * GET  /admin/logs?limit&before     从 Workers Logs 查最近事件的分发摘要；自动刷新可传 since 查近期变化
 *                                   查不了时 available: false 并给出 reason（no-token / no-permission / error）
 * POST /admin/test-event            注入模拟事件（消息或按键点击）并返回插件的出站动作（不真正发送）
 * POST /admin/send                  以机器人身份真实发送一条主动消息 { scene, targetId, message }
 * GET  /admin/qq/panels             查看当前 QQ 指令面板（需 scope=c2c|group|channel|dm，游标分页）
 * POST /admin/qq/panels             创建指令面板 { scope, target_type?, group_openids?, user_openids?, panel }
 * DELETE /admin/qq/panels/:panelId  删除指令面板
 * GET  /admin/qq/panels/saved?scope 上次发送的面板（勾选与手改的名称、描述；存 D1，没绑 D1 时 persist: false）
 * PUT  /admin/qq/panels/saved       { scope, items } 面板发送成功后存一份
 * GET  /admin/qq/menu               查看当前自定义菜单（仅单聊场景，全局一份）
 * PUT  /admin/qq/menu               保存自定义菜单 { menu: { items: [...] } }，整体覆盖（5 QPM）
 * POST /admin/qq/url-link           生成机器人分享/邀请链接（/v2/generate_url_link 透传）
 * —— 自部署（构建清单存 D1，构建机经 Builds API 重建，见 adminManifest.ts）——
 * GET  /admin/build-manifest        构建机拉取插件清单 { hash, plugins }；鉴权 BUILD_TOKEN 优先，未配置走管理鉴权
 * POST /admin/build-report          构建机回报失败原因（哪个插件、什么错误）；鉴权同上，只记错误不改清单
 * GET  /admin/manifest/plugins      D1 里的插件与线上部署的对照：已上线 / 线上是另一份 / 根本没上线（可卸载）
 * POST /admin/manifest/plugins      安装/升级插件 { source: "git:owner/repo@sha[#subdir]" }（校验声明清单、撞名与依赖）；
 *                                   可选 dryRun: true 只预检不写，build: false 只写 D1 不构建（批量更新）
 * POST /admin/manifest/plugins/:name/check-update  解析上游仓库最新 commit，只查不装
 * POST /admin/manifest/plugins/:name/update        升级到上游最新 commit 并自动触发构建
 * DELETE /admin/manifest/plugins/:name[?purge=true][&build=false]  卸载插件（移出 D1 清单；purge=true 连数据一起清）
 * GET  /admin/storage               各插件的 KV/D1/R2 占用，以及不属于任何已装插件的孤儿数据
 * DELETE /admin/storage/orphans/:name  清掉某个已卸载插件的残留数据
 * POST /admin/builds                触发 Workers Builds 重建（{ branch } 可选），返回 buildUuid
 * GET  /admin/builds                安装/构建账本，顺带同步进行中构建的状态与 commit
 */
export async function handleAdmin(request: Request, scope: RequestScope, deps: AdminDeps, authorized = false): Promise<Response> {
  if (!authorized) {
    const rejected = await authorizeAdminRequest(request, scope.env, deps.options.adminPath)
    if (rejected) return rejected
  }

  const url = new URL(request.url)
  const sub = url.pathname.slice(deps.options.adminPath.length) || '/'
  const method = request.method

  // 构建机拉清单、拉基础设施配置、回报失败原因：BUILD_TOKEN 优先，未配置时与面板同一鉴权（ADMIN_TOKEN 本身可未配置）；
  // 放在 ADMIN_TOKEN 存在性检查之前，构建端点不随管理 API 一起关闭
  if (method === 'GET' && sub === '/build-manifest') return handleBuildManifest(request, scope, true)
  if (method === 'GET' && sub === '/build-config') return handleBuildConfig(request, scope, true)
  if (method === 'POST' && sub === '/build-report') return handleBuildReport(request, scope, true)

  const token = scope.env.ADMIN_TOKEN
  if (!token) return error('管理 API 未启用：请设置 ADMIN_TOKEN', 403)

  if (method === 'GET' && sub === '/status') {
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
          priority: state?.priority ?? 0,
          groups: state?.groups ?? null,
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
          events: p.manifest.events.flatMap((e) => e.event),
          buttons: p.manifest.buttons.map((b) => b.id),
          cron: p.manifest.cron,
          routes: p.manifest.routes,
          ui: p.manifest.ui ?? null,
        }
      }),
    })
  }

  if (sub === '/events') {
    if (method === 'GET') {
      const limit = Number(url.searchParams.get('limit')) || 50
      const before = Number(url.searchParams.get('before')) || undefined
      const events = await listEvents(scope.env, { limit, ...(before ? { before } : {}) })
      return json({ ok: true, events })
    }
    if (method === 'DELETE') {
      await clearEvents(scope.env)
      return json({ ok: true })
    }
  }

  if (sub === '/live' && method === 'POST') {
    const body = await readJson<{ on?: unknown }>(request)
    if (typeof body?.on !== 'boolean') return error('需要 { on: true | false }', 400)
    const until = await setLiveDebug(scope.env, body.on)
    if (until === null) return error('未绑定 D1，实时调试不可用', 503)
    return json({ ok: true, until })
  }

  if (sub === '/logs' && method === 'GET') {
    const limit = Number(url.searchParams.get('limit')) || 50
    const before = Number(url.searchParams.get('before')) || undefined
    const since = Number(url.searchParams.get('since')) || undefined
    try {
      const logs = await listDispatchLogs(scope.env, deps.options.fetchImpl, { limit, ...(before ? { before } : {}), ...(since ? { since } : {}) })
      return json({ ok: true, available: true, ...logs })
    } catch (err) {
      if (!(err instanceof LogsUnavailable)) throw err
      return json({ ok: true, available: false, reason: err.reason, message: err.message, events: [] })
    }
  }

  if (sub === '/manifest/plugins' && method === 'GET') return listManagedPlugins(scope, deps)
  if (sub === '/manifest/plugins' && method === 'POST') return installManifestPlugin(request, scope, deps)
  const checkUpdate = matchPath('/manifest/plugins/:name/check-update', sub)
  if (checkUpdate && method === 'POST') return checkPluginUpdate(checkUpdate.name!, scope, deps)
  const pluginUpdate = matchPath('/manifest/plugins/:name/update', sub)
  if (pluginUpdate && method === 'POST') return updatePlugin(pluginUpdate.name!, scope, deps)
  const manifestRemove = matchPath('/manifest/plugins/:name', sub)
  if (manifestRemove && method === 'DELETE') {
    const purge = url.searchParams.get('purge') === 'true'
    const build = url.searchParams.get('build') !== 'false'
    return uninstallManifestPlugin(manifestRemove.name!, purge, scope, deps, { build })
  }

  if (sub === '/storage' && method === 'GET') return storageReport(scope, deps)
  const orphanPurge = matchPath('/storage/orphans/:name', sub)
  if (orphanPurge && method === 'DELETE') return purgeOrphan(orphanPurge.name!, scope, deps)

  if (sub === '/builds' && method === 'POST') return triggerBuild(request, scope, deps)
  if (sub === '/builds' && method === 'GET') return listBuildsStatus(scope, deps)

  const bridgeMatch = matchPath('/plugins/:name/bridge', sub)
  if (bridgeMatch && method === 'POST') {
    const name = bridgeMatch.name!
    if (!deps.registry.get(name)) return error(`插件不存在：${name}`, 404)
    return json({ ok: true, token: await issueBridge(token, name) })
  }

  if (sub === '/snapshot') {
    if (method === 'GET') return json({ ok: true, snapshot: maskSnapshot(deps.registry, await readSnapshot(scope.env, true)) })
    if (method === 'PUT') {
      const body = await readJson<Snapshot>(request)
      if (!body || typeof body.plugins !== 'object' || body.plugins === null) return error('快照格式错误', 400)
      const current = await readSnapshot(scope.env, true)
      const next = await writeSnapshot(scope.env, { ...restoreSnapshot(deps.registry, body, current), revision: current.revision })
      return json({ ok: true, snapshot: maskSnapshot(deps.registry, next) })
    }
    if (method === 'PATCH') {
      const body = await readJson<Record<string, unknown>>(request)
      if (!body || typeof body !== 'object' || Array.isArray(body)) return error('请求体格式错误', 400)
      const { expectedRevision, ...patch } = body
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
  }

  const pluginMatch = matchPath('/plugins/:name', sub)
  if (pluginMatch && method === 'PATCH') {
    const name = pluginMatch.name!
    const plugin = deps.registry.get(name)
    if (!plugin) return error(`插件不存在：${name}`, 404)
    const patch = await readJson<Partial<Omit<PluginState, 'groups'>> & { groups?: unknown }>(request)
    if (!patch) return error('请求体格式错误', 400)
    const current = await readSnapshot(scope.env, true)
    if ('config' in patch) {
      // 面板拿到的密钥是占位符，没改就原样交回来：先换回真值，再按 configSchema 校验——否则类型写错要等插件运行时才炸
      patch.config = restoreSecrets(plugin.manifest.configSchema, patch.config, mergedConfig(deps.registry, current, name))
      const fields = validateConfig(plugin.manifest.configSchema, patch.config)
      if (fields.length > 0) return json({ ok: false, error: '配置不符合 schema', fields }, 400)
    }
    const groups = 'groups' in patch ? normalizeGroups(patch.groups) : null
    if (groups === undefined) return error('groups 格式错误：应为 null 或 { mode: "allow" | "deny", ids: string[] }', 400)
    const state: PluginState = { enabled: true, ...current.plugins[name] }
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

  if (sub === '/tools' && method === 'GET') {
    const tools = await scope.contexts.tools.all()
    return json({
      ok: true,
      policy: scope.snapshot.toolPolicy ?? {},
      tools: tools.map(tool => ({
        ...tool,
        available:
          !scope.snapshot.safeMode &&
          scope.snapshot.plugins[tool.owner]?.enabled !== false &&
          !scope.snapshot.toolPolicy?.disabled?.includes(tool.id),
      })),
    })
  }
  if (sub === '/tools/policy' && method === 'PUT') {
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

  const serviceMatch = matchPath('/services/:name', sub)
  if (serviceMatch && method === 'PUT') {
    const service = serviceMatch.name!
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

  if (sub === '/bot' && method === 'PUT') {
    const body = await readJson<{ appId?: string; secret?: string }>(request)
    const appId = body?.appId?.trim()
    const secret = body?.secret?.trim()
    if (!appId || !secret) return error('appId 与 secret 不能为空', 400)
    const problem = await saveBotCredentials(scope, deps, appId, secret)
    if (problem) return error(problem, 400)
    return json({ ok: true, appId })
  }

  // 扫码创建：密钥交给面板保管、轮询时带回，Worker 不存任何中间状态（同 AstrBot）
  if (sub === '/bot/bind' && method === 'POST') {
    try {
      return json({ ok: true, ...(await createBindTask({ fetchImpl: deps.options.fetchImpl })) })
    } catch (err) {
      return error(`创建扫码任务失败：${(err as Error).message}`, 502)
    }
  }

  if (sub === '/bot/bind/poll' && method === 'POST') {
    const body = await readJson<{ taskId?: string; key?: string }>(request)
    const taskId = body?.taskId?.trim()
    const key = body?.key?.trim()
    if (!taskId || !key) return error('需要 taskId 与 key', 400)
    let result
    try {
      result = await pollBindResult(taskId, key, { fetchImpl: deps.options.fetchImpl })
    } catch (err) {
      return error((err as Error).message, 502)
    }
    if (result.status !== 'created') return json({ ok: true, status: result.status })
    const problem = await saveBotCredentials(scope, deps, result.appId, result.secret)
    if (problem) return error(problem, 400)
    return json({ ok: true, status: 'created', appId: result.appId })
  }

  // 换下来的机器人：列表不回显 AppSecret，切回时由 Worker 取出来重新验证
  if (sub === '/bot/saved' && method === 'GET') {
    const bots = (await readSavedBots(scope.env)).map((b) => ({ appId: b.appId, name: b.name ?? '', savedAt: b.savedAt }))
    return json({ ok: true, bots })
  }

  const savedRemove = matchPath('/bot/saved/:appId', sub)
  if (savedRemove && method === 'DELETE') {
    const appId = savedRemove.appId!
    // 与换号共用同一 isolate 写锁，避免并发删除或边删边换号导致 rt:bot_saved 丢失更新；不调用 save()，不递增快照 revision
    return withSnapshotWrite(scope.env, async () => {
      const saved = await readSavedBots(scope.env)
      const rest = saved.filter((b) => b.appId !== appId)
      if (rest.length === saved.length) return error(`已保存的机器人里没有 ${appId}`, 404)
      await writeSavedBots(scope.env, rest)
      deps.logger.info('已删除保存的机器人', { appId })
      return json({ ok: true, appId })
    })
  }

  if (sub === '/bot/switch' && method === 'POST') {
    // Worker Secret 优先于 KV，这时切了也不生效，不如直说
    if (botFromSecrets(scope.env)) {
      return error('当前机器人由 Worker Secret（BOT_APPID / BOT_SECRET）提供，面板切换不会生效；删掉这两个 Secret 后再切换', 409)
    }
    const body = await readJson<{ appId?: string }>(request)
    const appId = body?.appId?.trim()
    if (!appId) return error('需要 appId', 400)
    const target = (await readSavedBots(scope.env)).find((b) => b.appId === appId)
    if (!target) return error(`已保存的机器人里没有 ${appId}`, 404)
    const problem = await saveBotCredentials(scope, deps, target.appId, target.secret)
    if (problem) return error(problem, 400)
    return json({ ok: true, appId })
  }

  if (sub === '/send' && method === 'POST') {
    if (!scope.api) return error('机器人尚未配置 AppID/AppSecret', 503)
    const body = await readJson<{ scene?: string; targetId?: string; message?: OutgoingMessage }>(request)
    const scene = body?.scene as SendTarget['scene'] | undefined
    const targetId = body?.targetId?.trim()
    if (!scene || !targetId || body?.message === undefined) return error('需要 scene、targetId 与 message', 400)
    const result = await scope.api.sendMessage({ scene, id: targetId }, body.message)
    deps.logger.info('面板主动发送', { scene, targetId, ok: result.ok, status: result.status })
    // 和下面 /qq/* 一样 HTTP 200 内嵌结果，面板才看得到平台给的错误原因，而不是只有「HTTP 502」
    return json({ ok: result.ok, result })
  }

  // —— QQ 机器人全局配置：机器人的"外观"由运营者在面板管理，不走插件契约 ——
  // 字段形状按官方文档（2026-09 实测核对）；平台响应原样回显（HTTP 200 内嵌 status），便于在面板上直接看到平台回复。
  if (sub === '/qq/panels' && (method === 'GET' || method === 'POST')) {
    if (!scope.api) return error('机器人尚未配置 AppID/AppSecret', 503)
    const SCOPES = ['c2c', 'group', 'channel', 'dm']
    if (method === 'GET') {
      const scopeVal = url.searchParams.get('scope') ?? ''
      if (!SCOPES.includes(scopeVal)) return error('需要 scope=c2c|group|channel|dm', 400)
      const q = new URLSearchParams({ scope: scopeVal })
      const cursor = url.searchParams.get('cursor')
      if (cursor) q.set('cursor', cursor)
      const limit = url.searchParams.get('limit')
      if (limit) q.set('limit', limit)
      const { status, data } = await qqRaw(scope.api, 'GET', `/v2/panels?${q}`)
      deps.logger.info('查询 QQ 指令面板', { scope: scopeVal, status })
      return json({ ok: status > 0 && status < 300, status, data })
    }
    const body = await readJson<{ scope?: string; target_type?: string; panel?: unknown }>(request)
    if (!body || !SCOPES.includes(body.scope ?? '')) return error('需要 scope=c2c|group|channel|dm', 400)
    if (typeof body.panel !== 'object' || !body.panel) return error('需要 panel 配置', 400)
    const { status, data } = await qqRaw(scope.api, 'POST', '/v2/panels', body)
    deps.logger.info('创建 QQ 指令面板', { scope: body.scope, status })
    return json({ ok: status > 0 && status < 300, status, data })
  }

  // 上次发送的面板（勾选与手改的名称、描述）：面板发送成功后存一份，下次打开设置页接着用
  if (sub === '/qq/panels/saved' && (method === 'GET' || method === 'PUT')) {
    const PANEL_SCOPES = ['c2c', 'group']
    if (method === 'GET') {
      const scopeVal = url.searchParams.get('scope') ?? ''
      if (!PANEL_SCOPES.includes(scopeVal)) return error('需要 scope=c2c|group', 400)
      return json({ ok: true, persist: !!scope.env.DB, saved: await readSavedPanel(scope.env, scopeVal) })
    }
    const body = await readJson<{ scope?: string; items?: unknown }>(request)
    if (!body || !PANEL_SCOPES.includes(body.scope ?? '')) return error('需要 scope=c2c|group', 400)
    const items = parseSavedItems(body.items)
    if (!items) return error('items 格式不对：每项要有 key、name、desc、selected', 400)
    const sentAt = await writeSavedPanel(scope.env, body.scope!, items)
    return json({ ok: true, persist: sentAt !== null, sentAt })
  }

  const panelRemove = matchPath('/qq/panels/:panelId', sub)
  if (panelRemove && method === 'DELETE') {
    if (!scope.api) return error('机器人尚未配置 AppID/AppSecret', 503)
    const { status, data } = await qqRaw(scope.api, 'DELETE', `/v2/panels/${encodeURIComponent(panelRemove.panelId!)}`)
    deps.logger.info('删除 QQ 指令面板', { panelId: panelRemove.panelId, status })
    return json({ ok: status > 0 && status < 300, status, data })
  }

  // 自定义菜单：仅单聊场景、全局一份，PUT 会整体覆盖（5 QPM）
  if (sub === '/qq/menu' && (method === 'GET' || method === 'PUT')) {
    if (!scope.api) return error('机器人尚未配置 AppID/AppSecret', 503)
    if (method === 'GET') {
      const { status, data } = await qqRaw(scope.api, 'GET', '/v2/menu')
      return json({ ok: status > 0 && status < 300, status, data })
    }
    const body = await readJson<{ menu?: unknown }>(request)
    if (!body || typeof body.menu !== 'object' || !body.menu) return error('需要 menu 配置（items 传空数组即可清空菜单）', 400)
    const { status, data } = await qqRaw(scope.api, 'PUT', '/v2/menu', body)
    deps.logger.info('保存 QQ 自定义菜单', { status })
    return json({ ok: status > 0 && status < 300, status, data })
  }

  if (sub === '/qq/url-link' && method === 'POST') {
    if (!scope.api) return error('机器人尚未配置 AppID/AppSecret', 503)
    const body = (await readJson(request)) ?? {}
    const { status, data } = await qqRaw(scope.api, 'POST', '/v2/generate_url_link', body)
    deps.logger.info('生成分享链接', { status })
    return json({ ok: status > 0 && status < 300, status, data })
  }

  if (sub === '/test-event' && method === 'POST') {
    const body = (await readJson(request)) ?? {}
    const sender = recordingSender()
    const { session, report } = await scope.dispatchPayload(fakePayload(body), sender)
    return json({
      ok: true,
      session: {
        event: session.event,
        scene: session.scene,
        content: session.content,
        displayContent: session.displayContent,
        userId: session.userId,
        canReply: session.canReply,
        interaction: session.interaction ? { type: session.interaction.type, buttonId: session.interaction.buttonId } : null,
      },
      matched: report.matched,
      errors: report.errors,
      outbox: sender.outbox.messages,
      acks: sender.outbox.acks,
      recalls: sender.outbox.recalls,
      streams: sender.outbox.streams,
    })
  }

  return error('Not Found', 404)
}
