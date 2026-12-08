import { effectScope } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import type { Status } from '../api/types.js'
import { resetStatus, useStatus } from './useStatus.js'

function mockStatus(revision = 1): Status {
  return {
    ok: true,
    runtime: '0.8.5',
    webhookPath: '/webhook',
    bot: null,
    bindings: { d1: true, kv: true, r2: false },
    snapshot: { revision, safeMode: false, logContent: false },
    plugins: [],
    services: [],
    stats: null,
  } as unknown as Status
}

afterEach(() => {
  resetStatus()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('useStatus', () => {
  it('resetStatus 清空状态并丢弃重置前仍在途的旧响应', async () => {
    let resolveFirst!: (s: Status) => void
    const statusSpy = vi
      .spyOn(api, 'status')
      .mockImplementationOnce(
        () =>
          new Promise<Status>((r) => {
            resolveFirst = r
          }),
      )
      .mockResolvedValueOnce(mockStatus(2))

    const scope = effectScope()
    const state = scope.run(() => useStatus())!
    expect(statusSpy).toHaveBeenCalledTimes(1)
    expect(state.loading.value).toBe(true)

    // 在途期间触发登出/401 重置
    resetStatus()
    expect(state.status.value).toBeNull()
    expect(state.loading.value).toBe(false)
    expect(state.updatedAt.value).toBe(0)

    // 旧响应随后到达，不能污染已重置的状态
    resolveFirst(mockStatus(1))
    await Promise.resolve()
    await Promise.resolve()
    expect(state.status.value).toBeNull()

    // 重新登录后再刷新拿到新会话数据
    await state.refresh()
    expect(state.status.value?.snapshot.revision).toBe(2)
    scope.stop()
  })

  it('visibilitychange 在 5 秒冷却期内不重复拉取，超过后恢复刷新', async () => {
    vi.useFakeTimers()
    const listeners = new Map<string, Set<() => void>>()
    const doc = {
      visibilityState: 'visible',
      addEventListener: (name: string, fn: () => void) => {
        const set = listeners.get(name) ?? new Set()
        set.add(fn)
        listeners.set(name, set)
      },
      removeEventListener: (name: string, fn: () => void) => {
        listeners.get(name)?.delete(fn)
      },
    }
    vi.stubGlobal('document', doc)
    const statusSpy = vi.spyOn(api, 'status').mockResolvedValue(mockStatus(1))

    const scope = effectScope()
    scope.run(() => useStatus({ pollMs: 30_000 }))
    await Promise.resolve()
    await Promise.resolve()
    expect(statusSpy).toHaveBeenCalledTimes(1)

    // 2 秒后切回前台：仍在冷却期内，不发请求
    vi.advanceTimersByTime(2000)
    for (const fn of listeners.get('visibilitychange') ?? []) fn()
    await Promise.resolve()
    expect(statusSpy).toHaveBeenCalledTimes(1)

    // 超过 5 秒后切回前台：触发刷新
    vi.advanceTimersByTime(4000)
    for (const fn of listeners.get('visibilitychange') ?? []) fn()
    await Promise.resolve()
    expect(statusSpy).toHaveBeenCalledTimes(2)

    scope.stop()
  })
})
