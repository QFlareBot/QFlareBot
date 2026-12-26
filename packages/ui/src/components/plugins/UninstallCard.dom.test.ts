import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { api } from '../../api/client.js'
import type { PluginInfo, Status, UninstallResult } from '../../api/types.js'
import { useConfirmHost } from '../../composables/useConfirm.js'
import { resetStatus } from '../../composables/useStatus.js'
import { useToast } from '../../composables/useToast.js'
import ConfirmHost from '../ConfirmHost.vue'
import UninstallCard from './UninstallCard.vue'

const PLUGIN_FIXTURE: PluginInfo = {
  name: 'demo',
  version: '1.0.0',
  displayName: '示例插件',
  description: '',
  enabled: true,
  priority: 0,
  groups: null,
  config: null,
  configSchema: null,
  permissions: [],
  error: null,
  installed: true,
  origin: { from: 'd1', source: 'git:me/demo@aaaaaaa' },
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
}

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

let hostWrapper: VueWrapper | null = null
let cardWrapper: VueWrapper | null = null

async function mountUninstallCard() {
  vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/plugins/demo', component: { template: '<div />' } },
      { path: '/plugins', component: { template: '<div />' } },
    ],
  })
  await router.push('/plugins/demo')
  await router.isReady()
  hostWrapper = mount(ConfirmHost, { attachTo: document.body })
  cardWrapper = mount(UninstallCard, {
    props: { plugin: PLUGIN_FIXTURE },
    global: { plugins: [router] },
    attachTo: document.body,
  })
  return { router, card: cardWrapper }
}

afterEach(() => {
  useConfirmHost().settle(null)
  cardWrapper?.unmount()
  hostWrapper?.unmount()
  cardWrapper = null
  hostWrapper = null
  resetStatus()
  const { toasts, dismiss } = useToast()
  for (const t of [...toasts.value]) dismiss(t.id)
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('UninstallCard', () => {
  it('勾选清空数据时不能暂存，取消勾选后暂存请求不带 purge', async () => {
    const res: UninstallResult = {
      ok: true,
      removed: { name: 'demo', version: '1.0.0', source: 'git:me/demo@aaaaaaa' },
      build: { skipped: true, reason: '未触发构建' },
      data: { purged: false, hook: 'ok' },
    }
    const uninstallSpy = vi.spyOn(api, 'uninstallPlugin').mockResolvedValue(res)

    const { router, card } = await mountUninstallCard()
    await card.findAll('button').find((b) => b.text() === '卸载插件')!.trigger('click')
    await flushPromises()

    const checkbox = document.body.querySelector<HTMLInputElement>('[role="alertdialog"] input[type="checkbox"]')!
    checkbox.click()
    await flushPromises()
    const stageBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === '仅暂存，稍后构建')!
    expect(stageBtn.disabled).toBe(true)
    stageBtn.click()
    await flushPromises()
    expect(uninstallSpy).not.toHaveBeenCalled()
    checkbox.click()
    await flushPromises()
    expect(stageBtn.disabled).toBe(false)
    stageBtn.click()
    await flushPromises()

    expect(uninstallSpy).toHaveBeenCalledWith('demo', { build: false })
    expect(useToast().toasts.value.some((t) => t.message.includes('demo 已暂存卸载'))).toBe(true)
    expect(router.currentRoute.value.path).toBe('/plugins')
  })

  it.each([false, true])('点「卸载并重建」遵循清理选择 purge=%s', async (purge) => {
    const res: UninstallResult = {
      ok: true,
      removed: { name: 'demo', version: '1.0.0', source: 'git:me/demo@aaaaaaa' },
      build: { buildUuid: 'b-1' },
      data: { purged: purge, hook: 'none' },
    }
    const uninstallSpy = vi.spyOn(api, 'uninstallPlugin').mockResolvedValue(res)

    const { router, card } = await mountUninstallCard()
    await card.findAll('button').find((b) => b.text() === '卸载插件')!.trigger('click')
    await flushPromises()

    if (purge) {
      document.body.querySelector<HTMLInputElement>('[role="alertdialog"] input[type="checkbox"]')!.click()
      await flushPromises()
    }
    const confirmBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === '卸载并重建')!
    confirmBtn.click()
    await flushPromises()

    expect(uninstallSpy).toHaveBeenCalledWith('demo', { purge })
    expect(useToast().toasts.value.some((t) => t.message.includes('demo 已卸载，已触发构建'))).toBe(true)
    expect(router.currentRoute.value.path).toBe('/plugins')
  })

  it('危险确认框默认聚焦「取消」；暂存移除内置覆盖时提示无需构建，并透出 hook 失败与 warnings', async () => {
    const res: UninstallResult = {
      ok: true,
      removed: { name: 'demo', version: '1.0.0', source: 'git:me/demo@aaaaaaa' },
      build: { skipped: true, reason: '插件清单已与线上部署一致，不需要构建' },
      warnings: ['线上跑的是同名的仓库内置插件 demo'],
      data: { purged: false, hook: 'failed', hookError: 'cleanup boom', liveIsBuiltin: true },
    }
    vi.spyOn(api, 'uninstallPlugin').mockResolvedValue(res)

    const { card } = await mountUninstallCard()
    await card.findAll('button').find((b) => b.text() === '卸载插件')!.trigger('click')
    await flushPromises()

    const dialogButtons = [...document.body.querySelectorAll('[role="alertdialog"] button')]
    const cancelBtn = dialogButtons.find((b) => b.textContent?.trim() === '取消')!
    const confirmBtn = dialogButtons.find((b) => b.textContent?.trim() === '卸载并重建')!
    const stageBtn = dialogButtons.find((b) => b.textContent?.trim() === '仅暂存，稍后构建')!
    expect(cancelBtn.hasAttribute('data-autofocus')).toBe(true)
    expect(confirmBtn.hasAttribute('data-autofocus')).toBe(false)
    expect(document.body.textContent).toContain('仅暂存请取消勾选')

    stageBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()

    const messages = useToast().toasts.value.map((t) => t.message)
    expect(messages.some((m) => m.includes('已暂存卸载') && m.includes('cleanup boom'))).toBe(true)
    expect(messages.some((m) => m.includes('demo 已移除未上线的覆盖') && m.includes('不需要构建'))).toBe(true)
    expect(messages.some((m) => m.includes('提醒：线上跑的是同名的仓库内置插件 demo'))).toBe(true)
  })

  it('暂存移除内置覆盖且另有未构建改动（返回 BUILD_DEFERRED）时展示友好文案，不泄露原始 POST /admin/builds 提示', async () => {
    const res: UninstallResult = {
      ok: true,
      removed: { name: 'demo', version: '1.0.0', source: 'git:me/demo@aaaaaaa' },
      build: { skipped: true, reason: '按请求暂不构建：改完之后调一次 POST /admin/builds' },
      data: { purged: false, hook: 'none', liveIsBuiltin: true },
    }
    vi.spyOn(api, 'uninstallPlugin').mockResolvedValue(res)

    const { card } = await mountUninstallCard()
    await card.findAll('button').find((b) => b.text() === '卸载插件')!.trigger('click')
    await flushPromises()

    const stageBtn = [...document.body.querySelectorAll('[role="alertdialog"] button')].find(
      (b) => b.textContent?.trim() === '仅暂存，稍后构建',
    )!
    stageBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()

    const messages = useToast().toasts.value.map((t) => t.message)
    expect(messages).toContain('demo 已移除未上线的覆盖，内置版本继续运行')
    expect(messages.some((m) => m.includes('POST /admin/builds'))).toBe(false)
  })
})
