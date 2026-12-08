import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { attachBridgeHost, type HostOptions } from './host.js'
import { CHANNEL, type HostMessage } from './protocol.js'

/** 让 await getToken() 之后的代码跑完 */
async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

function setup(overrides: Partial<HostOptions> = {}) {
  const win = new EventTarget()
  vi.stubGlobal('window', win)
  const posted: HostMessage[] = []
  const contentWindow = { postMessage: (msg: HostMessage) => posted.push(msg) }
  const iframe = Object.assign(new EventTarget(), { contentWindow }) as unknown as HTMLIFrameElement
  let n = 0
  const getToken = vi.fn(async () => `t${++n}`)
  const host = attachBridgeHost({ iframe, plugin: 'foo', base: '/p/foo', theme: 'light', getToken, refreshMs: 1000, ...overrides })
  const message = (data: unknown, source: unknown = contentWindow) => win.dispatchEvent(Object.assign(new Event('message'), { data, source }))
  return {
    host,
    getToken,
    posted,
    /** iframe 里的文档发 ready */
    ready: async (source: unknown = contentWindow) => {
      message({ channel: CHANNEL, type: 'ready' }, source)
      await flush()
    },
    message,
    load: () => iframe.dispatchEvent(new Event('load')),
    inits: () => posted.filter((m) => m.type === 'init'),
    tokens: () => posted.filter((m) => m.type === 'token'),
    refresh: async () => {
      await vi.advanceTimersByTimeAsync(1000)
      await flush()
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('attachBridgeHost', () => {
  it('草稿通知必须来自当前 iframe、匹配 nonce 且为布尔值；换文档后清除', async () => {
    const onDirtyChange = vi.fn()
    const h = setup({ onDirtyChange })
    await h.ready()
    const nonce = h.inits()[0]!.nonce
    const message = { channel: CHANNEL, type: 'dirty', nonce, dirty: true }
    onDirtyChange.mockClear()
    h.message(message, {})
    h.message({ ...message, nonce: 'wrong' })
    h.message({ ...message, dirty: 'true' })
    expect(onDirtyChange).not.toHaveBeenCalled()
    h.message(message)
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    h.load() // 当前文档自己的 load 不能清掉已上报的草稿
    expect(onDirtyChange).toHaveBeenCalledTimes(1)
    h.load() // 没握手的新文档不能继承旧状态，也不能再更新它
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    onDirtyChange.mockClear()
    h.message(message)
    expect(onDirtyChange).not.toHaveBeenCalled()
  })

  it('新握手和销毁宿主会清除草稿状态', async () => {
    const onDirtyChange = vi.fn()
    const h = setup({ onDirtyChange })
    await h.ready()
    h.load()
    h.message({ channel: CHANNEL, type: 'dirty', nonce: h.inits()[0]!.nonce, dirty: true })
    await h.ready()
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    onDirtyChange.mockClear()
    h.host.destroy()
    expect(onDirtyChange).toHaveBeenCalledWith(false)
  })

  it('应答 ready 的 init 与以前同一个格式：旧版页面端照常握手', async () => {
    const h = setup()
    await h.ready()
    expect(h.inits()).toEqual([
      { channel: CHANNEL, type: 'init', nonce: expect.any(String), token: 't1', theme: 'light', plugin: 'foo', base: '/p/foo' },
    ])
  })

  it('同一次加载里重复的 ready 只应答一次，也不再签新令牌', async () => {
    const h = setup()
    h.message({ channel: CHANNEL, type: 'ready' })
    h.message({ channel: CHANNEL, type: 'ready' }) // 取令牌期间又来一次
    await flush()
    await h.ready()
    expect(h.inits()).toHaveLength(1)
    expect(h.getToken).toHaveBeenCalledTimes(1)
  })

  it('页面在 load 之前握手（模块脚本的常见时序）：自己的 load 不打断刷新；跳到下一页照常握手', async () => {
    const h = setup()
    await h.ready()
    h.load() // 它自己的 load
    await h.refresh()
    expect(h.tokens()).toHaveLength(1)

    // 在 iframe 里跳到 /p/foo/ui/detail：新文档同样在自己的 load 之前发 ready
    await h.ready()
    expect(h.inits()).toHaveLength(2)
    h.load()
    await h.refresh()
    expect(h.tokens()).toHaveLength(2)
  })

  it('iframe 换了文档、新文档还没握手：一枚令牌都不推；握手后恢复', async () => {
    const h = setup()
    await h.ready()
    h.load()
    h.load() // 链到了别的页面，它没发 ready
    await h.refresh()
    await h.refresh()
    expect(h.tokens()).toHaveLength(0)

    await h.ready()
    expect(h.inits()).toHaveLength(2)
    await h.refresh()
    expect(h.tokens()).toHaveLength(1)
  })

  it('页面在 load 之后才握手：下一个 load 就是换了文档', async () => {
    const h = setup()
    h.load()
    await h.ready()
    await h.refresh()
    expect(h.tokens()).toHaveLength(1)
    h.load()
    await h.refresh()
    expect(h.tokens()).toHaveLength(1)
  })

  it('取令牌期间 iframe 换了文档：init 不交给接替它的文档', async () => {
    let release: (t: string) => void = () => {}
    const h = setup({ getToken: () => new Promise<string>((r) => (release = r)) })
    h.load()
    await h.ready()
    h.load() // 发 ready 的那个文档已经被换掉
    release('late')
    await flush()
    expect(h.inits()).toHaveLength(0)
  })

  it('取令牌失败不算握手：不推刷新，页面再发 ready 可以重试', async () => {
    let fail = true
    const h = setup({ getToken: async () => (fail ? Promise.reject(new Error('401')) : 'ok') })
    await h.ready()
    await h.refresh()
    expect(h.posted).toHaveLength(0)
    fail = false
    await h.ready()
    expect(h.inits()).toHaveLength(1)
  })

  it('不是 iframe 发来的 ready 不理；destroy 之后不再应答、不再刷新', async () => {
    const h = setup()
    await h.ready({ postMessage() {} })
    expect(h.inits()).toHaveLength(0)

    await h.ready()
    h.host.destroy()
    h.load()
    await h.ready()
    await h.refresh()
    expect(h.inits()).toHaveLength(1)
    expect(h.tokens()).toHaveLength(0)
  })

  it('每次握手签发新 nonce，换文档或重新握手后旧 nonce 立即失效', async () => {
    const onResize = vi.fn()
    const onTitle = vi.fn()
    const h = setup({ onResize, onTitle })
    await h.ready()
    const nonce1 = h.inits()[0]!.nonce
    h.load()
    await h.refresh()
    expect(h.tokens()[0]!.nonce).toBe(nonce1)

    // 跳到下一页重新握手
    h.load()
    await h.ready()
    const nonce2 = h.inits()[1]!.nonce
    expect(nonce2).not.toBe(nonce1)

    await h.refresh()
    expect(h.tokens()[1]!.nonce).toBe(nonce2)

    h.host.setTheme('dark')
    const themes = h.posted.filter((m) => m.type === 'theme')
    expect(themes).toEqual([{ channel: CHANNEL, type: 'theme', nonce: nonce2, theme: 'dark' }])

    // 旧 nonce 发来的消息被拒绝，新 nonce 正常放行
    h.message({ channel: CHANNEL, type: 'resize', nonce: nonce1, height: 200 })
    h.message({ channel: CHANNEL, type: 'title', nonce: nonce1, title: '旧页' })
    expect(onResize).not.toHaveBeenCalled()
    expect(onTitle).not.toHaveBeenCalled()

    h.message({ channel: CHANNEL, type: 'resize', nonce: nonce2, height: 320 })
    h.message({ channel: CHANNEL, type: 'title', nonce: nonce2, title: '新页' })
    expect(onResize).toHaveBeenCalledWith(320)
    expect(onTitle).toHaveBeenCalledWith('新页')
  })

  it('未握手、取令牌中、换文档失效或销毁后：setTheme 与定时刷新绝不广播 nonce 或令牌', async () => {
    let release: (t: string) => void = () => {}
    let calls = 0
    const h = setup({
      getToken: () => {
        calls += 1
        if (calls === 1) return new Promise<string>((r) => (release = r))
        return Promise.resolve(`t${calls}`)
      },
    })

    // 1. 握手前 setTheme 不广播，但记下主题供后续 init 使用
    h.host.setTheme('dark')
    expect(h.posted).toHaveLength(0)

    // 2. ready 发出、getToken 仍在飞行中（initInFlight）：setTheme 与 refresh 都不发消息
    h.message({ channel: CHANNEL, type: 'ready' })
    h.host.setTheme('light')
    await h.refresh()
    expect(h.posted).toHaveLength(0)
    expect(calls).toBe(1)

    // 3. 握手完成：init 带上最新主题，之后 setTheme 才开始推送
    release('t1')
    await flush()
    expect(h.inits()).toHaveLength(1)
    expect(h.inits()[0]!.theme).toBe('light')
    const nonce1 = h.inits()[0]!.nonce
    h.host.setTheme('dark')
    expect(h.posted.filter((m) => m.type === 'theme')).toEqual([{ channel: CHANNEL, type: 'theme', nonce: nonce1, theme: 'dark' }])

    // 4. 换文档进入 stale：setTheme 与 refresh 都不再推送；新文档握手后带上最新主题
    h.load() // 自己的 load
    h.load() // 换文档 → stale
    h.host.setTheme('light')
    await h.refresh()
    expect(h.posted.filter((m) => m.type === 'theme')).toHaveLength(1)
    expect(h.tokens()).toHaveLength(0)

    await h.ready()
    expect(h.inits()).toHaveLength(2)
    expect(h.inits()[1]!.theme).toBe('light')
    expect(h.inits()[1]!.nonce).not.toBe(nonce1)

    // 5. destroy 后不再推送
    h.host.destroy()
    h.host.setTheme('dark')
    expect(h.posted.filter((m) => m.type === 'theme')).toHaveLength(1)
  })

  it('校验 resize / toast / navigate / title 字段类型，且拒绝 stale 或 initInFlight 期间的消息', async () => {
    const onResize = vi.fn()
    const onToast = vi.fn()
    const onNavigate = vi.fn()
    const onTitle = vi.fn()
    const h = setup({ onResize, onToast, onNavigate, onTitle })
    await h.ready()
    const nonce = h.inits()[0]!.nonce

    // 畸形 resize
    for (const height of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '120', null, undefined]) {
      h.message({ channel: CHANNEL, type: 'resize', nonce, height })
    }
    expect(onResize).not.toHaveBeenCalled()
    h.message({ channel: CHANNEL, type: 'resize', nonce, height: 0 })
    h.message({ channel: CHANNEL, type: 'resize', nonce, height: 480 })
    expect(onResize.mock.calls).toEqual([[0], [480]])

    // 畸形 toast 与省略 level 默认 info
    h.message({ channel: CHANNEL, type: 'toast', nonce, level: 'info', message: 123 })
    h.message({ channel: CHANNEL, type: 'toast', nonce, level: 'fatal', message: 'bad' })
    h.message({ channel: CHANNEL, type: 'toast', nonce, level: 1, message: 'bad' })
    expect(onToast).not.toHaveBeenCalled()
    h.message({ channel: CHANNEL, type: 'toast', nonce, message: '默认级别' })
    h.message({ channel: CHANNEL, type: 'toast', nonce, level: 'success', message: '已保存' })
    expect(onToast.mock.calls).toEqual([
      ['info', '默认级别'],
      ['success', '已保存'],
    ])

    // 畸形 navigate（包括协议相对 //evil.com 与反斜杠 /\evil.com）
    for (const to of ['//evil.com', '/\\evil.com', 'https://evil.com/x', 'javascript:alert(1)', 'plugins', '', 123, null]) {
      h.message({ channel: CHANNEL, type: 'navigate', nonce, to })
    }
    expect(onNavigate).not.toHaveBeenCalled()
    h.message({ channel: CHANNEL, type: 'navigate', nonce, to: '/plugins' })
    h.message({ channel: CHANNEL, type: 'navigate', nonce, to: '/' })
    expect(onNavigate.mock.calls).toEqual([['/plugins'], ['/']])

    // 畸形 title
    for (const title of [123, null, undefined, {}]) {
      h.message({ channel: CHANNEL, type: 'title', nonce, title })
    }
    expect(onTitle).not.toHaveBeenCalled()
    h.message({ channel: CHANNEL, type: 'title', nonce, title: '插件页' })
    expect(onTitle).toHaveBeenCalledWith('插件页')

    // 换文档变为 stale 后，即使带着旧 nonce 也全部拒绝
    onResize.mockClear()
    onToast.mockClear()
    onNavigate.mockClear()
    onTitle.mockClear()
    h.load() // 自己的 load
    h.load() // 换文档 → stale
    h.message({ channel: CHANNEL, type: 'resize', nonce, height: 100 })
    h.message({ channel: CHANNEL, type: 'toast', nonce, level: 'info', message: 'hi' })
    h.message({ channel: CHANNEL, type: 'navigate', nonce, to: '/plugins' })
    h.message({ channel: CHANNEL, type: 'title', nonce, title: 'stale' })
    expect(onResize).not.toHaveBeenCalled()
    expect(onToast).not.toHaveBeenCalled()
    expect(onNavigate).not.toHaveBeenCalled()
    expect(onTitle).not.toHaveBeenCalled()
  })

  it('重新握手取令牌期间（initInFlight）拒绝所有 guest 消息', async () => {
    let releaseSecond: (t: string) => void = () => {}
    let calls = 0
    const onResize = vi.fn()
    const onToast = vi.fn()
    const onNavigate = vi.fn()
    const onTitle = vi.fn()
    const onDirtyChange = vi.fn()
    const h = setup({
      onResize,
      onToast,
      onNavigate,
      onTitle,
      onDirtyChange,
      getToken: () => {
        calls += 1
        if (calls === 1) return Promise.resolve('t1')
        return new Promise<string>((r) => (releaseSecond = r))
      },
    })
    await h.ready()
    const nonce1 = h.inits()[0]!.nonce
    h.load() // 自己的 load，answeredThisLoad 复位
    onDirtyChange.mockClear()

    // 触发第二次握手，保持在 initInFlight 状态
    h.message({ channel: CHANNEL, type: 'ready' })
    onDirtyChange.mockClear()
    h.message({ channel: CHANNEL, type: 'dirty', nonce: nonce1, dirty: true })
    h.message({ channel: CHANNEL, type: 'resize', nonce: nonce1, height: 240 })
    h.message({ channel: CHANNEL, type: 'toast', nonce: nonce1, level: 'info', message: 'in-flight' })
    h.message({ channel: CHANNEL, type: 'navigate', nonce: nonce1, to: '/plugins' })
    h.message({ channel: CHANNEL, type: 'title', nonce: nonce1, title: 'in-flight' })
    expect(onDirtyChange).not.toHaveBeenCalled()
    expect(onResize).not.toHaveBeenCalled()
    expect(onToast).not.toHaveBeenCalled()
    expect(onNavigate).not.toHaveBeenCalled()
    expect(onTitle).not.toHaveBeenCalled()

    releaseSecond('t2')
    await flush()
    expect(h.inits()).toHaveLength(2)
  })
})
