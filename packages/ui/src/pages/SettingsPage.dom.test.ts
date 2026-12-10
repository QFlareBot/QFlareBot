import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, nextTick } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { api, session, setUnauthorizedHandler } from '../api/client.js'
import type { Snapshot, Status } from '../api/types.js'
import ConfirmHost from '../components/ConfirmHost.vue'
import SidePanel from '../components/shell/SidePanel.vue'
import { installAuthHandler, useAuth } from '../composables/useAuth.js'
import { useConfirm, useConfirmHost } from '../composables/useConfirm.js'
import { resetStatus, useStatus } from '../composables/useStatus.js'
import { bypassUnsavedGuard } from '../composables/useUnsavedGuard.js'
import PluginDetailPage from './PluginDetailPage.vue'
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

const ShellTestApp = defineComponent({
  components: { ConfirmHost, RouterView, SidePanel },
  template: '<SidePanel :update-available="false" /><RouterView /><ConfirmHost />',
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createShellRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/login', component: { template: '<div id="login-view">login</div>' }, meta: { public: true } },
      { path: '/plugins', component: { template: '<div />' } },
      { path: '/plugins/:name', component: PluginDetailPage },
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
  setUnauthorizedHandler(null)
  useAuth().logout()
  resetStatus()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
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

  it('已配置机器人（含 Worker Secret）且无编辑时，点击退出登录直接跳转 /login 不误弹未保存提示', async () => {
    for (const source of ['secret', 'kv'] as const) {
      vi.spyOn(api, 'login').mockResolvedValueOnce({ ok: true, session: `sess-${source}` })
      await useAuth().login('admin-secret')

      vi.spyOn(api, 'status').mockResolvedValue({
        ...STATUS_FIXTURE,
        bot: { appId: '102030405', source, name: 'ProdBot' },
      })
      vi.spyOn(api, 'savedBots').mockResolvedValue({ ok: true, bots: [] })

      const router = createShellRouter()
      await router.push('/settings')
      await router.isReady()

      wrapper = mount(ShellTestApp, {
        global: { plugins: [router] },
        attachTo: document.body,
      })
      await flushPromises()

      expect(wrapper.text()).not.toContain('未保存')
      await wrapper.get('button[aria-label="退出登录"]').trigger('click')
      await flushPromises()

      expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
      expect(router.currentRoute.value.path).toBe('/login')
      expect(useAuth().loggedIn.value).toBe(false)
      expect(session.get()).toBeNull()
      expect(useStatus().status.value).toBeNull()

      wrapper.unmount()
      wrapper = null
      resetStatus()
      vi.restoreAllMocks()
    }
  })

  it('SettingsPage 有未保存修改时点击退出登录：取消保持登录态与草稿完整，确认后退出并跳转 /login 且不重复弹窗', async () => {
    vi.spyOn(api, 'login').mockResolvedValueOnce({ ok: true, session: 'sess-1' })
    await useAuth().login('admin-secret')
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'snapshot').mockResolvedValue({ ok: true, snapshot: SNAPSHOT_FIXTURE })

    const router = createShellRouter()
    await router.push('/settings?section=permission')
    await router.isReady()

    wrapper = mount(ShellTestApp, {
      global: { plugins: [router] },
      attachTo: document.body,
    })
    await flushPromises()

    await wrapper.get<HTMLInputElement>('#deny-reply').setValue('修改后未保存')
    await wrapper.get('button[aria-label="退出登录"]').trigger('click')
    await nextTick()
    await flushPromises()

    // 弹窗打开期间登录态和全局 status 尚未被清空
    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('有修改还没保存')
    expect(useAuth().loggedIn.value).toBe(true)
    expect(useStatus().status.value).not.toBeNull()

    // 点「留下」：保持登录、停在原页、保留未保存修改
    const stayBtn = [...dialog!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('留下'))!
    stayBtn.click()
    await flushPromises()
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(router.currentRoute.value.fullPath).toBe('/settings?section=permission')
    expect(useAuth().loggedIn.value).toBe(true)
    expect(session.get()).toBe('sess-1')
    expect(useStatus().status.value).not.toBeNull()
    expect(wrapper.get<HTMLInputElement>('#deny-reply').element.value).toBe('修改后未保存')

    // 再次点击退出并点「不保存，离开」：清空登录态、跳转 /login、不再重复弹窗
    await wrapper.get('button[aria-label="退出登录"]').trigger('click')
    await nextTick()
    await flushPromises()
    const leaveDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    const leaveBtn = [...leaveDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('不保存，离开'))!
    leaveBtn.click()
    await flushPromises()

    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(router.currentRoute.value.path).toBe('/login')
    expect(useAuth().loggedIn.value).toBe(false)
    expect(session.get()).toBeNull()
    expect(useStatus().status.value).toBeNull()
  })

  it('PluginDetailPage 有未保存修改时点击退出登录会先弹窗确认，不会提前清空 status 静默卸载卡片', async () => {
    vi.spyOn(api, 'login').mockResolvedValueOnce({ ok: true, session: 'sess-plugin' })
    await useAuth().login('admin-secret')
    vi.spyOn(api, 'status').mockResolvedValue({
      ...STATUS_FIXTURE,
      plugins: [
        {
          name: 'demo',
          displayName: '演示插件',
          description: '',
          version: '1.0.0',
          enabled: true,
          priority: 0,
          groups: null,
          config: null,
          configSchema: null,
          permissions: [],
          error: null,
          installed: false,
          origin: null,
          removing: false,
          depends: [],
          services: [],
          dependents: [],
          commands: [],
          events: [],
          buttons: [],
          cron: [],
          routes: [],
          ui: null,
        },
      ],
    })

    const router = createShellRouter()
    await router.push('/plugins/demo')
    await router.isReady()

    wrapper = mount(ShellTestApp, {
      global: { plugins: [router] },
      attachTo: document.body,
    })
    await flushPromises()

    const priorityInput = wrapper.get<HTMLInputElement>('#priority')
    await priorityInput.setValue('10')
    expect(wrapper.text()).toContain('未保存')

    await wrapper.get('button[aria-label="退出登录"]').trigger('click')
    await nextTick()
    await flushPromises()

    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('有修改还没保存')

    const stayBtn = [...dialog!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('留下'))!
    stayBtn.click()
    await flushPromises()

    expect(router.currentRoute.value.path).toBe('/plugins/demo')
    expect(useAuth().loggedIn.value).toBe(true)
    expect(useStatus().status.value).not.toBeNull()
    expect(wrapper.get<HTMLInputElement>('#priority').element.value).toBe('10')

    await wrapper.get('button[aria-label="退出登录"]').trigger('click')
    await nextTick()
    await flushPromises()
    const leaveBtn = [...document.body.querySelector('[role="alertdialog"]')!.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('不保存，离开'),
    )!
    leaveBtn.click()
    await flushPromises()

    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(router.currentRoute.value.path).toBe('/login')
    expect(useAuth().loggedIn.value).toBe(false)
    expect(useStatus().status.value).toBeNull()
  })

  it('401 onUnauthorized 发生时即使 SettingsPage 存在未保存修改也直接跳回 /login，不会把用户困在已登出页面', async () => {
    vi.spyOn(api, 'login').mockResolvedValueOnce({ ok: true, session: 'sess-401' })
    await useAuth().login('admin-secret')
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'snapshot').mockResolvedValueOnce({ ok: true, snapshot: SNAPSHOT_FIXTURE })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/login', component: { template: '<div id="login-view">login</div>' }, meta: { public: true } },
        { path: '/settings', component: SettingsPage },
      ],
    })
    installAuthHandler(() => {
      if (router.currentRoute.value.path === '/login') return
      void bypassUnsavedGuard(() => router.replace({ path: '/login', query: { redirect: router.currentRoute.value.fullPath } }))
    })
    await router.push('/settings?section=permission')
    await router.isReady()

    wrapper = mount(TestApp, {
      global: { plugins: [router] },
      attachTo: document.body,
    })
    await flushPromises()

    await wrapper.get<HTMLInputElement>('#deny-reply').setValue('未保存修改')
    expect(wrapper.text()).toContain('未保存')

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } })),
    )
    await expect(api.events()).rejects.toMatchObject({ status: 401 })
    await flushPromises()

    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(router.currentRoute.value.path).toBe('/login')
    expect(router.currentRoute.value.query.redirect).toBe('/settings?section=permission')
    expect(useAuth().loggedIn.value).toBe(false)
    expect(session.get()).toBeNull()
    expect(useStatus().status.value).toBeNull()
  })

  it('确认对话框打开期间并发收到 401 时，关闭并结算确认框且干净跳转 /login 不残留弹窗', async () => {
    vi.spyOn(api, 'login').mockResolvedValueOnce({ ok: true, session: 'sess-401-a' })
    await useAuth().login('admin-secret')
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'snapshot').mockResolvedValue({ ok: true, snapshot: SNAPSHOT_FIXTURE })

    const router = createShellRouter()
    installAuthHandler(() => {
      if (router.currentRoute.value.path === '/login') return
      void bypassUnsavedGuard(() => router.replace({ path: '/login', query: { redirect: router.currentRoute.value.fullPath } }))
    })
    await router.push('/settings?section=permission')
    await router.isReady()

    wrapper = mount(ShellTestApp, {
      global: { plugins: [router] },
      attachTo: document.body,
    })
    await flushPromises()

    // 1) 在未保存修改页点击「退出登录」打开未保存确认框后，后台请求并发返回 401
    await wrapper.get<HTMLInputElement>('#deny-reply').setValue('未保存修改')
    await wrapper.get('button[aria-label="退出登录"]').trigger('click')
    await nextTick()
    await flushPromises()
    expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull()

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } })),
    )
    await expect(api.events()).rejects.toMatchObject({ status: 401 })
    await flushPromises()

    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(router.currentRoute.value.path).toBe('/login')
    expect(router.currentRoute.value.query.redirect).toBe('/settings?section=permission')
    expect(useAuth().loggedIn.value).toBe(false)
    expect(useStatus().status.value).toBeNull()

    // 2) 通过 useConfirm() 打开的普通确认框在 401 到达时应结算为 null 并关闭
    vi.spyOn(api, 'login').mockResolvedValueOnce({ ok: true, session: 'sess-401-b' })
    await useAuth().login('admin-secret')
    await router.push('/settings?section=permission')
    await flushPromises()

    const confirmPromise = useConfirm()({ title: '确认删除' })
    await nextTick()
    expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull()

    await expect(api.events()).rejects.toMatchObject({ status: 401 })
    await flushPromises()

    await expect(confirmPromise).resolves.toBeNull()
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(router.currentRoute.value.path).toBe('/login')
    expect(useAuth().loggedIn.value).toBe(false)
  })

  it('RuntimeSection 保存进行中继续编辑公开地址（含非法 URL）或命令前缀，完成后不会吞掉草稿也不会把 null 写进 ref', async () => {
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'snapshot').mockResolvedValue({
      ok: true,
      snapshot: { ...SNAPSHOT_FIXTURE, commandPrefixes: ['/'], publicUrl: '' },
    })

    const urlSave = deferred<{ ok: true; snapshot: Snapshot }>()
    const prefixSave = deferred<{ ok: true; snapshot: Snapshot }>()
    const patchSpy = vi
      .spyOn(api, 'patchSettings')
      .mockReturnValueOnce(urlSave.promise)
      .mockReturnValueOnce(prefixSave.promise)

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/settings', component: SettingsPage }],
    })
    await router.push('/settings?section=runtime')
    await router.isReady()

    wrapper = mount(TestApp, {
      global: { plugins: [router] },
      attachTo: document.body,
    })
    await flushPromises()

    const urlInput = wrapper.get<HTMLInputElement>('#public-url')
    const urlForm = urlInput.element.closest('form')!
    await urlInput.setValue('https://a.example.com/')
    urlForm.dispatchEvent(new Event('submit', { cancelable: true }))
    await nextTick()

    expect(patchSpy).toHaveBeenNthCalledWith(1, { publicUrl: 'https://a.example.com' })

    // 保存仍在途时输入非法 URL（normalized.value === null）
    await urlInput.setValue('not-a-url')

    urlSave.resolve({ ok: true, snapshot: { ...SNAPSHOT_FIXTURE, publicUrl: 'https://a.example.com' } })
    await flushPromises()

    // 草稿保留用户刚输入的字符串（绝不是 null，也没有被回写覆盖），且仍保持 dirty
    expect(urlInput.element.value).toBe('not-a-url')
    const urlSubmitBtn = urlForm.querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(urlSubmitBtn.disabled).toBe(false)

    // 命令前缀在途编辑同样不被吞掉
    const prefixInput = wrapper.get<HTMLInputElement>('#prefixes')
    const prefixForm = prefixInput.element.closest('form')!
    await prefixInput.setValue('/ !')
    prefixForm.dispatchEvent(new Event('submit', { cancelable: true }))
    await nextTick()

    expect(patchSpy).toHaveBeenNthCalledWith(2, { commandPrefixes: ['/', '!'] })

    await prefixInput.setValue('/ ! ?')
    prefixSave.resolve({ ok: true, snapshot: { ...SNAPSHOT_FIXTURE, commandPrefixes: ['/', '!'] } })
    await flushPromises()

    expect(prefixInput.element.value).toBe('/ ! ?')
    const prefixSubmitBtn = prefixForm.querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(prefixSubmitBtn.disabled).toBe(false)

    // 切换分区时仍能正常触发未保存提醒，说明公开地址与前缀都没有损坏内部状态
    const botTab = wrapper.findAll('button[role="tab"]').find((b) => b.text().includes('机器人'))!
    await botTab.trigger('click')
    await nextTick()
    await flushPromises()
    expect(document.body.querySelector('[role="alertdialog"]')?.textContent).toContain('有修改还没保存')
  })

  it('PermissionSection 保存进行中新增管理员或修改回复文案，完成后不会把在途编辑当成已保存', async () => {
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'snapshot').mockResolvedValue({ ok: true, snapshot: SNAPSHOT_FIXTURE })

    const saveDeferred = deferred<{ ok: true; snapshot: Snapshot }>()
    const patchSpy = vi.spyOn(api, 'patchSettings').mockReturnValueOnce(saveDeferred.promise)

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
    await denyInput.setValue('  仅管理员  ')
    await wrapper.get('form').trigger('submit')
    await nextTick()

    expect(patchSpy).toHaveBeenCalledWith({
      admins: ['openid-admin-1'],
      permissionDeniedReply: '仅管理员',
    })

    // 保存仍在途时添加一名新管理员并改写回复文案
    const addAdminBtn = wrapper.findAll('button').find((b) => b.text().includes('添加管理员'))!
    await addAdminBtn.trigger('click')
    await nextTick()
    const secondAdminInput = wrapper.get<HTMLInputElement>('input[aria-label="管理员 openid 第 2 条"]')
    await secondAdminInput.setValue('openid-admin-2')
    await denyInput.setValue('仅超级管理员')

    saveDeferred.resolve({
      ok: true,
      snapshot: { ...SNAPSHOT_FIXTURE, admins: ['openid-admin-1'], permissionDeniedReply: '仅管理员' },
    })
    await flushPromises()

    // 在途编辑完好保留且仍标为「未保存」
    expect(wrapper.text()).toContain('未保存')
    expect(wrapper.get<HTMLInputElement>('#deny-reply').element.value).toBe('仅超级管理员')
    expect(wrapper.get<HTMLInputElement>('input[aria-label="管理员 openid 第 2 条"]').element.value).toBe('openid-admin-2')

    // 点击「撤销修改」应回到真正已保存的那一版快照（不包含 openid-admin-2）
    const undoBtn = wrapper.findAll('button').find((b) => b.text().includes('撤销修改'))!
    await undoBtn.trigger('click')
    await nextTick()

    expect(wrapper.text()).not.toContain('未保存')
    expect(wrapper.get<HTMLInputElement>('#deny-reply').element.value).toBe('仅管理员')
    expect(wrapper.find('input[aria-label="管理员 openid 第 2 条"]').exists()).toBe(false)
  })
})
