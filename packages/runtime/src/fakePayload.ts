/**
 * 模拟事件构造器：把面板 / CLI / curl 传入的简化测试载荷包装成 QQ 原始 WebhookPayload。
 */
import type { WebhookPayload } from '@qqbot/api'
import { isPlainObject } from './http.js'

export function defaultTargetForScene(scene: string, userId: string): string {
  if (scene === 'c2c') return userId
  if (scene === 'guild') return 'test-channel'
  if (scene === 'guild_dm') return 'test-guild'
  return 'test-group'
}

function defaultRawTypeByScene(scene: string, atMe: unknown): string {
  if (scene === 'c2c') return 'C2C_MESSAGE_CREATE'
  if (scene === 'guild_dm') return 'DIRECT_MESSAGE_CREATE'
  if (scene === 'guild') return atMe === false ? 'MESSAGE_CREATE' : 'AT_MESSAGE_CREATE'
  return atMe === false ? 'GROUP_MESSAGE_CREATE' : 'GROUP_AT_MESSAGE_CREATE'
}

interface AttachmentInput {
  url?: string
  contentType?: string
  content_type?: string
  filename?: string
  width?: number
  height?: number
  size?: number
}

function mapAttachments(items: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(items) || items.length === 0) return undefined
  return items
    .filter((item): item is AttachmentInput => typeof item === 'object' && item !== null)
    .map((item) => ({
      ...(typeof item.url === 'string' ? { url: item.url } : {}),
      ...(typeof (item.contentType ?? item.content_type) === 'string'
        ? { content_type: item.contentType ?? item.content_type }
        : {}),
      ...(typeof item.filename === 'string' ? { filename: item.filename } : {}),
      ...(typeof item.width === 'number' ? { width: item.width } : {}),
      ...(typeof item.height === 'number' ? { height: item.height } : {}),
      ...(typeof item.size === 'number' ? { size: item.size } : {}),
    }))
}

interface MentionInput {
  id?: string
  username?: string
  groupNickname?: string
  bot?: boolean
  isYou?: boolean
  scope?: 'single' | 'all'
}

interface RawMention {
  id: string
  member_openid: string
  username?: string
  member_nickname?: string
  bot?: boolean
  is_you?: boolean
  scope?: 'single' | 'all'
}

function mapMentions(items: unknown): RawMention[] | undefined {
  if (!Array.isArray(items) || items.length === 0) return undefined
  return items
    .filter((item): item is MentionInput & { id: string } => typeof item === 'object' && item !== null && typeof (item as MentionInput).id === 'string')
    .map((item) => ({
      id: item.id,
      member_openid: item.id,
      ...(typeof item.username === 'string' ? { username: item.username } : {}),
      ...(typeof item.groupNickname === 'string' ? { member_nickname: item.groupNickname } : {}),
      ...(item.bot === true ? { bot: true } : {}),
      ...(item.isYou === true ? { is_you: true, bot: true } : {}),
      ...(item.scope === 'single' || item.scope === 'all' ? { scope: item.scope } : {}),
    }))
}

function resolveInteractionType(raw: unknown): number {
  if (raw === 'menu') return 12
  if (raw === 'button') return 11
  if (typeof raw === 'number' && Number.isInteger(raw)) return raw
  return 11
}

/**
 * 传 `buttonId` 或 `interactionType` 即构造 INTERACTION_CREATE；否则按 scene 与 atMe 构造消息或原始事件。
 */
