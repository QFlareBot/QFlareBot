import type { HttpMethod, Logger } from '@qqbot/sdk'
import {
  authenticateWithRateLimit,
  isInAuthCooldown,
  markAuthCooldown,
  scopedRateLimitKey,
} from './adminLogin.js'
import {
  hasAnyScope,
  insufficientScopeResponse,
  isApiTokenFormat,
  touchApiTokenIfNeeded,
  verifyApiToken,
} from './apiTokens.js'
import { bearerOf, constantTimeEqual, tokenOf, verifyToken } from './auth.js'
import { isEnabled } from './dispatcher.js'
import { error, matchPath } from './http.js'
import { errorInfo } from './logger.js'
import type { PluginRegistry } from './registry.js'
import type { RequestScope } from './scope.js'

export const PLUGIN_ROUTE_PREFIX = '/p/'

/**
 * 插件页面运行在 sandbox iframe（opaque origin）里，对同源接口的请求也算跨域。
 * 令牌走 Authorization 头而不是 cookie，所以放开 CORS 不会扩大权限边界。
 * 同时一律加 nosniff，避免无类型或纯文本响应被浏览器嗅探成可执行 HTML/SVG。
 */
const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-max-age': '600',
  'x-content-type-options': 'nosniff',
}

export function pluginCorsPreflight(hasQueryToken = false): Response {
  const headers = hasQueryToken ? { ...CORS, 'referrer-policy': 'no-referrer' } : CORS
  return new Response(null, { status: 204, headers })
}

function withCors(response: Response, hasQueryToken: boolean): Response {
  const res = new Response(response.body, response)
  for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v)
  if (hasQueryToken) res.headers.set('referrer-policy', 'no-referrer')
  return res
}

/**
 * `/p/*` 下所有可渲染脚本的文档类型（HTML / XHTML / SVG / XML / `+*xml`）以及缺少 Content-Type 的响应
 * 一律带上这条 CSP，取值与面板里插件页 iframe 的 sandbox 属性（packages/ui/src/pages/PluginUiPage.vue）一致。
 *
 * 无论是 admin 路由的「新窗口打开」还是公开路由，插件都与面板同源；CSP sandbox 让文档型响应始终落在
 * opaque origin，脚本读不到 localStorage 里的会话令牌（`qqbot.session`）。JSON/纯文本等接口响应不加。
 */
const ADMIN_PAGE_CSP = 'sandbox allow-scripts allow-forms allow-popups allow-downloads'

const SANDBOX_CONTENT_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/xml',
  'application/xml',
])

function needsSandboxCsp(contentType: string | null): boolean {
  const mime = (contentType ?? '').split(';', 1)[0]!.trim().toLowerCase()
  return mime === '' || SANDBOX_CONTENT_TYPES.has(mime) || mime.endsWith('+xml')
}

/**
 * 插件 HTTP 路由：`/p/<插件名>/<插件声明的 path>`，插件需处于启用状态，安全模式下一律 503。
 * `auth: 'admin'` 的路由接受面板登录态或限定本插件的桥接 token。
 */
