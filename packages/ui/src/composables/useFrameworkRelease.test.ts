import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { useFrameworkRelease } from './useFrameworkRelease.js'

vi.mock('vue', async (importOriginal) => ({
  ...await importOriginal<typeof import('vue')>(),
  onMounted: vi.fn(),
}))

const release = {
  version: '0.8.0',
  publishedAt: '2026-11-27T06:01:46Z',
  url: 'https://github.com/QFlareBot/QFlareBot/releases/tag/v0.8.0',
  summary: '发布摘要',
}

afterEach(() => vi.unstubAllGlobals())

describe('检查框架更新', () => {
  it('首次检查失败时，上游版本未知', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 503 })))
    const state = useFrameworkRelease(ref('0.7.3'))

    await state.check()

    expect(state.release.value).toBeNull()
    expect(state.updateAvailable.value).toBeNull()
    expect(state.checking.value).toBe(false)
    expect(state.checkFailed.value).toBe(true)
  })

  it('刷新失败时保留上次的版本和摘要，重试成功后清掉失败状态', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn()
        .mockResolvedValueOnce(Response.json(release))
        .mockRejectedValueOnce(new Error('请求超时'))
        .mockResolvedValueOnce(Response.json({ ...release, summary: '更新后的摘要' })),
    )
    const state = useFrameworkRelease(ref('0.7.3'))

    await state.check()
    await state.check()

    expect(state.release.value).toEqual(release)
    expect(state.updateAvailable.value).toBe(true)
    expect(state.checkFailed.value).toBe(true)

    await state.check()

    expect(state.release.value?.summary).toBe('更新后的摘要')
    expect(state.checkFailed.value).toBe(false)
  })
})