export function fakePayload(
  body: Record<string, unknown>,
  botIdentity: { botId: string; botUserId: string },
): WebhookPayload {
  const scene = (typeof body.scene === 'string' && body.scene) || 'group'
  const userId = (typeof body.userId === 'string' && body.userId) || 'test-user'
  const targetId = (typeof body.targetId === 'string' && body.targetId) || defaultTargetForScene(scene, userId)
  const guildId = typeof body.guildId === 'string' && body.guildId ? body.guildId : 'test-guild'
  const id = `test-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
  const timestamp = new Date().toISOString()
  const extra = isPlainObject(body.raw) ? body.raw : {}

  if (typeof body.buttonId === 'string' || body.interactionType !== undefined) {
    const interactionType = resolveInteractionType(body.interactionType)
    const resolved: Record<string, unknown> = {
      button_id: typeof body.buttonId === 'string' ? body.buttonId : '',
      button_data: typeof body.buttonData === 'string' ? body.buttonData : '',
      ...(typeof body.featureId === 'string' ? { feature_id: body.featureId } : {}),
      ...(typeof body.messageId === 'string' ? { message_id: body.messageId } : {}),
      ...(scene === 'guild' ? { user_id: userId } : {}),
    }
    return {
      op: 0,
      id: `INTERACTION_CREATE:${id}`,
      t: 'INTERACTION_CREATE',
      d: {
        id,
        type: interactionType,
        scene,
        chat_type: scene === 'group' ? 1 : scene === 'c2c' ? 2 : 0,
        timestamp,
        data: { type: interactionType, resolved },
        ...(scene === 'group'
          ? { group_openid: targetId, group_member_openid: userId }
          : scene === 'guild'
            ? { channel_id: targetId, guild_id: guildId }
            : { user_openid: userId }),
        ...extra,
      },
    }
  }

  const rawType = (typeof body.rawType === 'string' && body.rawType) || defaultRawTypeByScene(scene, body.atMe)

  const mentions = mapMentions(body.mentions) ?? []
  if (body.atMe === true && (scene === 'group' || scene === 'guild') && !mentions.some((m) => m.is_you === true)) {
    const selfId = botIdentity.botUserId || botIdentity.botId || 'test-bot'
    mentions.unshift({ id: selfId, member_openid: selfId, is_you: true, bot: true })
  }

  const attachments = mapAttachments(body.attachments)
  const quoteFields: Record<string, unknown> = {}
  if (isPlainObject(body.quote)) {
    const q = body.quote
    const qRefIndex = typeof q.refIndex === 'string' && q.refIndex.trim() ? q.refIndex.trim() : undefined
    const qMessageId =
      typeof q.messageId === 'string' && q.messageId.trim() ? q.messageId.trim() : qRefIndex ? '' : `quoted-${id}`
    const qAttachments = mapAttachments(q.attachments)
    quoteFields.message_type = 103
    if (qMessageId) quoteFields.message_reference = { message_id: qMessageId }
    quoteFields.msg_elements = [
      {
        ...(qMessageId ? { id: qMessageId } : {}),
        ...(qRefIndex ? { msg_idx: qRefIndex } : {}),
        content: typeof q.content === 'string' ? q.content : '',
        ...(qAttachments ? { attachments: qAttachments } : {}),
      },
    ]
    if (qRefIndex) {
      quoteFields.message_scene = { ext: [`ref_msg_idx=${qRefIndex}`] }
    }
  }

  const author: Record<string, unknown> = {
    id: userId,
    member_openid: userId,
    user_openid: userId,
    username: typeof body.userName === 'string' ? body.userName : '测试用户',
    ...(typeof body.groupNickname === 'string' ? { member_nickname: body.groupNickname } : {}),
    ...(typeof body.memberRole === 'string' ? { member_role: body.memberRole } : {}),
  }

  const msgId = typeof body.messageId === 'string' && body.messageId.trim() ? body.messageId.trim() : `ROBOT-TEST-${id}`

  return {
    op: 0,
    id: `${rawType}:${id}`,
    t: rawType,
    d: {
      id: msgId,
      content: typeof body.content === 'string' ? body.content : '',
      timestamp,
      author,
      ...(scene === 'group' ? { group_openid: targetId } : {}),
      ...(scene === 'guild' ? { channel_id: targetId, guild_id: guildId } : {}),
      ...(scene === 'guild_dm' ? { guild_id: targetId } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(attachments ? { attachments } : {}),
      ...quoteFields,
      ...extra,
    },
  }
}
