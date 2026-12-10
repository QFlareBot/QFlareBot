import type { CachedToken, TokenCache } from '@qqbot/api'
import type { BotConfig, RuntimeEnv, SavedBot, Snapshot } from './types.js'

/** 运行时自用的 KV 键，与插件前缀 `p:` 分开 */
export const Keys = {
  /** 当前在用的机器人。换号只改这一个键，老运行时与 probe 脚本照旧能读 */
  botConfig: 'rt:bot',
  /** 换下来的机器人（SavedBot[]，最近换下的在前） */
  savedBots: 'rt:bot_saved',
  snapshot: 'rt:snapshot',
  token: 'rt:token',
  event: (id: string) => `rt:evt:${id}`,
  /** CF_WORKER_TAG / CF_TRIGGER_UUID 自发现结果（env 未配置时才有内容） */
  cfBuildTargets: 'rt:cf_build_targets',
  /** 已把构建命令与清单环境变量写进 trigger 的标记（只写一次，不覆盖用户后来的手改） */
  cfTriggerConfigured: 'rt:cf_trigger_configured',
  installed: (name: string) => `rt:installed:${name}`,
} as const

/**
 * isolate 内缓存，省掉每个事件一次 KV 读。
 *
 * 注意它**不是**配置生效延迟的瓶颈：KV 的 get 默认就带 60 秒边缘缓存，写入
 * 「may take up to 60 seconds or more」才在其他节点可见，所以这 10 秒完全被
 * 那 60 秒吞掉，调小它不会让改配置更快生效。写入方自己的 isolate 由
 * writeSnapshot 直接刷新缓存，因此面板保存后本地立刻可见；跨节点则要等 KV。
 * 想要「保存即全网生效」只能把快照挪到 D1（强一致，但每个事件多一次查询）。
 */
const SNAPSHOT_CACHE_MS = 10_000
/** KV 最终一致传播最慢约 60 秒；本 isolate 刚写入后在此窗口内拒绝被更低 revision 的陈旧 KV 读取回滚 */
const SNAPSHOT_WRITE_GUARD_MS = 65_000
type SnapshotEntry = { value: Snapshot; at: number; writtenAt?: number }
let snapshotCache = new WeakMap<KVNamespace, SnapshotEntry>()
const snapshotWrites = new WeakSet<KVNamespace>()

/** 同一 isolate 的重叠保存可以直接报冲突；KV 本身没有跨 isolate 的比较并交换。 */
export class SnapshotConflict extends Error {
  constructor(readonly revision: number) {
    super('快照正在保存或已被修改，请刷新后重试')
  }
}

export const EMPTY_SNAPSHOT: Snapshot = { revision: 0, plugins: {} }

export async function readSnapshot(env: RuntimeEnv, force = false): Promise<Snapshot> {
  const cached = snapshotCache.get(env.KV)
  if (!force && cached && Date.now() - cached.at < SNAPSHOT_CACHE_MS) return cached.value
  const value = (await env.KV.get<Snapshot>(Keys.snapshot, 'json')) ?? EMPTY_SNAPSHOT
  const now = Date.now()
  // 读 KV 期间另一个请求可能已经写完，或 KV 边缘缓存仍落后于本 isolate 刚提交的新版本；
  // 迟到的旧读取不能把本地版本倒退（超过最终一致窗口后才放行更低 revision，避免人工重置 KV 被卡死）。
  const latest = snapshotCache.get(env.KV)
  if (latest && latest.value.revision > value.revision) {
    const withinGuard =
      latest.writtenAt !== undefined
        ? now - latest.writtenAt < SNAPSHOT_WRITE_GUARD_MS
        : now - latest.at < SNAPSHOT_CACHE_MS
    if (latest !== cached || withinGuard) {
      // 非强制读取在最终一致窗口内撞到陈旧 KV 时顺带延后下次轮询，避免每个事件重复回源 KV；writtenAt 保持不变
      if (!force && latest === cached && latest.writtenAt !== undefined) {
        snapshotCache.set(env.KV, { ...latest, at: now })
      }
      return latest.value
    }
  }
  const writtenAt =
    latest?.writtenAt !== undefined &&
    value.revision === latest.value.revision &&
    now - latest.writtenAt < SNAPSHOT_WRITE_GUARD_MS
      ? latest.writtenAt
      : undefined
  snapshotCache.set(env.KV, writtenAt === undefined ? { value, at: now } : { value, at: now, writtenAt })
  return value
}

