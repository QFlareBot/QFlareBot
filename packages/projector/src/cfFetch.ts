export interface CloudflareApiMessage {
  code: number
  message: string
}

export class CloudflareApiError extends Error {
  override readonly name = 'CloudflareApiError'
  constructor(
    message: string,
    readonly status: number,
    readonly errors: CloudflareApiMessage[],
  ) {
    super(message)
  }
}

export interface CloudflareApiClientOptions {
  accountId: string
  apiToken: string
  fetchImpl?: typeof fetch
  baseUrl?: string
  /** 单次请求默认超时，默认 30000ms（调用方传入 signal 时以其为准） */
  timeoutMs?: number
}

export const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4'
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

interface Envelope<T> {
  success?: boolean
  errors?: CloudflareApiMessage[]
  result?: T
}

export interface CloudflareRequestInit {
  body?: FormData
  json?: unknown
  signal?: AbortSignal
}

export type CloudflareRequester = <T>(
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  init?: CloudflareRequestInit,
) => Promise<T>

/**
 * 面向 Cloudflare v4 Account API 的共享请求器：
 * 统一封装 workerd 全局 fetch 绑定、默认超时、Bearer 鉴权、JSON/FormData 请求体、信封解包与错误格式化。
 */
export function createCloudflareRequester(opts: CloudflareApiClientOptions): CloudflareRequester {
  const accountId = opts.accountId
  const token = opts.apiToken
  // 包一层箭头函数：全局 fetch 以属性形式被调用时 workerd 会抛 Illegal invocation
  const impl = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const boundFetch: typeof fetch = (input, init) =>
    impl(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(timeoutMs) })
  const baseUrl = (opts.baseUrl ?? CLOUDFLARE_API_BASE).replace(/\/+$/, '')

  return async function request<T>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    init: CloudflareRequestInit = {},
  ): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` }
    let body: FormData | string | undefined = init.body
    if (init.json !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(init.json)
    }

    const url = `${baseUrl}/accounts/${accountId}${path}`
    const reqInit: RequestInit = body === undefined ? { method, headers } : { method, headers, body }
    if (init.signal) reqInit.signal = init.signal
    const res = await boundFetch(url, reqInit)
    const text = await res.text()

    let envelope: Envelope<T> | undefined
    try {
      envelope = JSON.parse(text) as Envelope<T>
    } catch {
      envelope = undefined
    }
    if (!envelope || typeof envelope !== 'object') {
      throw new CloudflareApiError(
        `Cloudflare API 返回非 JSON 响应（HTTP ${res.status}）：${text.slice(0, 200)}`,
        res.status,
        [],
      )
    }
    if (!res.ok || envelope.success === false) {
      const errors = envelope.errors ?? []
      const detail = errors.map((e) => `[${e.code}] ${e.message}`).join('; ') || `HTTP ${res.status}`
      throw new CloudflareApiError(`${method} ${path} 失败：${detail}`, res.status, errors)
    }
    return envelope.result as T
  }
}
