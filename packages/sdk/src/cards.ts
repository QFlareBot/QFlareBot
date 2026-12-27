import { isMessageEvent, type EventName } from './events.js'

/** QQ 结构化分享卡片。快捷字段只读字符串，原始值始终保留在 raw 中。 */
export interface Card {
  readonly type: string | undefined
  readonly name: string | undefined
  readonly prompt: string | undefined
  readonly tag: string | undefined
  readonly source: string | undefined
  /** 原始 ark_data.fields，缺失或格式异常时为空对象。 */
  readonly fields: Readonly<Record<string, unknown>>
  /** 原始 ark_data，包含平台新增的字段。 */
  readonly raw: Readonly<Record<string, unknown>>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 仅读取本条消息的卡片，避免引用或聊天记录里的旧卡片再次触发。 */
export function readCard(event: EventName, raw: unknown): Card | undefined {
  if (!isRecord(raw) || raw.message_type !== 3 || !isMessageEvent(event)) return
  const ark = raw.ark_data
  if (!isRecord(ark)) return
  const fields = isRecord(ark.fields) ? ark.fields : {}
  return {
    type: typeof ark.ark_type === 'string' ? ark.ark_type : undefined,
    name: typeof ark.ark_name === 'string' ? ark.ark_name : undefined,
    prompt: typeof ark.prompt === 'string' ? ark.prompt : undefined,
    tag: typeof fields.tag === 'string' ? fields.tag : undefined,
    source: typeof fields.source === 'string' ? fields.source : undefined,
    fields,
    raw: ark,
  }
}
