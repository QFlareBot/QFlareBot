import { computed, readonly, ref } from 'vue'
import type { Theme } from '@qqbot/ui-bridge'

export type ThemeMode = 'system' | Theme

const KEY = 'qqbot.theme'

/** 按偏好模式与系统暗色偏好解析出最终生效的浅 / 深色 */
export function resolveTheme(mode: ThemeMode, isSystemDark: boolean): Theme {
  return mode === 'system' ? (isSystemDark ? 'dark' : 'light') : mode
}

/**
 * 三态切换顺序：从 system 首点切到与当前系统相反的显式主题（保证首点立刻有视觉反馈），
 * 再切到另一显式主题，最后回到 system。
 */
export function nextThemeMode(mode: ThemeMode, isSystemDark: boolean): ThemeMode {
  const systemTheme: Theme = isSystemDark ? 'dark' : 'light'
  const opposite: Theme = isSystemDark ? 'light' : 'dark'
  if (mode === 'system') return opposite
  if (mode === opposite) return systemTheme
  return 'system'
}

const MODE_LABELS: Record<ThemeMode, string> = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
}

/** 主题切换按钮的无障碍标签和提示：同时说明当前模式与下次点击的目标 */
export function themeToggleLabel(mode: ThemeMode, resolved: Theme, next: ThemeMode): string {
  const current = mode === 'system' ? `跟随系统（当前${MODE_LABELS[resolved]}）` : MODE_LABELS[mode]
  return `外观：${current}，点击切换到${MODE_LABELS[next]}`
}

function readStored(): ThemeMode {
  try {
    const t = typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) : null
    return t === 'light' || t === 'dark' ? t : 'system'
  } catch {
    return 'system'
  }
}

function writeStored(next: ThemeMode): void {
  try {
    if (typeof localStorage === 'undefined') return
    if (next === 'system') localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, next)
  } catch {}
}

function applyDom(next: ThemeMode): void {
  if (typeof document === 'undefined') return
  if (next === 'system') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = next
}

const mode = ref<ThemeMode>('system')
const systemDark = ref(false)
const theme = computed<Theme>(() => resolveTheme(mode.value, systemDark.value))
const nextMode = computed<ThemeMode>(() => nextThemeMode(mode.value, systemDark.value))

let mediaQuery: MediaQueryList | null = null
let initialized = false

function onMediaChange(e: MediaQueryListEvent): void {
  systemDark.value = e.matches
}

function init(): void {
  if (initialized) return
  initialized = true
  mode.value = readStored()
  if (typeof matchMedia === 'function') {
    mediaQuery = matchMedia('(prefers-color-scheme: dark)')
    systemDark.value = mediaQuery.matches
    mediaQuery.addEventListener('change', onMediaChange)
  }
  applyDom(mode.value)
}

/** 测试用：摘掉媒体查询监听并复位全局状态，避免用例之间互相污染 */
export function resetTheme(): void {
  mediaQuery?.removeEventListener('change', onMediaChange)
  mediaQuery = null
  initialized = false
  mode.value = 'system'
  systemDark.value = false
}

function setMode(next: ThemeMode): void {
  init()
  mode.value = next
  writeStored(next)
  applyDom(next)
}

function toggle(): void {
  init()
  setMode(nextThemeMode(mode.value, systemDark.value))
}

export function useTheme() {
  init()
  return {
    theme,
    mode: readonly(mode),
    nextMode,
    setMode,
    toggle,
  }
}
