import type { Logger } from '@qqbot/sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { clearEvents, listEvents, LIVE_SLOTS, LIVE_STATE_TTL_MS, recordEvent, resetEventsSchema, setLiveDebug, type RecordInput } from './events.js'
import { createD1, createKV } from './testing/mocks.js'
import type { RuntimeEnv } from './types.js'

const logger = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger

function input(id: string, content = `msg ${id}`): RecordInput {
  return {
    id,
    event: 'qq.group.message',
    scene: 'group',
    userId: 'U1',
    targetId: 'G1',
    content,
    report: { matched: [], errors: [] },
    outbox: 0,
    failed: 0,
  }
}

function envWithD1() {
  return { KV: createKV(), DB: createD1() } as unknown as RuntimeEnv & { DB: ReturnType<typeof createD1> }
}

beforeEach(() => resetEventsSchema())

describe('实时调试记录', () => {
  it('没开实时调试时一行不写', async () => {
    const env = envWithD1()
    await recordEvent(env, input('e1'), logger)
    expect(env.DB.rows).toHaveLength(0)
    expect(env.DB.live.seq).toBe(0)
    expect(await listEvents(env)).toEqual([])
  })

  it('开着时记下正文（截到 200 字），新的在前', async () => {
    const env = envWithD1()
    await setLiveDebug(env, true)
    await recordEvent(env, input('e1', 'x'.repeat(300)), logger)
    await recordEvent(env, input('e2'), logger)
    const events = await listEvents(env)
    expect(events.map((e) => e.id)).toEqual(['e2', 'e1'])
    expect(events[1]!.content).toHaveLength(200)
    expect(events[0]).toMatchObject({ scene: 'group', user_id: 'U1', target_id: 'G1', matched: '[]', errors: '[]' })
  })

  it(`最多留 ${LIVE_SLOTS} 条，满了覆盖最老的`, async () => {
    const env = envWithD1()
    await setLiveDebug(env, true)
    for (let i = 1; i <= LIVE_SLOTS + 3; i++) await recordEvent(env, input(`e${i}`), logger)
    expect(env.DB.rows).toHaveLength(LIVE_SLOTS)
    const ids = (await listEvents(env)).map((e) => e.id)
    expect(ids[0]).toBe(`e${LIVE_SLOTS + 3}`)
    expect(ids.at(-1)).toBe('e4')
  })

  it('关掉或过期之后不再写', async () => {
    const env = envWithD1()
    expect(await setLiveDebug(env, true)).toBeGreaterThan(Date.now())
    await recordEvent(env, input('e1'), logger)
    expect(await setLiveDebug(env, false)).toBe(0)
    await recordEvent(env, input('e2'), logger)
    expect((await listEvents(env)).map((e) => e.id)).toEqual(['e1'])

    // 面板停了续期：开关自己过期
    await setLiveDebug(env, true)
    env.DB.live.until = Date.now() - 1
    await recordEvent(env, input('e3'), logger)
    expect((await listEvents(env)).map((e) => e.id)).toEqual(['e1'])
  })

  it('清空只删记录，不动开关', async () => {
    const env = envWithD1()
    await setLiveDebug(env, true)
    await recordEvent(env, input('e1'), logger)
    await clearEvents(env)
    expect(await listEvents(env)).toEqual([])
    await recordEvent(env, input('e2'), logger)
    expect((await listEvents(env)).map((e) => e.id)).toEqual(['e2'])
  })

  it('没有 D1 时开不了', async () => {
    const env = { KV: createKV() } as unknown as RuntimeEnv
    expect(await setLiveDebug(env, true)).toBeNull()
    expect(await listEvents(env)).toEqual([])
  })

  it('建表成功后同一 D1 实例不再重复 exec，resetEventsSchema 会重置', async () => {
    const env = envWithD1()
    const execSpy = vi.spyOn(env.DB, 'exec')
    await setLiveDebug(env, true)
    await listEvents(env)
    expect(execSpy).toHaveBeenCalledTimes(1)
    resetEventsSchema()
    await listEvents(env)
    expect(execSpy).toHaveBeenCalledTimes(2)
  })

  it('关闭态负缓存且不触发冷启动 DDL：TTL 内零 D1 查询，过期后重新探测', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      const env = envWithD1()
      const execSpy = vi.spyOn(env.DB, 'exec')
      const batchSpy = vi.spyOn(env.DB, 'batch')

      // 首次探测发现未开启：不建表（零 exec），命中 1 次 batch 后进入负缓存
      await recordEvent(env, input('e1'), logger)
      expect(execSpy).not.toHaveBeenCalled()
      expect(batchSpy).toHaveBeenCalledTimes(1)

      // TTL 内连续事件：0 D1 查询
      vi.advanceTimersByTime(LIVE_STATE_TTL_MS - 1)
      await recordEvent(env, input('e2'), logger)
      expect(batchSpy).toHaveBeenCalledTimes(1)

      // 超过 TTL 且外部（如别的 isolate）已打开实时调试：重新探测并写入
      vi.advanceTimersByTime(1)
      env.DB.live.until = Date.now() + 60_000
      await recordEvent(env, input('e3'), logger)
      expect(batchSpy).toHaveBeenCalledTimes(2)
      expect((await listEvents(env)).map((e) => e.id)).toEqual(['e3'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('表尚未建立时（no such table）静默按关闭处理并负缓存，不打 warn 也不建表', async () => {
    const env = envWithD1()
    const warn = vi.fn()
    const spyLogger = { debug() {}, info() {}, warn, error() {} } as unknown as Logger
    const execSpy = vi.spyOn(env.DB, 'exec')
    const batchSpy = vi.spyOn(env.DB, 'batch').mockRejectedValue(new Error('D1_ERROR: no such table: rt_live_debug: SQLITE_ERROR'))

    await recordEvent(env, input('e1'), spyLogger)
    await recordEvent(env, input('e2'), spyLogger)

    expect(execSpy).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(batchSpy).toHaveBeenCalledTimes(1)
  })

  it('同 isolate 调 setLiveDebug 立即生效：打开立刻清负缓存，关闭立刻零 D1 查询', async () => {
    const env = envWithD1()
    const batchSpy = vi.spyOn(env.DB, 'batch')

    // 先触发负缓存
    await recordEvent(env, input('e0'), logger)
    expect(batchSpy).toHaveBeenCalledTimes(1)

    // 立即打开：不等 5s，马上写进 D1
    await setLiveDebug(env, true)
    await recordEvent(env, input('e1'), logger)
    expect(batchSpy).toHaveBeenCalledTimes(2)
    expect((await listEvents(env)).map((e) => e.id)).toEqual(['e1'])

    // 立即关闭：接下来的事件零 D1 查询
    await setLiveDebug(env, false)
    await recordEvent(env, input('e2'), logger)
    expect(batchSpy).toHaveBeenCalledTimes(2)
    expect((await listEvents(env)).map((e) => e.id)).toEqual(['e1'])
  })
})
