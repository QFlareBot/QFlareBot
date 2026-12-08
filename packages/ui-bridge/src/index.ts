/**
 * 插件页面端客户端：在 iframe 里调用 `createBridge()`，
 * 等待面板下发桥接 token 与主题，之后用 `bridge.fetch` 访问自己的 `auth: 'admin'` 路由。
 * 不在 iframe 中（直接打开页面调试）时降级：token 取 URL 的 ?token=，主题跟随系统。
 */
import { CHANNEL, isBridgeMessage, isTheme, type GuestMessage, type Theme, type ToastLevel } from './protocol.js'

export type { Theme, ToastLevel, HostMessage, GuestMessage } from './protocol.js'
export { CHANNEL } from './protocol.js'

export interface Bridge {
  /** 面板是否存在（在 iframe 内且已握手） */
  readonly embedded: boolean
  readonly plugin: string
  /** 插件路由根，如 `/p/foo` */
  readonly base: string
  readonly theme: Theme
  /** 自动带上桥接 token；相对路径以插件路由根解析 */
  fetch(input: string, init?: RequestInit): Promise<Response>
  onTheme(handler: (theme: Theme) => void): () => void
  toast(message: string, level?: ToastLevel): void
  /** 让面板跳转到某个路由，如 `/plugins` */
  navigate(to: string): void
  setTitle(title: string): void
  /** 上报内容高度供自定义宿主使用；管理面板使用固定视口，不再按内容拉长 iframe */
  resize(height?: number): void
  /** 通知面板有未保存编辑或进行中的保存；清除后才恢复无提示离开 */
  setDirty(dirty: boolean): void
  /** 解除监听、断开 ResizeObserver、清理定时器并移除当前文档的桥连接缓存 */
  destroy(): void
}

export interface BridgeOptions {
  /** 握手超时（毫秒），超时后按非嵌入模式工作，默认 1500 */
  timeout?: number
  /** 是否自动把主题写到 <html data-theme>，默认 true */
  applyTheme?: boolean
}

function guessBase(): string {
  const m = location.pathname.match(/^\/p\/[^/]+/)
  return m ? m[0] : ''
}

function normalizeBase(base: string): string {
  return base.replace(/\/+$/, '')
}

function resolveFetchUrl(input: string, base: string): string {
  const prefix = normalizeBase(base)
  if (!prefix || !input.startsWith('/') || input.startsWith('//') || input.startsWith('/\\')) {
    return input
  }
  if (input === prefix || input.startsWith(`${prefix}/`) || input.startsWith(`${prefix}?`) || input.startsWith(`${prefix}#`)) {
    return input
  }
  return `${prefix}${input}`
}

/**
 * 解析当前文档 URL，用于判断请求是否同源。
 * 不带 allow-same-origin 的 sandbox iframe 里 `location.origin` 为 `'null'`，
 * 但 `location.href` 仍是 `https://<host>/p/<plugin>/...`，`new URL(location.href).origin` 可取到真实源。
 */
function currentPageUrl(): URL | null {
  try {
    if (typeof location.href === 'string' && location.href) {
      const u = new URL(location.href)
      if (u.origin !== 'null') return u
    }
  } catch {
    // 忽略异常 location.href
  }
  try {
    if (typeof location.origin === 'string' && location.origin && location.origin !== 'null') {
      const path = typeof location.pathname === 'string' && location.pathname.startsWith('/') ? location.pathname : '/'
      const u = new URL(path, location.origin)
      if (u.origin !== 'null') return u
    }
  } catch {
    // 忽略异常 location.origin
  }
  return null
}

