import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, nextTick } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { api, ApiError, session } from '../api/client.js'
import type { Snapshot, Status } from '../api/types.js'
import ConfirmHost from '../components/ConfirmHost.vue'
import PermissionSection from '../components/settings/PermissionSection.vue'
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
  it('别处改过管理员时只重试回复文案，后续改管理员使用保存后的版本', async () => {
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    const latest = { ...SNAPSHOT_FIXTURE, revision: 2, admins: ['admin-2'] }
    vi.spyOn(api, 'snapshot')
      .mockResolvedValueOnce({ ok: true, snapshot: SNAPSHOT_FIXTURE })
      .mockResolvedValueOnce({ ok: true, snapshot: latest })
    const patch = vi.spyOn(api, 'patchSettings')
      .mockRejectedValueOnce(new ApiError(409, '快照已被修改'))
      .mockResolvedValueOnce({ ok: true, snapshot: { ...latest, revision: 3, permissionDeniedReply: undefined } })
      .mockResolvedValueOnce({ ok: true, snapshot: { revision: 4, plugins: {}, admins: ['admin-3'] } })
    wrapper = mount(PermissionSection)
    await flushPromises()
    await wrapper.get('#deny-reply').setValue('')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(patch.mock.calls).toEqual([
      [{ expectedRevision: 1, permissionDeniedReply: null }],
      [{ expectedRevision: 2, permissionDeniedReply: null }],
    ])
    expect(wrapper.get<HTMLInputElement>('#admins').element.value).toBe('admin-2')
    expect(wrapper.text()).not.toContain('未保存')
    await wrapper.get('#admins').setValue('admin-3')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(patch).toHaveBeenLastCalledWith({ expectedRevision: 3, admins: ['admin-3'] })
  })

  it.each(['直接撤销', '重试后撤销', '输入远端值'])('保存回复途中才编辑名单，%s', async (mode) => {
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    const pending = deferred<{ ok: true; snapshot: Snapshot }>()
    const other = { ...SNAPSHOT_FIXTURE, revision: 2, admins: ['other'] }
    const latest = { ...other, revision: 3, permissionDeniedReply: '拒绝' }
    vi.spyOn(api, 'snapshot')
      .mockResolvedValueOnce({ ok: true, snapshot: SNAPSHOT_FIXTURE })
      .mockResolvedValueOnce({ ok: true, snapshot: other })
      .mockResolvedValueOnce({ ok: true, snapshot: latest })
    const conflict = new ApiError(409, '快照已被修改')
    const patch = vi.spyOn(api, 'patchSettings')
      .mockRejectedValueOnce(conflict)
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(conflict)
    wrapper = mount(PermissionSection)
    await flushPromises()
    await wrapper.get('#deny-reply').setValue('拒绝')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await wrapper.get('#admins').setValue(mode === '输入远端值' ? 'other' : 'draft')
    pending.resolve({ ok: true, snapshot: latest })
    await flushPromises()
    if (mode === '输入远端值') {
      expect(wrapper.text()).not.toContain('未保存')
      await wrapper.get('#admins').setValue('openid-admin-1')
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      expect(patch).toHaveBeenLastCalledWith({ expectedRevision: 3, admins: ['openid-admin-1'] })
      return
    }
    if (mode === '重试后撤销') {
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      expect(patch).toHaveBeenCalledTimes(3)
      expect(patch).toHaveBeenLastCalledWith({ expectedRevision: 1, admins: ['draft'] })
    }
    expect(wrapper.get<HTMLInputElement>('#admins').element.value).toBe('draft')
    expect(wrapper.text()).toContain('未保存')
    await wrapper.findAll('button').find((b) => b.text() === '撤销修改')!.trigger('click')
    expect(wrapper.get<HTMLInputElement>('#admins').element.value).toBe('other')
    expect(wrapper.get<HTMLInputElement>('#deny-reply').element.value).toBe('拒绝')
    expect(wrapper.text()).not.toContain('未保存')
  })

  async function conflictOn(field: string) {
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    const latest = field === '#admins'
      ? { ...SNAPSHOT_FIXTURE, revision: 2, admins: ['other'] }
      : { ...SNAPSHOT_FIXTURE, revision: 2, permissionDeniedReply: '仅管理员' }
    vi.spyOn(api, 'snapshot')
      .mockResolvedValueOnce({ ok: true, snapshot: SNAPSHOT_FIXTURE })
      .mockResolvedValue({ ok: true, snapshot: latest })
    const patch = vi.spyOn(api, 'patchSettings').mockRejectedValueOnce(new ApiError(409, '快照已被修改'))
    wrapper = mount(PermissionSection)
    await flushPromises()
    await wrapper.get(field).setValue('draft')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(patch).toHaveBeenCalledTimes(1)
    expect(wrapper.get<HTMLInputElement>(field).element.value).toBe('draft')
    expect(wrapper.text()).toContain('未保存')
    return { form: wrapper, patch, latest }
  }

  it('两页都改管理员时保留本页草稿，不自动覆盖另一页的保存', async () => {
    const { form } = await conflictOn('#admins')
    await form.findAll('button').find((b) => b.text() === '撤销修改')!.trigger('click')
    expect(form.get<HTMLInputElement>('#admins').element.value).toBe('other')
    expect(form.text()).not.toContain('未保存')
  })

  it.each([
    ['#admins', 'openid-admin-1', 'other'],
    ['#deny-reply', '无权限执行该命令', '仅管理员'],
  ])('冲突后把 %s 手动改回旧值仍可撤销，不提交空补丁', async (field, initial, remote) => {
    const { form, patch } = await conflictOn(field)
    await form.get(field).setValue(initial)
    expect(form.text()).toContain('未保存')
    expect(form.get<HTMLButtonElement>('button[type="submit"]').element.disabled).toBe(true)
    await form.get('form').trigger('submit')
    expect(patch).toHaveBeenCalledTimes(1)
    await form.findAll('button').find((b) => b.text() === '撤销修改')!.trigger('click')
    expect(form.get<HTMLInputElement>(field).element.value).toBe(remote)
    expect(form.text()).not.toContain('未保存')
  })

  it('冲突后手动恢复旧名单，再改回复只合并回复，保留异地更新', async () => {
    const { form, patch, latest } = await conflictOn('#admins')
    patch.mockRejectedValueOnce(new ApiError(409, '快照已被修改'))
      .mockResolvedValueOnce({ ok: true, snapshot: { ...latest, revision: 3, permissionDeniedReply: '新回复' } })
    await form.get('#admins').setValue('openid-admin-1')
    await form.get('#deny-reply').setValue('新回复')
    await form.get('form').trigger('submit')
    await flushPromises()
    expect(patch).toHaveBeenLastCalledWith({ expectedRevision: 2, permissionDeniedReply: '新回复' })
    expect(form.get<HTMLInputElement>('#admins').element.value).toBe('other')
    expect(form.text()).not.toContain('未保存')
  })

  it.each([['#admins', 'other'], ['#deny-reply', '仅管理员']])('冲突后连续输入经过远端值，%s 仍按原版本保存', async (field, remote) => {
    const { form, patch } = await conflictOn(field)
    patch.mockRejectedValueOnce(new ApiError(409, '快照已被修改'))
    const input = form.get<HTMLInputElement>(field)
    await input.trigger('focusin')
    await input.setValue(remote)
    await input.setValue(remote + '2')
    await form.get('form').trigger('submit')
    await flushPromises()
    expect(patch).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 1 }))
    expect(input.element.value).toBe(remote + '2')
  })

  it('冲突后手动对齐远端名单，重新聚焦编辑时以远端版本为准', async () => {
    const { form, patch } = await conflictOn('#admins')
    patch.mockResolvedValueOnce({ ok: true, snapshot: { ...SNAPSHOT_FIXTURE, revision: 3 } })
    await form.get('#admins').setValue('other')
    expect(form.text()).not.toContain('未保存')
    await form.get('#admins').trigger('focusin')
    await form.get('#admins').setValue('openid-admin-1')
    await form.get('form').trigger('submit')
    await flushPromises()
    expect(patch).toHaveBeenLastCalledWith({ expectedRevision: 2, admins: ['openid-admin-1'] })
    expect(form.text()).not.toContain('未保存')
  })

  it('权限保存重试期间改回远端值，切页仍需确认，取消后保留草稿', async () => {
    const remote = { ...SNAPSHOT_FIXTURE, revision: 2, admins: [] }
    const pending = deferred<{ ok: true; snapshot: Snapshot }>()
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'snapshot')
      .mockResolvedValueOnce({ ok: true, snapshot: SNAPSHOT_FIXTURE })
      .mockResolvedValueOnce({ ok: true, snapshot: remote })
    vi.spyOn(api, 'patchSettings')
      .mockRejectedValueOnce(new ApiError(409, '快照已被修改'))
      .mockReturnValueOnce(pending.promise)
    const router = createTestRouter()
    await router.push('/settings?section=permission')
    wrapper = mount(ShellTestApp, { global: { plugins: [router] } })
    await flushPromises()
    await wrapper.get('#deny-reply').setValue('拒绝')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await wrapper.get('#admins').setValue('')
    await wrapper.get('#deny-reply').setValue(SNAPSHOT_FIXTURE.permissionDeniedReply)
    const nav = router.push('/plugins')
    await flushPromises()
    expect(useConfirmHost().pending.value).toBeTruthy()
    useConfirmHost().settle(null)
    await nav
    pending.resolve({ ok: true, snapshot: { ...remote, revision: 3, permissionDeniedReply: '拒绝' } })
    await flushPromises()
    expect(wrapper.get<HTMLInputElement>('#deny-reply').element.value).toBe(SNAPSHOT_FIXTURE.permissionDeniedReply)
    expect(wrapper.text()).toContain('未保存')
  })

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
