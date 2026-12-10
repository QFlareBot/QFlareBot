import { effectScope } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useCopy } from './useCopy.js'
import { useToast } from './useToast.js'

function stubClipboard(writeText: (text: string) => Promise<void>) {
  vi.stubGlobal('navigator', { clipboard: { writeText } })
}

afterEach(() => {
  const { toasts, dismiss } = useToast()
  for (const t of [...toasts.value]) dismiss(t.id)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('useCopy', () => {
  it('复制成功后切换 copied 并在 durationMs 后复原；连续点击顺延计时不提前复位', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn(async () => {})
    stubClipboard(writeText)

    const scope = effectScope()
    const { copied, copy } = scope.run(() => useCopy(1600))!

    expect(await copy('https://bot.test/webhook')).toBe(true)
    expect(writeText).toHaveBeenCalledWith('https://bot.test/webhook')
    expect(copied.value).toBe(true)

    // 1000ms 时再次点击：旧定时器应被清除，到 1600ms 不应提前复原
    vi.advanceTimersByTime(1000)
    expect(await copy('https://bot.test/webhook')).toBe(true)
    vi.advanceTimersByTime(1000)
    expect(copied.value).toBe(true)

    // 从第二次点击算满 1600ms 后复原
    vi.advanceTimersByTime(600)
    expect(copied.value).toBe(false)

    scope.stop()
  })

  it('剪贴板写入失败或不可用时弹出默认 warning toast', async () => {
    stubClipboard(vi.fn(async () => Promise.reject(new Error('denied'))))

    const scope = effectScope()
    const { copied, copy } = scope.run(() => useCopy())!
    expect(await copy('secret')).toBe(false)
    expect(copied.value).toBe(false)
    expect(useToast().toasts.value.at(-1)).toMatchObject({
      level: 'warning',
      message: '浏览器不让写剪贴板，请手动选中复制',
    })

    // clipboard API 缺失时同样走 warning toast，不抛未捕获异常
    vi.stubGlobal('navigator', {})
    const countBefore = useToast().toasts.value.length
    expect(await copy('secret')).toBe(false)
    expect(useToast().toasts.value.length).toBe(countBefore + 1)
    expect(useToast().toasts.value.at(-1)?.level).toBe('warning')

    scope.stop()
  })

  it('作用域销毁时清理挂起定时器，并忽略卸载后才完成的异步写入', async () => {
    vi.useFakeTimers()
    let resolveWrite!: () => void
    stubClipboard(
      vi.fn(
        () =>
          new Promise<void>((r) => {
            resolveWrite = r
          }),
      ),
    )

    const scope = effectScope()
    const { copied, copy } = scope.run(() => useCopy())!

    // 1. 写入进行中卸载：迟到的 resolve 不能改动 copied 或注册新定时器
    const pending = copy('abc')
    scope.stop()
    resolveWrite()
    expect(await pending).toBe(false)
    expect(copied.value).toBe(false)
    expect(vi.getTimerCount()).toBe(0)

    // 2. 已复制、定时器挂起时卸载：定时器立即被清除
    stubClipboard(vi.fn(async () => {}))
    const scope2 = effectScope()
    const c2 = scope2.run(() => useCopy())!
    expect(await c2.copy('xyz')).toBe(true)
    expect(vi.getTimerCount()).toBe(1)
    scope2.stop()
    expect(vi.getTimerCount()).toBe(0)
  })
})
