/**
 * 离开页面前提醒没保存的修改。页面调 provideUnsavedGuard() 装一次守卫，页面里的各张卡片用 trackUnsaved() 登记自己的「改过没有」：
 * 一页几张卡片都改了也只问一次。
 * 站内跳转用面板自己的确认框；关标签页、刷新只能用浏览器自带的提示（浏览器不让页面自己画）。
 */
import { inject, onBeforeUnmount, onMounted, provide, type InjectionKey } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'
import { useConfirm } from './useConfirm.js'

const KEY: InjectionKey<Set<() => boolean>> = Symbol('unsaved')
const activeChecks = new Set<Set<() => boolean>>()
let bypassDepth = 0

const LEAVE_CONFIRM = {
  title: '有修改还没保存',
  message: '离开后这些修改会丢掉。',
  confirmText: '不保存，离开',
  cancelText: '留下',
  danger: true,
} as const

export interface WatchQueryConfig {
  key: string
  normalize?: (raw: string) => string
}

export type WatchQueryOption = string | WatchQueryConfig

export interface UnsavedGuardOptions {
  /** 同路径下某个查询参数（如页内标签 ?section=）变化时也拦截，避免切标签冲掉未保存的草稿 */
  watchQuery?: WatchQueryOption
}

// 拆出重载避免 string.prototype.normalize 与 WatchQueryConfig.normalize 在联合成员上下文推断时冲突
export function provideUnsavedGuard(ownCheck?: () => boolean, options?: { watchQuery?: string }): void
export function provideUnsavedGuard(ownCheck?: () => boolean, options?: { watchQuery?: WatchQueryConfig }): void
export function provideUnsavedGuard(ownCheck?: () => boolean, options?: UnsavedGuardOptions): void
export function provideUnsavedGuard(ownCheck?: () => boolean, options?: UnsavedGuardOptions): void {
  const checks = new Set<() => boolean>(ownCheck ? [ownCheck] : [])
  provide(KEY, checks)
  activeChecks.add(checks)
  const confirm = useConfirm()
  const dirty = () => [...checks].some((c) => c())

  async function guard(): Promise<boolean> {
    if (bypassDepth > 0 || !dirty()) return true
    const ok = await confirm(LEAVE_CONFIRM)
    return !!ok
  }
  onBeforeRouteLeave(guard)
  // 从一个插件的详情页跳到另一个插件，或同页切查询标签：同一个页面组件复用，走的是 update
  onBeforeRouteUpdate((to, from) => {
    if (to.path !== from.path) return guard()
    const wq = options?.watchQuery
    if (wq) {
      const key = typeof wq === 'string' ? wq : wq.key
      const normalize = typeof wq === 'string' ? (s: string) => s : (wq.normalize ?? ((s: string) => s))
      if (normalize(String(to.query?.[key] ?? '')) !== normalize(String(from.query?.[key] ?? ''))) return guard()
    }
    return true
  })

  function onBeforeUnload(e: BeforeUnloadEvent) {
    if (!dirty()) return
    e.preventDefault()
    e.returnValue = ''
  }
  onMounted(() => window.addEventListener('beforeunload', onBeforeUnload))
  onBeforeUnmount(() => {
    activeChecks.delete(checks)
    window.removeEventListener('beforeunload', onBeforeUnload)
  })
}

/** 离开前主动确认未保存修改（用于退出登录等需在清空登录态前拦截的场景） */
export async function confirmUnsavedLeave(): Promise<boolean> {
  if (bypassDepth > 0) return true
  const anyDirty = [...activeChecks].some((checks) => [...checks].some((c) => c()))
  if (!anyDirty) return true
  const confirm = useConfirm()
  const ok = await confirm(LEAVE_CONFIRM)
  return !!ok
}

/** 在回调期间跳过未保存拦截（用于 401 强制跳转登录页或已确认的退出登录） */
export async function bypassUnsavedGuard<T>(fn: () => Promise<T> | T): Promise<T> {
  bypassDepth += 1
  try {
    return await fn()
  } finally {
    bypassDepth -= 1
  }
}

/** 卡片里调：dirty 返回 true 表示有没保存的修改。不在守卫下面（别的页面复用这张卡片）时什么也不做 */
export function trackUnsaved(dirty: () => boolean): void {
  const checks = inject(KEY, null)
  if (!checks) return
  checks.add(dirty)
  onBeforeUnmount(() => checks.delete(dirty))
}
