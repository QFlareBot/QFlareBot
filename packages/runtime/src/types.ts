import type { AnyPluginDefinition, Manifest, PluginToolPolicy } from '@qqbot/sdk'
import type { DeployManifest } from '@qqbot/projector'
import type { AssetBundle } from './assets.js'

/** Worker 绑定：种子的 wrangler.jsonc 与投影器生成的元数据都遵循这些名字 */
export interface RuntimeEnv {
  KV: KVNamespace
  /** 可选：缺省时去重退回 KV、实时调试不可用、插件 ctx.db 调用抛错（免费版 D1 配额有限） */
  DB?: D1Database
  R2?: R2Bucket
  IMAGES?: ImagesBinding
  BROWSER?: BrowserRun
  EMAIL?: SendEmail
  AI?: Ai
  /** 优先用 secret；未设置时回退到 KV 中面板保存的配置 */
  BOT_APPID?: string
  BOT_SECRET?: string
  /** 管理 API 的 Bearer Token；未设置则管理 API 关闭 */
  ADMIN_TOKEN?: string
  /** 面板会话签发限流；自建 Worker 缺少 Worker 名时，按绑定的 namespace_id 隔离额度 */
  ADMIN_LOGIN_RATE_LIMIT?: RateLimit
  /** 面板登录限流窗口（秒），投影器从限流绑定生成，用于 Retry-After */
  ADMIN_LOGIN_RATE_LIMIT_PERIOD?: string | number
  /** 构建清单端点（/admin/build-manifest）的专用令牌；未配置时该端点走 ADMIN_TOKEN 鉴权 */
  BUILD_TOKEN?: string
  /** —— 自部署：由 Worker 触发 Workers Builds 重建（见 seed README 的设置步骤）—— */
  /** Cloudflare 账号 ID */
  CF_ACCOUNT_ID?: string
  /**
   * Builds API 的 user-scoped API token（权限：Workers Builds Configuration Edit + Workers Scripts Read）。
   * 再加 Workers Observability Edit，面板才能从 Workers Logs 读最近事件与统计（缺了只是看不到，不影响构建）
   */
  CF_BUILDS_TOKEN?: string
  /** Worker 的 tag（GET /accounts/.../workers/scripts 返回的 tag，不是名字）。与 CF_TRIGGER_UUID
   *  一起可省略：省略时运行时按 WORKER_NAME 自发现并缓存进 KV（要求仓库已连接 Workers Builds） */
  CF_WORKER_TAG?: string
  /** Builds trigger 的 UUID（GET /accounts/.../builds/workers/{tag}/triggers）；可省略，见上 */
  CF_TRIGGER_UUID?: string
  /** 触发构建的分支；省略时用 Builds trigger 当前的生产分支（每次现查），查不到才用 main */
  CF_BUILD_BRANCH?: string
  /** 本 Worker 的脚本名（= wrangler.jsonc 的 name，引导工作流同步写入 vars）。自发现构建目标用 */
  WORKER_NAME?: string
  /** —— 基础设施绑定：由引导工作流写入 secrets，供构建机拉取动态注入 wrangler.generated.jsonc —— */
  CF_WORKER_NAME?: string
  CF_KV_ID?: string
  CF_D1_ID?: string
  CF_R2_NAME?: string
  CF_DEFAULT_DOMAIN?: string
  [binding: string]: unknown
}

/**
 * 插件出处：构建机写进部署清单，投影器带进入口模块。
 * 面板靠它分清「线上这一份是面板装的还是仓库内置的、钉在哪个 commit」。
 */
export interface PluginOrigin {
  /** d1：面板 / 管理 API 装进 D1 清单的；repo：仓库 qqbot.manifest.json 内置的 */
  from: 'd1' | 'repo'
  /** 构建前的原始来源（git: 插件是 git:owner/repo@commit） */
  source: string
}

/** 投影器生成的懒加载条目 */
export interface LazyPluginEntry {
  manifest: Manifest
  load: () => Promise<{ default: unknown }>
  /** 出处；老部署、本地投影与静态入口没有 */
  origin?: PluginOrigin
}

/** 直接传定义（本地开发 / 静态入口）或懒加载条目 */
export type PluginEntry = LazyPluginEntry | AnyPluginDefinition

/** 懒加载的面板资源：投影器用动态 import() 传入，避免 webhook 与定时任务冷启动时解析整个面板包 */
export type UiLoader = () => Promise<AssetBundle | { default: AssetBundle }>

