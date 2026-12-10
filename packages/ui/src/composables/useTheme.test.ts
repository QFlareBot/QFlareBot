import { watch, type Ref } from 'vue'
import type { Theme } from '@qqbot/ui-bridge'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextThemeMode, resetTheme, resolveTheme, themeToggleLabel, useTheme, type ThemeMode } from './useTheme.js'

const KEY = 'qqbot.theme'

function setupBrowserEnv(options: { systemDark?: boolean; stored?: string | null; staleDomTheme?: string; throwingStorage?: boolean } = {}) {
  const store = new Map<string, string>()
  if (options.stored != null) store.set(KEY, options.stored)

  const storage = options.throwingStorage
    ? {
        getItem: () => {
          throw new Error('storage blocked')
        },
        setItem: () => {
          throw new Error('storage blocked')
        },
        removeItem: () => {
          throw new Error('storage blocked')
        },
      }
    : {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      }

  const dataset: Record<string, string | undefined> = {}
  if (options.staleDomTheme !== undefined) dataset.theme = options.staleDomTheme

  const listeners = new Set<(e: MediaQueryListEvent) => void>()
  const mql = {
    matches: options.systemDark ?? false,
    addEventListener: (_type: string, fn: (e: MediaQueryListEvent) => void) => void listeners.add(fn),
    removeEventListener: (_type: string, fn: (e: MediaQueryListEvent) => void) => void listeners.delete(fn),
  }

  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('document', { documentElement: { dataset } })
  vi.stubGlobal('matchMedia', vi.fn(() => mql))

  return {
    store,
    dataset,
    emitSystemDark(matches: boolean) {
      mql.matches = matches
      for (const fn of listeners) fn({ matches } as MediaQueryListEvent)
    },
  }
}