function isSameOriginUrl(url: string): boolean {
  const pageUrl = currentPageUrl()
  if (pageUrl) {
    try {
      const target = new URL(url, pageUrl)
      return target.origin === pageUrl.origin && (target.protocol === 'http:' || target.protocol === 'https:')
    } catch {
      return false
    }
  }
  // 无有效源（例如精简测试 stub 或 opaque 文档）：仅放行明确的相对路径，拒绝带协议或协议相对地址
  const trimmed = url.replace(/^[\u0000-\u0020]+/, '')
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed) || trimmed.startsWith('//') || trimmed.startsWith('/\\') || trimmed.startsWith('\\')) {
    return false
  }
  try {
    const sentinel = 'https://bridge.local'
    const path = typeof location.pathname === 'string' && location.pathname.startsWith('/') ? location.pathname : '/'
    return new URL(url, `${sentinel}${path}`).origin === sentinel
  } catch {
    return false
  }
}

/** 每个文档（window）只握一次手 */
const connections = new WeakMap<object, Promise<Bridge>>()

/**
 * 同一个页面里多次调用返回同一个桥（选项以第一次为准）：面板每次 iframe 加载只应答一次 ready，
 * 第二次调用再发 ready 会被当成重复忽略，各握各的手就会有一个永远等不到 init。
 */
export function createBridge(options: BridgeOptions = {}): Promise<Bridge> {
  const win = window
  let bridge = connections.get(win)
  if (!bridge) {
    bridge = connect(win, options, () => {
      if (connections.get(win) === bridge) connections.delete(win)
    })
    connections.set(win, bridge)
  }
  return bridge
}

