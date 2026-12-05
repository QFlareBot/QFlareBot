import type { LogsResult } from '../api/types.js'

const LIMIT = 20
const FULL_REFRESH_MS = 5 * 60_000
const OVERLAP_MS = 60_000
const HISTORY_MS = 7 * 24 * 3600_000

/** 自动刷新重查上次查询前一分钟至今，容纳延迟入库的日志；每五分钟重新校准七天列表。 */
export function createOverviewLogReader(read: (limit: number, before?: number, since?: number) => Promise<LogsResult>) {
  let previous: Extract<LogsResult, { available: true }> | undefined
  let lastFullAt = 0

  return async function load(automatic = false): Promise<LogsResult> {
    const since = automatic && previous?.queriedUntil && Date.now() - lastFullAt < FULL_REFRESH_MS
      ? previous.queriedUntil - OVERLAP_MS
      : undefined
    const result = await read(LIMIT, undefined, since)
    if (!result.available) {
      previous = undefined
      return result
    }
    // 旧服务端忽略 since，返回的已经是完整列表。只在服务端明确确认查询范围时合并。
    if (!previous || since === undefined || result.queriedSince !== since || result.queriedUntil === undefined) {
      previous = result
      lastFullAt = Date.now()
      return result
    }
    const cutoff = result.queriedUntil - HISTORY_MS
    const seen = new Set<string>()
    const events = [...result.events, ...previous.events]
      .sort((a, b) => b.ts - a.ts)
      .filter((e) => e.ts >= cutoff && !seen.has(e.id) && seen.add(e.id))
      .slice(0, LIMIT)
    previous = { ...result, events, sampled: events.some((e) => e.sampled) }
    return previous
  }
}
