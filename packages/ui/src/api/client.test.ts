import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installAuthHandler, useAuth } from '../composables/useAuth.js'
import { useConfirm } from '../composables/useConfirm.js'
import { api, ApiError, session, setUnauthorizedHandler } from './client.js'

function createMemoryStorage(opts: { throwOnSet?: boolean; throwOnGet?: boolean } = {}) {
  const store = new Map<string, string>()
  return {
    getItem(key: string) {
      if (opts.throwOnGet) throw new DOMException('blocked', 'SecurityError')
      return store.get(key) ?? null
    },
    setItem(key: string, value: string) {
      if (opts.throwOnSet) throw new DOMException('quota exceeded', 'QuotaExceededError')
      store.set(key, value)
    },
    removeItem(key: string) {
      store.delete(key)
    },
    clear() {
      store.clear()
    },
    _store: store,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

beforeEach(() => {
  vi.stubGlobal('localStorage', createMemoryStorage())
  useAuth().logout()
  session.clear()
  setUnauthorizedHandler(null)
})

afterEach(() => {
  useAuth().logout()
  session.clear()
  setUnauthorizedHandler(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('api/client session 与 401 处理', () => {
  it('登出或重新登录后到达的旧会话 401 不会清空新会话或触发 onUnauthorized', async () => {
    const onUnauthorized = vi.fn()
    setUnauthorizedHandler(onUnauthorized)

    const slowReq = deferred<Response>()
    const fetchMock = vi.fn().mockReturnValueOnce(slowReq.promise)
    vi.stubGlobal('fetch', fetchMock)

    session.set('tok-old')
    const pending = api.live(false)

    // 慢请求在途期间登出并重新登录为新会话
    session.clear()
    session.set('tok-new')

    slowReq.resolve(jsonResponse(401, { error: 'session expired' }))
    await expect(pending).rejects.toMatchObject({ status: 401 })

    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(session.get()).toBe('tok-new')
  })

  it('登出后返回的旧 401、重新登录后返回的未鉴权 401，以及 /login 的 401，都不会触发 onUnauthorized', async () => {
    const onUnauthorized = vi.fn()
    setUnauthorizedHandler(onUnauthorized)

    const slowReq = deferred<Response>()
    const unauthReq = deferred<Response>()
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(slowReq.promise)
      .mockReturnValueOnce(unauthReq.promise)
      .mockResolvedValueOnce(jsonResponse(401, { error: 'wrong secret' }))
    vi.stubGlobal('fetch', fetchMock)

    // 1) 发请求时有旧 token，回来前已登出
    session.set('tok-old')
    const p1 = api.status()
    session.clear()
    slowReq.resolve(jsonResponse(401, { error: 'expired' }))
    await expect(p1).rejects.toBeInstanceOf(ApiError)
    expect(onUnauthorized).not.toHaveBeenCalled()

    // 2) 未携带 token 发出的请求在途期间完成了重新登录，回来后不应清掉新会话
    const p2 = api.live(false)
    session.set('tok-fresh')
    unauthReq.resolve(jsonResponse(401, { error: 'no token' }))
    await expect(p2).rejects.toMatchObject({ status: 401 })
    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(session.get()).toBe('tok-fresh')

    // 3) /login 接口返回 401 不应清会话或触发 onUnauthorized
    session.set('tok-existing')
    await expect(api.login('wrong')).rejects.toMatchObject({ status: 401 })
    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(session.get()).toBe('tok-existing')
  })

  it('同一令牌下多个并发 401 响应去重，只调用一次 onUnauthorized', async () => {
    const onUnauthorized = vi.fn()
    setUnauthorizedHandler(onUnauthorized)

    const d1 = deferred<Response>()
    const d2 = deferred<Response>()
    const d3 = deferred<Response>()
    const fetchMock = vi.fn().mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise).mockReturnValueOnce(d3.promise)
    vi.stubGlobal('fetch', fetchMock)

    session.set('tok-shared')
    const p1 = api.status()
    const p2 = api.snapshot()
    const p3 = api.events()

    d1.resolve(jsonResponse(401, { error: 'expired' }))
    d2.resolve(jsonResponse(401, { error: 'expired' }))
    d3.resolve(jsonResponse(401, { error: 'expired' }))

    await expect(p1).rejects.toMatchObject({ status: 401 })
    await expect(p2).rejects.toMatchObject({ status: 401 })
    await expect(p3).rejects.toMatchObject({ status: 401 })

    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    expect(session.get()).toBeNull()
  })

  it('localStorage.setItem 抛 QuotaExceededError 时回退到 memoryToken，并正确携带、清除与处理 401', async () => {
    const storage = createMemoryStorage({ throwOnSet: true })
    // 模拟之前残留过一条旧 token，新写入配额失败时必须清掉旧键避免被旧值遮蔽
    storage._store.set('qqbot.session', 'tok-stale')
    vi.stubGlobal('localStorage', storage)

    const onUnauthorized = vi.fn()
    setUnauthorizedHandler(onUnauthorized)

    session.set('tok-mem')
    expect(session.get()).toBe('tok-mem')

    const d1 = deferred<Response>()
    const d2 = deferred<Response>()
    const fetchMock = vi.fn().mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise)
    vi.stubGlobal('fetch', fetchMock)

    const p1 = api.status()
    const p2 = api.snapshot()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect((fetchMock.mock.calls[0]![1] as RequestInit).headers).toMatchObject({ authorization: 'Bearer tok-mem' })

    d1.resolve(jsonResponse(401, { error: 'expired' }))
    d2.resolve(jsonResponse(401, { error: 'expired' }))

    await expect(p1).rejects.toMatchObject({ status: 401 })
    await expect(p2).rejects.toMatchObject({ status: 401 })

    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    expect(session.get()).toBeNull()

    // 再次写入后再主动 clear，应清掉内存态
    session.set('tok-mem-2')
    expect(session.get()).toBe('tok-mem-2')
    session.clear()
    expect(session.get()).toBeNull()
  })

  it('跨标签页登出后不会从 memoryToken 复活旧令牌，且后续 401 会同步登出，已登出后的 401 不重复触发', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { ok: true, session: 'tok-tab1' }))
      .mockResolvedValueOnce(jsonResponse(401, { error: 'unauthorized' }))
      .mockResolvedValueOnce(jsonResponse(401, { error: 'unauthorized' }))
    vi.stubGlobal('fetch', fetchMock)

    const onLogout = vi.fn()
    installAuthHandler(onLogout)

    await useAuth().login('admin-secret')
    expect(session.get()).toBe('tok-tab1')
    expect(useAuth().loggedIn.value).toBe(true)

    // 模拟另一标签页退出登录清掉 localStorage
    localStorage.removeItem('qqbot.session')
    expect(session.get()).toBeNull()

    // 当前标签页仍处于登录态，下一次请求未带 token 收到 401 时必须触发登出同步并结算挂起的确认框
    const pendingConfirm = useConfirm()({ title: '确认' })
    await expect(api.status()).rejects.toMatchObject({ status: 401 })
    expect((fetchMock.mock.calls[1]![1] as RequestInit).headers).not.toHaveProperty('authorization')
    expect(onLogout).toHaveBeenCalledTimes(1)
    expect(useAuth().loggedIn.value).toBe(false)
    await expect(pendingConfirm).resolves.toBeNull()

    // 当前标签页已登出后，残留的无 token 401（如页面退出时的 live(false)）不再重复触发 onLogout
    await expect(api.live(false)).rejects.toMatchObject({ status: 401 })
    expect(onLogout).toHaveBeenCalledTimes(1)
  })
})

describe('api.uninstallPlugin 参数编码', () => {
  it('兼容旧的 boolean 参数，同时支持 { purge, build: false } 组合', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(200, { ok: true }))
    vi.stubGlobal('fetch', fetchMock)

    await api.uninstallPlugin('foo')
    await api.uninstallPlugin('foo', true)
    await api.uninstallPlugin('foo', false)
    await api.uninstallPlugin('foo', { build: false })
    await api.uninstallPlugin('foo', { purge: true, build: false })
    await api.uninstallPlugin('foo', { purge: true, build: true })

    expect(fetchMock.mock.calls.map(([url, init]) => [init?.method, url])).toEqual([
      ['DELETE', '/admin/manifest/plugins/foo'],
      ['DELETE', '/admin/manifest/plugins/foo?purge=true'],
      ['DELETE', '/admin/manifest/plugins/foo'],
      ['DELETE', '/admin/manifest/plugins/foo?build=false'],
      ['DELETE', '/admin/manifest/plugins/foo?purge=true&build=false'],
      ['DELETE', '/admin/manifest/plugins/foo?purge=true'],
    ])
  })
})
