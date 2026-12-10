import { getCurrentScope, onScopeDispose } from 'vue'

export type PollTick = () => void | boolean | Promise<void | boolean>

export interface PollerOptions {
  /** 两次轮询间隔（毫秒）；上一次 tick 完成后才计时，避免请求重叠 */
  intervalMs: number | (() => number)
  /** 页面隐藏时暂停定时，回到前台按 onVisible 恢复 */
  pauseWhenHidden?: boolean
  /** 回到前台行为（pauseWhenHidden 为 true 时生效）：默认 'immediate'，'schedule' 仅重排定时，或传谓词 */
  onVisible?: 'immediate' | 'schedule' | (() => boolean)
}

const isVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible'

/** 串行异步轮询：上一次 tick 完成后才排下一次，支持隐藏自动暂停与 scope 卸载清理 */
export function usePoller(tick: PollTick, options: PollerOptions) {
  const { pauseWhenHidden = false, onVisible = 'immediate' } = options
  let active = false
  let disposed = false
  let gen = 0
  let inFlightGen = -1
  let timer: ReturnType<typeof setTimeout> | undefined

  const clearTimer = () => {
    clearTimeout(timer)
    timer = undefined
  }

  function schedule(): void {
    clearTimer()
    if (disposed || !active || inFlightGen === gen || (pauseWhenHidden && !isVisible())) return
    const myGen = gen
    const delay = typeof options.intervalMs === 'function' ? options.intervalMs() : options.intervalMs
    timer = setTimeout(() => {
      timer = undefined
      if (!disposed && active && myGen === gen) void run()
    }, delay)
  }

  async function run(): Promise<void> {
    if (disposed || !active || inFlightGen === gen) return
    clearTimer()
    const myGen = gen
    inFlightGen = myGen
    let again: void | boolean = undefined
    try {
      again = await tick()
    } catch {
      // 静默捕获，防止卡死 inFlight 或中断后续轮询
    } finally {
      if (inFlightGen === myGen) inFlightGen = -1
    }
    if (disposed || myGen !== gen) return
    if (again === false) stop()
    else if (active) schedule()
  }

  function onVisibility(): void {
    if (disposed || !active) return
    if (!isVisible()) return clearTimer()
    if (onVisible === 'immediate' || (typeof onVisible === 'function' && onVisible())) void run()
    else if (timer === undefined && inFlightGen !== gen) schedule()
  }

  function start(opts?: { immediate?: boolean }): void {
    if (disposed || active) return
    active = true
    gen += 1
    if (pauseWhenHidden && typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    if (opts?.immediate && (!pauseWhenHidden || isVisible())) void run()
    else schedule()
  }

  function stop(): void {
    if (!active) return
    active = false
    gen += 1
    inFlightGen = -1
    clearTimer()
    if (pauseWhenHidden && typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
  }

  function reset(): void {
    if (!disposed && active && inFlightGen !== gen) schedule()
  }

  if (getCurrentScope()) onScopeDispose(() => { disposed = true; stop() })

  return { start, stop, reset, get running() { return active } }
}
