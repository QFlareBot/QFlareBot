import { effectScope } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { usePoller } from './usePoller.js'

function stubDocument(initial: DocumentVisibilityState = 'visible') {
  const listeners = new Map<string, Set<() => void>>()
  const doc = {
    visibilityState: initial,
    addEventListener: (name: string, fn: () => void) => {
      const set = listeners.get(name) ?? new Set()
      set.add(fn)
      listeners.set(name, set)
    },
    removeEventListener: (name: string, fn: () => void) => {
      listeners.get(name)?.delete(fn)
    },
    emitVisibility(next: DocumentVisibilityState) {
      doc.visibilityState = next
      for (const fn of listeners.get('visibilitychange') ?? []) fn()
    },
    listenerCount(name: string) {
      return listeners.get(name)?.size ?? 0
    },
  }
  vi.stubGlobal('document', doc)
  return doc
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('usePoller', () => {
  it('串行异步轮询不会重叠，且返回 false 自动停止', async () => {
    vi.useFakeTimers()
    let releaseFirst!: () => void
    let calls = 0
    const tick = vi.fn(async () => {
      calls += 1
      if (calls === 1) {
        await new Promise<void>((r) => {
          releaseFirst = r
        })
        return true
      }
      return false
    })

    const poller = usePoller(tick, { intervalMs: 1000 })
    poller.start()
    expect(poller.running).toBe(true)
    expect(tick).toHaveBeenCalledTimes(0)

    // 1 秒后开始第 1 次
    await vi.advanceTimersByTimeAsync(1000)
    expect(tick).toHaveBeenCalledTimes(1)

    // 挂起期间推进 5 秒也不会叠加
    await vi.advanceTimersByTimeAsync(5000)
    expect(tick).toHaveBeenCalledTimes(1)

    // 第 1 次完成后再等 1 秒发起第 2 次，返回 false 后自动停止
    releaseFirst()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(999)
    expect(tick).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(tick).toHaveBeenCalledTimes(2)
    expect(poller.running).toBe(false)

    await vi.advanceTimersByTimeAsync(5000)
    expect(tick).toHaveBeenCalledTimes(2)
  })

  it('start({ immediate: true })、reset() 与 stop() 后重启互不干扰', async () => {
    vi.useFakeTimers()
    let releaseStale!: () => void
    let calls = 0
    const tick = vi.fn(async () => {
      calls += 1
      if (calls === 1) {
        await new Promise<void>((r) => {
          releaseStale = r
        })
      }
    })

    const poller = usePoller(tick, { intervalMs: 1000 })
    poller.start({ immediate: true })
    expect(tick).toHaveBeenCalledTimes(1)

    // 第 1 次仍在途时 stop + 重新 start：新代次立即可运行，旧代次返回不影响新代次
    poller.stop()
    poller.start({ immediate: true })
    expect(tick).toHaveBeenCalledTimes(2)

    releaseStale()
    await Promise.resolve()
    await Promise.resolve()

    // 推进 600ms 后调用 reset()，推迟下一次到 1000ms 后
    await vi.advanceTimersByTimeAsync(600)
    expect(tick).toHaveBeenCalledTimes(2)
    poller.reset()
    await vi.advanceTimersByTimeAsync(600)
    expect(tick).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(400)
    expect(tick).toHaveBeenCalledTimes(3)

    poller.stop()
  })

  it('pauseWhenHidden 支持 immediate / schedule / 冷却谓词 三种切回策略', async () => {
    vi.useFakeTimers()
    const doc = stubDocument('visible')

    // 1. immediate（默认）
    const tickImm = vi.fn()
    const p1 = usePoller(tickImm, { intervalMs: 5000, pauseWhenHidden: true })
    p1.start()
    doc.emitVisibility('hidden')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(tickImm).toHaveBeenCalledTimes(0)
    doc.emitVisibility('visible')
    await Promise.resolve()
    expect(tickImm).toHaveBeenCalledTimes(1)
    p1.stop()
    expect(doc.listenerCount('visibilitychange')).toBe(0)

    // 2. schedule（回到前台仅重新排定时，不立刻触发）
    const tickSched = vi.fn()
    const p2 = usePoller(tickSched, { intervalMs: 5000, pauseWhenHidden: true, onVisible: 'schedule' })
    p2.start()
    doc.emitVisibility('hidden')
    await vi.advanceTimersByTimeAsync(10_000)
    doc.emitVisibility('visible')
    await Promise.resolve()
    expect(tickSched).toHaveBeenCalledTimes(0)
    await vi.advanceTimersByTimeAsync(5000)
    expect(tickSched).toHaveBeenCalledTimes(1)
    p2.stop()

    // 3. 自定义谓词
    let allow = false
    const tickPred = vi.fn()
    const p3 = usePoller(tickPred, { intervalMs: 5000, pauseWhenHidden: true, onVisible: () => allow })
    p3.start()
    doc.emitVisibility('visible')
    await Promise.resolve()
    expect(tickPred).toHaveBeenCalledTimes(0)
    allow = true
    doc.emitVisibility('visible')
    await Promise.resolve()
    expect(tickPred).toHaveBeenCalledTimes(1)
    p3.stop()
  })

  it('tick 抛错时继续下一轮，不会卡死 inFlight', async () => {
    vi.useFakeTimers()
    const tick = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(undefined)

    const poller = usePoller(tick, { intervalMs: 1000 })
    poller.start({ immediate: true })
    await Promise.resolve()
    await Promise.resolve()

    await vi.advanceTimersByTimeAsync(1000)
    expect(tick).toHaveBeenCalledTimes(2)
    poller.stop()
  })

  it('在 Vue effectScope 卸载时自动停止定时器并移除监听，卸载后 start 不再生效', async () => {
    vi.useFakeTimers()
    const doc = stubDocument('visible')
    const tick = vi.fn()

    const scope = effectScope()
    const poller = scope.run(() => usePoller(tick, { intervalMs: 1000, pauseWhenHidden: true }))!
    poller.start()
    expect(doc.listenerCount('visibilitychange')).toBe(1)

    scope.stop()
    expect(poller.running).toBe(false)
    expect(doc.listenerCount('visibilitychange')).toBe(0)

    poller.start({ immediate: true })
    await vi.advanceTimersByTimeAsync(5000)
    expect(tick).not.toHaveBeenCalled()
  })
})
