import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../api.js'
import { createPoller } from './poller.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('createPoller', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('tick 进行中 stop() 再 start() 不会派生两条并行的定时链', async () => {
    const first = deferred<boolean>()
    const second = deferred<boolean>()
    const tick = vi
      .fn<() => Promise<boolean>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue(true)

    const poller = createPoller(tick, { interval: 1000, onOffline: vi.fn() })
    poller.start()
    expect(tick).toHaveBeenCalledTimes(1)

    poller.stop()
    poller.start()
    expect(tick).toHaveBeenCalledTimes(2)

    // 旧代 tick 回来：不得排新的定时器
    first.resolve(true)
    await vi.advanceTimersByTimeAsync(2000)
    expect(tick).toHaveBeenCalledTimes(2)

    // 新代 tick 回来后，按单链每 1000ms 跑一次
    second.resolve(true)
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(1000)
    expect(tick).toHaveBeenCalledTimes(3)

    await vi.advanceTimersByTimeAsync(1000)
    expect(tick).toHaveBeenCalledTimes(4)

    poller.stop()
  })

  it('重启后旧代 tick 的离线错误不会触发 onOffline', async () => {
    const first = deferred<boolean>()
    const second = deferred<boolean>()
    const onOffline = vi.fn()
    const tick = vi
      .fn<() => Promise<boolean>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue(true)

    const poller = createPoller(tick, { interval: 500, maxFailures: 1, onOffline })
    poller.start()
    poller.stop()
    poller.start()

    first.reject(new ApiError('offline', 0))
    await Promise.resolve()
    expect(onOffline).not.toHaveBeenCalled()

    second.resolve(true)
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(500)
    expect(tick).toHaveBeenCalledTimes(3)
    poller.stop()
  })

  it('连续 maxFailures 次离线错误后调用 onOffline 并停止', async () => {
    const onOffline = vi.fn()
    const tick = vi.fn<() => Promise<boolean>>().mockRejectedValue(new ApiError('offline', 0))
    const poller = createPoller(tick, { interval: 200, maxFailures: 2, onOffline })

    poller.start()
    await Promise.resolve()
    expect(onOffline).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(200)
    expect(onOffline).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(tick).toHaveBeenCalledTimes(2)
  })
})
