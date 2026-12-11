/**
 * API 令牌管理端点：
 * - GET    /admin/tokens/self   查询当前凭证的身份与权限范围（完整管理员或任意有效 API 令牌均可调用）
 * - GET    /admin/tokens        列出已创建的 API 令牌（仅完整管理员）
 * - POST   /admin/tokens        创建细粒度 API 令牌，明文仅此一次返回（仅完整管理员）
 * - DELETE /admin/tokens/:id    吊销指定 API 令牌（仅完整管理员）
 */
import {
  API_TOKEN_SCOPE_META,
  countApiTokens,
  createApiToken,
  deleteApiToken,
  isValidScope,
  listApiTokens,
  MAX_API_TOKENS,
  type ApiTokenScope,
} from './apiTokens.js'
import type { AuthResult } from './auth.js'
import { error, isPlainObject, json, readJson } from './http.js'
import type { RequestScope } from './scope.js'

const MAX_NAME_LEN = 80
const MAX_EXPIRES_DAYS = 3650

export function handleTokenSelf(auth: AuthResult): Response {
  if (auth.admin) return json({ ok: true, kind: 'admin' })
  if (auth.apiToken) return json({ ok: true, kind: 'api_token', token: auth.apiToken })
  return error('未授权', 401)
}

export async function handleListTokens(scope: RequestScope): Promise<Response> {
  const db = scope.env.DB ?? null
  if (!db) {
    return json({ ok: true, available: false, scopes: API_TOKEN_SCOPE_META, tokens: [] })
  }
  const tokens = await listApiTokens(db)
  return json({ ok: true, available: true, scopes: API_TOKEN_SCOPE_META, tokens })
}

export async function handleCreateToken(request: Request, scope: RequestScope): Promise<Response> {
  const db = scope.env.DB ?? null
  if (!db) return error('未绑定 D1，无法创建 API 令牌', 503)

  const body = await readJson<unknown>(request)
  if (!isPlainObject(body)) return error('请求体格式错误', 400)

  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name) return error('需要令牌名称（name）', 400)
  if (name.length > MAX_NAME_LEN) return error(`令牌名称不能超过 ${MAX_NAME_LEN} 个字符`, 400)

  if (!Array.isArray(body.scopes) || body.scopes.length === 0) {
    return error('至少选择一个权限范围（scopes）', 400)
  }
  const invalid = body.scopes.filter((s) => !isValidScope(s))
  if (invalid.length > 0) {
    return error(`存在无效的权限范围：${invalid.map(String).join('、')}`, 400)
  }
  const scopes = [...new Set(body.scopes as ApiTokenScope[])]

  let expiresAt: number | null = null
  if (body.expiresInDays !== undefined && body.expiresInDays !== null) {
    if (
      typeof body.expiresInDays !== 'number' ||
      !Number.isInteger(body.expiresInDays) ||
      body.expiresInDays < 1 ||
      body.expiresInDays > MAX_EXPIRES_DAYS
    ) {
      return error(`expiresInDays 应为 1 到 ${MAX_EXPIRES_DAYS} 之间的整数，或留空表示永不过期`, 400)
    }
    expiresAt = Date.now() + body.expiresInDays * 24 * 3600_000
  }

  const count = await countApiTokens(db)
  if (count >= MAX_API_TOKENS) {
    return error(`API 令牌数量已达上限（${MAX_API_TOKENS} 个），请先吊销不再使用的令牌`, 409)
  }

  const created = await createApiToken(db, { name, scopes, expiresAt })
  return json({ ok: true, token: created.token, record: created.record })
}

export async function handleDeleteToken(id: string, scope: RequestScope): Promise<Response> {
  const db = scope.env.DB ?? null
  if (!db) return error('未绑定 D1，无法吊销 API 令牌', 503)
  const target = id.trim()
  if (!target) return error('缺少令牌 id', 400)
  const removed = await deleteApiToken(db, target)
  if (!removed) return error(`令牌不存在：${target}`, 404)
  return json({ ok: true, id: target })
}
