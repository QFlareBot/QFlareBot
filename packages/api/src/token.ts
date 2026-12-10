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
  /** 可选：仅清除当前 isolate 内存缓存，不写底层持久层（避免向 KV 写空墓碑） */
  invalidateMemory?(): void
}

export interface TokenGetOptions {
  signal?: AbortSignal
  deadline?: number
  /** 跳过失效的缓存 token（如收到 HTTP 401 后） */
  force?: boolean
  /** 触发本次刷新的失效 token；若缓存中已有不同的有效 token，直接复用而不再请求平台 */
  failedToken?: string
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

function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal, deadline?: number): Promise<T> {
  if (signal?.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason)
  }
  if (deadline !== undefined && deadline <= Date.now()) {
    promise.catch(() => {})
    return Promise.reject(timeoutError())
  }
  if (!signal && deadline === undefined) return promise
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      reject(signal!.reason)
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    if (deadline !== undefined) {
      timer = setTimeout(() => {
        cleanup()
        reject(timeoutError())
      }, Math.max(0, deadline - Date.now()))
    }
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (err) => {
        cleanup()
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
  waiters: number
}

function isUsable(cached: CachedToken | null, skew: number): cached is CachedToken {
  return Boolean(cached && cached.token && cached.expiresAt - skew > Date.now() / 1000)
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

  async function refresh(gen: number, signal: AbortSignal): Promise<string> {
    const res = await requestJson(fetchImpl, tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: options.appId, clientSecret: options.secret }),
    }, { retry: true, signal })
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
      const force = getOptions?.force === true
      const failedToken = getOptions?.failedToken
      signal?.throwIfAborted()
      if (deadline !== undefined && deadline <= Date.now()) throw timeoutError()
      if (!invalidated) {
        if (!force) {
          const cached = await raceSignal(cache.get(), signal, deadline)
          signal?.throwIfAborted()
          if (isUsable(cached, skew)) return cached.token
        } else if (failedToken !== undefined) {
          // 401 强制刷新前先检查缓存是否已有其他请求或 isolate 换好的新 token，避免重复刷新与写 KV。
          let cached = await raceSignal(cache.get(), signal, deadline)
          signal?.throwIfAborted()
          if (isUsable(cached, skew) && cached.token !== failedToken) return cached.token
          if (cached && cache.invalidateMemory) {
            cache.invalidateMemory()
            cached = await raceSignal(cache.get(), signal, deadline)
            signal?.throwIfAborted()
            if (isUsable(cached, skew) && cached.token !== failedToken) return cached.token
            if (cached?.token === failedToken) cache.invalidateMemory()
          }
        } else {
          cache.invalidateMemory?.()
        }
      }

      signal?.throwIfAborted()
      if (deadline !== undefined && deadline <= Date.now()) throw timeoutError()

      const gen = generation
      let entry = inflight
      if (!entry) {
        const controller = new AbortController()
        const created: InflightRefresh = {
          controller,
          waiters: 0,
          promise: null!,
        }
        // 共享换 token 走统一的默认预算，不绑定首个调用方的短 deadline，
        // 避免短超时等待方提前中止仍在被长超时调用方等待的请求；所有等待方都离场后才 abort。
        created.promise = refresh(gen, controller.signal).finally(() => {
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

        if (deadline !== undefined) {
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
        if (cache.invalidateMemory) {
          cache.invalidateMemory()
        } else {
          await cache.set({ token: '', expiresAt: 0 })
        }
      } catch {
        // 本实例仍会强制刷新，不让缓存故障阻止发送恢复。
      }
    },
  }
}