function connect(win: Window, options: BridgeOptions, onDestroy: () => void): Promise<Bridge> {
  const applyTheme = options.applyTheme ?? true
  const inFrame = win.parent !== win
  let destroyed = false
  let nonce = ''
  let token = new URLSearchParams(location.search).get('token') ?? ''
  const systemMedia = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null
  let theme: Theme = systemMedia?.matches ? 'dark' : 'light'
  let plugin = guessBase().replace('/p/', '')
  let base = guessBase()
  const themeHandlers = new Set<(t: Theme) => void>()
  let dirty = false
  let reportedDirty: boolean | undefined

  const setTheme = (t: Theme) => {
    theme = t
    if (applyTheme) document.documentElement.dataset.theme = t
    for (const h of themeHandlers) h(t)
  }

  const onSystemTheme = (ev: MediaQueryListEvent) => {
    if (destroyed || nonce) return
    const next: Theme = ev.matches ? 'dark' : 'light'
    if (next === theme) return
    theme = next
    for (const h of themeHandlers) h(next)
  }
  const stopSystemTheme = () => {
    systemMedia?.removeEventListener?.('change', onSystemTheme)
  }
  systemMedia?.addEventListener?.('change', onSystemTheme)

  const post = (msg: GuestMessage) => {
    if (inFrame && !destroyed) win.parent.postMessage(msg, '*')
  }
  const reportDirty = () => {
    if (destroyed || !nonce || reportedDirty === dirty) return
    reportedDirty = dirty
    post({ channel: CHANNEL, type: 'dirty', nonce, dirty })
  }

  let observer: ResizeObserver | null = null
  const measure = () => {
    if (!nonce) return
    post({ channel: CHANNEL, type: 'resize', nonce, height: document.documentElement.scrollHeight })
  }

  let handshakeTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let onMessage: ((ev: MessageEvent) => void) | null = null
  let onLoad: (() => void) | null = null

  const clearHandshakeTimers = () => {
    if (handshakeTimer !== undefined) {
      clearTimeout(handshakeTimer)
      handshakeTimer = undefined
    }
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    if (onLoad) {
      win.removeEventListener('load', onLoad)
      onLoad = null
    }
  }

  const bridge: Bridge = {
    get embedded() {
      return !destroyed && inFrame && nonce !== ''
    },
    get plugin() {
      return plugin
    },
    get base() {
      return base
    },
    get theme() {
      return theme
    },
    fetch(input, init = {}) {
      const url = resolveFetchUrl(input, base)
      const headers = new Headers(init.headers)
      if (token && isSameOriginUrl(url)) headers.set('authorization', `Bearer ${token}`)
      return fetch(url, { ...init, headers })
    },
    onTheme(handler) {
      if (destroyed) return () => {}
      themeHandlers.add(handler)
      return () => themeHandlers.delete(handler)
    },
    toast(message, level = 'info') {
      if (nonce) post({ channel: CHANNEL, type: 'toast', nonce, level, message })
    },
    navigate(to) {
      if (nonce) post({ channel: CHANNEL, type: 'navigate', nonce, to })
    },
    setTitle(title) {
      if (destroyed) return
      document.title = title
      if (nonce) post({ channel: CHANNEL, type: 'title', nonce, title })
    },
    setDirty(next) {
      if (destroyed) return
      dirty = next
      reportDirty()
    },
    resize(height) {
      if (destroyed) return
      if (height !== undefined) {
        if (nonce) post({ channel: CHANNEL, type: 'resize', nonce, height })
        return
      }
      if (!observer) {
        observer = new ResizeObserver(measure)
        observer.observe(document.documentElement)
      }
      measure()
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      clearHandshakeTimers()
      stopSystemTheme()
      if (onMessage) {
        win.removeEventListener('message', onMessage)
        onMessage = null
      }
      observer?.disconnect()
      observer = null
      themeHandlers.clear()
      onDestroy()
    },
  }

  return new Promise((resolve) => {
    if (!inFrame) {
      resolve(bridge)
      return
    }
    let settled = false
    const done = () => {
      if (handshakeTimer !== undefined) {
        clearTimeout(handshakeTimer)
        handshakeTimer = undefined
      }
      if (settled) return
      settled = true
      resolve(bridge)
    }
    onMessage = (ev: MessageEvent) => {
      // 只认面板：页面里再嵌的 iframe、弹出的窗口也能往这里 postMessage，伪造一条 init 就能换掉 token 与 base
      if (destroyed || ev.source !== win.parent) return
      const data: unknown = ev.data
      if (!isBridgeMessage(data)) return
      if (data.type === 'init') {
        // 只认第一次：之后令牌走 token 消息刷新，重复的 init 不再改 nonce / base
        if (nonce) return
        if (
          typeof data.nonce !== 'string' ||
          data.nonce.length === 0 ||
          typeof data.token !== 'string' ||
          !isTheme(data.theme) ||
          typeof data.plugin !== 'string' ||
          typeof data.base !== 'string'
        ) {
          return
        }
        nonce = data.nonce
        token = data.token
        plugin = data.plugin
        base = data.base
        clearHandshakeTimers()
        stopSystemTheme()
        setTheme(data.theme)
        reportDirty()
        done()
        return
      }
      if (!nonce || data.nonce !== nonce) return
      if (data.type === 'theme' && isTheme(data.theme)) setTheme(data.theme)
      if (data.type === 'token' && typeof data.token === 'string') token = data.token
    }
    win.addEventListener('message', onMessage)
    const ready = () => post({ channel: CHANNEL, type: 'ready' })
    ready()
    // 面板每次 iframe 加载只应答一次 ready（见 host.ts）。上一页 load 之后才握手、这一页 load 之前就发了 ready，
    // 两次 ready 落在同一段里，这一页的会被当成重复忽略——等自己 load 完、面板进了新的一段再补发一次。
    // 延迟一下：面板那边的 load 事件排在页面自己的 load 之后
    if (document.readyState !== 'complete') {
      onLoad = () => {
        onLoad = null
        if (destroyed || nonce) return
        retryTimer = setTimeout(() => {
          retryTimer = undefined
          if (!destroyed && !nonce) ready()
        }, 300)
      }
      win.addEventListener('load', onLoad, { once: true })
    }
    handshakeTimer = setTimeout(() => {
      handshakeTimer = undefined
      done()
    }, options.timeout ?? 1500)
  })
}
