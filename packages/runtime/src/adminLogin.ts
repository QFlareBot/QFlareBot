import { isApiTokenFormat, verifyApiToken } from './apiTokens.js'
import {
  bearerOf,
  constantTimeEqual,
  issueSession,
  SESSION_TTL_SEC,
  tokenOf,
  verifyToken,
  type AuthenticateOptions,
  type AuthResult,
} from './auth.js'
import { error, json, PayloadTooLargeError, readJson } from './http.js'
import type { RuntimeEnv } from './types.js'

export const LOGIN_BODY_LIMIT = 16_384

const NONE: AuthResult = { admin: false, bridgePlugin: undefined }

export function rateLimitedResponse(env: RuntimeEnv): Response {
  const configuredPeriod = env.ADMIN_LOGIN_RATE_LIMIT_PERIOD
  const period = typeof configuredPeriod === 'number' ? String(configuredPeriod) : configuredPeriod
  return json(
    { ok: false, error: '登录尝试过多，请稍后再试' },
    429,
    period === '10' || period === '60' ? { 'retry-after': period } : {},
  )
}

/** 触发 429 后的 isolate 内短冷却表：避免已限流 IP 继续发伪造 qfb_* 放大 D1 读取 */
const RATE_LIMIT_COOLDOWN_MS = 10_000
const RATE_LIMIT_COOLDOWN_MAX = 1_000
const rateLimitedUntil = new Map<string, number>()

/** 测试用：清掉 isolate 内的限流冷却记录 */
export function resetAuthCooldown(): void {
  rateLimitedUntil.clear()
}

/** 按命名空间、Worker 名与来源 IP 拼出统一限流键 */
export function scopedRateLimitKey(namespace: string, request: Request, env: RuntimeEnv): string {
  // Worker 名区分共用命名空间的实例，缺省时由绑定的命名空间划分额度。
  const worker = env.CF_WORKER_NAME || env.WORKER_NAME || ''
  const ip = request.headers.get('cf-connecting-ip') || 'unknown'
  return `qflarebot:${namespace}:${worker}:${ip}`
}

function authRateLimitKey(request: Request, env: RuntimeEnv): string {
  return scopedRateLimitKey('login', request, env)
}

export function isInAuthCooldown(key: string, now = Date.now()): boolean {
  const until = rateLimitedUntil.get(key)
  if (until === undefined) return false
  if (until > now) return true
  rateLimitedUntil.delete(key)
  return false
}

export function markAuthCooldown(key: string, now = Date.now()): void {
  rateLimitedUntil.delete(key)
  rateLimitedUntil.set(key, now + RATE_LIMIT_COOLDOWN_MS)
  if (rateLimitedUntil.size > RATE_LIMIT_COOLDOWN_MAX) {
    const oldest = rateLimitedUntil.keys().next().value
    if (oldest !== undefined) rateLimitedUntil.delete(oldest)
  }
}

/** 按 Worker 名与来源 IP 消耗一次登录/密钥校验额度；超限时返回 429 响应，否则返回 null。 */
export async function checkAuthRateLimit(request: Request, env: RuntimeEnv): Promise<Response | null> {
  if (!env.ADMIN_LOGIN_RATE_LIMIT) return null
  const key = authRateLimitKey(request, env)
  const { success } = await env.ADMIN_LOGIN_RATE_LIMIT.limit({ key })
  if (!success) {
    markAuthCooldown(key)
    return rateLimitedResponse(env)
  }
  return null
}

export interface RateLimitedAuthResult {
  auth: AuthResult
  /** 提交了非有效 HMAC 令牌且触发限流时为 429 响应 */
  rateLimited?: Response
}

/**
 * 带限流的鉴权：
 * - 有效 HMAC 会话/桥接令牌与有效细粒度 API 令牌（`qfb_*`）直接放行，完全不消耗限流额度；
 * - 其余携带了凭证的请求（原始 ADMIN_TOKEN、过期/无效令牌或暴力猜测）先查限流再做恒定时间比对，堵住绕过 /admin/login 的暴力猜测。
 */
export async function authenticateWithRateLimit(
  request: Request,
  env: RuntimeEnv,
  options: AuthenticateOptions = {},
): Promise<RateLimitedAuthResult> {
  const adminToken = env.ADMIN_TOKEN
  if (!adminToken) return { auth: NONE }
  const candidate = tokenOf(request, options)
  if (!candidate) return { auth: NONE }

  const claims = await verifyToken(candidate, adminToken)
  if (claims) {
    return {
      auth:
        claims.kind === 'session'
          ? { admin: true, bridgePlugin: undefined }
          : { admin: false, bridgePlugin: claims.plugin },
    }
  }

  // 细粒度 API 令牌（qfb_*）只认 Authorization 请求头，不接受 URL ?token=（避免长周期令牌落入访问日志与浏览器历史）；
  // 若来源 IP 正处于 429 冷却期，直接回 429 不再查 D1，防止伪造令牌放大 D1 读取。
  const headerBearer = bearerOf(request)
  if (headerBearer && isApiTokenFormat(headerBearer) && env.DB) {
    if (env.ADMIN_LOGIN_RATE_LIMIT && isInAuthCooldown(authRateLimitKey(request, env))) {
      return { auth: NONE, rateLimited: rateLimitedResponse(env) }
    }
    const apiToken = await verifyApiToken(env.DB, headerBearer)
    if (apiToken) {
      return { auth: { admin: false, bridgePlugin: undefined, apiToken } }
    }
  }

  const limited = await checkAuthRateLimit(request, env)
  if (limited) return { auth: NONE, rateLimited: limited }

  if (await constantTimeEqual(candidate, adminToken)) return { auth: { admin: true, bridgePlugin: undefined } }
  return { auth: NONE }
}

/** 签发面板会话只用 Worker 绑定，可以在读取快照和机器人配置前完成。 */
export async function handleAdminLogin(request: Request, env: RuntimeEnv): Promise<Response> {
  const token = env.ADMIN_TOKEN
  if (!token) return error('管理 API 未启用：请设置 ADMIN_TOKEN', 403)

  const limited = await checkAuthRateLimit(request, env)
  if (limited) return limited

  let body: { token?: unknown } | null
  try {
    body = await readJson<{ token?: unknown }>(request, LOGIN_BODY_LIMIT)
  } catch (err) {
    if (err instanceof PayloadTooLargeError) return error('请求体过大', 413)
    throw err
  }
  const given = typeof body?.token === 'string' ? body.token.trim() : ''
  // 恒定时间比较：`!==` 的耗时随猜对的前缀长度变化
  if (!given || !(await constantTimeEqual(given, token))) return error('管理密钥不正确', 401)
  return json({ ok: true, session: await issueSession(token), expiresIn: SESSION_TTL_SEC })
}
