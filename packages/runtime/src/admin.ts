import type { Logger } from '@qqbot/sdk'
import {
  handleDeleteSavedBot,
  handleListSavedBots,
  handlePollBotBind,
  handleSaveBot,
  handleStartBotBind,
  handleSwitchBot,
} from './adminBot.js'
import {
  handleAdminSend,
  handleCallTool,
  handleClearEvents,
  handleDebugCron,
  handleListEvents,
  handleListLogs,
  handleSetLiveDebug,
  handleTestEvent,
} from './adminDebug.js'
import { authenticateWithRateLimit } from './adminLogin.js'
import {
  authorizeBuildMachine,
  checkPluginUpdate,
  handleBuildConfig,
  handleBuildManifest,
  handleBuildReport,
  installManifestPlugin,
  listBuildsStatus,
  listManagedPlugins,
  triggerBuild,
  uninstallManifestPlugin,
  updatePlugin,
} from './adminManifest.js'
import {
  handleCreateQQPanel,
  handleDeleteQQPanel,
  handleGenerateQQUrlLink,
  handleGetQQMenu,
  handleGetQQPanels,
  handleGetSavedQQPanel,
  handlePutQQMenu,
  handlePutSavedQQPanel,
} from './adminQQ.js'
import {
  handleGetSnapshot,
  handleIssuePluginBridge,
  handleListTools,
  handlePatchPlugin,
  handlePatchSnapshot,
  handlePutServiceProvider,
  handlePutSnapshot,
  handlePutToolsPolicy,
  handleStatus,
} from './adminSnapshot.js'
import { purgeOrphan, storageReport } from './adminStorage.js'
import { handleCreateToken, handleDeleteToken, handleListTokens, handleTokenSelf } from './adminTokens.js'
import {
  hasAnyScope,
  insufficientScopeResponse,
  touchApiTokenIfNeeded,
  type ApiTokenScope,
} from './apiTokens.js'
import type { AuthResult } from './auth.js'
import { error, matchPath } from './http.js'
import type { PluginRegistry } from './registry.js'
import type { RequestScope } from './scope.js'
import type { ResolvedOptions, RuntimeEnv } from './types.js'

export interface AdminDeps {
  registry: PluginRegistry
  options: ResolvedOptions
  logger: Logger
  runtimeVersion: string
}

interface AdminRouteContext {
  request: Request
  url: URL
  params: Record<string, string>
  scope: RequestScope
  deps: AdminDeps
  auth: AuthResult
  token: string
}

type RouteAccess = 'build_machine' | 'admin_only' | 'any_authenticated' | readonly ApiTokenScope[]

interface AdminRoute {
  method: string
  pattern: string
  access: RouteAccess
  handler: (ctx: AdminRouteContext) => Response | Promise<Response>
}

const READ_STATUS_SCOPES: readonly ApiTokenScope[] = [
  'debug',
  'plugins:read',
  'plugins:write',
  'logs:read',
  'settings:read',
  'settings:write',
]

/**
 * 单一声明式管理路由表：鉴权与分发共用同一份定义，避免权限映射与路由分发漂移。
 * - `build_machine`：构建机端点（BUILD_TOKEN 优先，不随 ADMIN_TOKEN 关闭）
 * - `admin_only`：仅完整管理员密钥或面板会话，细粒度 API 令牌始终 403
 * - `any_authenticated`：任意有效管理员或 API 令牌均可访问
 * - `ApiTokenScope[]`：满足任一 scope 即可（POST /manifest/plugins 与 PATCH /snapshot 内部有更细的 body 级约束）
 */
