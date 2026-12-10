import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, nextTick } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { api } from '../api/client.js'
import type { Snapshot, Status } from '../api/types.js'
import ConfirmHost from '../components/ConfirmHost.vue'
import { useConfirmHost } from '../composables/useConfirm.js'
import { resetStatus } from '../composables/useStatus.js'
import SettingsPage from './SettingsPage.vue'

const STATUS_FIXTURE: Status = {
  ok: true,
  runtime: '0.9.0',
  projection: null,
  bot: null,
  webhookPath: '/webhook',
  bindings: { kv: true, d1: true, r2: false },
  snapshot: { revision: 1, safeMode: false, logContent: false },
  stats: null,
  plugins: [],
}

const SNAPSHOT_FIXTURE: Snapshot = {
  revision: 1,
  plugins: {},
  admins: ['openid-admin-1'],
  permissionDeniedReply: '无权限执行该命令',
}

const TestApp = defineComponent({
  components: { ConfirmHost, RouterView },
  template: '<RouterView /><ConfirmHost />',
})

let wrapper: VueWrapper | null = null

afterEach(() => {
  useConfirmHost().settle(null)
  wrapper?.unmount()
  wrapper = null
  resetStatus()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('SettingsPage', () => {
  it('在 ?section=permission 修改未保存内容后切向 ?section=runtime 会弹出确认框，取消后留在原分区并保留输入值', async () => {
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'snapshot').mockResolvedValue({ ok: true, snapshot: SNAPSHOT_FIXTURE })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/settings', component: SettingsPage }],
    })
    await router.push('/settings?section=permission')
    await router.isReady()

    wrapper = mount(TestApp, {
      global: { plugins: [router] },
      attachTo: document.body,
    })
    await flushPromises()

    const denyInput = wrapper.get<HTMLInputElement>('#deny-reply')
    expect(denyInput.element.value).toBe('无权限执行该命令')

    await denyInput.setValue('仅管理员可用')
    expect(denyInput.element.value).toBe('仅管理员可用')

    // 点击「运行」页签，触发 ?section=runtime 切换并走 onBeforeRouteUpdate 守卫
    const runtimeTab = wrapper.findAll('button[role="tab"]').find((b) => b.text().includes('运行'))!
    await runtimeTab.trigger('click')
    await nextTick()
    await flushPromises()

    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('有修改还没保存')

    const stayBtn = [...dialog!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('留下'))!
    stayBtn.click()
    await flushPromises()

    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(router.currentRoute.value.query.section).toBe('permission')
    expect(wrapper.get<HTMLInputElement>('#deny-reply').element.value).toBe('仅管理员可用')
  })

  it('在 ?section=bot 修改未保存凭证后，规范化到 /settings 不误弹，切向 ?section=runtime 会拦截', async () => {
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'savedBots').mockResolvedValue({ ok: true, bots: [] })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/settings', component: SettingsPage }],
    })
    await router.push('/settings?section=bot')
    await router.isReady()

    wrapper = mount(TestApp, {
      global: { plugins: [router] },
      attachTo: document.body,
    })
    await flushPromises()

    const appIdInput = wrapper.get<HTMLInputElement>('#appid')
    await appIdInput.setValue('102030405')
    expect(wrapper.text()).toContain('未保存')

    // ?section=bot -> /settings（同属默认 bot 分区）：直接放行，不弹确认框且保留草稿
    await router.push('/settings')
    await flushPromises()
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(router.currentRoute.value.query.section).toBeUndefined()
    expect(wrapper.get<HTMLInputElement>('#appid').element.value).toBe('102030405')

    // 回到 ?section=bot 后再切到 ?section=runtime：真正跨分区，必须拦截
    await router.push('/settings?section=bot')
    await flushPromises()
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()

    const runtimeTab = wrapper.findAll('button[role="tab"]').find((b) => b.text().includes('运行'))!
    await runtimeTab.trigger('click')
    await nextTick()
    await flushPromises()

    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('有修改还没保存')

    const stayBtn = [...dialog!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('留下'))!
    stayBtn.click()
    await flushPromises()

    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(router.currentRoute.value.query.section).toBe('bot')
    expect(wrapper.get<HTMLInputElement>('#appid').element.value).toBe('102030405')
  })
})