afterEach(() => {
  resetTheme()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('主题纯函数', () => {
  it('resolveTheme 按模式解析最终浅/深色', () => {
    expect(resolveTheme('system', false)).toBe('light')
    expect(resolveTheme('system', true)).toBe('dark')
    expect(resolveTheme('light', false)).toBe('light')
    expect(resolveTheme('light', true)).toBe('light')
    expect(resolveTheme('dark', false)).toBe('dark')
    expect(resolveTheme('dark', true)).toBe('dark')
  })

  it('nextThemeMode 在浅色系统下按 system → dark → light → system 循环', () => {
    expect(nextThemeMode('system', false)).toBe('dark')
    expect(nextThemeMode('dark', false)).toBe('light')
    expect(nextThemeMode('light', false)).toBe('system')
  })

  it('nextThemeMode 在深色系统下按 system → light → dark → system 循环', () => {
    expect(nextThemeMode('system', true)).toBe('light')
    expect(nextThemeMode('light', true)).toBe('dark')
    expect(nextThemeMode('dark', true)).toBe('system')
  })

  it('themeToggleLabel 同时说明当前模式与下次切换目标', () => {
    expect(themeToggleLabel('system', 'light', 'dark')).toBe('外观：跟随系统（当前浅色），点击切换到深色')
    expect(themeToggleLabel('system', 'dark', 'light')).toBe('外观：跟随系统（当前深色），点击切换到浅色')
    expect(themeToggleLabel('dark', 'dark', 'light')).toBe('外观：深色，点击切换到浅色')
    expect(themeToggleLabel('light', 'light', 'system')).toBe('外观：浅色，点击切换到跟随系统')
    expect(themeToggleLabel('light', 'light', 'dark')).toBe('外观：浅色，点击切换到深色')
    expect(themeToggleLabel('dark', 'dark', 'system')).toBe('外观：深色，点击切换到跟随系统')
  })
})

describe('useTheme', () => {
  it('浅色系统下默认跟随系统，连点三次走完三态并清除本地覆盖', () => {
    const { store, dataset } = setupBrowserEnv({ systemDark: false })
    const { theme, mode, nextMode, toggle } = useTheme()

    // 向后兼容：theme 保持 Readonly<Ref<Theme>> 形态
    const readonlyTheme: Readonly<Ref<Theme>> = theme
    const readonlyMode: Readonly<Ref<ThemeMode>> = mode
    expect(readonlyTheme.value).toBe('light')
    expect(readonlyMode.value).toBe('system')
    expect(nextMode.value).toBe('dark')
    expect(dataset.theme).toBeUndefined()
    expect(store.has(KEY)).toBe(false)

    // 第一次点击：立刻从浅色切到深色
    toggle()
    expect(mode.value).toBe('dark')
    expect(theme.value).toBe('dark')
    expect(nextMode.value).toBe('light')
    expect(store.get(KEY)).toBe('dark')
    expect(dataset.theme).toBe('dark')

    // 第二次点击：立刻从深色切到显式浅色
    toggle()
    expect(mode.value).toBe('light')
    expect(theme.value).toBe('light')
    expect(nextMode.value).toBe('system')
    expect(store.get(KEY)).toBe('light')
    expect(dataset.theme).toBe('light')

    // 第三次点击：回到跟随系统，移除 storage 与 data-theme（与 index.html 首帧脚本一致）
    toggle()
    expect(mode.value).toBe('system')
    expect(theme.value).toBe('light')
    expect(nextMode.value).toBe('dark')
    expect(store.has(KEY)).toBe(false)
    expect('theme' in dataset).toBe(false)
  })

  it('深色系统下默认跟随系统，连点三次按 system → light → dark → system 循环', () => {
    const { store, dataset } = setupBrowserEnv({ systemDark: true })
    const { theme, mode, nextMode, toggle } = useTheme()

    expect(mode.value).toBe('system')
    expect(theme.value).toBe('dark')
    expect(nextMode.value).toBe('light')
    expect(dataset.theme).toBeUndefined()

    toggle()
    expect(mode.value).toBe('light')
    expect(theme.value).toBe('light')
    expect(nextMode.value).toBe('dark')
    expect(store.get(KEY)).toBe('light')
    expect(dataset.theme).toBe('light')

    toggle()
    expect(mode.value).toBe('dark')
    expect(theme.value).toBe('dark')
    expect(nextMode.value).toBe('system')
    expect(store.get(KEY)).toBe('dark')
    expect(dataset.theme).toBe('dark')

    toggle()
    expect(mode.value).toBe('system')
    expect(theme.value).toBe('dark')
    expect(nextMode.value).toBe('light')
    expect(store.has(KEY)).toBe(false)
    expect('theme' in dataset).toBe(false)
  })

  it('初始化时恢复已保存的显式主题，非法值回退为 system 并清掉残留 data-theme', () => {
    const env1 = setupBrowserEnv({ systemDark: false, stored: 'dark' })
    const t1 = useTheme()
    expect(t1.mode.value).toBe('dark')
    expect(t1.theme.value).toBe('dark')
    expect(env1.dataset.theme).toBe('dark')

    resetTheme()

    const env2 = setupBrowserEnv({ systemDark: true, stored: 'invalid', staleDomTheme: 'light' })
    const t2 = useTheme()
    expect(t2.mode.value).toBe('system')
    expect(t2.theme.value).toBe('dark')
    expect('theme' in env2.dataset).toBe(false)
  })

  it('setMode 可直接切到任意模式并同步 DOM 与 localStorage', () => {
    const { store, dataset } = setupBrowserEnv({ systemDark: true })
    const { theme, mode, setMode } = useTheme()

    setMode('light')
    expect(mode.value).toBe('light')
    expect(theme.value).toBe('light')
    expect(store.get(KEY)).toBe('light')
    expect(dataset.theme).toBe('light')

    setMode('system')
    expect(mode.value).toBe('system')
    expect(theme.value).toBe('dark')
    expect(store.has(KEY)).toBe(false)
    expect('theme' in dataset).toBe(false)

    setMode('dark')
    expect(mode.value).toBe('dark')
    expect(theme.value).toBe('dark')
    expect(store.get(KEY)).toBe('dark')
    expect(dataset.theme).toBe('dark')
  })

  it('系统主题变化时：system 模式跟随并通知 watch(theme)，显式模式保持不变但更新 nextMode', async () => {
    const { store, dataset, emitSystemDark } = setupBrowserEnv({ systemDark: false })
    const { theme, mode, nextMode, setMode } = useTheme()

    const seen: Theme[] = []
    const stop = watch(theme, (t) => seen.push(t))

    emitSystemDark(true)
    await Promise.resolve()
    expect(mode.value).toBe('system')
    expect(theme.value).toBe('dark')
    expect(nextMode.value).toBe('light')
    expect(seen).toEqual(['dark'])
    expect(store.has(KEY)).toBe(false)
    expect('theme' in dataset).toBe(false)

    // 锁定到深色后，系统切回浅色：实际 theme 不变，但下次 toggle 目标变为浅色
    setMode('dark')
    expect(nextMode.value).toBe('system')
    emitSystemDark(false)
    await Promise.resolve()
    expect(theme.value).toBe('dark')
    expect(dataset.theme).toBe('dark')
    expect(nextMode.value).toBe('light')
    expect(seen).toEqual(['dark'])

    stop()
  })

  it('localStorage 不可用时不抛错，内存状态与 DOM 仍正常工作', () => {
    const { dataset } = setupBrowserEnv({ systemDark: false, throwingStorage: true })
    const { theme, mode, toggle } = useTheme()

    expect(mode.value).toBe('system')
    expect(theme.value).toBe('light')

    expect(() => toggle()).not.toThrow()
    expect(mode.value).toBe('dark')
    expect(theme.value).toBe('dark')
    expect(dataset.theme).toBe('dark')
  })
})
