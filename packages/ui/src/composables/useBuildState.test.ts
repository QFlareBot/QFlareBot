import { effectScope, nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import type { InstallRecord, ManagedPluginsResult } from '../api/types.js'
import { useBuildState } from './useBuildState.js'

vi.mock('vue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue')>()),
  onMounted: vi.fn(),
}))
vi.mock('./useStatus.js', () => ({ useStatus: () => ({ refresh: vi.fn() }) }))
vi.mock('./useToast.js', () => ({ useToast: () => ({ push: vi.fn() }) }))

function stubDocument(initial: DocumentVisibilityState = 'visible') {
  const listeners = new Map<string, Set<() => void>>()
  const doc = {
    visibilityState: initial,
    addEventListener: (name: string, fn: () => void) => {
      const set = listeners.get(name) ?? new Set()
      set.add(fn)
      listeners.set(name, set)
    },
    removeEventListener: (name: string, fn: () => void) => {
      listeners.get(name)?.delete(fn)
    },
    emitVisibility(next: DocumentVisibilityState) {
      doc.visibilityState = next
      for (const fn of listeners.get('visibilitychange') ?? []) fn()
    },
  }
  vi.stubGlobal('document', doc)
  return doc
}

const buildingManaged: ManagedPluginsResult = { ok: true, hash: 'a', liveHash: 'a', inSync: true, building: true, plugins: [], removing: [] }
const buildingRecord: InstallRecord = {
  id: '1',
  action: 'build',
  name: null,
  source: null,
  manifestHash: 'a',
  buildUuid: 'uuid-1',
  cfStatus: 'running',
  status: 'building',
  commitHash: null,
  error: null,
  ts: 1,
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('useBuildState', () => {
  it('串行轮询不重叠，切后台暂停，切回前台立刻拉取，且 syncError 时停止自动轮询', async () => {
    vi.useFakeTimers()
    const doc = stubDocument('visible')

    vi.spyOn(api, 'managedPlugins').mockResolvedValue(buildingManaged)
    let resolveSlowBuild!: () => void
    const buildsSpy = vi
      .spyOn(api, 'builds')
      // 第一次故意挂起超过 5 秒，验证串行轮询不会叠发第二个请求
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlowBuild = () => resolve({ ok: true, builds: [buildingRecord] })
          }),
      )
      // 切回前台触发第二次：返回 syncError，之后必须停止自动轮询
      .mockResolvedValueOnce({
        ok: true,
        builds: [buildingRecord],
        syncError: 'CF_BUILDS_TOKEN invalid',
      })

    const scope = effectScope()
    const state = scope.run(() => useBuildState())!

    await state.refreshManaged()
    await nextTick()
    expect(state.building.value).toBe(true)

    // 5 秒后发起第 1 次轮询
    await vi.advanceTimersByTimeAsync(5000)
    expect(buildsSpy).toHaveBeenCalledTimes(1)

    // 再过 15 秒，第 1 次仍在途，绝不会叠加第 2 次请求
    await vi.advanceTimersByTimeAsync(15_000)
    expect(buildsSpy).toHaveBeenCalledTimes(1)

    // 切到后台并让第 1 次返回：不应再安排定时器
    doc.emitVisibility('hidden')
    resolveSlowBuild()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(buildsSpy).toHaveBeenCalledTimes(1)

    // 切回前台：立刻拉取 1 次，拿到 syncError
    doc.emitVisibility('visible')
    await Promise.resolve()
    await Promise.resolve()
    expect(buildsSpy).toHaveBeenCalledTimes(2)
    expect(state.buildsSyncError.value).toBe('CF_BUILDS_TOKEN invalid')

    // 有 syncError 后继续推进时间，不再自动轰炸 /admin/builds
    await vi.advanceTimersByTimeAsync(30_000)
    expect(buildsSpy).toHaveBeenCalledTimes(2)

    scope.stop()
  })

  it('scope 销毁后忽略在途响应，不回写状态也不重排定时器', async () => {
    vi.useFakeTimers()
    stubDocument('visible')

    let resolveManaged!: (res: ManagedPluginsResult) => void
    vi.spyOn(api, 'managedPlugins').mockImplementation(
      () =>
        new Promise((r) => {
          resolveManaged = r
        }),
    )
    const buildsSpy = vi.spyOn(api, 'builds').mockResolvedValue({ ok: true, builds: [] })

    const scope = effectScope()
    const state = scope.run(() => useBuildState())!
    const pending = state.refreshManaged()
    scope.stop()

    resolveManaged(buildingManaged)
    await pending
    await nextTick()

    expect(state.managed.value).toBeNull()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(buildsSpy).not.toHaveBeenCalled()
  })
})
