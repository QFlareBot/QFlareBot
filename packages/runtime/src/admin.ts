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
  handleClearEvents,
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

function isBuildMachineRoute(method: string, sub: string): boolean {
  return (
    (method === 'GET' && (sub === '/build-manifest' || sub === '/build-config')) ||
    (method === 'POST' && sub === '/build-report')
  )
}

/**
 * 在建立 RequestScope（读 KV）之前先完成管理 API / 构建机端点的鉴权与限流，
 * 避免未授权或超限请求白白消耗 KV 读取；通过后返回 null。
 */
export async function authorizeAdminRequest(request: Request, env: RuntimeEnv, adminPath: string): Promise<Response | null> {
  const url = new URL(request.url)
  const sub = url.pathname.slice(adminPath.length) || '/'
  if (isBuildMachineRoute(request.method, sub)) {
    return authorizeBuildMachine(request, env)
  }

  const token = env.ADMIN_TOKEN
  if (!token) return error('管理 API 未启用：请设置 ADMIN_TOKEN', 403)

  // 管理 API 只认请求头：面板、构建机、curl 都这么调，`?token=` 只留给插件页（见 routes.ts）
  const { auth, rateLimited } = await authenticateWithRateLimit(request, env, { queryToken: false })
  if (rateLimited) return rateLimited
  if (!auth.admin) return error('未授权', 401)
  return null
}

/**
 * 管理 API 路由入口（需 `ADMIN_TOKEN`，使用 Bearer 管理密钥或会话令牌；构建机端点另支持 `BUILD_TOKEN`）。
 *
 * 各子域实现拆分在同级模块：
 * - `adminSnapshot.ts`  运行状态、快照、插件开关/配置/桥接、工具策略与服务提供者
 * - `adminBot.ts`       机器人凭证、扫码绑定、已保存账号与切换
 * - `adminQQ.ts`        QQ 全局配置透传（指令面板、自定义菜单、分享链接）
 * - `adminDebug.ts`     实时调试事件、Workers Logs、主动发送与模拟事件
 * - `adminManifest.ts`  自部署插件清单、构建机端点与构建账本
 * - `adminStorage.ts`   插件存储占用与孤儿数据清理
 */
