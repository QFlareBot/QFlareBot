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

  it('并发等待方期限互不影响：短 deadline 超时不中止长 deadline 共享的 inflight', async () => {
    vi.useFakeTimers()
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

    const now = Date.now()
    const pShort = provider.get({ deadline: now + 1_000 })
    const pLong = provider.get({ deadline: now + 20_000 })
    const shortCaught = pShort.catch((err: unknown) => err)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(await shortCaught).toMatchObject({ name: 'TimeoutError', message: 'QQ API 请求超时' })
    // 长 deadline 调用方仍在等待，底层 fetch 不能被提前中止
    expect(fetchSignal?.aborted).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(500)
    resolveFetch(tokenResponse())
    expect(await pLong).toBe('tok')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('两个不同 deadline 的并发等待方全部超时后，底层 fetch 才中止且无残留定时器', async () => {
    vi.useFakeTimers()
    let fetchSignal: AbortSignal | undefined
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      fetchSignal = init?.signal ?? undefined
      return new Promise<Response>((_, reject) =>
        fetchSignal!.addEventListener('abort', () => reject(fetchSignal!.reason), { once: true }),
      )
    })
    const provider = createTokenProvider({ appId: 'a', secret: 's', cache: empty(), fetchImpl })

    const now = Date.now()
    const p1 = provider.get({ deadline: now + 1_000 }).catch((err: unknown) => err)
    const p2 = provider.get({ deadline: now + 2_500 }).catch((err: unknown) => err)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(await p1).toMatchObject({ name: 'TimeoutError' })
    expect(fetchSignal?.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(1_500)
    expect(await p2).toMatchObject({ name: 'TimeoutError' })
    expect(fetchSignal?.aborted).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('已过期的 deadline 直接超时，不触发底层 fetch', async () => {
    const fetchImpl = vi.fn(async () => tokenResponse())
    const provider = createTokenProvider({ appId: 'a', secret: 's', cache: empty(), fetchImpl })
    await expect(provider.get({ deadline: Date.now() - 1 })).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('401 单次写入强制刷新与轮换复用', () => {
  it('force + failedToken 跳过旧 token，刷新并只写一次缓存（不写空墓碑）', async () => {
    const writes: Array<{ token: string; expiresAt: number }> = []
    let stored = { token: 'old', expiresAt: Math.floor(Date.now() / 1000) + 3600 }
    const cache: TokenCache = {
      get: async () => stored,
      set: async (v) => {
        writes.push(v)
        stored = v
      },
    }
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ access_token: 'fresh', expires_in: 7200 })))
    const provider = createTokenProvider({ appId: 'a', secret: 's', cache, fetchImpl })

    expect(await provider.get()).toBe('old')
    expect(await provider.get({ force: true, failedToken: 'old' })).toBe('fresh')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(writes).toHaveLength(1)
    expect(writes[0]!.token).toBe('fresh')
    expect(writes[0]!.expiresAt).toBeGreaterThan(0)
  })

  it('force + failedToken 发现缓存已轮换为新 token 时直接复用，不再请求平台也不写缓存', async () => {
    const set = vi.fn(async () => {})
    const cache: TokenCache = {
      get: async () => ({ token: 'rotated', expiresAt: Math.floor(Date.now() / 1000) + 3600 }),
      set,
    }
    const fetchImpl = vi.fn(async () => tokenResponse())
    const provider = createTokenProvider({ appId: 'a', secret: 's', cache, fetchImpl })

    expect(await provider.get({ force: true, failedToken: 'old' })).toBe('rotated')
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(set).not.toHaveBeenCalled()
  })

  it('支持 invalidateMemory 的双层缓存：先清内存探底层，已轮换则复用，否则只写一次', async () => {
    let memory: { token: string; expiresAt: number } | null = {
      token: 'old',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    }
    let backing: { token: string; expiresAt: number } | null = {
      token: 'rotated-in-kv',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    }
    const writes: Array<{ token: string; expiresAt: number }> = []
    const invalidateMemory = vi.fn(() => {
      memory = null
    })
    const cache: TokenCache = {
      get: async () => {
        if (memory) return memory
        if (backing) memory = backing
        return backing
      },
      set: async (v) => {
        writes.push(v)
        memory = v
        backing = v
      },
      invalidateMemory,
    }
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ access_token: 'brand-new', expires_in: 7200 })))
    const provider = createTokenProvider({ appId: 'a', secret: 's', cache, fetchImpl })

    // 底层 KV 已被其他 isolate 轮换：清内存后直接拿到 rotated-in-kv
    expect(await provider.get({ force: true, failedToken: 'old' })).toBe('rotated-in-kv')
    expect(invalidateMemory).toHaveBeenCalledTimes(1)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(writes).toHaveLength(0)

    // 底层 KV 仍是失败的 token：再清内存并向平台换新，仅写 1 次
    expect(await provider.get({ force: true, failedToken: 'rotated-in-kv' })).toBe('brand-new')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(writes).toHaveLength(1)
    expect(writes[0]!.token).toBe('brand-new')

    // legacy invalidate() 在支持 invalidateMemory 时不写空墓碑
    await provider.invalidate()
    expect(writes).toHaveLength(1)
    expect(memory).toBeNull()
  })

  it('force 不带 failedToken 时无条件重新获取且只写一次缓存', async () => {
    const writes: Array<{ token: string; expiresAt: number }> = []
    const cache: TokenCache = {
      get: async () => ({ token: 'cached', expiresAt: Math.floor(Date.now() / 1000) + 3600 }),
      set: async (v) => { writes.push(v) },
    }
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ access_token: 'forced', expires_in: 7200 })))
    const provider = createTokenProvider({ appId: 'a', secret: 's', cache, fetchImpl })

    expect(await provider.get({ force: true })).toBe('forced')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(writes).toHaveLength(1)
    expect(writes[0]!.token).toBe('forced')
  })
})
