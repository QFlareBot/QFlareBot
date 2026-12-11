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

  it('传 reuseInflight: true 时复用在途请求；默认调用始终发新请求且过期旧回包不会覆盖最新状态', async () => {
    let resolveFirst!: (res: ManagedPluginsResult) => void
    let resolveSecond!: (res: ManagedPluginsResult) => void
    const managedSpy = vi
      .spyOn(api, 'managedPlugins')
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r }))
      .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r }))

    const scope = effectScope()
    const state = scope.run(() => useBuildState())!

    // (a) reuseInflight: true 合并到在途请求（共 1 次请求）
    const p1 = state.refreshManaged()
    const p1Reused = state.refreshManaged({ reuseInflight: true })
    expect(managedSpy).toHaveBeenCalledTimes(1)

    // (b) 默认 refreshManaged()（变更后刷新）发起新请求（共 2 次请求）
    const p2 = state.refreshManaged()
    expect(managedSpy).toHaveBeenCalledTimes(2)

    // 新请求先回来，旧请求后回来：旧回包被序号守卫丢弃，不覆盖最新状态
    resolveSecond({ ...buildingManaged, hash: 'fresh', building: false })
    await p2
    expect(state.managed.value?.hash).toBe('fresh')

    resolveFirst({ ...buildingManaged, hash: 'stale', building: false })
    await Promise.all([p1, p1Reused])
    expect(state.managed.value?.hash).toBe('fresh')
    scope.stop()
  })
})
