import type { RawAttachment } from '@qqbot/api'
import type { Attachment } from '@qqbot/sdk'

/** 规范化附件地址：保留 http(s)，协议相对 `//...` 补 `https:`，缺省协议补 `https://`，拒绝非 http(s) 与非法 URL */
function normalizeAttachmentUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  let candidate: string
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed
  } else if (/^\/\/[^/]/.test(trimmed)) {
    candidate = `https:${trimmed}`
  } else if (trimmed.startsWith('/')) {
    return null
  } else if (/^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(trimmed)) {
    // 显式非 http(s) 协议（如 javascript:、data:、ftp://）直接过滤，不强行拼成 https://
    return null
  } else {
    candidate = `https://${trimmed}`
  }

  try {
    const parsed = new URL(candidate)
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.hostname) return null
    return parsed.href
  } catch {
    return null
  }
}

/** 推送里的附件转成 SDK 的形状；平台给的 url 有时不带协议，补上 https */
export function toAttachments(list: RawAttachment[] | undefined): Attachment[] {
  if (!Array.isArray(list)) return []
  const items: Attachment[] = []
  for (const a of list) {
    const url = normalizeAttachmentUrl(a?.url)
    if (!url) continue
    const item: Attachment = { url }
    if (a.content_type) item.contentType = a.content_type
    if (a.filename) item.filename = a.filename
    if (a.width) item.width = a.width
    if (a.height) item.height = a.height
    if (a.size) item.size = a.size
    items.push(item)
  }
  return items
}
