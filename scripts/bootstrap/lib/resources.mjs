/** 存储资源：KV / D1 / R2 按名字查到即复用、缺了才建；以及 D1 里已安装的插件集 */

import { BootstrapError, cfFetch } from './cf.mjs'

/** KV：按 title 查找，缺则创建；返回 { id, created } */
export async function ensureKv(token, accountId, title) {
  let page = 1
  for (;;) {
    const list = await cfFetch(token, `/accounts/${accountId}/storage/kv/namespaces?per_page=100&page=${page}`)
    const hit = list.find((n) => n.title === title)
    if (hit) return { id: hit.id, created: false }
    if (!list?.length || list.length < 100) break
    page++
  }
  const created = await cfFetch(token, `/accounts/${accountId}/storage/kv/namespaces`, { method: 'POST', body: { title } })
  return { id: created.id, created: true }
}

/** D1：按名称查找，只读；没有返回 null */
export async function findD1(token, accountId, name) {
  let page = 1
  for (;;) {
    const list = await cfFetch(token, `/accounts/${accountId}/d1/database?per_page=100&page=${page}`)
    const hit = list.find((d) => d.name === name)
    if (hit) return { id: hit.uuid }
    if (!list?.length || list.length < 100) return null
    page++
  }
}

/** D1：按名称查找，缺则创建；返回 { id, created } */
export async function ensureD1(token, accountId, name) {
  const hit = await findD1(token, accountId, name)
  if (hit) return { id: hit.id, created: false }
  const created = await cfFetch(token, `/accounts/${accountId}/d1/database`, { method: 'POST', body: { name } })
  return { id: created.uuid, created: true }
}

/**
 * R2：按名称直查，缺则创建。未激活/无权限时抛 BootstrapError（调用方降级）。
 *
 * 不再列举桶列表（R2 列表端点走 cursor 分页而非 page 参数，账户有 ≥100 个桶时 page++ 会死循环）。
 * 直查不存在时 Cloudflare 回 HTTP 404 / 错误码 10006；未激活 R2（10042）或鉴权失败照常抛出。
 */
export async function ensureR2(token, accountId, name) {
  try {
    const existing = await cfFetch(token, `/accounts/${accountId}/r2/buckets/${encodeURIComponent(name)}`)
    return { name: existing?.name || name, created: false }
  } catch (err) {
    const isNotEnabled = err instanceof BootstrapError && err.errors?.some((e) => e.code === 10042)
    const isNotFound =
      err instanceof BootstrapError &&
      !isNotEnabled &&
      (err.errors?.some((e) => e.code === 10006) || err.status === 404)
    if (!isNotFound) throw err
  }
  await cfFetch(token, `/accounts/${accountId}/r2/buckets`, { method: 'POST', body: { name } })
  return { name, created: true }
}

/** 已安装插件集所在的 D1 表；表名与列由 lib.test.mjs 断言与 packages/runtime/src/manifestStore.ts 一致 */
export const MANIFEST_PLUGINS_TABLE = 'rt_manifest_plugins'

/** 退役的插件 Durable Object 类所在的 D1 表；表名与列由 lib.test.mjs 断言与 packages/runtime/src/manifestStore.ts 一致 */
export const RETIRED_DO_TABLE = 'rt_retired_do_classes'

async function d1Query(token, accountId, databaseId, sql, params = []) {
  const result = await cfFetch(token, `/accounts/${accountId}/d1/database/${databaseId}/query`, {
    method: 'POST',
    body: { sql, params },
  })
  return result?.[0]?.results ?? []
}

/**
 * 读 D1 里已安装的插件集（与 /admin/build-manifest 读的是同一张表）。
 *
 * 引导的部署要是只打包仓库内置清单，重跑一次就会把面板里装的插件从线上抹掉
 * （数据还在 D1，插件不跑了），要等下一次构建才回来。这里直接读 D1、不走线上 Worker 的
 * 构建清单端点：主 token 本来就有 D1 权限，线上 Worker 的鉴权引导却不一定拿得到
 * （向导重跑时管理密钥可能是新生成的）；Worker 删过、D1 还留着的情况也只有这条路读得到。
 *
 * 表不存在（新库、从没装过插件）= 空集；其余失败照常抛出，不猜。
 */
export async function readInstalledPlugins(token, accountId, databaseId) {
  const tables = await d1Query(token, accountId, databaseId, `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, [
    MANIFEST_PLUGINS_TABLE,
  ])
  if (!tables.length) return []
  const rows = await d1Query(token, accountId, databaseId, `SELECT name, version, source FROM ${MANIFEST_PLUGINS_TABLE} ORDER BY name`)
  return rows.map((r) => ({ name: r.name, version: r.version, source: r.source }))
}

/**
 * 读 D1 里记录的退役 Durable Object 类（与 /admin/build-manifest 的 listRetiredDoClasses 读同一张表）。
 *
 * 卸载过带 DO 的插件后重跑引导时，必须把这些退役类名随 MANIFEST_FILE 传给构建/投影器以生成删除墓碑，
 * 否则 Cloudflare 会以错误码 10064 拒绝部署。表不存在（新库或老版本未建此表）= 空集；其余失败照常抛出。
 */
export async function readRetiredDoClasses(token, accountId, databaseId) {
  const tables = await d1Query(token, accountId, databaseId, `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, [
    RETIRED_DO_TABLE,
  ])
  if (!tables.length) return []
  const rows = await d1Query(
    token,
    accountId,
    databaseId,
    `SELECT class_name, plugin, retired_at FROM ${RETIRED_DO_TABLE} ORDER BY retired_at`,
  )
  return rows
    .map((r) => ({
      className: String(r.class_name ?? ''),
      plugin: String(r.plugin ?? ''),
      retiredAt: Number(r.retired_at ?? 0),
    }))
    .filter((r) => r.className)
}
