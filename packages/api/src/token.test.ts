/**
 * token 缓存写失败不能当成致命错误：运行时的缓存是 KV，免费版每天只有 1000 次写入，
 * 额度用完后 cache.set 会抛错——以前这会让取 token 失败，所有消息都发不出去。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTokenProvider, memoryTokenCache, type TokenCache } from './token.js'

const tokenResponse = () => new Response(JSON.stringify({ access_token: 'tok', expires_in: 7200 }))

afterEach(() => vi.useRealTimers())

describe('token 缓存写失败', () => {
  it('refresh 时 cache.set 抛错：照样返回 token', async () => {
    const cache: TokenCache = {
      get: async () => null,
      set: async () => {
        throw new Error('KV put() limit exceeded for the day')
      },
    }
    const provider = createTokenProvider({ appId: 'a', secret: 's', cache, fetchImpl: vi.fn(async () => tokenResponse()) })
    expect(await provider.get()).toBe('tok')
  })

  it('cache.set 同步抛错也兜得住', async () => {
    const cache = {
      get: async () => null,
      set: () => {
        throw new Error('sync')
      },
    } as unknown as TokenCache
    const provider = createTokenProvider({ appId: 'a', secret: 's', cache, fetchImpl: vi.fn(async () => tokenResponse()) })
    expect(await provider.get()).toBe('tok')
    await expect(provider.invalidate()).resolves.toBeUndefined()
  })

  it('invalidate 写失败不抛', async () => {
    const cache: TokenCache = {
      get: async () => ({ token: 'old', expiresAt: Math.floor(Date.now() / 1000) + 3600 }),
      set: async () => {
        throw new Error('KV 挂了')
      },
    }
    const provider = createTokenProvider({ appId: 'a', secret: 's', cache, fetchImpl: vi.fn(async () => tokenResponse()) })
    await expect(provider.invalidate()).resolves.toBeUndefined()
  })

  it('invalidate 后即使缓存一直返回旧值，也会请求新 token', async () => {
    const cache: TokenCache = {
      get: async () => ({ token: 'old', expiresAt: Date.now() / 1000 + 3600 }),
      set: async () => { throw new Error('KV unavailable') },
    }
    const fetchImpl = vi.fn(async () => tokenResponse())
    const provider = createTokenProvider({ appId: 'stale-cache', secret: 's', cache, fetchImpl })
    expect(await provider.get()).toBe('old')
    await provider.invalidate()
    expect(await provider.get()).toBe('tok')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

describe('并发换 token', () => {
  const empty = (): TokenCache => ({ get: async () => null, set: async () => {} })

  it('同一客户端实例内并发取 token 会合并为一次网络请求', async () => {
    const fetchImpl = vi.fn(async () => tokenResponse())
    const a = createTokenProvider({ appId: 'shared', secret: 's', cache: empty(), fetchImpl })
    expect(await Promise.all([a.get(), a.get(), a.get()])).toEqual(['tok', 'tok', 'tok'])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('不同客户端实例（不同请求）不共享未决 I/O Promise，但完成后通过缓存纯数据复用', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const fetchImpl = vi.fn(async () => {
      await gate
      return tokenResponse()
    })
    const sharedCache = memoryTokenCache()
    const a = createTokenProvider({ appId: 'shared', secret: 's', cache: sharedCache, fetchImpl })
    const b = createTokenProvider({ appId: 'shared', secret: 's', cache: sharedCache, fetchImpl })

    const pending = Promise.all([a.get(), b.get()])
    await Promise.resolve()
    await Promise.resolve()
    // 两个独立实例各自在自己的 IoContext 里发请求，不跨请求复用挂起 Promise
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    release()
    expect(await pending).toEqual(['tok', 'tok'])

    // 换完写进共享缓存的纯数据 { token, expiresAt } 后，后续新实例直接复用
    const c = createTokenProvider({ appId: 'shared', secret: 's', cache: sharedCache, fetchImpl })
    expect(await c.get()).toBe('tok')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('换完就不再共享：下一次过期照常重新换', async () => {
    const fetchImpl = vi.fn(async () => tokenResponse())
    const a = createTokenProvider({ appId: 'again', secret: 's', cache: empty(), fetchImpl })
    await a.get()
    await a.get()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('不同 AppID 或 secret 各换各的', async () => {
    const fetchImpl = vi.fn(async () => tokenResponse())
    const a = createTokenProvider({ appId: 'x', secret: 's1', cache: empty(), fetchImpl })
    const b = createTokenProvider({ appId: 'y', secret: 's1', cache: empty(), fetchImpl })
    const c = createTokenProvider({ appId: 'x', secret: 's2', cache: empty(), fetchImpl })
    await Promise.all([a.get(), b.get(), c.get()])
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })
})

describe('取消与期限透传', () => {
  const empty = (): TokenCache => ({ get: async () => null, set: async () => {} })

  it('调用方 signal 取消会中止底层换 token 请求且不残留定时器', async () => {
    vi.useFakeTimers()
    let fetchSignal: AbortSignal | undefined
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      fetchSignal = init?.signal ?? undefined
      return new Promise<Response>((_, reject) =>
        fetchSignal!.addEventListener('abort', () => reject(fetchSignal!.reason), { once: true }),
      )
    })
    const provider = createTokenProvider({ appId: 'a', secret: 's', cache: empty(), fetchImpl })
    const ac = new AbortController()
    const pending = provider.get({ signal: ac.signal })
    await Promise.resolve()
    await Promise.resolve()
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    const reason = new Error('caller cancelled')
    ac.abort(reason)
    await expect(pending).rejects.toBe(reason)
    expect(fetchSignal?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('调用方 deadline 到期会中止底层换 token 请求且不重放', async () => {
    vi.useFakeTimers()
    let fetchSignal: AbortSignal | undefined
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      fetchSignal = init?.signal ?? undefined
      return new Promise<Response>((_, reject) =>
        fetchSignal!.addEventListener('abort', () => reject(fetchSignal!.reason), { once: true }),
      )
    })
    const provider = createTokenProvider({ appId: 'a', secret: 's', cache: empty(), fetchImpl })
    const pending = provider.get({ deadline: Date.now() + 1_500 })
    const caught = pending.catch((err: unknown) => err)
    await vi.advanceTimersByTimeAsync(1_500)
    const err = await caught
    expect(err).toMatchObject({ name: 'TimeoutError', message: 'QQ API 请求超时' })
    expect(fetchSignal?.aborted).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('同一实例内两个并发等待方：单个取消不打断另一方，全部取消才中止底层请求', async () => {
    let fetchSignal: AbortSignal | undefined
    let resolveFetch!: (res: Response) => void
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      fetchSignal = init?.signal ?? undefined
      return new Promise<Response>((resolve, reject) => {
        resolveFetch = resolve
        fetchSignal!.addEventListener('abort', () => reject(fetchSignal!.reason), { once: true })
      })
    })
    const provider = createTokenProvider({ appId: 'a', secret: 's', cache: empty(), fetchImpl })

    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const p1 = provider.get({ signal: ac1.signal })
    const p2 = provider.get({ signal: ac2.signal })
    await Promise.resolve()
    await Promise.resolve()
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    // 仅取消 p1，底层 fetch 继续为 p2 完成
    ac1.abort(new Error('p1 cancelled'))
    await expect(p1).rejects.toThrow('p1 cancelled')
    expect(fetchSignal?.aborted).toBe(false)
    resolveFetch(tokenResponse())
    expect(await p2).toBe('tok')

    // 新一轮两个等待方都取消：底层 fetch 被中止
    const ac3 = new AbortController()
    const ac4 = new AbortController()
    const p3 = provider.get({ signal: ac3.signal })
    const p4 = provider.get({ signal: ac4.signal })
    await Promise.resolve()
    await Promise.resolve()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    ac3.abort(new Error('p3 cancelled'))
    await expect(p3).rejects.toThrow('p3 cancelled')
    expect(fetchSignal?.aborted).toBe(false)
    ac4.abort(new Error('p4 cancelled'))
    await expect(p4).rejects.toThrow('p4 cancelled')
    expect(fetchSignal?.aborted).toBe(true)
  })
})
