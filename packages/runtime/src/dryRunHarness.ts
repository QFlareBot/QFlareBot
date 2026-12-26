/**
 * 干跑调试隔离层：拦截所有出站消息与 `ctx.api` 调用，捕获插件 `ctx.logger` 日志，
 * 并在单次请求预算内刷新 `ctx.waitUntil` 后台任务（同时把后台任务抛错记入日志，避免黑盒吞错）。
 */
import type {
  BotApi,
  GroupApi,
  Logger,
  OutgoingMessage,
  SendOptions,
  SendResult,
  SendTarget,
} from '@qqbot/sdk'
import { botAdminsOf } from './botAdmins.js'
import { errorInfo } from './logger.js'
import type { RequestScope } from './scope.js'
import type { Sender } from './session.js'
import { profileOf } from './store.js'
import type { Snapshot } from './types.js'

const MAX_CAPTURED_LOGS = 200
const MAX_CAPTURED_API_CALLS = 200
const MAX_JSON_DEPTH = 12
const MAX_FLUSH_ROUNDS = 5
const FLUSH_WAIT_MS = 5_000
const IGNORED_PROXY_PROPS = new Set(['then', 'toJSON', 'valueOf', 'toString', 'inspect'])

export interface CapturedLog {
  ts: number
  level: 'debug' | 'info' | 'warn' | 'error'
  scope: string
  message: string
  data?: unknown
}

export interface RecordedApiCall {
  method: string
  args?: unknown
}

export interface TypingRecord {
  userOpenid: string
  seconds?: number
  options?: SendOptions
}

export interface DryRunOutbox {
  messages: Array<{ target: SendTarget; message: OutgoingMessage; options?: SendOptions }>
  acks: Array<{ interactionId: string; code: number }>
  recalls: string[]
  streams: Array<{ index: number; content: string; final: boolean; msgSeq?: number }>
  typing: TypingRecord[]
}

export interface DryRunHarness {
  outbox: DryRunOutbox
  apiCalls: RecordedApiCall[]
  logs: CapturedLog[]
  sender: Sender
  api: BotApi
  loggerFactory: (scope: string) => Logger
  execCtx: ExecutionContext
  flush: () => Promise<void>
}

/** 按干跑覆盖标志计算本次请求的临时管理员名单，不修改真实快照 */
export function resolveBotAdminsOverride(
  snapshot: Snapshot,
  userId: string,
  override: unknown,
): readonly string[] | undefined {
  if (override !== true && override !== false) return undefined
  const baseAdmins = botAdminsOf(snapshot)
  return override ? [...new Set([...baseAdmins, userId])] : baseAdmins.filter((id) => id !== userId)
}

/** 按祖先栈递归将日志/参数转为可安全 JSON 序列化的副本：保留共享引用，仅把真正成环节点记为 `[Circular]` */
export function safeJsonValue(value: unknown, ancestors = new Set<object>(), depth = 0): unknown {
  if (value === undefined || value === null) return value
  const t = typeof value
  if (t === 'boolean' || t === 'string') return value
  if (t === 'number') return Number.isFinite(value) ? value : String(value)
  if (t === 'bigint') return (value as bigint).toString()
  if (t === 'symbol' || t === 'function') return String(value)
  if (depth >= MAX_JSON_DEPTH) return '[MaxDepth]'
  if (value instanceof Error) {
    return { name: value.name, message: value.message, ...(value.stack ? { stack: value.stack } : {}) }
  }
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : String(value)
  const obj = value as object
  if (ancestors.has(obj)) return '[Circular]'
  ancestors.add(obj)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const cloned = safeJsonValue(item, ancestors, depth + 1)
        return cloned === undefined ? null : cloned
      })
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const cloned = safeJsonValue(v, ancestors, depth + 1)
      if (cloned !== undefined) out[k] = cloned
    }
    return out
  } catch {
    return String(value)
  } finally {
    ancestors.delete(obj)
  }
}

