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

  it('粘贴后 30ms 快速验证，不被紧随的 input watch 覆盖成 600ms', async () => {
    const verify = vi.fn(async (token: string) => ({ token }))
    const scope = effectScope()
    const v = scope.run(() => useAutoVerify(verify))!

    v.onPaste()
    v.input.value = 'tok_pasted'
    await nextTick()

    await vi.advanceTimersByTimeAsync(29)
    expect(verify).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(verify).toHaveBeenCalledTimes(1)
    expect(verify).toHaveBeenCalledWith('tok_pasted')
    expect(v.status.value).toBe('ok')
    expect(v.result.value).toEqual({ token: 'tok_pasted' })

    scope.stop()
  })

  it('粘贴标记只消费一次，之后手动编辑仍按 600ms 防抖', async () => {
    const verify = vi.fn(async (token: string) => token)
    const scope = effectScope()
    const v = scope.run(() => useAutoVerify(verify))!

    v.onPaste()
    v.input.value = 'tok_one'
    await nextTick()
    await vi.advanceTimersByTimeAsync(30)
    expect(verify).toHaveBeenCalledTimes(1)

    v.input.value = 'tok_two'
    await nextTick()
    await vi.advanceTimersByTimeAsync(599)
    expect(verify).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(verify).toHaveBeenCalledTimes(2)
    expect(verify).toHaveBeenLastCalledWith('tok_two')

    scope.stop()
  })

  it('粘贴相同内容（未触发 input 变化）仍会在 30ms 验证，且后续手敲不沿用粘贴标记', async () => {
    const verify = vi.fn(async (token: string) => token)
    const scope = effectScope()
    const v = scope.run(() => useAutoVerify(verify))!

    v.input.value = 'tok_same'
    await nextTick()
    await vi.advanceTimersByTimeAsync(600)
    expect(verify).toHaveBeenCalledTimes(1)

    v.onPaste()
    await nextTick()
    await vi.advanceTimersByTimeAsync(30)
    expect(verify).toHaveBeenCalledTimes(2)

    v.input.value = 'tok_next'
    await nextTick()
    await vi.advanceTimersByTimeAsync(599)
    expect(verify).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(verify).toHaveBeenCalledTimes(3)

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
    await vi.advanceTimersByTimeAsync(30)
    expect(v.status.value).toBe('checking')

    v.onPaste()
    v.input.value = '   '
    await nextTick()

    pending.resolve('stale')
    await vi.advanceTimersByTimeAsync(600)

    expect(verify).toHaveBeenCalledTimes(1)
    expect(v.status.value).toBe('idle')
    expect(v.result.value).toBeNull()

    scope.stop()
  })
})