export interface RuntimeOptions {
  plugins: PluginEntry[]
  /** 投影哈希，用于健康检查与自愈对比 */
  projection?: string
  /** 仅随管理面板状态返回，不写入快照。 */
  frameworkBuild?: DeployManifest['core']['build']
  /** 管理面板的静态资源或懒加载器；不传则没有面板，只有 JSON 管理 API */
  ui?: AssetBundle | UiLoader
  /** 默认 /webhook */
  webhookPath?: string
  /** 默认 /admin */
  adminPath?: string
  /** 事件时间戳允许偏差，默认 300 秒 */
  timestampToleranceSec?: number
  /** 事件 id 去重保留时间，默认 600 秒 */
  dedupeTtlSec?: number
  /** 同一条消息最多被动回复次数，默认 5（QQ 平台限制） */
  maxPassiveReplies?: number
  /** 命令前缀，默认 ['/']；快照可覆盖 */
  commandPrefixes?: string[]
  /** 测试注入 */
  fetchImpl?: typeof fetch
}

export type ResolvedOptions = Required<Omit<RuntimeOptions, 'projection' | 'frameworkBuild' | 'fetchImpl' | 'ui'>> & {
  projection: string | undefined
  frameworkBuild: RuntimeOptions['frameworkBuild']
  ui: AssetBundle | UiLoader | undefined
  fetchImpl: typeof fetch
}

/** 运行时快照：每个请求都会读，存 KV，isolate 内短暂缓存 */
export interface Snapshot {
  toolPolicy?: PluginToolPolicy
  revision: number
  plugins: Record<string, PluginState>
  commandPrefixes?: string[]
  /** 安全模式：跳过全部插件 */
  safeMode?: boolean
  /** Bot 管理员（超级管理员）的用户 openid 名单，面板设置页维护 */
  admins?: string[]
  /** 权限不足时的统一回复文案；未设置则静默跳过（当作没匹配到） */
  permissionDeniedReply?: string
  /**
   * 事件摘要日志里带上消息正文（截到 200 字）。默认关：日志在 Cloudflare 后台保留 3～7 天、删不掉，
   * 能进这个账户的人都看得到。开了之后面板的最近事件不开实时调试也能看到正文
   */
  logContent?: boolean
  /**
   * 机器人资料：面板保存凭证时调一次 /users/@me 取回，随快照下发（session.botName/botAvatar）。
   * 不做运行时拉取与缓存——改资料后重新保存一次凭证即可刷新。
   * appId 标明资料属于哪个机器人（换号后不能把上一个的名字安到新号头上）；老快照没有，按属于当前机器人处理。
   */
  bot?: { appId?: string; userId?: string; name?: string; avatar?: string }
  /**
   * 同名服务由谁提供：服务名 → 插件名，面板上选的。没选、或选的插件已经不提供这个服务了，
   * 就用先注册、且启用着的那个（见 services.ts）
   */
  serviceProviders?: Record<string, string>
  /**
   * 机器人的公开地址（`https://域名`，不带路径），设置页填的。插件拿 `ctx.publicUrl` 拼自己路由的完整地址，
   * 让 QQ 来拉图片。不填时用当前请求进来的那个域名（见 publicUrlFor）；定时任务没有请求，只有填了才有
   */
  publicUrl?: string
}

export interface PluginState {
  enabled: boolean
  config?: unknown
  /** 覆盖插件声明的优先级 */
  priority?: number
  /** 按群限定生效范围，不设即所有群都生效 */
  groups?: GroupScope
  /** 面板配置的快捷命令，目标是本插件声明的主命令名。 */
  commandAliases?: CommandAlias[]
}

export interface CommandAlias {
  alias: string
  command: string
  args?: string
}

/**
 * 插件在哪些群生效：`allow` 只在列出的群生效，`deny` 在列出的群不生效。
 * 只管群里的事件（消息、按键、群事件、中间件）；单聊、频道、定时任务与 HTTP 路由不受影响。
 */
export interface GroupScope {
  mode: 'allow' | 'deny'
  /** 群 openid（在群里发 /sid 查看） */
  ids: string[]
}

export interface BotConfig {
  appId: string
  secret: string
}

/** 换下来的机器人：凭证连同当时的资料一起留着，面板可一键切回 */
export interface SavedBot extends BotConfig {
  /** /users/@me 的用户 ID，随所属机器人一起保存 */
  userId?: string
  name?: string
  avatar?: string
  /** 被换下来的时刻（毫秒） */
  savedAt: number
}
