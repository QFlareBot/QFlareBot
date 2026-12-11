import { watch } from 'vue'
import type { Theme } from '@qqbot/ui-bridge'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextThemeMode, resetTheme, resolveTheme, useTheme } from './useTheme.js'

const KEY = 'qqbot.theme'

function setupBrowserEnv(opts: { systemDark?: boolean; stored?: string | null; staleDomTheme?: string; throwingStorage?: boolean } = {}) {
  const store = new Map<string, string>()
  if (opts.stored != null) store.set(KEY, opts.stored)
  const fail = () => {
    throw new Error('storage blocked')
  }
  const storage = opts.throwingStorage
    ? { getItem: fail, setItem: fail, removeItem: fail }
    : { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) }

  const dataset: Record<string, string | undefined> = opts.staleDomTheme !== undefined ? { theme: opts.staleDomTheme } : {}
  const listeners = new Set<(e: MediaQueryListEvent) => void>()
  const mql = {
    matches: opts.systemDark ?? false,
    addEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => void listeners.add(fn),
    removeEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => void listeners.delete(fn),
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

describe('useTheme', () => {
  it('resolveTheme 与 nextThemeMode 遵循浅/深色系统三态循环', () => {
    expect([resolveTheme('system', false), resolveTheme('system', true), resolveTheme('light', true), resolveTheme('dark', false)]).toEqual([
      'light',
      'dark',
      'light',
      'dark',
    ])
    expect([nextThemeMode('system', false), nextThemeMode('dark', false), nextThemeMode('light', false)]).toEqual(['dark', 'light', 'system'])
    expect([nextThemeMode('system', true), nextThemeMode('light', true), nextThemeMode('dark', true)]).toEqual(['light', 'dark', 'system'])
  })

  it('三态切换同步 DOM/storage、非法缓存回退并清理残留、系统变更按模式响应、storage 异常不崩溃', async () => {
    const env = setupBrowserEnv({ systemDark: false, stored: 'invalid', staleDomTheme: 'light' })
    const { theme, mode, nextMode, toggle, setMode } = useTheme()
    expect(mode.value).toBe('system')
    expect('theme' in env.dataset).toBe(false)

    // 切过 dark → light → system 回到跟随系统时清理覆盖
    toggle()
    expect([mode.value, env.store.get(KEY), env.dataset.theme]).toEqual(['dark', 'dark', 'dark'])
    toggle()
    expect(mode.value).toBe('light')
    toggle()
    expect(mode.value).toBe('system')
    expect(env.store.has(KEY)).toBe(false)
    expect('theme' in env.dataset).toBe(false)

    // system 模式跟随系统变更并触发 watch；显式锁定后保持不变但更新 nextMode
    const seen: Theme[] = []
    const stop = watch(theme, (t) => seen.push(t))
    env.emitSystemDark(true)
    await Promise.resolve()
    expect([theme.value, seen]).toEqual(['dark', ['dark']])

    setMode('dark')
    env.emitSystemDark(false)
    await Promise.resolve()
    expect([theme.value, nextMode.value, seen]).toEqual(['dark', 'light', ['dark']])
    stop()

    // localStorage 抛错时内存态与 DOM 仍正常工作
    resetTheme()
    const blocked = setupBrowserEnv({ systemDark: false, throwingStorage: true })
    const t2 = useTheme()
    expect(() => t2.toggle()).not.toThrow()
    expect([t2.theme.value, blocked.dataset.theme]).toEqual(['dark', 'dark'])
  })
})
