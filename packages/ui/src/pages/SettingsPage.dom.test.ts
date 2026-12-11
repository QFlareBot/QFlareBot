import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, nextTick } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { api, session } from '../api/client.js'
import type { Snapshot, Status } from '../api/types.js'
import ConfirmHost from '../components/ConfirmHost.vue'
import SidePanel from '../components/shell/SidePanel.vue'
import { useAuth } from '../composables/useAuth.js'
import { useConfirmHost } from '../composables/useConfirm.js'
import { resetStatus, useStatus } from '../composables/useStatus.js'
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

const ShellTestApp = defineComponent({
  components: { ConfirmHost, RouterView, SidePanel },
  template: '<SidePanel :update-available="false" /><RouterView /><ConfirmHost />',
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function createTestRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/login', component: { template: '<div id="login-view" />' }, meta: { public: true } },
      { path: '/plugins', component: { template: '<div />' } },
      { path: '/storage', component: { template: '<div />' } },
      { path: '/debug', component: { template: '<div />' } },
      { path: '/settings', component: SettingsPage },
    ],
  })
}

let wrapper: VueWrapper | null = null

afterEach(() => {
  useConfirmHost().settle(null)
  wrapper?.unmount()
  wrapper = null
  useAuth().logout()
  resetStatus()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('SettingsPage', () => {
  it('有未保存修改时点击退出登录：取消保持登录态与草稿完整，确认后清空会话并跳到 /login', async () => {
    vi.spyOn(api, 'login').mockResolvedValueOnce({ ok: true, session: 'sess-1' })
    await useAuth().login('admin-secret')
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'snapshot').mockResolvedValue({ ok: true, snapshot: SNAPSHOT_FIXTURE })

    const router = createTestRouter()
    await router.push('/settings?section=permission')
    await router.isReady()
    wrapper = mount(ShellTestApp, { global: { plugins: [router] }, attachTo: document.body })
    await flushPromises()

    await wrapper.get<HTMLInputElement>('#deny-reply').setValue('修改后未保存')
    await wrapper.get('button[aria-label="退出登录"]').trigger('click')
    await flushPromises()

    // 弹窗打开期间登录态和全局 status 尚未被清空
    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    expect(dialog).not.toBeNull()
    expect(useAuth().loggedIn.value).toBe(true)
    expect(useStatus().status.value).not.toBeNull()

    // 取消按钮（第一个按钮）：留在原页、草稿完整
    const [stayBtn] = [...dialog.querySelectorAll<HTMLButtonElement>('button')]
    stayBtn!.click()
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/settings?section=permission')
    expect(session.get()).toBe('sess-1')
    expect(wrapper.get<HTMLInputElement>('#deny-reply').element.value).toBe('修改后未保存')

    // 再次退出并确认（最后一个按钮）：清空状态并跳转 /login
    await wrapper.get('button[aria-label="退出登录"]').trigger('click')
    await flushPromises()
    const leaveDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    const btns = [...leaveDialog.querySelectorAll<HTMLButtonElement>('button')]
    btns[btns.length - 1]!.click()
    await flushPromises()

    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(router.currentRoute.value.path).toBe('/login')
    expect(useAuth().loggedIn.value).toBe(false)
    expect(session.get()).toBeNull()
    expect(useStatus().status.value).toBeNull()
  })

  it('保存进行中继续编辑公开地址（含非法 URL）或权限回复，完成后不会覆盖在途草稿', async () => {
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'snapshot').mockResolvedValue({
      ok: true,
      snapshot: { ...SNAPSHOT_FIXTURE, commandPrefixes: ['/'], publicUrl: '' },
    })

    const urlSave = deferred<{ ok: true; snapshot: Snapshot }>()
    const permSave = deferred<{ ok: true; snapshot: Snapshot }>()
    vi.spyOn(api, 'patchSettings')
      .mockReturnValueOnce(urlSave.promise)
      .mockReturnValueOnce(permSave.promise)

    const router = createTestRouter()
    await router.push('/settings?section=runtime')
    await router.isReady()
    wrapper = mount(ShellTestApp, { global: { plugins: [router] }, attachTo: document.body })
    await flushPromises()

    // RuntimeSection：保存中把公开地址改成非法值（normalized === null），响应回来不得写 null 或覆盖草稿
    const urlInput = wrapper.get<HTMLInputElement>('#public-url')
    const urlForm = urlInput.element.closest('form')!
    await urlInput.setValue('https://a.example.com/')
    urlForm.dispatchEvent(new Event('submit', { cancelable: true }))
    await nextTick()
    await urlInput.setValue('not-a-url')

    urlSave.resolve({ ok: true, snapshot: { ...SNAPSHOT_FIXTURE, publicUrl: 'https://a.example.com' } })
    await flushPromises()
    expect(urlInput.element.value).toBe('not-a-url')
    expect(urlForm.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false)

    // PermissionSection：保存中继续改写文案，响应回来保持在途草稿
    const nav = router.push('/settings?section=permission')
    await nextTick()
    await flushPromises()
    const leaveDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    expect(leaveDialog).not.toBeNull()
    const btns = [...leaveDialog!.querySelectorAll<HTMLButtonElement>('button')]
    btns[btns.length - 1]!.click()
    await nav
    await flushPromises()

    const denyInput = wrapper.get<HTMLInputElement>('#deny-reply')
    await denyInput.setValue('  仅管理员  ')
    await wrapper.get('form').trigger('submit')
    await nextTick()
    await denyInput.setValue('仅超级管理员')

    permSave.resolve({
      ok: true,
      snapshot: { ...SNAPSHOT_FIXTURE, admins: ['openid-admin-1'], permissionDeniedReply: '仅管理员' },
    })
    await flushPromises()
    expect(wrapper.get<HTMLInputElement>('#deny-reply').element.value).toBe('仅超级管理员')
    expect(wrapper.text()).toContain('未保存')
  })
})
