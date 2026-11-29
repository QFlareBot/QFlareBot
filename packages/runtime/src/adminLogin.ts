import { constantTimeEqual, issueSession, SESSION_TTL_SEC } from './auth.js'
import { error, json, readJson } from './http.js'
import type { RuntimeEnv } from './types.js'

/** 签发面板会话只用 Worker 绑定，可以在读取快照和机器人配置前完成。 */
export async function handleAdminLogin(request: Request, env: RuntimeEnv): Promise<Response> {
  const token = env.ADMIN_TOKEN
  if (!token) return error('管理 API 未启用：请设置 ADMIN_TOKEN', 403)

  if (env.ADMIN_LOGIN_RATE_LIMIT) {
    // Worker 名区分共用命名空间的实例，缺省时由绑定的命名空间划分额度。
    const worker = env.CF_WORKER_NAME || env.WORKER_NAME || ''
    const ip = request.headers.get('cf-connecting-ip') || 'unknown'
    const { success } = await env.ADMIN_LOGIN_RATE_LIMIT.limit({ key: `qflarebot:login:${worker}:${ip}` })
    if (!success) {
      const configuredPeriod = env.ADMIN_LOGIN_RATE_LIMIT_PERIOD
      const period = typeof configuredPeriod === 'number' ? String(configuredPeriod) : configuredPeriod
      return json(
        { ok: false, error: '登录尝试过多，请稍后再试' },
        429,
        period === '10' || period === '60' ? { 'retry-after': period } : {},
      )
    }
  }

  const body = await readJson<{ token?: unknown }>(request)
  const given = typeof body?.token === 'string' ? body.token.trim() : ''
  // 恒定时间比较：`!==` 的耗时随猜对的前缀长度变化
  if (!given || !(await constantTimeEqual(given, token))) return error('管理密钥不正确', 401)
  return json({ ok: true, session: await issueSession(token), expiresIn: SESSION_TTL_SEC })
}
