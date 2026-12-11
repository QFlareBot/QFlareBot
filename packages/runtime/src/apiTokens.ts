/**
 * 细粒度 API 令牌（Scoped API Tokens）：供开发 Agent、CLI 与自动化脚本调用管理 API，
 * 避免直接暴露最高权限的 ADMIN_TOKEN，支持按权限组授权、设置过期时间与随时吊销。
 *
 * 令牌格式：`qfb_<43 字符 base64url>`（256 bit 熵）。D1 只存 SHA-256 哈希，明文只在创建时返回一次。
 */
import { createSchemaEnsurer } from './d1Schema.js'
import { json } from './http.js'

export const API_TOKEN_PREFIX = 'qfb_'
export const API_TOKEN_RE = /^qfb_[A-Za-z0-9_-]{43}$/
export const MAX_API_TOKENS = 50

export function isApiTokenFormat(value: string): boolean {
  return API_TOKEN_RE.test(value)
}
/** 更新 last_used_at 的节流间隔：高频调试时不每次请求都写 D1，保护免费版写配额 */
export const LAST_USED_THROTTLE_MS = 5 * 60_000

export const API_TOKEN_SCOPES = [
  'debug',
  'plugins:read',
  'plugins:write',
  'logs:read',
  'settings:read',
  'settings:write',
  'qq:send',
  'qq:manage',
] as const

export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number]

export interface ApiTokenScopeMeta {
  scope: ApiTokenScope
  label: string
  description: string
  /** 是否默认在面板创建对话框中勾选（安全开发闭环权限默认勾，高危项默认不勾） */
  defaultChecked: boolean
  /** 高危权限：会真实影响线上 QQ 用户或全局配置 */
  highRisk?: boolean
}

export const API_TOKEN_SCOPE_META: readonly ApiTokenScopeMeta[] = [
  {
    scope: 'debug',
    label: '调试与模拟',
    description: '模拟事件、手动触发定时任务、直接调用插件工具、访问插件管理路由',
    defaultChecked: true,
  },
  {
    scope: 'plugins:read',
    label: '插件只读',
    description: '查看运行状态、插件清单、安装预检、检查更新、构建记录与存储占用',
    defaultChecked: true,
  },
  {
    scope: 'plugins:write',
    label: '插件管理',
    description: '安装/更新/卸载插件、触发构建、改配置与开关、清理孤儿数据（装插件即信任对应仓库代码在 Worker 内运行）',
    defaultChecked: true,
  },
  {
    scope: 'logs:read',
    label: '日志与实时事件',
    description: '查看分发日志、开关实时调试、查看与清空实时事件、存储占用',
    defaultChecked: true,
  },
  {
    scope: 'settings:read',
    label: '读取运行设置',
    description: '读取脱敏后的运行时快照（不含密钥明文）',
    defaultChecked: false,
  },
  {
    scope: 'settings:write',
    label: '修改运行设置',
    description: '修改安全模式、命令前缀、日志正文开关等（不可修改 Bot 管理员名单）',
    defaultChecked: false,
  },
  {
    scope: 'qq:send',
    label: '真实发送 QQ 消息',
    description: '调用主动发送接口向真实群聊或好友发消息',
    defaultChecked: false,
    highRisk: true,
  },
  {
    scope: 'qq:manage',
    label: '管理 QQ 面板与菜单',
    description: '读写与删除 QQ 指令面板、单聊自定义菜单、生成分享链接',
    defaultChecked: false,
    highRisk: true,
  },
]

const VALID_SCOPE_SET = new Set<string>(API_TOKEN_SCOPES)

export function isValidScope(value: unknown): value is ApiTokenScope {
  return typeof value === 'string' && VALID_SCOPE_SET.has(value)
}

export interface ApiTokenSummary {
  id: string
  name: string
  /** 令牌前缀（前 12 位，如 qfb_AbCdEf12），便于在列表中识别 */
  prefix: string
  scopes: ApiTokenScope[]
  createdAt: number
  expiresAt: number | null
  lastUsedAt: number | null
}

export function hasAnyScope(
  token: Pick<ApiTokenSummary, 'scopes'> | undefined,
  required: readonly ApiTokenScope[],
): boolean {
  if (!token) return false
  return required.some((s) => token.scopes.includes(s))
}

/** 构造统一的 403 权限范围不足响应，供管理端点、插件安装与插件路由复用 */
export function insufficientScopeResponse(
  required: readonly ApiTokenScope[],
  message = `权限不足：该操作需要 ${required.join(' 或 ')} 权限`,
): Response {
  return json(
    {
      ok: false,
      error: message,
      code: 'insufficient_scope',
      requiredScopes: [...required],
    },
    403,
  )
}

