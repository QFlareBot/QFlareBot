import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EventRecord, LogsResult } from '../api/types.js'
import { createOverviewLogReader } from './overviewLogs.js'

const now = 2_000_000_000_000

function event(id: string, ts: number, sampled = false): EventRecord & { sampled?: true } {
  return { id, ts, event: '', scene: '', user_id: '', target_id: '', content: '', matched: '[]', errors: '[]', outbox: 0, failed: 0, ...(sampled ? { sampled: true } : {}) }
}
function logs(events: ReturnType<typeof event>[], queriedUntil: number, queriedSince?: number): LogsResult {
  return {
    ok: true, available: true, events, sampled: events.some((e) => e.sampled),
    queriedUntil, ...(queriedSince !== undefined ? { queriedSince } : {}),
  }
}

afterEach(() => vi.useRealTimers())

describe('概览日志自动刷新', () => {
  it('新旧结果按 id 去重，合并迟到与同毫秒事件，用已有历史补齐，连续刷新保留上轮新增项', async () => {
    vi.useFakeTimers().setSystemTime(now)
    const old = event('old', now - 100_000, true)
    const original = event('a', now - 1000)
    const peer = event('b', original.ts)
    const late = event('late', now - 20_000)
    const read = vi.fn()
      .mockResolvedValueOnce(logs([original, old], now))
      .mockResolvedValueOnce(logs([peer, original, late], now + 30_000, now - 60_000))
      .mockResolvedValueOnce(logs([], now + 60_000, now - 30_000))
    const load = createOverviewLogReader(read)
    await load()
    await load(true)
    const result = await load(true)
    expect(result.events.map((e) => e.id)).toEqual(['b', 'a', 'late', 'old'])
    expect(result).toMatchObject({ sampled: true })
    expect(read.mock.calls.map((c) => c[2])).toEqual([undefined, now - 60_000, now - 30_000])
  })

  it('移除过期记录，列表满后仅保留最新 20 条，并相应更新抽样标记', async () => {
    const old = event('expired', now - 7 * 24 * 3600_000 + 10, true)
    const first = event('first', now - 50_000, true)
    const fresh = Array.from({ length: 20 }, (_, i) => event(String(i), now + 60_000 - i))
    const read = vi.fn()
      .mockResolvedValueOnce(logs([first, old], now))
      .mockResolvedValueOnce(logs([], now + 30_000, now - 60_000))
      .mockResolvedValueOnce(logs(fresh, now + 60_000, now - 30_000))
    const load = createOverviewLogReader(read)
    await load()
    expect((await load(true)).events).toEqual([first])
    expect(await load(true)).toMatchObject({ sampled: false, events: fresh })
  })

  it('手工刷新和五分钟后的轮询都重新查询完整历史，接收重叠窗口以前才入库的日志', async () => {
    vi.useFakeTimers().setSystemTime(now)
    const delayed = event('late', now - 3600_000)
    const read = vi.fn()
      .mockResolvedValueOnce(logs([], now))
      .mockResolvedValueOnce(logs([delayed], now + 300_000))
      .mockResolvedValueOnce(logs([delayed], now + 301_000))
    const load = createOverviewLogReader(read)
    await load()
    vi.setSystemTime(now + 300_000)
    expect((await load(true)).events).toEqual([delayed])
    await load()
    expect(read.mock.calls.map((c) => c[2])).toEqual([undefined, undefined, undefined])
  })

  it('since 超出增量窗口而服务端回退为完整响应时直接替换，并按新边界继续增量刷新', async () => {
    vi.useFakeTimers().setSystemTime(now)
    const read = vi.fn()
      .mockResolvedValueOnce(logs([event('initial', now)], now))
      .mockResolvedValueOnce(logs([event('replacement', now + 1)], now + 30_000))
      .mockResolvedValueOnce(logs([], now + 60_000, now - 30_000))
    const load = createOverviewLogReader(read)
    await load()
    expect((await load(true)).events.map((e) => e.id)).toEqual(['replacement'])
    await load(true)
    expect(read.mock.calls.map((c) => c[2])).toEqual([undefined, now - 60_000, now - 30_000])
  })
})
