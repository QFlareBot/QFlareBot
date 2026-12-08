import { effectScope, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api.js'
import type { ExistingInfo } from '../types.js'
import { useExisting } from './useExisting.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('useExisting', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('改名后的 600ms 防抖窗口内，旧名字迟到的响应会被丢弃且 checking 立即复位', async () => {
    const first = deferred<ExistingInfo>()
    const second = deferred<ExistingInfo>()
    const spy = vi.spyOn(api, 'existing').mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const workerName = ref('qqbot')
    const scope = effectScope()
    const existing = scope.run(() => useExisting(workerName))!

    expect(spy).toHaveBeenCalledWith('qqbot')
    expect(existing.checking.value).toBe(true)

    // 在首个请求尚未返回时改名
    workerName.value = 'mybot'
    await nextTick()
    expect(existing.info.value).toBeNull()
    expect(existing.checking.value).toBe(false)

    // 防抖窗口内旧请求返回：不得覆盖新名字的 info 或 checking
    await vi.advanceTimersByTimeAsync(200)
    first.resolve({
      workerName: 'qqbot',
      exists: true,
      hasAdminToken: true,
      hasBuildsToken: false,
      pluginCount: 2,
      connected: true,
    })
    await Promise.resolve()
    await nextTick()
    expect(existing.info.value).toBeNull()
    expect(existing.checking.value).toBe(false)

    // 600ms 到期后才查询新名字
    await vi.advanceTimersByTimeAsync(400)
    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy).toHaveBeenLastCalledWith('mybot')
    expect(existing.checking.value).toBe(true)

    second.resolve({ workerName: 'mybot', exists: false })
    await Promise.resolve()
    await nextTick()
    expect(existing.info.value).toEqual({ workerName: 'mybot', exists: false })
    expect(existing.checking.value).toBe(false)

    scope.stop()
  })

  it('作用域销毁时取消未触发的防抖查询，且丢弃进行中的响应', async () => {
    const first = deferred<ExistingInfo>()
    const spy = vi.spyOn(api, 'existing').mockReturnValueOnce(first.promise)

    const workerName = ref('alpha')
    const scope = effectScope()
    const existing = scope.run(() => useExisting(workerName))!

    workerName.value = 'beta'
    await nextTick()
    scope.stop()

    first.resolve({ workerName: 'alpha', exists: false })
    await vi.advanceTimersByTimeAsync(1000)

    expect(spy).toHaveBeenCalledTimes(1)
    expect(existing.info.value).toBeNull()
  })
})
