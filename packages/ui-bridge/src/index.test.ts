import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBridge } from './index.js'
import { CHANNEL } from './protocol.js'

interface SetupOptions {
  embedded?: boolean
  location?: Partial<Location>
  dark?: boolean
  readyState?: DocumentReadyState
}

function setup(opts: SetupOptions = {}) {
  const parent = { postMessage: vi.fn() }
  const win = Object.assign(new EventTarget(), { parent: undefined as unknown })
  win.parent = opts.embedded === false ? win : parent
  vi.stubGlobal('window', win)
  vi.stubGlobal('location', {
    pathname: '/p/foo/ui/',
    search: '?token=from-url',
    ...opts.location,
  })

  const mediaTarget = new EventTarget()
  const media = Object.assign(mediaTarget, { matches: opts.dark ?? false })
  const addMediaListenerSpy = vi.spyOn(media, 'addEventListener')
  const removeMediaListenerSpy = vi.spyOn(media, 'removeEventListener')
  vi.stubGlobal('matchMedia', () => media)

  const dataset: Record<string, string | undefined> = {}
  const doc = {
    documentElement: { dataset, scrollHeight: 420 },
    readyState: opts.readyState ?? 'complete',
    title: '',
  }
  vi.stubGlobal('document', doc)

  const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}'))
  vi.stubGlobal('fetch', fetchSpy)

  const send = (data: unknown, source: unknown = parent) => win.dispatchEvent(Object.assign(new Event('message'), { data, source }))
  const init = (nonce: string, token: string, base = '/p/foo', theme: 'light' | 'dark' = 'dark') =>
    ({ channel: CHANNEL, type: 'init', nonce, token, theme, plugin: 'foo', base }) as const
  const setSystemDark = (matches: boolean) => {
    media.matches = matches
    media.dispatchEvent(Object.assign(new Event('change'), { matches }))
  }
  /** 当前 fetch 带出去的令牌 */
  const tokenOf = async (bridge: Awaited<ReturnType<typeof createBridge>>, input = '/api/x', reqInit?: RequestInit) => {
    await bridge.fetch(input, reqInit)
    return new Headers(fetchSpy.mock.calls.at(-1)![1]!.headers).get('authorization')
  }
  return {
    win,
    doc,
    parent,
    send,
    init,
    tokenOf,
    fetchSpy,
    setSystemDark,
    addMediaListenerSpy,
    removeMediaListenerSpy,
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('createBridge（页面端）', () => {
  it('只在草稿状态变化时通知宿主', async () => {
    const s = setup()
    const pending = createBridge({ timeout: 50 })
    s.send(s.init('n1', 'token'))
    const bridge = await pending
    s.parent.postMessage.mockClear()
    bridge.setDirty(true)
    bridge.setDirty(true)
    bridge.setDirty(false)
    expect(s.parent.postMessage.mock.calls).toEqual([
      [{ channel: CHANNEL, type: 'dirty', nonce: 'n1', dirty: true }, '*'],
      [{ channel: CHANNEL, type: 'dirty', nonce: 'n1', dirty: false }, '*'],
    ])
  })

  it('超时后才完成握手时补报最新草稿状态', async () => {
    const s = setup()
    const bridge = await createBridge({ timeout: 1 })
    s.parent.postMessage.mockClear()
    bridge.setDirty(true)
    expect(s.parent.postMessage).not.toHaveBeenCalled()
    s.send(s.init('late', 'token'))
    expect(s.parent.postMessage).toHaveBeenLastCalledWith({ channel: CHANNEL, type: 'dirty', nonce: 'late', dirty: true }, '*')
  })

  it('向面板发 ready，只认 window.parent 发来的 init', async () => {
    const s = setup()
    const pending = createBridge({ timeout: 50 })
    expect(s.parent.postMessage).toHaveBeenCalledWith({ channel: CHANNEL, type: 'ready' }, '*')

    // 页面里嵌的别的 iframe / 弹窗伪造的 init：不理
    s.send(s.init('evil', 'evil-token', '/p/evil'), { postMessage() {} })
    s.send(s.init('n1', 'bridge-token'))
    const bridge = await pending
    expect(bridge.embedded).toBe(true)
    expect(bridge.base).toBe('/p/foo')
    expect(await s.tokenOf(bridge)).toBe('Bearer bridge-token')
    expect(s.fetchSpy.mock.calls.at(-1)![0]).toBe('/p/foo/api/x')
  })

  it('init 只认第一次；之后的 token 刷新照常生效', async () => {
    const s = setup()
    const pending = createBridge({ timeout: 50 })
    s.send(s.init('n1', 'first'))
    const bridge = await pending

    s.send(s.init('n2', 'second', '/p/other'))
    expect(bridge.base).toBe('/p/foo')
    expect(await s.tokenOf(bridge)).toBe('Bearer first')

    s.send({ channel: CHANNEL, type: 'token', nonce: 'n2', token: 'wrong-nonce' })
    s.send({ channel: CHANNEL, type: 'token', nonce: 'n1', token: 'refreshed' })
    expect(await s.tokenOf(bridge)).toBe('Bearer refreshed')
  })

  it('同一个页面多次调用共用一次握手：面板每次加载只应答一次 ready', async () => {
    const s = setup()
    const first = createBridge({ timeout: 50 })
    const second = createBridge({ timeout: 50 })
    expect(second).toBe(first)
    expect(s.parent.postMessage).toHaveBeenCalledTimes(1)
    s.send(s.init('n1', 'shared'))
    expect(await s.tokenOf(await second)).toBe('Bearer shared')
  })

  it('没有面板应答时按独立模式工作，令牌取地址里的 ?token=', async () => {
    const s = setup()
    const bridge = await createBridge({ timeout: 10 })
    expect(bridge.embedded).toBe(false)
    expect(await s.tokenOf(bridge)).toBe('Bearer from-url')
  })

  it('bridge.fetch 在 sandbox iframe（location.origin === "null"）里只对同源路径带 Authorization，并正确处理前缀边界', async () => {
    const s = setup({
      location: {
        href: 'https://bot.example/p/foo/ui/?token=from-url',
        origin: 'null',
        pathname: '/p/foo/ui/',
        search: '?token=from-url',
      },
    })
    const pending = createBridge({ timeout: 50 })
    s.send(s.init('n1', 'secret-token', '/p/foo'))
    const bridge = await pending

    // 同源相对路径 & 已有 base 前缀
    expect(await s.tokenOf(bridge, '/api/config')).toBe('Bearer secret-token')
    expect(s.fetchSpy.mock.calls.at(-1)![0]).toBe('/p/foo/api/config')

    expect(await s.tokenOf(bridge, '/p/foo/api/config')).toBe('Bearer secret-token')
    expect(s.fetchSpy.mock.calls.at(-1)![0]).toBe('/p/foo/api/config')

    expect(await s.tokenOf(bridge, '/p/foo')).toBe('Bearer secret-token')
    expect(s.fetchSpy.mock.calls.at(-1)![0]).toBe('/p/foo')

    expect(await s.tokenOf(bridge, '/p/foo?a=1')).toBe('Bearer secret-token')
    expect(s.fetchSpy.mock.calls.at(-1)![0]).toBe('/p/foo?a=1')

    expect(await s.tokenOf(bridge, '/p/foo#top')).toBe('Bearer secret-token')
    expect(s.fetchSpy.mock.calls.at(-1)![0]).toBe('/p/foo#top')

    expect(await s.tokenOf(bridge, 'https://bot.example/p/foo/api/config')).toBe('Bearer secret-token')
    expect(s.fetchSpy.mock.calls.at(-1)![0]).toBe('https://bot.example/p/foo/api/config')

    // 前缀边界：/p/foo2/api 不属于 /p/foo，应拼上 base 而不是漏判
    expect(await s.tokenOf(bridge, '/p/foo2/api')).toBe('Bearer secret-token')
    expect(s.fetchSpy.mock.calls.at(-1)![0]).toBe('/p/foo/p/foo2/api')

    // 跨源 / 协议相对 / 反斜杠 / 降级协议 / 不同端口：绝不附带 Authorization，也不拼 base
    for (const external of [
      'https://evil.example/steal',
      '//evil.example/steal',
      '/\\evil.example/steal',
      'http://bot.example/p/foo/api',
      'https://bot.example:8443/p/foo/api',
      'data:text/plain,hello',
    ]) {
      expect(await s.tokenOf(bridge, external)).toBeNull()
      expect(s.fetchSpy.mock.calls.at(-1)![0]).toBe(external)
    }
  })

  it('bridge.fetch 在无 location.href/origin 的环境下也绝不向外部 URL 或 // 地址泄露令牌', async () => {
    const s = setup()
    const pending = createBridge({ timeout: 50 })
    s.send(s.init('n1', 'secret-token', '/p/foo'))
    const bridge = await pending

    expect(await s.tokenOf(bridge, '/api/config')).toBe('Bearer secret-token')
    expect(await s.tokenOf(bridge, 'https://evil.example/steal')).toBeNull()
    expect(await s.tokenOf(bridge, '//evil.example/steal')).toBeNull()
    expect(s.fetchSpy.mock.calls.at(-1)![0]).toBe('//evil.example/steal')
  })

  it('校验宿主发来的 init / theme / token 运行时类型，忽略畸形消息', async () => {
    const s = setup()
    const pending = createBridge({ timeout: 50 })

    // 各种畸形 init 都不应完成握手
    s.send({ channel: CHANNEL, type: 'init', nonce: '', token: 't', theme: 'dark', plugin: 'foo', base: '/p/foo' })
    s.send({ channel: CHANNEL, type: 'init', nonce: 'n0', token: 123, theme: 'dark', plugin: 'foo', base: '/p/foo' })
    s.send({ channel: CHANNEL, type: 'init', nonce: 'n0', token: 't', theme: 'blue', plugin: 'foo', base: '/p/foo' })
    s.send({ channel: CHANNEL, type: 'init', nonce: 'n0', token: 't', theme: 'dark', plugin: null, base: '/p/foo' })
    s.send({ channel: CHANNEL, type: 'init', nonce: 'n0', token: 't', theme: 'dark', plugin: 'foo', base: 42 })

    // 合法 init 仍能正常握手
    s.send(s.init('n1', 'good-token', '/p/foo', 'dark'))
    const bridge = await pending
    expect(bridge.embedded).toBe(true)
    expect(bridge.theme).toBe('dark')
    expect(s.doc.documentElement.dataset.theme).toBe('dark')

    const onTheme = vi.fn()
    bridge.onTheme(onTheme)
    s.send({ channel: CHANNEL, type: 'theme', nonce: 'n1', theme: 'purple' })
    s.send({ channel: CHANNEL, type: 'token', nonce: 'n1', token: 999 })
    expect(bridge.theme).toBe('dark')
    expect(onTheme).not.toHaveBeenCalled()
    expect(await s.tokenOf(bridge)).toBe('Bearer good-token')
  })

  it('收到 init 后立即清理握手超时定时器；destroy 清理监听器、ResizeObserver、回调并移除连接缓存', async () => {
    vi.useFakeTimers()
    const observe = vi.fn()
    const disconnect = vi.fn()
    class FakeResizeObserver {
      constructor(public cb: () => void) {}
      observe = observe
      disconnect = disconnect
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)

    const s = setup({ readyState: 'loading' })
    const first = createBridge({ timeout: 1500 })
    expect(vi.getTimerCount()).toBe(1)

    s.send(s.init('n1', 't1'))
    const bridge = await first
    // 握手定时器已清理，不残留定时器
    expect(vi.getTimerCount()).toBe(0)

    const onTheme = vi.fn()
    bridge.onTheme(onTheme)
    bridge.resize()
    expect(observe).toHaveBeenCalledTimes(1)

    // destroy 清理一切资源
    bridge.destroy()
    expect(bridge.embedded).toBe(false)
    expect(disconnect).toHaveBeenCalledTimes(1)

    // destroy 后不再响应宿主消息或触发主题回调
    s.send({ channel: CHANNEL, type: 'theme', nonce: 'n1', theme: 'light' })
    s.send({ channel: CHANNEL, type: 'token', nonce: 'n1', token: 't2' })
    expect(onTheme).not.toHaveBeenCalled()
    expect(bridge.theme).toBe('dark')

    // destroy 从 connections 移除后，再次 createBridge 会发起全新握手
    s.parent.postMessage.mockClear()
    const second = createBridge({ timeout: 1500 })
    expect(second).not.toBe(first)
    expect(s.parent.postMessage).toHaveBeenCalledWith({ channel: CHANNEL, type: 'ready' }, '*')
    s.send(s.init('n2', 't2'))
    const bridge2 = await second
    expect(bridge2.embedded).toBe(true)
    expect(await s.tokenOf(bridge2)).toBe('Bearer t2')
    bridge2.destroy()
  })

  it('超时后 destroy 会取消挂起的 load 补发 ready 定时器', async () => {
    vi.useFakeTimers()
    const s = setup({ readyState: 'loading' })
    const pending = createBridge({ timeout: 50 })
    vi.advanceTimersByTime(50)
    const bridge = await pending
    s.parent.postMessage.mockClear()

    // 页面 load 后会安排 300ms 补发 ready；destroy 应取消它
    s.win.dispatchEvent(new Event('load'))
    expect(vi.getTimerCount()).toBe(1)
    bridge.destroy()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(500)
    expect(s.parent.postMessage).not.toHaveBeenCalled()
  })

  it('独立窗口不把 data-theme 钉死，并监听系统明暗切换；destroy 时取消监听', async () => {
    const s = setup({ embedded: false, dark: false })
    const bridge = await createBridge()
    expect(bridge.embedded).toBe(false)
    expect(bridge.theme).toBe('light')
    expect(s.doc.documentElement.dataset.theme).toBeUndefined()

    const seen: string[] = []
    bridge.onTheme((t) => seen.push(t))

    s.setSystemDark(true)
    expect(bridge.theme).toBe('dark')
    expect(seen).toEqual(['dark'])
    expect(s.doc.documentElement.dataset.theme).toBeUndefined()

    s.setSystemDark(false)
    expect(bridge.theme).toBe('light')
    expect(seen).toEqual(['dark', 'light'])

    bridge.destroy()
    expect(s.removeMediaListenerSpy).toHaveBeenCalledTimes(1)
    s.setSystemDark(true)
    expect(bridge.theme).toBe('light')
    expect(seen).toEqual(['dark', 'light'])
  })

  it('嵌入模式收到 init 后以宿主主题为准，不再被系统明暗切换覆盖', async () => {
    const s = setup({ embedded: true, dark: false })
    const pending = createBridge({ timeout: 50 })
    expect(s.doc.documentElement.dataset.theme).toBeUndefined()

    s.send(s.init('n1', 't1', '/p/foo', 'light'))
    const bridge = await pending
    expect(bridge.theme).toBe('light')
    expect(s.doc.documentElement.dataset.theme).toBe('light')
    expect(s.removeMediaListenerSpy).toHaveBeenCalledTimes(1)

    const onTheme = vi.fn()
    bridge.onTheme(onTheme)
    s.setSystemDark(true)
    expect(bridge.theme).toBe('light')
    expect(s.doc.documentElement.dataset.theme).toBe('light')
    expect(onTheme).not.toHaveBeenCalled()
    bridge.destroy()
  })
})
