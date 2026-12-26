import type { Manifest } from '@qqbot/sdk'

/** 部署清单：真相存于 D1，是投影的唯一输入 */
export interface DeployManifest {
  /** @qqbot/runtime 的版本；source 缺省为 `npm:@qqbot/runtime` */
  core: {
    version: string
    source?: string
    /** 构建机附带的出处，与插件 origin 一样不参与投影哈希。 */
    build?: { builtAt: number; commit?: string; repository?: string }
  }
  /** 管理面板 @qqbot/ui 的版本；缺省则不带面板（headless）；source 缺省为 `npm:@qqbot/ui` */
  ui?: { version: string; source?: string }
  plugins: InstalledPlugin[]
  /**
   * 已经卸载、但平台上还留着 Durable Object 命名空间的类（Worker 导出名）。
   *
   * 卸载带 DO 的插件后，新版本不再导出那个类，平台会拒绝部署（错误码 10064），
   * 要求显式声明删除。声明式 `exports` 模型的写法是一条墓碑
   * （`{ state: 'deleted' }`）。构建机没有持久状态，这份名单由 Worker 在卸载时
   * 记进 D1，随 `/admin/build-manifest` 下发到这里。
   */
  retiredDoClasses?: Array<{ className: string; plugin: string }>
}

export interface InstalledPlugin {
  name: string
  version: string
  /** 制品来源：`npm:<pkg>` | `github:<owner>/<repo>` | `url:<https://...>` | `file:<path>`（仅 CLI 本地开发） */
  source: string
  /** SRI 格式 `sha256-<base64>`，缺省则首次拉取时计算 */
  integrity?: string
  /** 禁用的插件也打进 bundle，启用/禁用是运行时状态，不触发重新部署 */
  enabled: boolean
  manifest: Manifest
  /** 出处：由构建机写入，投影时原样带进入口模块；不写就是「出处未知」（老清单、本地投影） */
  origin?: PluginOrigin
}

/**
 * 插件在部署清单里的出处。运行时靠它回答「线上这一份是面板装的还是仓库内置的、钉在哪个 commit」，
 * 面板才分得清已上线、待上线与构建失败。不参与投影哈希——同样的代码不该因为出处不同算出两个哈希。
 */
export interface PluginOrigin {
  /** d1：面板 / 管理 API 装进 D1 清单的；repo：仓库 qqbot.manifest.json 内置的 */
  from: 'd1' | 'repo'
  /** 原始来源。git: 源码构建的插件在构建机上会被改写成本地产物路径，这里留的是改写之前的那个 */
  source: string
}

export type ArtifactRef = {
  kind: 'runtime' | 'ui' | 'plugin'
  name: string
  version: string
  source: string
}

export type FetchArtifact = (ref: ArtifactRef) => Promise<string>

export interface SendEmailBinding {
  name: string
  destination_address?: string
  allowed_destination_addresses?: string[]
  allowed_sender_addresses?: string[]
}

export interface RateLimitBinding {
  name: string
  namespace_id: string
  simple: { limit: number; period: 10 | 60 }
}

export const ADMIN_LOGIN_RATE_LIMIT = 'ADMIN_LOGIN_RATE_LIMIT'
export const ADMIN_LOGIN_RATE_LIMIT_PERIOD = 'ADMIN_LOGIN_RATE_LIMIT_PERIOD'

export interface BaseBindings {
  kv: { binding: string; namespaceId: string }
  d1: { binding: string; databaseId: string }
  r2?: { binding: string; bucketName: string }
  images?: { binding: string }
  browser?: { binding: string }
  ai?: { binding: string; staging?: boolean }
  sendEmail?: SendEmailBinding[]
  rateLimits?: RateLimitBinding[]
  vars?: Record<string, string>
}

export interface ProjectOptions {
  manifest: DeployManifest
  fetchArtifact: FetchArtifact
  bindings: BaseBindings
  compatibilityDate: string
  compatibilityFlags?: string[]
  /** 写入版本注释 `workers/message`，缺省自动生成 */
  message?: string
}

export interface Projection {
  mainModule: 'index.js'
  /** 文件名 → 源码 */
  modules: Record<string, string>
  /** 由 core / ui 的版本与实际制品 integrity + 各插件 name@version+integrity 确定性计算的 sha256（hex） */
  hash: string
  metadata: VersionMetadata
  /** 本次实际拉取到的制品摘要（SRI），供上层回写清单锁定版本 */
  integrity: { core: string; ui?: string; plugins: Record<string, string> }
  /**
   * 已卸载插件留下的 DO 类（Worker 导出名）。版本元数据与 wrangler 配置为它们写
   * `exports` 墓碑（`state: 'deleted'`），否则平台会因「新版本不导出某个已有命名空间的类」
   * 拒绝部署（错误码 10064）。
   *
   * 不参与投影哈希：它只影响部署声明，不影响代码内容。
   */
  retiredDoClasses?: Array<{ className: string; plugin: string }>
}

/** 插件 Durable Object 类在 bundle 顶层的重导出信息 */
export interface DurableObjectExport {
  plugin: string
  className: string
  /** `P_<插件名去特殊字符>_<类名>`，同时用作 binding 名与 class_name */
  exportName: string
}

// ---------- Cloudflare "Upload Worker Version" 元数据 ----------

export type WorkerBinding =
  | { type: 'kv_namespace'; name: string; namespace_id: string }
  | { type: 'd1'; name: string; database_id: string }
  | { type: 'r2_bucket'; name: string; bucket_name: string }
  | { type: 'images'; name: string }
  | { type: 'browser'; name: string }
  | { type: 'ai'; name: string; staging?: boolean }
  | ({ type: 'send_email' } & SendEmailBinding)
  | ({ type: 'ratelimit' } & RateLimitBinding)
  | { type: 'plain_text'; name: string; text: string }
  | { type: 'durable_object_namespace'; name: string; class_name: string }

export type DurableObjectExportMeta =
  | { type: 'durable-object'; storage: 'sqlite'; state?: 'created' }
  | { type: 'durable-object'; state: 'deleted' }

/**
 * 上传版本时按类型保留上一版的 binding。
 *
 * `bindings` 是**整体替换**语义：没列进去的绑定，新版本里就不存在。而 secret 按
 * 定义不会写在 wrangler.jsonc 里，所以不声明保留的话，每次自部署都会把 Worker 上
 * 的 secret 全部抹掉——并且是在**上传那一刻**，「先上传后切流量」的健康检查根本
 * 拦不住：流量一秒没切，凭证已经没了。
 */
export const KEPT_BINDING_TYPES = ['secret_text', 'secret_key', 'secrets_store_secret'] as const

export interface VersionMetadata {
  main_module: 'index.js'
  compatibility_date: string
  compatibility_flags?: string[]
  bindings: WorkerBinding[]
  /** 见 KEPT_BINDING_TYPES；不带它等于每次部署清空所有 secret */
  keep_bindings?: string[]
  /** 有存活或退役 DO 类时出现；平台据此创建或删除命名空间 */
  exports?: Record<string, DurableObjectExportMeta>
  annotations: {
    'workers/message': string
    'workers/tag': string
  }
}

// ---------- 部署编排 ----------

export type DeployStage = 'upload' | 'health' | 'promote' | 'done'

export interface DeployStep {
  stage: DeployStage
  message: string
}

export interface DeployResult {
  versionId: string
  hash: string
  /** 仅在执行了健康检查时存在 */
  previewUrl?: string
}
