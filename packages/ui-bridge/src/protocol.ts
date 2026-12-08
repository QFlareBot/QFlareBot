/**
 * 面板（host）与插件页面（guest，iframe 内）之间的 postMessage 协议。
 * iframe 以 sandbox 运行在 opaque origin，所以 origin 校验用 `'*'`，
 * 靠 `channel` 前缀与 nonce 过滤无关消息；权限边界由桥接 token 决定，不靠 origin。
 *
 * 消息格式是公共契约：插件自己打包的旧版页面端要能和新面板握手，只能加可选字段，不能改已有字段。
 * 收紧都在两端各自的判断里做（面板按 iframe 的 load 事件分段应答，页面只认 window.parent 与第一次 init）。
 */

export const CHANNEL = 'qqbot-bridge/1'

export type Theme = 'light' | 'dark'
export type ToastLevel = 'info' | 'success' | 'warning' | 'error'

/** host → guest */
export type HostMessage =
  | { channel: typeof CHANNEL; type: 'init'; nonce: string; token: string; theme: Theme; plugin: string; base: string }
  | { channel: typeof CHANNEL; type: 'theme'; nonce: string; theme: Theme }
  | { channel: typeof CHANNEL; type: 'token'; nonce: string; token: string }

/** guest → host */
export type GuestMessage =
  | { channel: typeof CHANNEL; type: 'ready' }
  | { channel: typeof CHANNEL; type: 'resize'; nonce: string; height: number }
  | { channel: typeof CHANNEL; type: 'toast'; nonce: string; level: ToastLevel; message: string }
  | { channel: typeof CHANNEL; type: 'navigate'; nonce: string; to: string }
  | { channel: typeof CHANNEL; type: 'title'; nonce: string; title: string }
  | { channel: typeof CHANNEL; type: 'dirty'; nonce: string; dirty: boolean }

export type RawBridgeMessage = Record<string, unknown> & { channel: typeof CHANNEL }

export function isBridgeMessage(data: unknown): data is RawBridgeMessage {
  return typeof data === 'object' && data !== null && (data as { channel?: unknown }).channel === CHANNEL
}

export function isTheme(value: unknown): value is Theme {
  return value === 'light' || value === 'dark'
}

export function isToastLevel(value: unknown): value is ToastLevel {
  return value === 'info' || value === 'success' || value === 'warning' || value === 'error'
}
