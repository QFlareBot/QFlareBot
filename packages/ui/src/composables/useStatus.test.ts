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

  it('在途 GET 未返回时再次调用 refresh() 会排入一次尾随刷新，并返回写后新状态', async () => {
    let resolveFirst!: (s: Status) => void
    let resolveSecond!: (s: Status) => void
    const statusSpy = vi
      .spyOn(api, 'status')
      .mockImplementationOnce(
        () =>
          new Promise<Status>((r) => {
            resolveFirst = r
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Status>((r) => {
            resolveSecond = r
          }),
      )

    const scope = effectScope()
    const state = scope.run(() => useStatus())!
    expect(statusSpy).toHaveBeenCalledTimes(1)

    // 第一次仍在途时发生写操作并触发多次 refresh()，应合并成一次尾随刷新
    let afterMutationDone = false
    const p2 = state.refresh().then(() => {
      afterMutationDone = true
    })
    const p3 = state.refresh()
    expect(statusSpy).toHaveBeenCalledTimes(1)

    // 第一次返回旧快照后，自动发出第二次请求且 loading 保持为 true，p2/p3 尚未完成
    resolveFirst(mockStatus(1))
    await new Promise((r) => setTimeout(r, 0))
    expect(statusSpy).toHaveBeenCalledTimes(2)
    expect(state.status.value?.snapshot.revision).toBe(1)
    expect(state.loading.value).toBe(true)
    expect(afterMutationDone).toBe(false)

    // 第二次返回最新快照后，状态更新、loading 结束、合并的调用方一并 resolve
    resolveSecond(mockStatus(2))
    await Promise.all([p2, p3])
    expect(state.status.value?.snapshot.revision).toBe(2)
    expect(state.loading.value).toBe(false)
    expect(afterMutationDone).toBe(true)
    expect(statusSpy).toHaveBeenCalledTimes(2)
    scope.stop()
  })

  it('resetStatus 会取消排队中的尾随刷新且不会让等待中的 refresh() 永久挂起', async () => {
    let resolveFirst!: (s: Status) => void
    const statusSpy = vi.spyOn(api, 'status').mockImplementationOnce(
      () =>
        new Promise<Status>((r) => {
          resolveFirst = r
        }),
    )

    const scope = effectScope()
    const state = scope.run(() => useStatus())!
    const queuedRefresh = state.refresh()

    resetStatus()
    await queuedRefresh
    expect(state.status.value).toBeNull()
    expect(state.loading.value).toBe(false)

    // 旧请求随后到达：不能再补发第二次请求，也不能回写旧数据
    resolveFirst(mockStatus(1))
    await new Promise((r) => setTimeout(r, 0))
    expect(statusSpy).toHaveBeenCalledTimes(1)
    expect(state.status.value).toBeNull()
    scope.stop()
  })
})
