import type { Logger } from '@qqbot/sdk'
import type { DispatchReport } from './dispatcher.js'
import { errorInfo } from './logger.js'
import type { RuntimeEnv } from './types.js'

/**
 * 每个事件一行分发摘要，供面板概览查询；不存完整原文。
 *
 * 平时事件只进 Workers Logs（见 logs.ts），D1 一行都不写。面板点了「实时调试」才写进
 * 这里：最多 LIVE_SLOTS 条，满了覆盖最老的一条，带消息正文。
 */
export interface EventRecord {
  id: string
  ts: number
  event: string
  scene: string
  user_id: string
  target_id: string
  content: string
  matched: string
  errors: string
  outbox: number
  /** 发送失败（接口返回非 2xx 或凭证问题）的消息数 */
  failed: number
}

/**
 * 旧的事件表 rt_events（一行一个事件，随机裁到 2000 条）已停写。表留着：回滚到旧版本时它还要用，
 * 表结构只增不删。
 */
const TABLE = 'rt_live_events'
/** 实时调试开关与序号，只有 id = 1 一行 */
const STATE_TABLE = 'rt_live_debug'
/** 正文最多记这么多字（实时调试记录与日志里的正文都是） */
export const CONTENT_LIMIT = 200
/** 最多留这么多条，第 n 条写进 n % LIVE_SLOTS 号格子，覆盖的一定是最老的那条 */
export const LIVE_SLOTS = 50
/** 面板每 LIVE_RENEW_MS 续一次期；续期停了（页面关掉、断网、切到后台）最多这么久就不再写 */
export const LIVE_TTL_MS = 60_000
/** 关闭态在 isolate 内的负缓存时长：没开实时调试时不给每个 webhook 事件都打一次 D1 batch */
export const LIVE_STATE_TTL_MS = 5_000

const COLUMNS = ['id', 'ts', 'event', 'scene', 'user_id', 'target_id', 'content', 'matched', 'errors', 'outbox', 'failed'] as const

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ${STATE_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), until INTEGER NOT NULL, seq INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ${TABLE} (slot INTEGER PRIMARY KEY, seq INTEGER NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL, event TEXT NOT NULL, scene TEXT NOT NULL, user_id TEXT NOT NULL, target_id TEXT NOT NULL, content TEXT NOT NULL, matched TEXT NOT NULL, errors TEXT NOT NULL, outbox INTEGER NOT NULL, failed INTEGER NOT NULL)`,
  `INSERT OR IGNORE INTO ${STATE_TABLE} (id, until, seq) VALUES (1, 0, 0)`,
]

/**
 * 开着实时调试才写：先把序号加一，再按新序号写进对应格子。两条放进同一个 batch（D1 当事务执行），
 * 并发的事件拿到的序号不会重复。LIMIT changes() 取同一事务里上一条 UPDATE 的改动数（0 或 1），
 * 分发完成时租约已关闭或过期就跳过 SELECT，省去一次状态行读取。
 */
const BUMP_SQL = `UPDATE ${STATE_TABLE} SET seq = seq + 1 WHERE id = 1 AND until > ?`
const INSERT_SQL = `INSERT INTO ${TABLE} (slot, seq, ${COLUMNS.join(', ')}) SELECT seq % ${LIVE_SLOTS}, seq, ${COLUMNS.map(() => '?').join(', ')} FROM ${STATE_TABLE} WHERE id = 1 AND until > ? LIMIT changes() ON CONFLICT(slot) DO UPDATE SET seq = excluded.seq, ${COLUMNS.map((c) => `${c} = excluded.${c}`).join(', ')}`

interface LiveStateCache {
  until: number
  checkedAt: number
}

let schemaReady = new WeakSet<D1Database>()
let liveStateCache = new WeakMap<D1Database, LiveStateCache>()

async function ensureSchema(db: D1Database): Promise<void> {
  const set = schemaReady
  if (set.has(db)) return
  // D1 的 exec 按行拆语句：三条一行一条，一次发过去，新 isolate 上只多一次往返而不是三次
  await db.exec(SCHEMA.join('\n'))
  set.add(db)
}

export interface RecordInput {
  id: string
  event: string
  scene: string
  userId: string
  targetId: string
  content: string
  report: DispatchReport
  outbox: number
  failed: number
}

/** 写入失败只记日志，绝不影响事件处理；未开启实时调试时在 isolate 内负缓存并延迟建表，零冷启动 DDL */
export async function recordEvent(env: RuntimeEnv, input: RecordInput, logger: Logger): Promise<void> {
  const db = env.DB
  if (!db) return
  const now = Date.now()
  const cached = liveStateCache.get(db)
  if (cached && cached.until <= now && now - cached.checkedAt < LIVE_STATE_TTL_MS) return

  try {
    const results = await db.batch([
      db.prepare(BUMP_SQL).bind(now),
      db.prepare(INSERT_SQL).bind(
        input.id,
        now,
        input.event,
        input.scene,
        input.userId,
        input.targetId,
        input.content.slice(0, CONTENT_LIMIT),
        JSON.stringify(input.report.matched),
        JSON.stringify(input.report.errors),
        input.outbox,
        input.failed,
        now,
      ),
    ])
    const changes = (results[0] as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0
    if (changes === 0) {
      liveStateCache.set(db, { until: 0, checkedAt: now })
    } else {
      schemaReady.add(db)
      if (cached && cached.until <= now) liveStateCache.delete(db)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/no such table/i.test(msg)) {
      liveStateCache.set(db, { until: 0, checkedAt: now })
      return
    }
    logger.warn('实时调试记录写入失败', errorInfo(err))
  }
}

/** 开启（续期）或关闭实时调试；返回写到什么时候为止，关闭时为 0 */
export async function setLiveDebug(env: RuntimeEnv, on: boolean): Promise<number | null> {
  const db = env.DB
  if (!db) return null
  await ensureSchema(db)
  const now = Date.now()
  const until = on ? now + LIVE_TTL_MS : 0
  await db.prepare(`UPDATE ${STATE_TABLE} SET until = ? WHERE id = 1`).bind(until).run()
  liveStateCache.set(db, { until, checkedAt: now })
  return until
}

export async function listEvents(
  env: RuntimeEnv,
  options: { limit?: number; before?: number } = {},
): Promise<EventRecord[]> {
  const db = env.DB
  if (!db) return []
  await ensureSchema(db)
  const limit = Math.min(LIVE_SLOTS, Math.max(1, options.limit ?? LIVE_SLOTS))
  const fields = COLUMNS.join(', ')
  const stmt = options.before
    ? db.prepare(`SELECT ${fields} FROM ${TABLE} WHERE ts < ? ORDER BY seq DESC LIMIT ?`).bind(options.before, limit)
    : db.prepare(`SELECT ${fields} FROM ${TABLE} ORDER BY seq DESC LIMIT ?`).bind(limit)
  const { results } = await stmt.all<EventRecord>()
  return results
}

export async function clearEvents(env: RuntimeEnv): Promise<void> {
  const db = env.DB
  if (!db) return
  await ensureSchema(db)
  await db.exec(`DELETE FROM ${TABLE}`)
}

/** 测试用 */
export function resetEventsSchema(): void {
  schemaReady = new WeakSet()
  liveStateCache = new WeakMap()
}
