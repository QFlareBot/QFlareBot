import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchFrameworkRelease, FRAMEWORK_RELEASES_URL, hasFrameworkUpdate } from './frameworkRelease.js'

describe('框架版本比较', () => {
  it.each([
    ['0.8.9', '0.8.10', true],
    ['0.9.3', '0.10.0', true],
    ['0.8.0-beta.1', '0.8.0', true],
    ['0.8.0+local', '0.8.0', false],
    ['0.9.0-beta.1', '0.8.0', false],
    ['dev', '0.8.0', null],
    ['0.8.0', '0.9.0-beta.1', null],
  ])('当前 %s，上游 %s → %s', (current, latest, expected) => {
    expect(hasFrameworkUpdate(current, latest)).toBe(expected)
  })
})

describe('读取正式版', () => {
  const release = {
    version: '0.8.0',
    publishedAt: '2026-11-27T06:01:00Z',
    url: `${FRAMEWORK_RELEASES_URL}/tag/v0.8.0`,
    summary: '发布摘要',
  }
  afterEach(() => vi.unstubAllGlobals())

  it('从文档站读取发布信息', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(release))
    vi.stubGlobal('fetch', fetch)
    await expect(fetchFrameworkRelease()).resolves.toEqual(release)
    expect(fetch).toHaveBeenCalledWith('https://qflarebot.github.io/latest.json', expect.objectContaining({ credentials: 'omit' }))
  })

  it.each([null, { ...release, url: 'https://example.com/releases' }, { ...release, publishedAt: '' }])(
    '拒绝无效的发布信息 %j',
    async (data) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(data)))
      await expect(fetchFrameworkRelease()).rejects.toThrow('框架版本信息格式不对')
    },
  )
})
