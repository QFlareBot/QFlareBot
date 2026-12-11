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

const buildingManaged: ManagedPluginsResult = { ok: true, hash: 'a', liveHash: 'a', inSync: true, building: true, plugins: [], removing: [] }
const buildingRecord: InstallRecord = {
  id: '1', action: 'build', name: null, source: null, manifestHash: 'a',
  buildUuid: 'uuid-1', cfStatus: 'running', status: 'building', commitHash: null, error: null, ts: 1,
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('useBuildState', () => {
  it('builds 返回 syncError 后停止自动轮询', async () => {
    vi.useFakeTimers()
    vi.spyOn(api, 'managedPlugins').mockResolvedValue(buildingManaged)
    const buildsSpy = vi.spyOn(api, 'builds').mockResolvedValue({
      ok: true,
      builds: [buildingRecord],
      syncError: 'CF_BUILDS_TOKEN invalid',
    })

    const scope = effectScope()
    const state = scope.run(() => useBuildState())!
    await state.refreshManaged()
    await nextTick()

    await vi.advanceTimersByTimeAsync(5000)
    expect(buildsSpy).toHaveBeenCalledTimes(1)
    expect(state.buildsSyncError.value).toBe('CF_BUILDS_TOKEN invalid')

    await vi.advanceTimersByTimeAsync(30_000)
    expect(buildsSpy).toHaveBeenCalledTimes(1)
    scope.stop()
  })

  it('scope 销毁后忽略在途响应，不回写状态也不重排定时器', async () => {
    vi.useFakeTimers()
    let resolveManaged!: (res: ManagedPluginsResult) => void
    vi.spyOn(api, 'managedPlugins').mockImplementation(() => new Promise((r) => { resolveManaged = r }))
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
