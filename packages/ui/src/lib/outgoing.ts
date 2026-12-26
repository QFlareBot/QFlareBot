/**
 * 调试页把插件的出站消息画成聊天气泡：从 OutgoingMessage（字符串，或 text / image / media / markdown / keyboard / quote）
 * 里拆出要显示的几块。字段与 @qqbot/sdk 的 OutgoingMessage、Keyboard 对应；面板不依赖 sdk，这里只取显示要用的。
 */
import type { TestEventResult } from '../api/types.js'

/** 流式分片按消息序号归并。旧响应没有序号时，仍按收到的顺序拼接，遇到跳号保留单片。 */
export function previewReplies({ outbox, streams = [] }: Pick<TestEventResult, 'outbox' | 'streams'>) {
  const replies = outbox.map(({ message, target, options }) => ({
    message,
    label: `→ ${target.scene}:${target.id}`,
    seq: typeof options?.msgSeq === 'number' ? options.msgSeq : undefined,
  }))
  type Stream = { message: string; seq?: number; next: number }
  const groups: Stream[] = []
  const open = new Map<number | undefined, Stream>()
  for (const { msgSeq: seq, index, content, final } of streams) {
    let group = open.get(seq)
    const contiguous = index === (group?.next ?? 0)
    if (!group || !contiguous) {
      group = { message: '', seq, next: 0 }
      groups.push(group)
    }
    group.message += content
    if (final || !contiguous) open.delete(seq)
    else {
      group.next++
      open.set(seq, group)
    }
  }
  // 只和有序号的回复比较，普通消息和主动发送仍保留原顺序。
  for (const { message, seq } of groups) {
    if (!message) continue
    const at = replies.findIndex((o) => seq !== undefined && o.seq !== undefined && o.seq > seq)
    replies.splice(at < 0 ? replies.length : at, 0, { message, seq, label: '流式回复' })
  }
  return replies
}

export interface PreviewButton {
  id: string
  label: string
  /** 0 灰色线框 · 1 蓝色线框 · 3 白底红字 · 4 蓝底白字 */
  style: number
  /** 0 跳转链接 · 1 回调后台 · 2 指令（填进输入框） */
  action: number
  data: string
  /** 指令按钮：点了直接发送 */
  enter: boolean
}

export interface PreviewMessage {
  text: string | null
  markdown: string | null
  /** 能直接放进 <img src> 的地址：只认 http(s) 与 base64 */
  image: string | null
  media: { type: string; label: string } | null
  keyboard: PreviewButton[][]
  /** 用了平台预设的键盘模板，内容面板看不到 */
  keyboardTemplate: string | null
  quote: boolean
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length ? v : null)
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null)

function imageSrc(source: Record<string, unknown> | null): string | null {
  if (!source) return null
  const url = str(source.url)
  if (url && /^https?:\/\//i.test(url)) return url
  const base64 = str(source.base64)
  return base64 ? `data:image/png;base64,${base64}` : null
}

function buttons(keyboard: Record<string, unknown> | null): PreviewButton[][] {
  const rows = obj(keyboard?.content)?.rows
  if (!Array.isArray(rows)) return []
  return rows.map((row) =>
    (Array.isArray(obj(row)?.buttons) ? (obj(row)!.buttons as unknown[]) : []).map((b, i) => {
      const btn = obj(b) ?? {}
      const render = obj(btn.render_data) ?? {}
      const action = obj(btn.action) ?? {}
      return {
        id: str(btn.id) ?? String(i),
        label: str(render.label) ?? '按钮',
        style: typeof render.style === 'number' ? render.style : 0,
        action: typeof action.type === 'number' ? action.type : 1,
        data: str(action.data) ?? '',
        enter: action.enter === true,
      }
    }),
  )
}

export function previewMessage(message: unknown): PreviewMessage {
  if (typeof message === 'string') {
    return { text: message, markdown: null, image: null, media: null, keyboard: [], keyboardTemplate: null, quote: false }
  }
  const m = obj(message) ?? {}
  const media = obj(m.media)
  const keyboard = obj(m.keyboard)
  const mediaType = str(media?.type)
  return {
    text: str(m.text),
    markdown: str(obj(m.markdown)?.content) ?? (obj(m.markdown)?.customTemplateId ? `（markdown 模板 ${String(obj(m.markdown)!.customTemplateId)}）` : null),
    image: imageSrc(obj(m.image)) ?? (mediaType === 'image' ? imageSrc(media) : null),
    media:
      media && mediaType !== 'image'
        ? { type: mediaType ?? 'file', label: str(media.filename) ?? str(media.url) ?? (media.base64 ? '（base64 直传）' : '') }
        : null,
    keyboard: buttons(keyboard),
    keyboardTemplate: str(keyboard?.id),
    quote: m.quote === true || typeof m.quote === 'string',
  }
}
