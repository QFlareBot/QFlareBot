/**
 * QQ 机器人全局配置代理（指令面板、自定义菜单、分享链接）：
 * 机器人的"外观"由运营者在面板管理，不走插件契约。
 * 字段形状按官方文档（2026-09 实测核对）；平台响应原样回显（HTTP 200 内嵌 status），便于在面板上直接看到平台回复。
 */
import { QQApiError } from '@qqbot/api'
import type { AdminDeps } from './admin.js'
import { error, json, readJson } from './http.js'
import { parseSavedItems, readSavedPanel, writeSavedPanel } from './qqPanelStore.js'
import type { RequestScope } from './scope.js'

type BotApi = NonNullable<RequestScope['api']>

const PANEL_SCOPES = ['c2c', 'group', 'channel', 'dm']
const SAVED_PANEL_SCOPES = ['c2c', 'group']

/**
 * QQ 全局配置接口（指令面板、菜单、分享链接）的透传。换 token 失败（凭证不对、平台抽风）时 raw 会直接抛，
 * 不接住的话面板只看到一个 500「Internal Error」；这里转成和平台报错一样的形状，面板照常显示原因。
 * status 给 0：换 token 失败时平台可能回的是 HTTP 200，不能让面板误以为成功
 */
async function qqRaw(api: BotApi, ...args: Parameters<BotApi['raw']>): Promise<{ status: number; data: unknown }> {
  try {
    return await api.raw(...args)
  } catch (err) {
    const qq = err instanceof QQApiError ? err : null
    const body = qq?.body && typeof qq.body === 'object' ? qq.body : {}
    const status = qq && (qq.status < 200 || qq.status >= 300) ? qq.status : 0
    return { status, data: { ...body, message: (err as Error).message } }
  }
}

export async function handleGetQQPanels(url: URL, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  if (!scope.api) return error('机器人尚未配置 AppID/AppSecret', 503)
  const scopeVal = url.searchParams.get('scope') ?? ''
  if (!PANEL_SCOPES.includes(scopeVal)) return error('需要 scope=c2c|group|channel|dm', 400)
  const q = new URLSearchParams({ scope: scopeVal })
  const cursor = url.searchParams.get('cursor')
  if (cursor) q.set('cursor', cursor)
  const limit = url.searchParams.get('limit')
  if (limit) q.set('limit', limit)
  const { status, data } = await qqRaw(scope.api, 'GET', `/v2/panels?${q}`)
  deps.logger.info('查询 QQ 指令面板', { scope: scopeVal, status })
  return json({ ok: status > 0 && status < 300, status, data })
}

export async function handleCreateQQPanel(request: Request, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  if (!scope.api) return error('机器人尚未配置 AppID/AppSecret', 503)
  const body = await readJson<{ scope?: string; target_type?: string; panel?: unknown }>(request)
  if (!body || !PANEL_SCOPES.includes(body.scope ?? '')) return error('需要 scope=c2c|group|channel|dm', 400)
  if (typeof body.panel !== 'object' || !body.panel) return error('需要 panel 配置', 400)
  const { status, data } = await qqRaw(scope.api, 'POST', '/v2/panels', body)
  deps.logger.info('创建 QQ 指令面板', { scope: body.scope, status })
  return json({ ok: status > 0 && status < 300, status, data })
}

/** 上次发送的面板（勾选与手改的名称、描述）：面板发送成功后存一份，下次打开设置页接着用 */
export async function handleGetSavedQQPanel(url: URL, scope: RequestScope): Promise<Response> {
  const scopeVal = url.searchParams.get('scope') ?? ''
  if (!SAVED_PANEL_SCOPES.includes(scopeVal)) return error('需要 scope=c2c|group', 400)
  return json({ ok: true, persist: !!scope.env.DB, saved: await readSavedPanel(scope.env, scopeVal) })
}

export async function handlePutSavedQQPanel(request: Request, scope: RequestScope): Promise<Response> {
  const body = await readJson<{ scope?: string; items?: unknown }>(request)
  if (!body || !SAVED_PANEL_SCOPES.includes(body.scope ?? '')) return error('需要 scope=c2c|group', 400)
  const items = parseSavedItems(body.items)
  if (!items) return error('items 格式不对：每项要有 key、name、desc、selected', 400)
  const sentAt = await writeSavedPanel(scope.env, body.scope!, items)
  return json({ ok: true, persist: sentAt !== null, sentAt })
}

export async function handleDeleteQQPanel(panelId: string, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  if (!scope.api) return error('机器人尚未配置 AppID/AppSecret', 503)
  const { status, data } = await qqRaw(scope.api, 'DELETE', `/v2/panels/${encodeURIComponent(panelId)}`)
  deps.logger.info('删除 QQ 指令面板', { panelId, status })
  return json({ ok: status > 0 && status < 300, status, data })
}

/** 自定义菜单：仅单聊场景、全局一份，PUT 会整体覆盖（5 QPM） */
export async function handleGetQQMenu(scope: RequestScope): Promise<Response> {
  if (!scope.api) return error('机器人尚未配置 AppID/AppSecret', 503)
  const { status, data } = await qqRaw(scope.api, 'GET', '/v2/menu')
  return json({ ok: status > 0 && status < 300, status, data })
}

export async function handlePutQQMenu(request: Request, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  if (!scope.api) return error('机器人尚未配置 AppID/AppSecret', 503)
  const body = await readJson<{ menu?: unknown }>(request)
  if (!body || typeof body.menu !== 'object' || !body.menu) return error('需要 menu 配置（items 传空数组即可清空菜单）', 400)
  const { status, data } = await qqRaw(scope.api, 'PUT', '/v2/menu', body)
  deps.logger.info('保存 QQ 自定义菜单', { status })
  return json({ ok: status > 0 && status < 300, status, data })
}

export async function handleGenerateQQUrlLink(request: Request, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  if (!scope.api) return error('机器人尚未配置 AppID/AppSecret', 503)
  const body = (await readJson(request)) ?? {}
  const { status, data } = await qqRaw(scope.api, 'POST', '/v2/generate_url_link', body)
  deps.logger.info('生成分享链接', { status })
  return json({ ok: status > 0 && status < 300, status, data })
}
