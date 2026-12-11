import { effectScope, nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAutoVerify } from './useAutoVerify.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('useAutoVerify', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('粘贴比手敲防抖更早触发验证（含粘贴同值），且粘贴标记只消费一次', async () => {
    const verify = vi.fn(async (token: string) => ({ token }))
    const scope = effectScope()
    const v = scope.run(() => useAutoVerify(verify, { delay: 500 }))!

    v.onPaste()
    v.input.value = 'tok_pasted'
    await nextTick()
    await vi.advanceTimersByTimeAsync(100)
    expect(verify).toHaveBeenCalledTimes(1)
    expect(verify).toHaveBeenCalledWith('tok_pasted')
    expect(v.status.value).toBe('ok')
    expect(v.result.value).toEqual({ token: 'tok_pasted' })

    // 粘贴相同内容（未触发 input 变化）仍快速验证
    v.onPaste()
    await nextTick()
    await vi.advanceTimersByTimeAsync(100)
    expect(verify).toHaveBeenCalledTimes(2)

    // 后续手敲不沿用粘贴标记，需等待防抖窗口
    v.input.value = 'tok_typed'
    await nextTick()
    await vi.advanceTimersByTimeAsync(100)
    expect(verify).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(500)
    expect(verify).toHaveBeenCalledTimes(3)
    expect(verify).toHaveBeenLastCalledWith('tok_typed')

    scope.stop()
  })

  it('粘贴空白内容时取消验证，且丢弃进行中的旧结果', async () => {
    const pending = deferred<string>()
    const verify = vi.fn(() => pending.promise)
    const scope = effectScope()
    const v = scope.run(() => useAutoVerify(verify))!

    v.onPaste()
    v.input.value = 'tok_old'
    await nextTick()
    await vi.advanceTimersByTimeAsync(100)
    expect(v.status.value).toBe('checking')

    v.onPaste()
    v.input.value = '   '
    await nextTick()

    pending.resolve('stale')
    await vi.runAllTimersAsync()

    expect(verify).toHaveBeenCalledTimes(1)
    expect(v.status.value).toBe('idle')
    expect(v.result.value).toBeNull()

    scope.stop()
  })
})
