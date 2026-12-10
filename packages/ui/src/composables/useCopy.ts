import { getCurrentScope, onScopeDispose, ref } from 'vue'
import { useToast } from './useToast.js'

/** 复制文本到剪贴板：维护 copied 状态、连续点击顺延计时，作用域卸载时清理定时器并忽略迟到结果 */
export function useCopy(durationMs = 1600) {
  const { push } = useToast()
  const copied = ref(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  if (getCurrentScope()) onScopeDispose(() => { disposed = true; clearTimeout(timer) })

  async function copy(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      if (!disposed) push('浏览器不让写剪贴板，请手动选中复制', 'warning')
      return false
    }
    if (disposed) return false
    copied.value = true
    clearTimeout(timer)
    timer = setTimeout(() => { if (!disposed) copied.value = false }, durationMs)
    return true
  }

  return { copied, copy }
}
