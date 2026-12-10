import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { api } from '../../api/client.js'
import type { ManagedPluginsResult, Status } from '../../api/types.js'
import { resetStatus } from '../../composables/useStatus.js'
import { fetchCatalog, type CatalogPlugin } from '../../lib/catalog.js'
import CatalogItem from './CatalogItem.vue'
import MarketCatalog from './MarketCatalog.vue'

vi.mock('../../lib/catalog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/catalog.js')>()
  return { ...actual, fetchCatalog: vi.fn() }
})

const STATUS_FIXTURE: Status = {
  ok: true,
  runtime: '0.9.0',
  projection: null,
  bot: null,
  webhookPath: '/webhook',
  bindings: { kv: true, d1: true, r2: false },
  snapshot: { revision: 1, safeMode: false, logContent: false },
  stats: null,
  services: [],
  plugins: [],
}

const MANAGED_FIXTURE: ManagedPluginsResult = {
  ok: true,
  hash: 'h0',
  liveHash: 'h0',
  inSync: true,
  building: false,
  plugins: [],
  removing: [],
}

const CATALOG_FIXTURE: CatalogPlugin[] = [
  { name: 'weather', displayName: '天气查询', repo: 'QFlareBot/plugin-weather', description: '查实时天气', version: '1.2.0', tags: ['工具'] },
  { name: 'checkin', displayName: '每日签到', repo: 'QFlareBot/plugin-checkin', description: '群聊积分签到', version: '0.4.0', tags: ['互动'] },
]

let wrapper: VueWrapper | null = null

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  resetStatus()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('MarketCatalog', () => {
  it('目录拉取失败时展示错误空态与重试按钮，点击重试后重新加载并显示插件列表', async () => {
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'managedPlugins').mockResolvedValue(MANAGED_FIXTURE)
    const mockedFetch = vi.mocked(fetchCatalog)
    mockedFetch.mockRejectedValueOnce(new Error('上游超时')).mockResolvedValueOnce(CATALOG_FIXTURE)

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/market', component: { template: '<div />' } }],
    })
    await router.push('/market')
    await router.isReady()

    wrapper = mount(MarketCatalog, { global: { plugins: [router] } })
    await flushPromises()

    expect(wrapper.text()).toContain('读不到插件目录')
    expect(wrapper.text()).toContain('上游超时')
    expect(wrapper.findAllComponents(CatalogItem)).toHaveLength(0)

    const retryBtn = wrapper.findAll('button').find((b) => b.text().trim() === '重试')!
    expect(retryBtn).toBeDefined()

    await retryBtn.trigger('click')
    await flushPromises()

    expect(mockedFetch).toHaveBeenCalledTimes(2)
    expect(wrapper.findAllComponents(CatalogItem)).toHaveLength(2)
    expect(wrapper.text()).toContain('天气查询')
    expect(wrapper.text()).toContain('每日签到')
  })
})