const TABLE = 'rt_api_tokens'
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ${TABLE} (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    scopes TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    last_used_at INTEGER
  )`,
]

const schema = createSchemaEnsurer(async (db) => {
  await db.exec(SCHEMA.map((s) => s.replace(/\n\s*/g, ' ')).join('\n'))
})

/** 测试用：清掉建表状态 */
export function resetApiTokensSchema(): void {
  schema.reset()
}

const encoder = new TextEncoder()

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function hashApiToken(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(raw))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function generateRawToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return `${API_TOKEN_PREFIX}${toBase64Url(bytes)}`
}

function parseScopesColumn(raw: unknown): ApiTokenScope[] {
  if (typeof raw !== 'string') return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isValidScope)
  } catch {
    return []
  }
}

interface ApiTokenRow {
  id: string
  name: string
  prefix: string
  scopes: string
  created_at: number
  expires_at: number | null
  last_used_at: number | null
}

function rowToSummary(row: ApiTokenRow): ApiTokenSummary {
  return {
    id: String(row.id ?? ''),
    name: String(row.name ?? ''),
    prefix: String(row.prefix ?? ''),
    scopes: parseScopesColumn(row.scopes),
    createdAt: Number(row.created_at ?? 0),
    expiresAt: typeof row.expires_at === 'number' ? row.expires_at : null,
    lastUsedAt: typeof row.last_used_at === 'number' ? row.last_used_at : null,
  }
}

export async function listApiTokens(db: D1Database): Promise<ApiTokenSummary[]> {
  await schema.ensure(db)
  const { results } = await db
    .prepare(`SELECT id, name, prefix, scopes, created_at, expires_at, last_used_at FROM ${TABLE} ORDER BY created_at DESC`)
    .all<ApiTokenRow>()
  return results.map(rowToSummary)
}

export async function countApiTokens(db: D1Database): Promise<number> {
  await schema.ensure(db)
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE}`).first<{ n: number }>()
  return Number(row?.n ?? 0)
}

export async function createApiToken(
  db: D1Database,
  input: { name: string; scopes: ApiTokenScope[]; expiresAt: number | null },
  now = Date.now(),
): Promise<{ token: string; record: ApiTokenSummary }> {
  await schema.ensure(db)
  const token = generateRawToken()
  const tokenHash = await hashApiToken(token)
  const record: ApiTokenSummary = {
    id: crypto.randomUUID(),
    name: input.name,
    prefix: token.slice(0, 12),
    scopes: [...input.scopes],
    createdAt: now,
    expiresAt: input.expiresAt,
    lastUsedAt: null,
  }
  await db
    .prepare(
      `INSERT INTO ${TABLE} (id, name, prefix, token_hash, scopes, created_at, expires_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .bind(record.id, record.name, record.prefix, tokenHash, JSON.stringify(record.scopes), record.createdAt, record.expiresAt)
    .run()
  return { token, record }
}

export async function deleteApiToken(db: D1Database, id: string): Promise<boolean> {
  await schema.ensure(db)
  const result = await db.prepare(`DELETE FROM ${TABLE} WHERE id = ?`).bind(id).run()
  return ((result as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0
}

/**
 * 校验 `qfb_*` 令牌：按 SHA-256 哈希查表并检查过期时间。
 * 表尚未建立时不触发 DDL（捕获 no such table 返回 null），避免未授权探测引发建表写入。
 */
export async function verifyApiToken(
  db: D1Database,
  rawToken: string,
  now = Date.now(),
): Promise<ApiTokenSummary | null> {
  if (!isApiTokenFormat(rawToken)) return null
  const tokenHash = await hashApiToken(rawToken)
  try {
    const row = await db
      .prepare(`SELECT id, name, prefix, scopes, created_at, expires_at, last_used_at FROM ${TABLE} WHERE token_hash = ?`)
      .bind(tokenHash)
      .first<ApiTokenRow>()
    schema.markReady(db)
    if (!row) return null
    const summary = rowToSummary(row)
    if (summary.expiresAt !== null && summary.expiresAt <= now) return null
    return summary
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/no such table/i.test(msg)) return null
    throw err
  }
}

export function shouldTouchApiToken(token: Pick<ApiTokenSummary, 'lastUsedAt'>, now = Date.now()): boolean {
  return token.lastUsedAt === null || now - token.lastUsedAt >= LAST_USED_THROTTLE_MS
}

export async function touchApiToken(db: D1Database, id: string, now = Date.now()): Promise<void> {
  await db.prepare(`UPDATE ${TABLE} SET last_used_at = ? WHERE id = ?`).bind(now, id).run()
}

/** 命中节流窗口外时通过 waitUntil 异步更新 last_used_at，不阻塞当前响应 */
export function touchApiTokenIfNeeded(
  execCtx: ExecutionContext,
  db: D1Database | undefined,
  token: Pick<ApiTokenSummary, 'id' | 'lastUsedAt'> | undefined,
): void {
  if (token && db && shouldTouchApiToken(token)) {
    execCtx.waitUntil(touchApiToken(db, token.id).catch(() => {}))
  }
}