/** 换号涉及多个 KV 键：在改凭证之前就检查快照写冲突，避免已经换号却返回冲突。 */
export async function withSnapshotWrite<T>(
  env: RuntimeEnv,
  operation: (save: (snapshot: Snapshot) => Promise<Snapshot>) => Promise<T>,
): Promise<T> {
  if (snapshotWrites.has(env.KV)) throw new SnapshotConflict(snapshotCache.get(env.KV)?.value.revision ?? 0)
  snapshotWrites.add(env.KV)
  try {
    return await operation(async (snapshot) => {
      const next: Snapshot = { ...snapshot, revision: snapshot.revision + 1 }
      await env.KV.put(Keys.snapshot, JSON.stringify(next))
      const now = Date.now()
      snapshotCache.set(env.KV, { value: next, at: now, writtenAt: now })
      return next
    })
  } finally {
    snapshotWrites.delete(env.KV)
  }
}

export function writeSnapshot(env: RuntimeEnv, snapshot: Snapshot): Promise<Snapshot> {
  return withSnapshotWrite(env, (save) => {
    const revision = snapshotCache.get(env.KV)?.value.revision ?? snapshot.revision
    if (revision > snapshot.revision) throw new SnapshotConflict(revision)
    return save(snapshot)
  })
}

/** 测试用：清掉 isolate 内缓存（快照、面板保存的凭证、token） */
export function resetSnapshotCache(): void {
  snapshotCache = new WeakMap()
  botConfigCache = new WeakMap()
  botConfigGen = new WeakMap()
  tokenMemory.clear()
}

/** 两个 Worker Secret 都配了才算数，这时它们优先于面板保存的凭证 */
export function botFromSecrets(env: RuntimeEnv): BotConfig | null {
  return env.BOT_APPID && env.BOT_SECRET ? { appId: env.BOT_APPID, secret: env.BOT_SECRET } : null
}

export async function readBotConfig(env: RuntimeEnv): Promise<BotConfig | null> {
  return botFromSecrets(env) ?? readStoredBotConfig(env)
}

/**
 * 面板保存的凭证同样每个请求都要读，缓存道理与快照相同（见 SNAPSHOT_CACHE_MS）。
 * 没配凭证（null）也缓存，否则没配好的机器人每个请求照样读一次 KV。
 * 按 KVNamespace 隔离并记录写代次（gen），防止迟到的 KV.get 覆盖 writeBotConfig 刚写入的新凭证。
 */
type BotConfigEntry = { value: BotConfig | null; at: number; gen: number }
let botConfigCache = new WeakMap<KVNamespace, BotConfigEntry>()
let botConfigGen = new WeakMap<KVNamespace, number>()

function storedBot(value: Partial<BotConfig> | null | undefined): BotConfig | null {
  return value?.appId && value.secret ? { appId: value.appId, secret: value.secret } : null
}

/** 只看 KV 里面板保存的那份，不管 Worker Secret */
export async function readStoredBotConfig(env: RuntimeEnv, force = false): Promise<BotConfig | null> {
  const cached = botConfigCache.get(env.KV)
  if (!force && cached && Date.now() - cached.at < SNAPSHOT_CACHE_MS) return cached.value
  const gens = botConfigGen
  const gen = gens.get(env.KV) ?? 0
  const value = storedBot(await env.KV.get<BotConfig>(Keys.botConfig, 'json'))
  // 读 KV 期间 writeBotConfig 可能已经提交新凭证（或测试重置了缓存）；迟到的旧读取不能回写覆盖本地缓存。
  if (botConfigGen !== gens || (botConfigGen.get(env.KV) ?? 0) !== gen) {
    const latest = botConfigCache.get(env.KV)
    return latest ? latest.value : value
  }
  botConfigCache.set(env.KV, { value, at: Date.now(), gen })
  return value
}

