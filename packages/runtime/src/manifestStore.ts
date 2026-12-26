/** 清单存储与安装账本：D1 表 + 纯函数（哈希、源码解析） */
import type { Manifest } from '@qqbot/sdk'
import { createSchemaEnsurer } from './d1Schema.js'

const TABLE_PLUGINS = 'rt_manifest_plugins'
const TABLE_INSTALLS = 'rt_installs'
const TABLE_CLEANUPS = 'rt_pending_cleanups'
const TABLE_RETIRED_DO = 'rt_retired_do_classes'
const IN_FLIGHT = "status IN ('pending', 'building')"
// 本地判超时的行保留了 Cloudflare 的进行阶段（或尚未拿到状态），没有收到平台终态。
const UNCONFIRMED = "status = 'failed' AND build_uuid IS NOT NULL AND error IS NOT NULL " +
  "AND (cf_status IS NULL OR cf_status IN ('not_found', 'queued', 'initializing', 'running', 'stopped'))"
export const BUILD_NOT_FOUND =
  'Cloudflare 构建列表中找不到该构建：可能已超出 Builds API 的返回范围（构建太多），' +
  '也可能是配置了 CF_WORKER_TAG 但填成了 worker 名字（应填 workers/scripts 返回的 tag）'
export const BUILD_STALE = '构建状态超过 24h 未同步，已按失败处理（实际结果未知）'
// 只替换框架自己的超时提示，保留构建机回报的具体错误。
const MERGE_ERROR = 'COALESCE(NULLIF(NULLIF(error, ?), ?), ?)'
const INSTALL_FIELDS = 'id, action, name, source, manifest_hash, build_uuid, cf_status, status, commit_hash, error, ts'
const PLUGIN_FIELDS = 'name, version, source, manifest, build_error, added_at, updated_at'

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ${TABLE_PLUGINS} (
    name TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    source TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${TABLE_INSTALLS} (
    id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    name TEXT,
    source TEXT,
    manifest_hash TEXT NOT NULL,
    build_uuid TEXT,
    cf_status TEXT,
    status TEXT NOT NULL,
    commit_hash TEXT,
    error TEXT,
    ts INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS rt_installs_in_flight_ts ON ${TABLE_INSTALLS}(ts DESC) WHERE ${IN_FLIGHT}`,
  // 卸载的后半段：等插件真的不在部署里了再收尾（见 uninstall.ts 的 processPendingCleanups）
  `CREATE TABLE IF NOT EXISTS ${TABLE_CLEANUPS} (
    name TEXT PRIMARY KEY,
    purge INTEGER NOT NULL,
    ts INTEGER NOT NULL
  )`,
  // 退役的插件 Durable Object 类。
  //
  // 卸载带 DO 的插件时，新版本不再导出那个类，而 Cloudflare 上已经给它开了命名空间——
  // 平台会拒绝部署（错误码 10064），要求显式声明「删除这个类」。
  // 声明式 exports 模型的写法是一条**墓碑**：`{ "P_xxx_Cls": { type, state: 'deleted' } }`。
  //
  // 但构建机是全新容器、没有持久状态，它不知道「上一次部署过哪些类」。所以卸载的那一刻
  // 把类名记到这里（那是唯一还拿得到原声明清单的时机），构建时随清单一起下发。
  // 写入后**永不删除**：墓碑留着无害（平台会把它标成可移除的 stale 项），
  // 删掉反而会让下一次构建少一条墓碑、部署再次失败。
  `CREATE TABLE IF NOT EXISTS ${TABLE_RETIRED_DO} (
    class_name TEXT PRIMARY KEY,
    plugin TEXT NOT NULL,
    retired_at INTEGER NOT NULL
  )`,
]

/**
 * 插件表后加的列。已有的库里 CREATE TABLE IF NOT EXISTS 什么都不做，只能看 PRAGMA table_info 补上；
 * 列都可空、不带约束，ALTER TABLE ADD COLUMN 在有数据的表上也能直接加，老记录读出来是 NULL。
 */
const ADDED_PLUGIN_COLUMNS: ReadonlyArray<readonly [name: string, type: string]> = [
  /** 安装时读到的声明清单（JSON）。反向依赖、冲突、DO 类比对都靠它；这一列加上之前装的记录为 NULL */
  ['manifest', 'TEXT'],
  /** 构建机回报的构建错误，只对当前 source 有效：换 source 即清空 */
  ['build_error', 'TEXT'],
  /** 构建触发时间。推送构建和旧构建机可能没有账本记录，此时用回报时间。 */
  ['build_error_at', 'INTEGER'],
]

async function migratePluginColumns(db: D1Database): Promise<void> {
  const { results } = await db.prepare(`PRAGMA table_info(${TABLE_PLUGINS})`).all<{ name: string }>()
  const have = new Set(results.map((r) => r.name))
  for (const [column, type] of ADDED_PLUGIN_COLUMNS) {
    if (have.has(column)) continue
    try {
      await db.exec(`ALTER TABLE ${TABLE_PLUGINS} ADD COLUMN ${column} ${type}`)
    } catch (err) {
      // 两个 isolate 同时冷启动会一起补同一列，后到的那个撞 duplicate column——列已经在了，不算失败
      if (!/duplicate column/i.test(err instanceof Error ? err.message : String(err))) throw err
    }
  }
  // 旧错误无法判断先后，保留到迁移后触发的构建成功。
  if (have.has('build_error') && !have.has('build_error_at')) {
    await db
      .prepare(`UPDATE ${TABLE_PLUGINS} SET build_error_at = ? WHERE build_error IS NOT NULL AND build_error_at IS NULL`)
      .bind(Date.now())
      .run()
  }
}

const schema = createSchemaEnsurer(async (db) => {
  // D1 的 exec 按行拆语句：每条压成一行，建表和索引只要一次往返
  await db.exec(SCHEMA.map((stmt) => stmt.replace(/\n\s*/g, ' ')).join('\n'))
  await migratePluginColumns(db)
})

// 只有面板复核超时才需要这个部分索引，普通请求和 Cron 冷启动不额外建索引。
const retryIndex = createSchemaEnsurer(async (db) => {
  await db.exec(`CREATE INDEX IF NOT EXISTS rt_installs_retry_ts ON ${TABLE_INSTALLS}(ts DESC) WHERE ${UNCONFIRMED}`)
})

async function ensureSchema(db: D1Database): Promise<void> {
  await schema.ensure(db)
}

/** 测试用：清掉建表状态 */
export function resetManifestSchema(): void {
  schema.reset()
  retryIndex.reset()
}

/** D1 里记录的插件条目：构建机据此拉源码编译 */
export interface ManifestPluginEntry {
  name: string
  version: string
  source: string
}

/** D1 清单条目的完整形态。管理端点用；构建机只要 ManifestPluginEntry 那三个字段 */
export interface ManifestPluginRecord extends ManifestPluginEntry {
  /** 安装时读到的声明清单；这个字段加入之前装的记录为 null */
  manifest: Manifest | null
  /** 构建机回报的构建错误，只对当前 source 有效 */
  buildError: string | null
  addedAt: number
  updatedAt: number
}

/** 安装/构建账本的一行 */
export interface InstallRecord {
  id: string
  action: 'install' | 'upgrade' | 'uninstall' | 'build'
  name: string | null
  source: string | null
  manifestHash: string
  buildUuid: string | null
  cfStatus: string | null
  status: 'pending' | 'building' | 'ok' | 'failed'
  commitHash: string | null
  error: string | null
  ts: number
}

// ---------- 源码格式 ----------

const GIT_SOURCE = /^git:([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9._-]+)@([0-9a-f]{7,40})(?:#([^#\s]+))?$/
const LOOSE_REPO_SOURCE = /^(?:git:)?([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9._-]+)(?:@([^#\s]+))?(?:#([^#\s]+))?$/
const GITHUB_URL_SOURCE =
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9._-]+)(?:\/tree(?:\/([^/]+)(\/.*)?)?)?$/i

export interface GitSource {
  owner: string
  repo: string
  sha: string
  subdir?: string
}

function isValidRepoName(name: string): boolean {
  return name.length > 0 && name !== '.' && name !== '..' && !name.includes('/')
}

/**
 * 校验并规范化子目录路径：拒绝查询串 `?`、片段 `#`、百分号编码 `%`、反斜杠 `\`、空白/控制字符、
 * 以及 `.` / `..` / 空段，防止拼出畸形或越界的 raw.githubusercontent.com 路径。
 */
function normalizeSubdir(raw: string | undefined): string | undefined | null {
  if (raw === undefined || raw === '') return undefined
  if (/[?#%\\\s\x00-\x1f\x7f]/.test(raw)) return null
  if (raw.startsWith('/')) return null
  const trimmed = raw.replace(/\/+$/, '')
  if (!trimmed) return undefined
  const segments = trimmed.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null
  return segments.join('/')
}

function normalizeUrlSubdir(raw: string | undefined): string | undefined | null {
  if (!raw) return undefined
  const stripped = raw.replace(/^\/+|\/+$/g, '')
  if (!stripped) return undefined
  return normalizeSubdir(stripped)
}

function isValidGitRef(ref: string): boolean {
  if (!ref || /[?#%\\\s\x00-\x1f\x7f]/.test(ref)) return false
  if (ref.startsWith('/') || ref.endsWith('/') || ref.includes('//')) return false
  return !ref.split('/').some((seg) => !seg || seg === '.' || seg === '..')
}

/** 解析源码来源 `git:<owner>/<repo>@<commit>[#<子目录>]`；commit 至少 7 位 hex */
export function parseGitSource(source: string): GitSource | null {
  const m = GIT_SOURCE.exec(source.trim())
  if (!m) return null
  const [, owner, repo, sha, rawSub] = m
  if (!isValidRepoName(repo!)) return null
  const subdir = normalizeSubdir(rawSub)
  if (subdir === null) return null
  return { owner: owner!, repo: repo!, sha: sha!, ...(subdir ? { subdir } : {}) }
}

export type InstallSourceInput =
  | { kind: 'pinned'; source: string; git: GitSource }
  | { kind: 'resolve'; owner: string; repo: string; ref: string | null; subdir?: string }

/**
 * 解析安装端点的宽松来源：
 * - 完整或短 SHA 的 `git:owner/repo@<7..40 hex>[#subdir]`、`owner/repo@<7..40 hex>[#subdir]`，
 *   以及带完整 40 位 SHA 的 GitHub `/tree/<40 hex>[/<subdir>]` 链接直接作为已钉住的来源
 * - `git:owner/repo[@latest|<branch>][#subdir]`、`owner/repo[@latest|<branch>][#subdir]`、
 *   GitHub 仓库 / `/tree/<branch|short-sha>[/<subdir>]` 链接返回 `kind: 'resolve'`，由后端通过 commits.atom 解析为 40 位 SHA
 */
export function parseInstallSourceInput(raw: string): InstallSourceInput | null {
  const s = raw.trim()
  if (!s) return null

  const loose = LOOSE_REPO_SOURCE.exec(s.replace(/\/+$/, ''))
  if (loose) {
    const [, owner, rawRepo, rawRef, rawSub] = loose
    const repo = s.startsWith('git:') ? rawRepo! : rawRepo!.replace(/\.git$/i, '')
    if (!isValidRepoName(repo)) return null
    const subdir = normalizeSubdir(rawSub)
    if (subdir === null) return null
    if (rawRef && /^[0-9a-fA-F]{7,40}$/.test(rawRef)) {
      const sha = rawRef.toLowerCase()
      const normalized = `git:${owner!}/${repo}@${sha}${subdir ? `#${subdir}` : ''}`
      return { kind: 'pinned', source: normalized, git: { owner: owner!, repo, sha, ...(subdir ? { subdir } : {}) } }
    }
    const ref = !rawRef || rawRef === 'latest' || rawRef === 'HEAD' ? null : rawRef
    if (ref !== null && !isValidGitRef(ref)) return null
    return { kind: 'resolve', owner: owner!, repo, ref, ...(subdir ? { subdir } : {}) }
  }

  const cleanedUrl = s.replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '')
  const gh = GITHUB_URL_SOURCE.exec(cleanedUrl)
  if (!gh) return null
  const [, owner, repo, rawRef, rawSub] = gh
  if (!isValidRepoName(repo!)) return null
  let ref: string | null = null
  if (rawRef) {
    try {
      ref = decodeURIComponent(rawRef)
    } catch {
      return null
    }
    if (ref === 'HEAD') ref = null
    else if (!isValidGitRef(ref)) return null
  }
  const subdir = normalizeUrlSubdir(rawSub)
  if (subdir === null) return null
  if (ref && /^[0-9a-fA-F]{40}$/.test(ref)) {
    const sha = ref.toLowerCase()
    const normalized = `git:${owner!}/${repo!}@${sha}${subdir ? `#${subdir}` : ''}`
    return { kind: 'pinned', source: normalized, git: { owner: owner!, repo: repo!, sha, ...(subdir ? { subdir } : {}) } }
  }
  return { kind: 'resolve', owner: owner!, repo: repo!, ref, ...(subdir ? { subdir } : {}) }
}

/** 同一个插件仓库（owner/repo 加子目录），不看 commit：用来判断一次安装是「升级」还是「换了别家的代码」 */
export function sameGitRepo(a: GitSource, b: GitSource): boolean {
  return a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase() && (a.subdir ?? '') === (b.subdir ?? '')
}

/** 声明清单（manifest.json）在源码仓库里的 raw 地址；dist/ 里的旧位置兜底一份 */
export function rawManifestUrl(git: GitSource, dist = false): string {
  const dir = git.subdir ? `${git.subdir}/${dist ? 'dist/' : ''}` : dist ? 'dist/' : ''
  return `https://raw.githubusercontent.com/${git.owner}/${git.repo}/${git.sha}/${dir}manifest.json`
}

/** 插件目录里其他文件（package.json、lockfile）的 raw 地址，与声明清单同一目录 */
export function rawPluginFileUrl(git: GitSource, file: string): string {
  const dir = git.subdir ? `${git.subdir}/` : ''
  return `https://raw.githubusercontent.com/${git.owner}/${git.repo}/${git.sha}/${dir}${file}`
}

// ---------- 哈希（纯函数） ----------

/**
 * 插件集哈希：对 [name, version, source] 三元组按名排序后 JSON 序列化取 sha256。
 * 触发构建时写入账本，构建机拿到的清单哈希与之对照，即可发现"构建的清单"与"触发的清单"是否一致。
 */
export async function manifestHash(plugins: readonly ManifestPluginEntry[]): Promise<string> {
  const canonical = JSON.stringify(
    [...plugins].map((p) => [p.name, p.version, p.source]).sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0)),
  )
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

// ---------- 存储 ----------

function rowToEntry(row: Record<string, unknown>): ManifestPluginEntry {
  return { name: row.name as string, version: row.version as string, source: row.source as string }
}

/** manifest 列是 JSON 文本；坏掉或缺 name 的当作没有，别让一条脏数据拖垮整个列表 */
function parseManifestColumn(value: unknown): Manifest | null {
  if (typeof value !== 'string' || value === '') return null
  try {
    const parsed = JSON.parse(value) as unknown
    return typeof parsed === 'object' && parsed !== null && typeof (parsed as { name?: unknown }).name === 'string'
      ? (parsed as Manifest)
      : null
  } catch {
    return null
  }
}

function rowToRecord(row: Record<string, unknown>): ManifestPluginRecord {
  return {
    ...rowToEntry(row),
    manifest: parseManifestColumn(row.manifest),
    buildError: typeof row.build_error === 'string' ? row.build_error : null,
    addedAt: typeof row.added_at === 'number' ? row.added_at : 0,
    updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
  }
}

function rowToInstall(row: Record<string, unknown>): InstallRecord {
  return {
    id: row.id as string,
    action: row.action as InstallRecord['action'],
    name: (row.name as string | null) ?? null,
    source: (row.source as string | null) ?? null,
    manifestHash: row.manifest_hash as string,
    buildUuid: (row.build_uuid as string | null) ?? null,
    cfStatus: (row.cf_status as string | null) ?? null,
    status: row.status as InstallRecord['status'],
    commitHash: (row.commit_hash as string | null) ?? null,
    error: (row.error as string | null) ?? null,
    ts: row.ts as number,
  }
}

export async function listManifestPlugins(db: D1Database): Promise<ManifestPluginEntry[]> {
  await ensureSchema(db)
  const { results } = await db
    .prepare(`SELECT name, version, source FROM ${TABLE_PLUGINS} ORDER BY name`)
    .all<Record<string, unknown>>()
  return results.map(rowToEntry)
}

/** 带声明清单与构建错误的完整条目，按名排序 */
export async function listManifestPluginRecords(db: D1Database): Promise<ManifestPluginRecord[]> {
  await ensureSchema(db)
  const { results } = await db
    .prepare(`SELECT ${PLUGIN_FIELDS} FROM ${TABLE_PLUGINS} ORDER BY name`)
    .all<Record<string, unknown>>()
  return results.map(rowToRecord)
}

/** 检查单个插件更新时，来源和声明清单取自同一条记录。 */
export async function getManifestPluginRecord(db: D1Database, name: string): Promise<ManifestPluginRecord | null> {
  await ensureSchema(db)
  const row = await db.prepare(`SELECT ${PLUGIN_FIELDS} FROM ${TABLE_PLUGINS} WHERE name = ?`)
    .bind(name)
    .first<Record<string, unknown>>()
  return row ? rowToRecord(row) : null
}

async function getPluginRow(db: D1Database, name: string): Promise<Record<string, unknown> | null> {
  await ensureSchema(db)
  return db
    .prepare(`SELECT name, version, source, added_at FROM ${TABLE_PLUGINS} WHERE name = ?`)
    .bind(name)
    .first<Record<string, unknown>>()
}

export async function getManifestPlugin(db: D1Database, name: string): Promise<ManifestPluginEntry | null> {
  const row = await getPluginRow(db, name)
  return row ? rowToEntry(row) : null
}

/**
 * 写入（或覆盖）一个插件条目。带上 `manifest` 就连声明清单一起存；
 * 指定 expectedSource 时只更新仍匹配的记录，返回 false 表示它已被卸载或替换。
 */
export async function upsertManifestPlugin(
  db: D1Database,
  entry: ManifestPluginEntry & { manifest?: Manifest | null; expectedSource?: string | undefined },
  now = Date.now(),
): Promise<boolean> {
  await ensureSchema(db)
  const manifest = entry.manifest ? JSON.stringify(entry.manifest) : null
  if (entry.expectedSource !== undefined) {
    const { meta } = await db.prepare(
      `UPDATE ${TABLE_PLUGINS} SET version = ?, source = ?, manifest = ?, updated_at = ?, build_error = NULL, build_error_at = NULL
       WHERE name = ? AND source = ?`,
    ).bind(entry.version, entry.source, manifest, now, entry.name, entry.expectedSource).run()
    return meta.changes > 0
  }
  const existing = await getPluginRow(db, entry.name)
  const addedAt = typeof existing?.added_at === 'number' ? existing.added_at : now
  await db
    .prepare(
      `INSERT OR REPLACE INTO ${TABLE_PLUGINS} (name, version, source, manifest, build_error, added_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?)`,
    )
    .bind(entry.name, entry.version, entry.source, manifest, addedAt, now)
    .run()
  return true
}

export async function deleteManifestPlugin(db: D1Database, name: string): Promise<void> {
  await ensureSchema(db)
  await db.prepare(`DELETE FROM ${TABLE_PLUGINS} WHERE name = ?`).bind(name).run()
}

/** 同一 source 的失败回报可能乱序，旧构建不能把错误时间往回拨。 */
export async function setPluginBuildError(db: D1Database, name: string, source: string, message: string, at = Date.now()): Promise<void> {
  await ensureSchema(db)
  await db
    .prepare(`UPDATE ${TABLE_PLUGINS} SET build_error = ?, build_error_at = ?
      WHERE name = ? AND source = ? AND (build_error_at IS NULL OR build_error_at <= ?)`)
    .bind(message, at, name, source, at)
    .run()
}

/** 回滚到旧版后写入的错误没有时间戳，沿用清单更新时间作为下界。 */
export async function clearPluginBuildErrors(db: D1Database, before: number): Promise<void> {
  await ensureSchema(db)
  await db
    .prepare(`UPDATE ${TABLE_PLUGINS} SET build_error = NULL, build_error_at = NULL
      WHERE build_error IS NOT NULL AND COALESCE(build_error_at, updated_at) < ?`)
    .bind(before)
    .run()
}

export interface NewInstall {
  action: InstallRecord['action']
  name: string | null
  source: string | null
  manifestHash: string
  status: InstallRecord['status']
  buildUuid?: string | null
  /** 触发构建前选定的暂存记录，与 build 行同一事务写入 */
  pendingIds?: readonly string[]
  error?: string | null
}

/** 账本保留条数：账本是排障用的近期流水，不是审计日志，超出即清 */
const INSTALL_RETENTION = 100

export async function insertInstall(db: D1Database, input: NewInstall, now = Date.now()): Promise<InstallRecord> {
  await ensureSchema(db)
  const record: InstallRecord = {
    id: crypto.randomUUID(),
    action: input.action,
    name: input.name,
    source: input.source,
    manifestHash: input.manifestHash,
    buildUuid: input.buildUuid ?? null,
    cfStatus: null,
    status: input.status,
    commitHash: null,
    error: input.error ?? null,
    ts: now,
  }
  const insert = db
    .prepare(
      `INSERT INTO ${TABLE_INSTALLS} (id, action, name, source, manifest_hash, build_uuid, cf_status, status, commit_hash, error, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(record.id, record.action, record.name, record.source, record.manifestHash, record.buildUuid, record.cfStatus, record.status, record.commitHash, record.error, record.ts)
  // 并发同步只能看见未绑定的暂存记录或完整构建，避免拿暂存时间判断新构建超时。
  if (record.action === 'build' && record.buildUuid && input.pendingIds?.length) {
    await db.batch([insert, ...pendingBuildingUpdates(db, record.buildUuid, input.pendingIds)])
  } else {
    await insert.run()
  }
  // 顺带把超出保留条数的旧记录清掉；清理失败不影响安装本身（下次写入会再试）
  await db
    .prepare(
      `DELETE FROM ${TABLE_INSTALLS} WHERE id NOT IN (SELECT id FROM ${TABLE_INSTALLS} ORDER BY ts DESC LIMIT ${INSTALL_RETENTION})`,
    )
    .run()
    .catch(() => {})
  return record
}

/** 按 id 收敛没有 build_uuid 的卡死记录，跳过同步期间已并入构建或已结束的记录 */
export async function updateInstallById(
  db: D1Database,
  id: string,
  patch: { status: InstallRecord['status']; error?: string | null },
): Promise<void> {
  await ensureSchema(db)
  await db
    .prepare(`UPDATE ${TABLE_INSTALLS} SET status = ?, error = ? WHERE id = ? AND build_uuid IS NULL AND ${IN_FLIGHT}`)
    .bind(patch.status, patch.error ?? null, id)
    .run()
}

/** D1 单条 SQL 最多 100 个绑定参数；预留固定参数后按批分块 */
const IN_CHUNK_SIZE = 80

/**
 * 触发构建后，把 pending 记录并入这次构建。
 *
 * 不按清单哈希筛：构建机在构建那一刻拉的是**最新**清单，触发之前写下的每一条改动都在里面。
 * 以前按哈希精确匹配，一次写好几条（批量更新）时每条记录存的是写它那一刻的哈希，
 * 只有最后一条对得上，前面几条会一直 pending，24 小时后被收敛成「失败」——其实早就上线了。
 *
 * 传入 `ids`（在调 Cloudflare API 之前采集的 pending id 列表）时，只并入这批记录：
 * 避免在触发构建的 HTTP 往返期间并发写入（或 `build: false` 暂存）的新记录被误绑到这次构建。
 */
function pendingBuildingUpdates(db: D1Database, buildUuid: string, ids?: readonly string[]): D1PreparedStatement[] {
  if (ids === undefined) {
    return [db.prepare(`UPDATE ${TABLE_INSTALLS} SET status = 'building', build_uuid = ? WHERE status = 'pending'`).bind(buildUuid)]
  }
  const updates: D1PreparedStatement[] = []
  for (let i = 0; i < ids.length; i += IN_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + IN_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    updates.push(
      db
        .prepare(`UPDATE ${TABLE_INSTALLS} SET status = 'building', build_uuid = ? WHERE status = 'pending' AND id IN (${placeholders})`)
        .bind(buildUuid, ...chunk),
    )
  }
  return updates
}

export async function markPendingBuilding(db: D1Database, buildUuid: string, ids?: readonly string[]): Promise<void> {
  await ensureSchema(db)
  const updates = pendingBuildingUpdates(db, buildUuid, ids)
  if (updates.length) await db.batch(updates)
}

/**
 * 清单改完已经和线上部署一致（撤销了还没上线的改动），pending 记录不用等构建，直接算完成。
 * 传入 `ids` 时只收敛采集到的那批 pending 记录，避免误把并发写入的新 pending 或其它状态行改写成 ok。
 */
export async function settlePendingInstalls(db: D1Database, ids?: readonly string[]): Promise<void> {
  await ensureSchema(db)
  if (ids === undefined) {
    await db.prepare(`UPDATE ${TABLE_INSTALLS} SET status = 'ok' WHERE status = 'pending'`).run()
    return
  }
  if (ids.length === 0) return
  for (let i = 0; i < ids.length; i += IN_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + IN_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    await db
      .prepare(`UPDATE ${TABLE_INSTALLS} SET status = 'ok' WHERE status = 'pending' AND id IN (${placeholders})`)
      .bind(...chunk)
      .run()
  }
}

/**
 * 按 build_uuid 同步状态。一条语句就更新了这次构建的全部账本记录（安装、升级、卸载与构建本身共用一个 uuid），
 * 调用方按 uuid 去重调一次即可。同步期间别处已写入终态时，过期结果不能覆盖它。
 *
 * 错误信息只补不盖：构建机回报的具体原因（哪个插件、为什么）先到，
 * 之后 Builds API 同步过来的只是一句「构建未成功：fail」，不能把前者冲掉。
 * cfStatus / commitHash 没给（或给了 null）就保留原值：24 小时收敛只知道「超时了」，
 * 以前会顺手把已经同步到的 commit 与 Cloudflare 状态写成 NULL。
 */
export async function updateInstallByBuildUuid(
  db: D1Database,
  buildUuid: string,
  patch: { status: InstallRecord['status']; cfStatus?: string | null; commitHash?: string | null; error?: string | null },
  expiredBefore?: number,
): Promise<boolean> {
  await ensureSchema(db)
  const confirmed = patch.status === 'ok' || (patch.status === 'failed' && patch.cfStatus && patch.cfStatus !== 'not_found')
  const eligible = confirmed ? `(${IN_FLIGHT} OR (${UNCONFIRMED}))` : IN_FLIGHT
  // 旧部署可能刚补写 build 行。与超时写入同一条语句复核触发时间，避免逐条查询和读写间隙。
  const guard = expiredBefore === undefined
    ? ''
    : `AND NOT EXISTS (SELECT 1 FROM ${TABLE_INSTALLS} WHERE action = 'build' AND build_uuid = ? AND ts >= ?)`
  const result = await db
    .prepare(
      `UPDATE ${TABLE_INSTALLS} SET status = ?, cf_status = COALESCE(?, cf_status), commit_hash = COALESCE(?, commit_hash),
       error = ${MERGE_ERROR} WHERE build_uuid = ? AND ${eligible} ${guard}`,
    )
    .bind(
      patch.status, patch.cfStatus ?? null, patch.commitHash ?? null, BUILD_NOT_FOUND, BUILD_STALE, patch.error ?? null, buildUuid,
      ...(expiredBefore === undefined ? [] : [buildUuid, expiredBefore]),
    )
    .run()
  return result.meta.changes > 0
}

/** 构建机回报的失败原因只替换本地超时提示，不覆盖已有的具体错误。 */
export async function attachBuildError(db: D1Database, buildUuid: string, message: string): Promise<void> {
  await ensureSchema(db)
  await db
    .prepare(`UPDATE ${TABLE_INSTALLS} SET error = ${MERGE_ERROR} WHERE build_uuid = ?`)
    .bind(BUILD_NOT_FOUND, BUILD_STALE, message, buildUuid)
    .run()
}

export async function listInstalls(db: D1Database, limit = 50): Promise<InstallRecord[]> {
  await ensureSchema(db)
  const { results } = await db
    .prepare(`SELECT ${INSTALL_FIELDS} FROM ${TABLE_INSTALLS} ORDER BY ts DESC LIMIT ?`)
    .bind(Math.min(200, Math.max(1, limit)))
    .all<Record<string, unknown>>()
  return results.map(rowToInstall)
}

/** 构建决策只看在途记录，面板主动刷新时还可复核近期的本地超时。 */
export async function listInFlightInstalls(db: D1Database, retryTimeoutsSince?: number): Promise<InstallRecord[]> {
  await ensureSchema(db)
  // 在途与失败互斥。分开查让 SQLite 分别使用对应的部分索引，OR 会扫描整个账本。
  const select = `SELECT ${INSTALL_FIELDS} FROM ${TABLE_INSTALLS} WHERE`
  let sql = `${select} ${IN_FLIGHT}`
  if (retryTimeoutsSince !== undefined) {
    await retryIndex.ensure(db)
    sql += ` UNION ALL ${select} ${UNCONFIRMED} AND ts >= ?`
  }
  const query = db.prepare(`${sql} ORDER BY ts DESC`)
  const { results } = await (retryTimeoutsSince === undefined ? query : query.bind(retryTimeoutsSince)).all<Record<string, unknown>>()
  return results.map(rowToInstall)
}

/** 构建机按自己的 UUID 对照触发时的清单，包括已记为终态的构建。 */
export async function getTriggeredBuild(db: D1Database, buildUuid: string): Promise<InstallRecord | null> {
  await ensureSchema(db)
  const row = await db
    .prepare(`SELECT ${INSTALL_FIELDS} FROM ${TABLE_INSTALLS} WHERE action = 'build' AND build_uuid = ? ORDER BY ts DESC LIMIT 1`)
    .bind(buildUuid)
    .first<Record<string, unknown>>()
  return row ? rowToInstall(row) : null
}

/**
 * 账本里出现过的全部插件名，一条 DISTINCT 查询，不受 listInstalls 条数上限的影响。
 * 清数据时拿它认领 D1 表（见 purge.ts 的 knownPluginNames）。注意账本本身只留最近 INSTALL_RETENTION 条，
 * 很久以前卸载的插件名字早就不在这里了——所以它只是「已知插件名」的来源之一，不是全部。
 */
export async function listInstallNames(db: D1Database): Promise<string[]> {
  await ensureSchema(db)
  const { results } = await db
    .prepare(`SELECT DISTINCT name FROM ${TABLE_INSTALLS} WHERE name IS NOT NULL`)
    .all<{ name: unknown }>()
  return results.map((r) => r.name).filter((n): n is string => typeof n === 'string' && n !== '')
}

// ---------- 卸载的后半段 ----------

export interface PendingCleanup {
  name: string
  /** 卸载时选了连数据一起清 */
  purge: boolean
  ts: number
}

/** 卸载时记一条：等插件不在部署里了，再删一遍 onInstall 标记、按需再清一遍数据 */
export async function addPendingCleanup(db: D1Database, name: string, purge: boolean, now = Date.now()): Promise<void> {
  await ensureSchema(db)
  await db.prepare(`INSERT OR REPLACE INTO ${TABLE_CLEANUPS} (name, purge, ts) VALUES (?, ?, ?)`).bind(name, purge ? 1 : 0, now).run()
}

export async function removePendingCleanup(db: D1Database, name: string): Promise<void> {
  await ensureSchema(db)
  await db.prepare(`DELETE FROM ${TABLE_CLEANUPS} WHERE name = ?`).bind(name).run()
}

export async function listPendingCleanups(db: D1Database): Promise<PendingCleanup[]> {
  await ensureSchema(db)
  const { results } = await db.prepare(`SELECT name, purge, ts FROM ${TABLE_CLEANUPS} ORDER BY ts`).all<Record<string, unknown>>()
  return results.map((r) => ({ name: r.name as string, purge: r.purge === 1 || r.purge === true, ts: r.ts as number }))
}

// ---------------------------------------------------------------- 退役的 DO 类

/** 卸载带 Durable Object 的插件时记下来的类名，构建时据此生成删除墓碑 */
export interface RetiredDoClass {
  /** Worker 里实际导出的类名，形如 `P_<plugin>_<ClassName>` */
  className: string
  /** 原属插件名，只用于展示与排障 */
  plugin: string
  retiredAt: number
}

/**
 * 记下某个插件退役的 DO 类。
 *
 * 调用时机只有一个：卸载插件、而且它的声明清单里有 `durableObjects`。
 * 那一刻是**唯一还能拿到原始类名**的时刻——记录一删，构建机就再也无从得知
 * 曾经存在过哪些类，而 Cloudflare 要求删除类必须显式声明墓碑（错误码 10064）。
 *
 * 幂等：同一个类被记两次只是刷新时间，不会产生重复墓碑。
 */
export async function addRetiredDoClasses(
  db: D1Database,
  plugin: string,
  classNames: readonly string[],
  now = Date.now(),
): Promise<void> {
  if (classNames.length === 0) return
  await ensureSchema(db)
  await db.batch(
    classNames.map((className) =>
      db.prepare(`INSERT OR REPLACE INTO ${TABLE_RETIRED_DO} (class_name, plugin, retired_at) VALUES (?, ?, ?)`).bind(className, plugin, now),
    ),
  )
}

/** 全部退役的 DO 类。用于构建时生成删除墓碑 */
export async function listRetiredDoClasses(db: D1Database): Promise<RetiredDoClass[]> {
  await ensureSchema(db)
  const { results } = await db
    .prepare(`SELECT class_name, plugin, retired_at FROM ${TABLE_RETIRED_DO} ORDER BY retired_at`)
    .all<Record<string, unknown>>()
  return results.map((row) => ({
    className: String(row['class_name'] ?? ''),
    plugin: String(row['plugin'] ?? ''),
    retiredAt: Number(row['retired_at'] ?? 0),
  })).filter((row) => row.className)
}
