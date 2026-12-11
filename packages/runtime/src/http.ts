export const DEFAULT_JSON_MAX_BYTES = 1_048_576

export class PayloadTooLargeError extends Error {
  readonly maxBytes: number
  constructor(maxBytes: number) {
    super(`请求体超过上限（${maxBytes} 字节）`)
    this.name = 'PayloadTooLargeError'
    this.maxBytes = maxBytes
  }
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })
}

export function error(message: string, status: number, code?: string): Response {
  return json(code ? { ok: false, error: message, code } : { ok: false, error: message }, status)
}

/**
 * 带字节上限读取请求或响应正文：先看 `content-length` 快速拒绝，再流式累加字节数，
 * 超限时立即取消流并抛出 `PayloadTooLargeError`，避免超大载荷把 Worker 内存打爆。
 */
export async function readTextWithLimit(source: Pick<Request, 'headers' | 'body'>, maxBytes: number): Promise<string> {
  const rawLen = source.headers.get('content-length')
  if (rawLen !== null) {
    const len = Number(rawLen.trim())
    if (Number.isFinite(len) && len > maxBytes) {
      await source.body?.cancel().catch(() => {})
      throw new PayloadTooLargeError(maxBytes)
    }
  }
  if (!source.body) return ''
  const reader = source.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new PayloadTooLargeError(maxBytes)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (chunks.length === 0) return ''
  if (chunks.length === 1) return new TextDecoder().decode(chunks[0])
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export async function readJson<T = Record<string, unknown>>(
  request: Request,
  maxBytes = DEFAULT_JSON_MAX_BYTES,
): Promise<T | null> {
  const text = await readTextWithLimit(request, maxBytes)
  if (!text) return null
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

/** 读取可选 JSON 对象请求体：空正文视为 `{}`；非合法 JSON 或非对象（如数组/字符串）返回 400。 */
export async function readOptionalJsonObject(
  request: Request,
  maxBytes = DEFAULT_JSON_MAX_BYTES,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const text = (await readTextWithLimit(request, maxBytes)).trim()
  if (!text) return { ok: true, body: {} }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, response: error('请求体不是合法的 JSON', 400) }
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, response: error('请求体必须是 JSON 对象', 400) }
  }
  return { ok: true, body: parsed }
}

/**
 * `/items/:id` 这类模式匹配，返回参数表；末尾 `/*` 通配剩余路径（键为 `*`，可为空）。
 * 畸形百分号编码（`decodeURIComponent` 抛 `URIError`）视为不匹配，由上层回 404 而非 500。
 */
export function matchPath(pattern: string, pathname: string): Record<string, string> | null {
  const p = pattern.split('/').filter(Boolean)
  const s = pathname.split('/').filter(Boolean)
  const wildcard = p[p.length - 1] === '*'
  if (wildcard) p.pop()
  if (wildcard ? s.length < p.length : s.length !== p.length) return null

  const params: Record<string, string> = {}
  try {
    for (let i = 0; i < p.length; i++) {
      const seg = p[i]!
      const actual = s[i]!
      if (seg.startsWith(':')) params[seg.slice(1)] = decodeURIComponent(actual)
      else if (seg !== actual) return null
    }
    if (wildcard) params['*'] = s.slice(p.length).map(decodeURIComponent).join('/')
  } catch (err) {
    if (err instanceof URIError) return null
    throw err
  }
  return params
}