export async function writeBotConfig(env: RuntimeEnv, config: BotConfig): Promise<void> {
  await env.KV.put(Keys.botConfig, JSON.stringify(config))
  const gen = (botConfigGen.get(env.KV) ?? 0) + 1
  botConfigGen.set(env.KV, gen)
  botConfigCache.set(env.KV, { value: storedBot(config), at: Date.now(), gen })
  tokenMemory.clear()
  try {
    await env.KV.delete(Keys.token)
  } catch {
    // 刚写完 rt:token 后立刻换号可能撞上 KV 1 次/秒单键限流或写额度上限；
    // 本 isolate 内存已清，别的号会因 stored.appId 不匹配自动忽略旧 token，同号刷新时由 401 路径换新。
  }
}

/** 换下来的机器人留多少个，超出丢掉换下最久的 */
const SAVED_BOTS_LIMIT = 20

export async function readSavedBots(env: RuntimeEnv): Promise<SavedBot[]> {
  const list = await env.KV.get<SavedBot[]>(Keys.savedBots, 'json')
  return Array.isArray(list) ? list.filter((b) => b?.appId && b.secret) : []
}

export async function writeSavedBots(env: RuntimeEnv, list: SavedBot[]): Promise<void> {
  if (list.length) await env.KV.put(Keys.savedBots, JSON.stringify(list.slice(0, SAVED_BOTS_LIMIT)))
  else await env.KV.delete(Keys.savedBots)
}

/** 快照里的机器人资料，只在属于 appId 这个号时返回；老快照没标 appId，按属于它处理 */
export function profileOf(snapshot: Snapshot, appId: string | undefined): Snapshot['bot'] {
  const bot = snapshot.bot
  return bot && appId && (bot.appId ?? appId) === appId ? bot : undefined
}

/**
 * token 的 isolate 内副本，按 AppID 分开。每个请求都会新建 QQBotClient，没有这一层的话每次调 API 都读一次 KV。
 * 换号时 writeBotConfig 清掉本 isolate 的；别的 isolate 里旧号的副本按 AppID 对不上，不会拿给新号用
 */
const tokenMemory = new Map<string, CachedToken>()
/**
 * 离过期不到这么久就不信内存里的、回头读 KV。与 token 提供者默认的提前量一致：
 * 内存把快过期的交出去，提供者会直接找 QQ 换新的，看不到别的 isolate 已经换好放进 KV 的那个
 */
const TOKEN_MEMORY_SKEW_SEC = 60

/** KV 里的 token 附带换它的 AppID；老运行时写的没有这个字段 */
type StoredToken = CachedToken & { appId?: string }

/**
 * token 存 KV 让所有 isolate 共享，避免冷启动风暴时反复取 token；前面再挡一层 isolate 内存。
 * `appId` 不传时所有号共用一份内存副本（老调用方式）
 */
export function kvTokenCache(env: RuntimeEnv, appId = ''): TokenCache {
  return {
    get: async () => {
      const memo = tokenMemory.get(appId)
      if (memo && memo.token && memo.expiresAt - TOKEN_MEMORY_SKEW_SEC > Date.now() / 1000) return memo
      const stored = await env.KV.get<StoredToken>(Keys.token, 'json')
      // 换号后别的节点可能还读到 KV 里旧号的 token（边缘缓存），标了 AppID 就认得出来；没标的照旧用
      if (!stored || !stored.token || (appId && stored.appId && stored.appId !== appId)) return null
      const value = { token: stored.token, expiresAt: stored.expiresAt }
      tokenMemory.set(appId, value)
      return value
    },
    set: async (value) => {
      if (!value.token || value.expiresAt <= 0) {
        // 仅清掉本 isolate 内存副本，不向 KV 写空墓碑——避免紧随其后的新 token 写入撞上 KV 1 次/秒单键限流。
        tokenMemory.delete(appId)
        return
      }
      tokenMemory.set(appId, value)
      const ttl = Math.max(60, value.expiresAt - Math.floor(Date.now() / 1000))
      try {
        await env.KV.put(Keys.token, JSON.stringify(appId ? { ...value, appId } : value), { expirationTtl: ttl })
      } catch {
        // KV 写不进去（当天写额度用完）不影响本 isolate 用内存里这份，别的 isolate 各自再换一次
      }
    },
    invalidateMemory: () => {
      tokenMemory.delete(appId)
    },
  }
}

// 事件去重见 dedupe.ts：有 D1 时用主键冲突原子声明，没有才退回这里的 KV 键