export async function handlePluginRoute(
  request: Request,
  scope: RequestScope,
  registry: PluginRegistry,
  logger: Logger,
): Promise<Response> {
  const url = new URL(request.url)
  const hasQueryToken = url.searchParams.has('token')
  const rest = url.pathname.slice(PLUGIN_ROUTE_PREFIX.length)
  const slash = rest.indexOf('/')
  const name = slash === -1 ? rest : rest.slice(0, slash)
  const subPath = slash === -1 ? '/' : rest.slice(slash)

  if (request.method === 'OPTIONS') return pluginCorsPreflight(hasQueryToken)
  // 安全模式跳过全部插件：页面和接口同样是插件代码，事件不跑了、路由照跑就不叫安全模式
  if (scope.snapshot.safeMode) return withCors(error('安全模式已开启，插件路由暂停服务', 503), hasQueryToken)

  const plugin = registry.get(name)
  if (!plugin || !isEnabled(scope.snapshot, name)) return withCors(error('插件不存在或未启用', 404), hasQueryToken)
  const def = await plugin.load()
  if (!def) return withCors(error('插件加载失败', 500), hasQueryToken)

  const method = request.method === 'HEAD' ? 'GET' : (request.method as HttpMethod)
  for (const route of def.routes ?? []) {
    if (route.method !== method) continue
    const params = matchPath(route.path, subPath)
    if (!params) continue

    let authenticated = false
    if (route.auth === 'admin') {
      const { auth, rateLimited } = await authenticateWithRateLimit(request, scope.env)
      if (rateLimited) return withCors(rateLimited, hasQueryToken)
      authenticated =
        auth.admin || auth.bridgePlugin === name || hasAnyScope(auth.apiToken, ['debug', 'plugins:write'])
      if (!authenticated) {
        return withCors(
          auth.apiToken
            ? insufficientScopeResponse(
                ['debug', 'plugins:write'],
                '权限不足：访问插件管理路由需要 debug 或 plugins:write 权限',
              )
            : error('需要登录', 401),
          hasQueryToken,
        )
      }
      touchApiTokenIfNeeded(scope.execCtx, scope.env.DB, auth.apiToken)
    } else if (scope.env.ADMIN_TOKEN) {
      const candidate = tokenOf(request)
      if (candidate) {
        const claims = await verifyToken(candidate, scope.env.ADMIN_TOKEN)
        if (claims) {
          authenticated = claims.kind === 'session' || claims.plugin === name
        } else {
          // 公开路由可能收到第三方 Webhook 的 Authorization / ?token=，不能消耗管理登录限流额度，也不能回 429；
          // 与 adminLogin.ts 一致：冷却期仅短路 qfb_* 探测（防伪造令牌反复查 D1 与刷限流），
          // 非冷却期内有效 qfb_* 令牌绕过限流，无效 qfb_* 或回退比对原始 ADMIN_TOKEN 时走独立 public-auth 限流。
          const publicKey = scopedRateLimitKey('public-auth', request, scope.env)
          const headerBearer = bearerOf(request)
          const db = scope.env.DB
          const apiBearer = headerBearer && isApiTokenFormat(headerBearer) && db ? headerBearer : null
          const apiCooled = Boolean(apiBearer && scope.env.ADMIN_LOGIN_RATE_LIMIT && isInAuthCooldown(publicKey))
          if (!apiCooled) {
            let matchedApiToken = false
            if (apiBearer && db) {
              const apiToken = await verifyApiToken(db, apiBearer).catch(() => null)
              if (apiToken) {
                matchedApiToken = true
                authenticated = hasAnyScope(apiToken, ['debug', 'plugins:write'])
                if (authenticated) {
                  touchApiTokenIfNeeded(scope.execCtx, db, apiToken)
                }
              }
            }
            if (!matchedApiToken) {
              let allowed = true
              if (scope.env.ADMIN_LOGIN_RATE_LIMIT) {
                const { success } = await scope.env.ADMIN_LOGIN_RATE_LIMIT.limit({ key: publicKey })
                allowed = success
                if (!allowed) markAuthCooldown(publicKey)
              }
              if (allowed) {
                authenticated = await constantTimeEqual(candidate, scope.env.ADMIN_TOKEN)
              }
            }
          }
        }
      }
    }

    try {
      // 与事件分发一样先跑生命周期钩子：新装的插件第一次被访问的可能是页面，onInstall 没跑过表就不存在。
      // 放在鉴权之后，匿名请求碰不到 admin 路由的钩子
      await scope.contexts.ensureReady(plugin, def, logger)
      const ctx = await scope.contexts.prepare(plugin)
      const res = withCors(await route.handler({ ctx, request, params, authenticated }), hasQueryToken)
      if (needsSandboxCsp(res.headers.get('content-type'))) {
        // append 而不是 set：插件自己可能也带了 CSP，两条同时生效
        res.headers.append('content-security-policy', ADMIN_PAGE_CSP)
      }
      return res
    } catch (err) {
      logger.error('插件路由异常', { plugin: name, path: subPath, ...errorInfo(err) })
      return withCors(error('插件路由执行失败', 500), hasQueryToken)
    }
  }
  return withCors(error('Not Found', 404), hasQueryToken)
}
