/**
 * 调试、事件记录、日志与主动发送端点：
 * - GET / DELETE /admin/events, POST /admin/live
 * - GET /admin/logs
 * - POST /admin/send, POST /admin/test-event
 */
import type { WebhookPayload } from '@qqbot/api'
import type { OutgoingMessage, SendOptions, SendResult, SendTarget } from '@qqbot/sdk'
import type { AdminDeps } from './admin.js'
import { clearEvents, listEvents, setLiveDebug } from './events.js'
import { error, json, readJson } from './http.js'
import { listDispatchLogs, LogsUnavailable } from './logs.js'
import type { RequestScope } from './scope.js'
import type { Sender } from './session.js'

/** 模拟事件：捕获插件的全部出站动作而不真正调用 QQ */
interface Outbox {
  messages: Array<{ target: SendTarget; message: OutgoingMessage; options?: SendOptions }>
  acks: Array<{ interactionId: string; code: number }>
  recalls: string[]
  streams: Array<{ index: number; content: string; final: boolean }>
}

function recordingSender(): Sender & { outbox: Outbox } {
  const outbox: Outbox = { messages: [], acks: [], recalls: [], streams: [] }
  const ok = (id: string): SendResult => ({ ok: true, status: 200, messageId: id, raw: null })
  return {
    outbox,
    async sendMessage(target, message, options) {
      outbox.messages.push({ target, message, ...(options ? { options } : {}) })
      return ok(`dry-run-${outbox.messages.length}`)
    },
    async typing() {
      return ok('dry-run-typing')
    },
    async streamChunk(_user, content, options) {
      outbox.streams.push({ index: options.index, content, final: options.final })
      return ok('dry-run-stream')
    },
    async recallMessage(_target, id) {
      outbox.recalls.push(id)
      return true
    },
    async ackInteraction(interactionId, code = 0) {
      outbox.acks.push({ interactionId, code })
      return true
    },
  }
}

/**
 * 把面板/curl 传来的简化事件包装成 QQ 原始 payload。
 * 传 `buttonId` 即构造 INTERACTION_CREATE；否则按 scene 构造消息事件。
 */
function fakePayload(body: Record<string, unknown>): WebhookPayload {
  const scene = (body.scene as string) ?? 'group'
  const targetId = (body.targetId as string) ?? 'test-group'
  const userId = (body.userId as string) ?? 'test-user'
  const id = `test-${Date.now()}`
  const timestamp = new Date().toISOString()
  const extra = typeof body.raw === 'object' && body.raw ? (body.raw as object) : {}

  if (typeof body.buttonId === 'string') {
    return {
      op: 0,
      id: `INTERACTION_CREATE:${id}`,
      t: 'INTERACTION_CREATE',
      d: {
        id,
        type: 11,
        scene,
        chat_type: scene === 'group' ? 1 : scene === 'c2c' ? 2 : 0,
        timestamp,
        data: { type: 11, resolved: { button_id: body.buttonId, button_data: (body.buttonData as string) ?? '' } },
        ...(scene === 'group' ? { group_openid: targetId, group_member_openid: userId } : { user_openid: userId }),
        ...extra,
      },
    }
  }

  const rawType =
    (body.rawType as string) ??
    ({ group: 'GROUP_AT_MESSAGE_CREATE', c2c: 'C2C_MESSAGE_CREATE', guild: 'AT_MESSAGE_CREATE' }[scene] ?? 'GROUP_AT_MESSAGE_CREATE')
  return {
    op: 0,
    id: `${rawType}:${id}`,
    t: rawType,
    d: {
      id: `ROBOT-TEST-${id}`,
      content: (body.content as string) ?? '',
      timestamp,
      author: { id: userId, member_openid: userId, user_openid: userId, username: (body.userName as string) ?? '测试用户' },
      ...(scene === 'group' ? { group_openid: targetId } : {}),
      ...(scene === 'guild' ? { channel_id: targetId, guild_id: (body.guildId as string) ?? 'test-guild' } : {}),
      ...extra,
    },
  }
}

export async function handleListEvents(url: URL, scope: RequestScope): Promise<Response> {
  const limit = Number(url.searchParams.get('limit')) || 50
  const before = Number(url.searchParams.get('before')) || undefined
  const events = await listEvents(scope.env, { limit, ...(before ? { before } : {}) })
  return json({ ok: true, events })
}

export async function handleClearEvents(scope: RequestScope): Promise<Response> {
  await clearEvents(scope.env)
  return json({ ok: true })
}

export async function handleSetLiveDebug(request: Request, scope: RequestScope): Promise<Response> {
  const body = await readJson<{ on?: unknown }>(request)
  if (typeof body?.on !== 'boolean') return error('需要 { on: true | false }', 400)
  const until = await setLiveDebug(scope.env, body.on)
  if (until === null) return error('未绑定 D1，实时调试不可用', 503)
  return json({ ok: true, until })
}

export async function handleListLogs(url: URL, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  const limit = Number(url.searchParams.get('limit')) || 50
  const before = Number(url.searchParams.get('before')) || undefined
  const since = Number(url.searchParams.get('since')) || undefined
  try {
    const logs = await listDispatchLogs(scope.env, deps.options.fetchImpl, {
      limit,
      ...(before ? { before } : {}),
      ...(since ? { since } : {}),
    })
    return json({ ok: true, available: true, ...logs })
  } catch (err) {
    if (!(err instanceof LogsUnavailable)) throw err
    return json({ ok: true, available: false, reason: err.reason, message: err.message, events: [] })
  }
}

export async function handleAdminSend(request: Request, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  if (!scope.api) return error('机器人尚未配置 AppID/AppSecret', 503)
  const body = await readJson<{ scene?: string; targetId?: string; message?: OutgoingMessage }>(request)
  const scene = body?.scene as SendTarget['scene'] | undefined
  const targetId = body?.targetId?.trim()
  if (!scene || !targetId || body?.message === undefined) return error('需要 scene、targetId 与 message', 400)
  const result = await scope.api.sendMessage({ scene, id: targetId }, body.message)
  deps.logger.info('面板主动发送', { scene, targetId, ok: result.ok, status: result.status })
  // 和 /qq/* 一样 HTTP 200 内嵌结果，面板才看得到平台给的错误原因，而不是只有「HTTP 502」
  return json({ ok: result.ok, result })
}

export async function handleTestEvent(request: Request, scope: RequestScope): Promise<Response> {
  const body = (await readJson<Record<string, unknown>>(request)) ?? {}
  const sender = recordingSender()
  const { session, report } = await scope.dispatchPayload(fakePayload(body), sender)
  return json({
    ok: true,
    session: {
      event: session.event,
      scene: session.scene,
      content: session.content,
      displayContent: session.displayContent,
      userId: session.userId,
      canReply: session.canReply,
      interaction: session.interaction ? { type: session.interaction.type, buttonId: session.interaction.buttonId } : null,
    },
    matched: report.matched,
    errors: report.errors,
    outbox: sender.outbox.messages,
    acks: sender.outbox.acks,
    recalls: sender.outbox.recalls,
    streams: sender.outbox.streams,
  })
}
