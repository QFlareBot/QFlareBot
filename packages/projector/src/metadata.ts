import { collectDurableObjects } from './glue.js'
import {
  ADMIN_LOGIN_RATE_LIMIT,
  ADMIN_LOGIN_RATE_LIMIT_PERIOD,
  KEPT_BINDING_TYPES,
  type BaseBindings,
  type DeployManifest,
  type VersionMetadata,
  type WorkerBinding,
} from './types.js'
import { PROVISIONED_PLACEHOLDER, retiredTombstones } from './wrangler.js'

/** `workers/tag` 取投影哈希前缀（平台上限 100 字符） */
export const TAG_LENGTH = 20

export function defaultMessage(manifest: DeployManifest, hash: string): string {
  return `qqbot projection ${hash.slice(0, 8)} · core ${manifest.core.version} · ${manifest.plugins.length} plugins`
}

export function buildBindings(bindings: BaseBindings, manifest: DeployManifest): WorkerBinding[] {
  const out: WorkerBinding[] = [
    { type: 'kv_namespace', name: bindings.kv.binding, namespace_id: bindings.kv.namespaceId },
  ]
  if (bindings.d1?.databaseId && bindings.d1.databaseId !== PROVISIONED_PLACEHOLDER) {
    out.push({ type: 'd1', name: bindings.d1.binding, database_id: bindings.d1.databaseId })
  }
  if (bindings.r2?.bucketName && bindings.r2.bucketName !== PROVISIONED_PLACEHOLDER) {
    out.push({ type: 'r2_bucket', name: bindings.r2.binding, bucket_name: bindings.r2.bucketName })
  }
  for (const [name, text] of Object.entries(bindings.vars ?? {})) {
    if (name !== ADMIN_LOGIN_RATE_LIMIT_PERIOD) out.push({ type: 'plain_text', name, text })
  }
  // 只有部署了登录限流绑定才下发其周期，且周期以绑定配置为准。
  const loginRateLimit = bindings.rateLimits?.find(({ name }) => name === ADMIN_LOGIN_RATE_LIMIT)
  if (loginRateLimit) {
    out.push({ type: 'plain_text', name: ADMIN_LOGIN_RATE_LIMIT_PERIOD, text: String(loginRateLimit.simple.period) })
  }
  if (bindings.images) out.push({ type: 'images', name: bindings.images.binding })
  if (bindings.browser) out.push({ type: 'browser', name: bindings.browser.binding })
  if (bindings.ai) {
    const binding: WorkerBinding = { type: 'ai', name: bindings.ai.binding }
    if (bindings.ai.staging !== undefined) binding.staging = bindings.ai.staging
    out.push(binding)
  }
  for (const email of bindings.sendEmail ?? []) {
    // 与 Wrangler 上传时的字段一致；remote 只供本地开发使用。
    const binding: WorkerBinding = { type: 'send_email', name: email.name }
    if (email.allowed_sender_addresses !== undefined) binding.allowed_sender_addresses = email.allowed_sender_addresses
    if (email.destination_address !== undefined) binding.destination_address = email.destination_address
    else if (email.allowed_destination_addresses !== undefined) binding.allowed_destination_addresses = email.allowed_destination_addresses
    out.push(binding)
  }
  for (const { name, namespace_id, simple } of bindings.rateLimits ?? []) {
    out.push({ type: 'ratelimit', name, namespace_id, simple })
  }
  for (const d of collectDurableObjects(manifest.plugins)) {
    out.push({ type: 'durable_object_namespace', name: d.exportName, class_name: d.exportName })
  }
  return out
}

export function buildVersionMetadata(opts: {
  manifest: DeployManifest
  bindings: BaseBindings
  compatibilityDate: string
  compatibilityFlags?: string[]
  hash: string
  message?: string
}): VersionMetadata {
  const metadata: VersionMetadata = {
    main_module: 'index.js',
    compatibility_date: opts.compatibilityDate,
    bindings: buildBindings(opts.bindings, opts.manifest),
    // 少了这行，每次部署都会清空 Worker 上的全部 secret，见 KEPT_BINDING_TYPES
    keep_bindings: [...KEPT_BINDING_TYPES],
    annotations: {
      'workers/message': opts.message ?? defaultMessage(opts.manifest, opts.hash),
      'workers/tag': opts.hash.slice(0, TAG_LENGTH),
    },
  }
  if (opts.compatibilityFlags?.length) metadata.compatibility_flags = [...opts.compatibilityFlags]

  const durableObjects = collectDurableObjects(opts.manifest.plugins)
  if (durableObjects.length > 0) {
    metadata.exports = Object.fromEntries(
      durableObjects.map((d) => [d.exportName, { type: 'durable-object', storage: 'sqlite' }]),
    )
  }
  const retired = retiredTombstones({ metadata, retiredDoClasses: opts.manifest.retiredDoClasses ?? [] })
  if (Object.keys(retired).length > 0) metadata.exports = { ...metadata.exports, ...retired }
  return metadata
}