export async function handleAdmin(request: Request, scope: RequestScope, deps: AdminDeps, authorized = false): Promise<Response> {
  if (!authorized) {
    const rejected = await authorizeAdminRequest(request, scope.env, deps.options.adminPath)
    if (rejected) return rejected
  }

  const url = new URL(request.url)
  const sub = url.pathname.slice(deps.options.adminPath.length) || '/'
  const method = request.method

  // 构建机拉清单、拉基础设施配置、回报失败原因：BUILD_TOKEN 优先，未配置时与面板同一鉴权（ADMIN_TOKEN 本身可未配置）；
  // 放在 ADMIN_TOKEN 存在性检查之前，构建端点不随管理 API 一起关闭
  if (method === 'GET' && sub === '/build-manifest') return handleBuildManifest(request, scope, true)
  if (method === 'GET' && sub === '/build-config') return handleBuildConfig(request, scope, true)
  if (method === 'POST' && sub === '/build-report') return handleBuildReport(request, scope, true)

  const token = scope.env.ADMIN_TOKEN
  if (!token) return error('管理 API 未启用：请设置 ADMIN_TOKEN', 403)

  if (method === 'GET' && sub === '/status') return handleStatus(scope, deps)

  if (sub === '/events') {
    if (method === 'GET') return handleListEvents(url, scope)
    if (method === 'DELETE') return handleClearEvents(scope)
  }
  if (sub === '/live' && method === 'POST') return handleSetLiveDebug(request, scope)
  if (sub === '/logs' && method === 'GET') return handleListLogs(url, scope, deps)

  if (sub === '/manifest/plugins' && method === 'GET') return listManagedPlugins(scope, deps)
  if (sub === '/manifest/plugins' && method === 'POST') return installManifestPlugin(request, scope, deps)
  const checkUpdate = matchPath('/manifest/plugins/:name/check-update', sub)
  if (checkUpdate && method === 'POST') return checkPluginUpdate(checkUpdate.name!, scope, deps)
  const pluginUpdate = matchPath('/manifest/plugins/:name/update', sub)
  if (pluginUpdate && method === 'POST') return updatePlugin(pluginUpdate.name!, scope, deps)
  const manifestRemove = matchPath('/manifest/plugins/:name', sub)
  if (manifestRemove && method === 'DELETE') {
    const purge = url.searchParams.get('purge') === 'true'
    const build = url.searchParams.get('build') !== 'false'
    return uninstallManifestPlugin(manifestRemove.name!, purge, scope, deps, { build })
  }

  if (sub === '/storage' && method === 'GET') return storageReport(scope, deps)
  const orphanPurge = matchPath('/storage/orphans/:name', sub)
  if (orphanPurge && method === 'DELETE') return purgeOrphan(orphanPurge.name!, scope, deps)

  if (sub === '/builds' && method === 'POST') return triggerBuild(request, scope, deps)
  if (sub === '/builds' && method === 'GET') return listBuildsStatus(scope, deps)

  const bridgeMatch = matchPath('/plugins/:name/bridge', sub)
  if (bridgeMatch && method === 'POST') return handleIssuePluginBridge(bridgeMatch.name!, token, deps)

  if (sub === '/snapshot') {
    if (method === 'GET') return handleGetSnapshot(scope, deps)
    if (method === 'PUT') return handlePutSnapshot(request, scope, deps)
    if (method === 'PATCH') return handlePatchSnapshot(request, scope, deps)
  }

  const pluginMatch = matchPath('/plugins/:name', sub)
  if (pluginMatch && method === 'PATCH') return handlePatchPlugin(pluginMatch.name!, request, scope, deps)

  if (sub === '/tools' && method === 'GET') return handleListTools(scope)
  if (sub === '/tools/policy' && method === 'PUT') return handlePutToolsPolicy(request, scope)

  const serviceMatch = matchPath('/services/:name', sub)
  if (serviceMatch && method === 'PUT') return handlePutServiceProvider(serviceMatch.name!, request, scope, deps)

  if (sub === '/bot' && method === 'PUT') return handleSaveBot(request, scope, deps)
  if (sub === '/bot/bind' && method === 'POST') return handleStartBotBind(deps)
  if (sub === '/bot/bind/poll' && method === 'POST') return handlePollBotBind(request, scope, deps)
  if (sub === '/bot/saved' && method === 'GET') return handleListSavedBots(scope)
  const savedRemove = matchPath('/bot/saved/:appId', sub)
  if (savedRemove && method === 'DELETE') return handleDeleteSavedBot(savedRemove.appId!, scope, deps)
  if (sub === '/bot/switch' && method === 'POST') return handleSwitchBot(request, scope, deps)

  if (sub === '/send' && method === 'POST') return handleAdminSend(request, scope, deps)

  if (sub === '/qq/panels' && method === 'GET') return handleGetQQPanels(url, scope, deps)
  if (sub === '/qq/panels' && method === 'POST') return handleCreateQQPanel(request, scope, deps)
  if (sub === '/qq/panels/saved' && method === 'GET') return handleGetSavedQQPanel(url, scope)
  if (sub === '/qq/panels/saved' && method === 'PUT') return handlePutSavedQQPanel(request, scope)
  const panelRemove = matchPath('/qq/panels/:panelId', sub)
  if (panelRemove && method === 'DELETE') return handleDeleteQQPanel(panelRemove.panelId!, scope, deps)
  if (sub === '/qq/menu' && method === 'GET') return handleGetQQMenu(scope)
  if (sub === '/qq/menu' && method === 'PUT') return handlePutQQMenu(request, scope, deps)
  if (sub === '/qq/url-link' && method === 'POST') return handleGenerateQQUrlLink(request, scope, deps)

  if (sub === '/test-event' && method === 'POST') return handleTestEvent(request, scope)

  return error('Not Found', 404)
}
