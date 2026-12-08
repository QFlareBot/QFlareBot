import { apiFailed, QQApiError } from './errors.js'
import { requestJson } from './request.js'

export interface CachedToken {
  token: string
  /** Unix 秒 */
  expiresAt: number
}

/** 跨 isolate 共享 token 时由调用方实现（如 KV） */
export interface TokenCache {
  get(): Promise<CachedToken | null>
  set(value: CachedToken): Promise<void>
}

export interface TokenGetOptions {
  signal?: AbortSignal
  deadline?: number
}

export interface TokenProvider {
  get(options?: TokenGetOptions): Promise<string>
  /** 强制下次重新获取 */
  invalidate(): Promise<void>
}

export interface TokenProviderOptions {
  appId: string
  secret: string
  cache?: TokenCache
  fetchImpl?: typeof fetch
  tokenUrl?: string
  /** 提前多少秒视为过期，默认 60 */
  skewSeconds?: number
}

export function memoryTokenCache(): TokenCache {
  let value: CachedToken | null = null
  return {
    async get() {
      return value
    },
    async set(v) {
      value = v
    },
  }
}

function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

function timeoutError(): Error {
  const err = new Error('QQ API 请求超时')
  err.name = 'TimeoutError'
  return err
}

interface InflightRefresh {
  promise: Promise<string>
  controller: AbortController
  deadline: number | undefined
  waiters: number
}

export function createTokenProvider(options: TokenProviderOptions): TokenProvider {
  const cache = options.cache ?? memoryTokenCache()
  const fetchImpl = options.fetchImpl ?? fetch
  const tokenUrl = options.tokenUrl ?? 'https://api.bot.qq.com/app/getAppAccessToken'
  const skew = options.skewSeconds ?? 60
  let invalidated = false
  let generation = 0
  /**
   * 正在进行的换 token，只挂在当前 TokenProvider 实例内：合并同一请求/客户端内的并发调用。
   * 不在模块级跨请求共享未决 I/O Promise（workerd 禁止跨 IoContext 复用挂起的 fetch/KV Promise）；
   * 跨请求复用通过 cache（tokenMemory / KV）里的纯数据 { token, expiresAt } 完成。
   */
  let inflight: InflightRefresh | null = null

  async function refresh(gen: number, signal: AbortSignal, deadline?: number): Promise<string> {
    const res = await requestJson(fetchImpl, tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: options.appId, clientSecret: options.secret }),
    }, { retry: true, signal, ...(deadline !== undefined ? { deadline } : {}) })
    const data = (res.data ?? {}) as { access_token?: string; expires_in?: number | string }
    if (apiFailed(res.status, data) || !data.access_token) {
      throw new QQApiError(res.status, data, '获取 AccessToken 失败，请检查 AppID 与 AppSecret', res.traceId)
    }
    const expiresIn = Number(data.expires_in) || 7200
    if (generation === gen) {
      try {
        await cache.set({ token: data.access_token, expiresAt: Math.floor(Date.now() / 1000) + expiresIn })
      } catch {
        // 缓存写失败（比如 KV 当天的写额度用完）不能连累这次取 token：token 已经到手，
        // 抛出去的话所有消息都发不出去；没缓存上顶多下次再换一个
      }
    }
    return data.access_token
  }

  return {
    async get(getOptions?: TokenGetOptions) {
      const signal = getOptions?.signal
      const deadline = getOptions?.deadline
      signal?.throwIfAborted()
      const cached = invalidated ? null : await raceSignal(cache.get(), signal)
      signal?.throwIfAborted()
      if (cached && cached.expiresAt - skew > Date.now() / 1000) return cached.token

      const gen = generation
      let entry = inflight
      if (!entry) {
        const controller = new AbortController()
        const created: InflightRefresh = {
          controller,
          deadline,
          waiters: 0,
          promise: null!,
        }
        created.promise = refresh(gen, controller.signal, deadline).finally(() => {
          if (inflight === created) inflight = null
        })
        created.promise.catch(() => {})
        inflight = created
        entry = created
      }

      const active = entry
      active.waiters++
      let released = false
      const release = (abortIfLast: boolean, reason?: unknown) => {
        if (released) return
        released = true
        active.waiters--
        if (abortIfLast && active.waiters <= 0) {
          if (inflight === active) inflight = null
          active.controller.abort(reason)
        }
      }

      const token = await new Promise<string>((resolve, reject) => {
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined
        const cleanup = () => {
          if (deadlineTimer !== undefined) clearTimeout(deadlineTimer)
          signal?.removeEventListener('abort', onAbort)
        }
        const cancel = (reason: unknown) => {
          cleanup()
          release(true, reason)
          reject(reason)
        }
        const onAbort = () => cancel(signal!.reason)

        if (signal) {
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }

        if (deadline !== undefined && (active.deadline === undefined || deadline < active.deadline)) {
          const remaining = deadline - Date.now()
          if (remaining <= 0) {
            cancel(timeoutError())
            return
          }
          deadlineTimer = setTimeout(() => cancel(timeoutError()), remaining)
        }

        active.promise.then(
          (value) => {
            cleanup()
            release(false)
            resolve(value)
          },
          (err) => {
            cleanup()
            release(false)
            reject(err)
          },
        )
      })
      if (generation === gen) invalidated = false
      return token
    },
    async invalidate() {
      // KV 写失败或读到旧副本时，本客户端也必须跳过旧 token。
      invalidated = true
      generation++
      inflight = null
      try {
        await cache.set({ token: '', expiresAt: 0 })
      } catch {
        // 本实例仍会强制刷新，不让缓存故障阻止发送恢复。
      }
    },
  }
}