const ADMIN_ROUTES: readonly AdminRoute[] = [
  // 构建机端点
  { method: 'GET', pattern: '/build-manifest', access: 'build_machine', handler: (c) => handleBuildManifest(c.request, c.scope, true) },
  { method: 'GET', pattern: '/build-config', access: 'build_machine', handler: (c) => handleBuildConfig(c.request, c.scope, true) },
  { method: 'POST', pattern: '/build-report', access: 'build_machine', handler: (c) => handleBuildReport(c.request, c.scope, true) },

  // API 令牌管理
  { method: 'GET', pattern: '/tokens/self', access: 'any_authenticated', handler: (c) => handleTokenSelf(c.auth) },
  { method: 'GET', pattern: '/tokens', access: 'admin_only', handler: (c) => handleListTokens(c.scope) },
  { method: 'POST', pattern: '/tokens', access: 'admin_only', handler: (c) => handleCreateToken(c.request, c.scope) },
  { method: 'DELETE', pattern: '/tokens/:id', access: 'admin_only', handler: (c) => handleDeleteToken(c.params['id']!, c.scope) },

  // 运行状态与日志
  { method: 'GET', pattern: '/status', access: READ_STATUS_SCOPES, handler: (c) => handleStatus(c.scope, c.deps) },
  { method: 'GET', pattern: '/events', access: ['logs:read'], handler: (c) => handleListEvents(c.url, c.scope) },
  { method: 'DELETE', pattern: '/events', access: ['logs:read'], handler: (c) => handleClearEvents(c.scope) },
  { method: 'POST', pattern: '/live', access: ['logs:read'], handler: (c) => handleSetLiveDebug(c.request, c.scope) },
  { method: 'GET', pattern: '/logs', access: ['logs:read'], handler: (c) => handleListLogs(c.url, c.scope, c.deps) },

  // 自部署插件清单与构建账本
  { method: 'GET', pattern: '/manifest/plugins', access: ['plugins:read', 'plugins:write'], handler: (c) => listManagedPlugins(c.scope, c.deps) },
  {
    method: 'POST',
    pattern: '/manifest/plugins',
    access: ['plugins:read', 'plugins:write'],
    handler: (c) => installManifestPlugin(c.request, c.scope, c.deps, c.auth),
  },
  {
    method: 'POST',
    pattern: '/manifest/plugins/:name/check-update',
    access: ['plugins:read', 'plugins:write'],
    handler: (c) => checkPluginUpdate(c.params['name']!, c.scope, c.deps),
  },
  {
    method: 'POST',
    pattern: '/manifest/plugins/:name/update',
    access: ['plugins:write'],
    handler: (c) => updatePlugin(c.params['name']!, c.scope, c.deps),
  },
  {
    method: 'DELETE',
    pattern: '/manifest/plugins/:name',
    access: ['plugins:write'],
    handler: (c) =>
      uninstallManifestPlugin(c.params['name']!, c.url.searchParams.get('purge') === 'true', c.scope, c.deps, {
        build: c.url.searchParams.get('build') !== 'false',
      }),
  },
  { method: 'GET', pattern: '/storage', access: ['plugins:read', 'plugins:write', 'logs:read'], handler: (c) => storageReport(c.scope, c.deps) },
  { method: 'DELETE', pattern: '/storage/orphans/:name', access: ['plugins:write'], handler: (c) => purgeOrphan(c.params['name']!, c.scope, c.deps) },
  { method: 'GET', pattern: '/builds', access: ['plugins:read', 'plugins:write'], handler: (c) => listBuildsStatus(c.scope, c.deps) },
  { method: 'POST', pattern: '/builds', access: ['plugins:write'], handler: (c) => triggerBuild(c.request, c.scope, c.deps) },

  // 插件运行态、快照、工具与服务
  {
    method: 'POST',
    pattern: '/plugins/:name/bridge',
    access: ['debug', 'plugins:write'],
    handler: (c) => handleIssuePluginBridge(c.params['name']!, c.token, c.deps),
  },
  {
    method: 'PATCH',
    pattern: '/plugins/:name',
    access: ['plugins:write'],
    handler: (c) => handlePatchPlugin(c.params['name']!, c.request, c.scope, c.deps),
  },
  { method: 'GET', pattern: '/snapshot', access: ['settings:read', 'settings:write'], handler: (c) => handleGetSnapshot(c.scope, c.deps) },
  { method: 'PUT', pattern: '/snapshot', access: 'admin_only', handler: (c) => handlePutSnapshot(c.request, c.scope, c.deps) },
  { method: 'PATCH', pattern: '/snapshot', access: ['settings:write'], handler: (c) => handlePatchSnapshot(c.request, c.scope, c.deps, c.auth) },
  { method: 'GET', pattern: '/tools', access: ['debug', 'plugins:read', 'plugins:write'], handler: (c) => handleListTools(c.scope) },
  { method: 'POST', pattern: '/tools/:id/call', access: ['debug'], handler: (c) => handleCallTool(c.params['id']!, c.request, c.scope) },
  { method: 'PUT', pattern: '/tools/policy', access: ['plugins:write'], handler: (c) => handlePutToolsPolicy(c.request, c.scope) },
  {
    method: 'PUT',
    pattern: '/services/:name',
    access: ['plugins:write'],
    handler: (c) => handlePutServiceProvider(c.params['name']!, c.request, c.scope, c.deps),
  },

  // 机器人凭证（高危，仅完整管理员）
  { method: 'PUT', pattern: '/bot', access: 'admin_only', handler: (c) => handleSaveBot(c.request, c.scope, c.deps) },
  { method: 'POST', pattern: '/bot/bind', access: 'admin_only', handler: (c) => handleStartBotBind(c.deps) },
  { method: 'POST', pattern: '/bot/bind/poll', access: 'admin_only', handler: (c) => handlePollBotBind(c.request, c.scope, c.deps) },
  { method: 'GET', pattern: '/bot/saved', access: 'admin_only', handler: (c) => handleListSavedBots(c.scope) },
  { method: 'DELETE', pattern: '/bot/saved/:appId', access: 'admin_only', handler: (c) => handleDeleteSavedBot(c.params['appId']!, c.scope, c.deps) },
  { method: 'POST', pattern: '/bot/switch', access: 'admin_only', handler: (c) => handleSwitchBot(c.request, c.scope, c.deps) },

  // 真实 QQ 发消息与全局配置（高危独立 scope）
  { method: 'POST', pattern: '/send', access: ['qq:send'], handler: (c) => handleAdminSend(c.request, c.scope, c.deps) },
  { method: 'GET', pattern: '/qq/panels', access: ['qq:manage'], handler: (c) => handleGetQQPanels(c.url, c.scope, c.deps) },
  { method: 'POST', pattern: '/qq/panels', access: ['qq:manage'], handler: (c) => handleCreateQQPanel(c.request, c.scope, c.deps) },
  { method: 'GET', pattern: '/qq/panels/saved', access: ['qq:manage'], handler: (c) => handleGetSavedQQPanel(c.url, c.scope) },
  { method: 'PUT', pattern: '/qq/panels/saved', access: ['qq:manage'], handler: (c) => handlePutSavedQQPanel(c.request, c.scope) },
  { method: 'DELETE', pattern: '/qq/panels/:panelId', access: ['qq:manage'], handler: (c) => handleDeleteQQPanel(c.params['panelId']!, c.scope, c.deps) },
  { method: 'GET', pattern: '/qq/menu', access: ['qq:manage'], handler: (c) => handleGetQQMenu(c.scope) },
  { method: 'PUT', pattern: '/qq/menu', access: ['qq:manage'], handler: (c) => handlePutQQMenu(c.request, c.scope, c.deps) },
  { method: 'POST', pattern: '/qq/url-link', access: ['qq:manage'], handler: (c) => handleGenerateQQUrlLink(c.request, c.scope, c.deps) },

  // 干跑调试
  { method: 'POST', pattern: '/test-event', access: ['debug'], handler: (c) => handleTestEvent(c.request, c.scope) },
  { method: 'POST', pattern: '/debug/cron', access: ['debug'], handler: (c) => handleDebugCron(c.request, c.scope, c.deps) },
]