export function createDryRunHarness(scope: RequestScope): DryRunHarness {
  const outbox: DryRunOutbox = { messages: [], acks: [], recalls: [], streams: [], typing: [] }
  const apiCalls: RecordedApiCall[] = []
  const logs: CapturedLog[] = []
  const pendingWaitUntil: Promise<unknown>[] = []
  let flushed = false
  const profile = profileOf(scope.snapshot, scope.bot?.appId)

  const pushLog = (level: CapturedLog['level'], logScope: string, message: string, data?: unknown) => {
    if (logs.length >= MAX_CAPTURED_LOGS) return
    const safeData = safeJsonValue(data)
    logs.push({
      ts: Date.now(),
      level,
      scope: logScope,
      message,
      ...(safeData === undefined ? {} : { data: safeData }),
    })
  }

  const recordApi = (method: string, args?: unknown) => {
    if (apiCalls.length >= MAX_CAPTURED_API_CALLS) return
    const safeArgs = safeJsonValue(args)
    apiCalls.push(safeArgs === undefined ? { method } : { method, args: safeArgs })
  }

  const ok = (id: string): SendResult => ({ ok: true, status: 200, messageId: id, raw: null })

  const sender: Required<Sender> = {
    async sendMessage(target, message, options) {
      outbox.messages.push({ target, message, ...(options ? { options } : {}) })
      return ok(`dry-run-${outbox.messages.length}`)
    },
    async typing(userOpenid, seconds, options) {
      outbox.typing.push({ userOpenid, ...(seconds !== undefined ? { seconds } : {}), ...(options ? { options } : {}) })
      return ok('dry-run-typing')
    },
    async streamChunk(_user, content, options) {
      const { index, final, msgSeq } = options
      outbox.streams.push({ index, content, final, ...(msgSeq !== undefined ? { msgSeq } : {}) })
      return ok('dry-run-stream')
    },
    async recallMessage(_target, id) {
      outbox.recalls.push(id)
      return true
    },
    async ackInteraction(interactionId, code = 0) {
      outbox.acks.push({ interactionId, code })
      return true
    },
  }

  const groupApi = new Proxy({} as GroupApi, {
    get(_target, prop) {
      if (typeof prop === 'symbol' || IGNORED_PROXY_PROPS.has(prop)) return undefined
      const method = prop
      return async (...args: unknown[]) => {
        recordApi(`group.${method}`, args)
        switch (method) {
          case 'info':
            return { group_openid: String(args[0] ?? ''), group_name: '测试群' }
          case 'members':
            return { members: [], nextCursor: '' }
          case 'member':
            return {
              member_openid: String(args[1] ?? ''),
              username: '测试成员',
              member_role: 'member',
              bot: false,
              joined_at: '',
            }
          case 'joinStrategies':
            return { strategies: [], nextCursor: '' }
          case 'createJoinStrategy':
            return { strategyId: 'dry-run-strategy' }
          case 'removeMembers':
            return { failedBlacklist: [] }
          case 'updateBlacklist':
            return { failed: [] }
          case 'joinRequests':
            return []
          case 'deleteJoinStrategy':
          case 'executeJoinStrategy':
          case 'mute':
          case 'reviewJoinRequest':
            return undefined
          default:
            return {}
        }
      }
    },
  })

  const api: BotApi = {
    appId: scope.bot?.appId ?? '',
    async raw<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) {
      recordApi('raw', { method, path, ...(body !== undefined ? { body } : {}) })
      return { status: 200, data: {} as T }
    },
    async me() {
      recordApi('me')
      return {
        id: profile?.userId || scope.botId || 'dry-run-bot',
        username: profile?.name || 'DryRunBot',
        avatar: profile?.avatar || '',
      }
    },
    async sendMessage(target, message, options) {
      recordApi('sendMessage', { target, message, ...(options ? { options } : {}) })
      return sender.sendMessage(target, message, options)
    },
    async uploadMedia(target, media) {
      recordApi('uploadMedia', { target, media })
      return { fileInfo: 'dry-run-file-info', fileUuid: 'dry-run-file-uuid', ttl: 0 }
    },
    async typing(userOpenid, seconds, options) {
      recordApi('typing', { userOpenid, ...(seconds !== undefined ? { seconds } : {}), ...(options ? { options } : {}) })
      return sender.typing(userOpenid, seconds, options)
    },
    async streamChunk(userOpenid, content, options) {
      recordApi('streamChunk', { userOpenid, content, options })
      return sender.streamChunk(userOpenid, content, options)
    },
    async recallMessage(target, messageId) {
      recordApi('recallMessage', { target, messageId })
      return sender.recallMessage(target, messageId)
    },
    async ackInteraction(interactionId, code = 0) {
      recordApi('ackInteraction', { interactionId, code })
      return sender.ackInteraction(interactionId, code)
    },
    group: groupApi,
  }

  const loggerFactory = (logScope: string): Logger => ({
    debug: (m, d) => pushLog('debug', logScope, m, d),
    info: (m, d) => pushLog('info', logScope, m, d),
    warn: (m, d) => pushLog('warn', logScope, m, d),
    error: (m, d) => pushLog('error', logScope, m, d),
  })

  const execCtx = {
    waitUntil(p: Promise<unknown>) {
      // 立即附着兜底 catch：既防止 unhandledRejection，又把真实异常记进调试日志避免静默吞错
      const tracked = Promise.resolve(p).catch((err) => {
        pushLog('error', 'waitUntil', '后台任务执行失败', errorInfo(err))
      })
      if (flushed) scope.execCtx.waitUntil(tracked)
      else pendingWaitUntil.push(tracked)
    },
    passThroughOnException() {
      scope.execCtx.passThroughOnException()
    },
    props: scope.execCtx.props,
  } as ExecutionContext

  const flush = async () => {
    const deadline = Date.now() + FLUSH_WAIT_MS
    for (let round = 0; round < MAX_FLUSH_ROUNDS && pendingWaitUntil.length > 0; round++) {
      const batch = pendingWaitUntil.splice(0)
      const remainingMs = Math.max(1, deadline - Date.now())
      let timer: ReturnType<typeof setTimeout> | undefined
      const all = Promise.allSettled(batch)
      const timedOut = await Promise.race([
        all.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), remainingMs)
        }),
      ])
      if (timer) clearTimeout(timer)
      if (timedOut) {
        scope.execCtx.waitUntil(all)
        break
      }
    }
    flushed = true
    if (pendingWaitUntil.length > 0) {
      scope.execCtx.waitUntil(Promise.allSettled(pendingWaitUntil.splice(0)))
    }
  }

  return { outbox, apiCalls, logs, sender, api, loggerFactory, execCtx, flush }
}