function matchAdminRoute(method: string, sub: string): { route: AdminRoute; params: Record<string, string> } | null {
  for (const route of ADMIN_ROUTES) {
    if (route.method !== method) continue
    const params = matchPath(route.pattern, sub)
    if (params) return { route, params }
  }
  return null
}

export type AdminAuthorization =
  | { ok: true; auth: AuthResult }
  | { ok: false; response: Response }

/**
 * 在建立 RequestScope（读 KV）之前先完成管理 API / 构建机端点的鉴权、限流与权限范围校验，
 * 避免未授权、越权或超限请求白白消耗 KV 读取。
 */
export async function authorizeAdminRequest(
  request: Request,
  env: RuntimeEnv,
  adminPath: string,
): Promise<AdminAuthorization> {
  const url = new URL(request.url)
  const sub = url.pathname.slice(adminPath.length) || '/'
  const matched = matchAdminRoute(request.method, sub)

  if (matched?.route.access === 'build_machine') {
    const rejected = await authorizeBuildMachine(request, env)
    if (rejected) return { ok: false, response: rejected }
    return { ok: true, auth: { admin: false, bridgePlugin: undefined } }
  }

  const token = env.ADMIN_TOKEN
  if (!token) return { ok: false, response: error('管理 API 未启用：请设置 ADMIN_TOKEN', 403) }

  // 管理 API 只认请求头：面板、构建机、CLI、curl 都这么调，`?token=` 只留给插件页（见 routes.ts）
  const { auth, rateLimited } = await authenticateWithRateLimit(request, env, { queryToken: false })
  if (rateLimited) return { ok: false, response: rateLimited }
  if (!auth.admin && !auth.apiToken) return { ok: false, response: error('未授权', 401) }

  if (!matched) {
    return { ok: false, response: error('Not Found', 404) }
  }

  if (!auth.admin) {
    const { access } = matched.route
    if (access === 'admin_only') {
      return {
        ok: false,
        response: error('该操作仅限完整管理员密钥或面板会话，API 令牌无权执行', 403, 'admin_only'),
      }
    }
    if (Array.isArray(access) && !hasAnyScope(auth.apiToken, access)) {
      return { ok: false, response: insufficientScopeResponse(access) }
    }
  }

  return { ok: true, auth }
}

/**
 * 管理 API 路由入口（需 `ADMIN_TOKEN`，支持 Bearer 管理密钥、会话令牌或细粒度 API 令牌；构建机端点另支持 `BUILD_TOKEN`）。
 */
export async function handleAdmin(
  request: Request,
  scope: RequestScope,
  deps: AdminDeps,
  authorizedAuth?: AuthResult,
): Promise<Response> {
  let auth = authorizedAuth
  if (!auth) {
    const res = await authorizeAdminRequest(request, scope.env, deps.options.adminPath)
    if (!res.ok) return res.response
    auth = res.auth
  }

  const url = new URL(request.url)
  const sub = url.pathname.slice(deps.options.adminPath.length) || '/'
  const matched = matchAdminRoute(request.method, sub)
  if (!matched) return error('Not Found', 404)

  const token = scope.env.ADMIN_TOKEN ?? ''
  if (matched.route.access !== 'build_machine' && !token) {
    return error('管理 API 未启用：请设置 ADMIN_TOKEN', 403)
  }

  const response = await matched.route.handler({
    request,
    url,
    params: matched.params,
    scope,
    deps,
    auth,
    token,
  })
  if (response.status !== 401 && response.status !== 403) {
    touchApiTokenIfNeeded(scope.execCtx, scope.env.DB, auth.apiToken)
  }
  return response
}
