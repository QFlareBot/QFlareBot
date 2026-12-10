import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, nextTick } from 'vue'
import { api } from '../../api/client.js'
import type { PluginInfo } from '../../api/types.js'
import { useConfirmHost } from '../../composables/useConfirm.js'
import ConfirmHost from '../ConfirmHost.vue'
import QQPanelEditor from './QQPanelEditor.vue'

const PLUGINS_FIXTURE: PluginInfo[] = [
  {
    name: 'demo',
    version: '1.0.0',
    displayName: '示例插件',
    description: '演示用',
    enabled: true,
    priority: 0,
    groups: null,
    config: {},
    configSchema: null,
    permissions: [],
    error: null,
    installed: false,
    origin: null,
    removing: false,
    depends: [],
    services: [],
    dependents: [],
    commands: [{ name: 'ping', description: '测速' }],
    events: [],
    buttons: [],
    cron: [],
    routes: [],
    ui: null,
  },
]

const Host = defineComponent({
  components: { ConfirmHost, QQPanelEditor },
  props: { plugins: { type: Array as () => PluginInfo[], required: true } },
  template: '<QQPanelEditor :plugins="plugins" /><ConfirmHost />',
})

let wrapper: VueWrapper | null = null

afterEach(() => {
  useConfirmHost().settle(null)
  wrapper?.unmount()
  wrapper = null
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('QQPanelEditor', () => {
  it('编辑指令后从群聊切到单聊会二次确认：取消保留原场景与草稿，确认后再切换', async () => {
    const savedSpy = vi.spyOn(api, 'savedQQPanel').mockResolvedValue({ ok: true, persist: true, saved: null })

    wrapper = mount(Host, {
      props: { plugins: PLUGINS_FIXTURE },
      attachTo: document.body,
    })
    await flushPromises()
    expect(savedSpy).toHaveBeenCalledTimes(1)
    expect(savedSpy).toHaveBeenCalledWith('group')

    // 展开插件分组和指令行，修改描述以触发 dirty
    await wrapper.findAll('button').find((b) => b.text().includes('示例插件'))!.trigger('click')
    await wrapper.findAll('button').find((b) => b.text().includes('ping'))!.trigger('click')
    const descInput = wrapper.get<HTMLInputElement>('input[aria-label="指令描述 1"]')
    await descInput.setValue('检查延迟')
    expect(wrapper.text()).toContain('未保存')

    const groupTab = () => wrapper!.findAll('button[role="tab"]').find((b) => b.text().includes('群聊'))!
    const c2cTab = () => wrapper!.findAll('button[role="tab"]').find((b) => b.text().includes('单聊'))!

    // 切到单聊弹出确认框，点「留下」保持在群聊且保留修改
    await c2cTab().trigger('click')
    await nextTick()
    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('有修改还没保存')

    const stayBtn = [...dialog!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('留下'))!
    stayBtn.click()
    await flushPromises()

    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(groupTab().attributes('aria-selected')).toBe('true')
    expect(c2cTab().attributes('aria-selected')).toBe('false')
    expect(savedSpy).toHaveBeenCalledTimes(1)
    expect(wrapper.get<HTMLInputElement>('input[aria-label="指令描述 1"]').element.value).toBe('检查延迟')

    // 再次切换并确认，切到单聊并重新拉取该场景已保存的面板
    await c2cTab().trigger('click')
    await nextTick()
    const confirmDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    const confirmBtn = [...confirmDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('不保存，切换'))!
    confirmBtn.click()
    await flushPromises()

    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(c2cTab().attributes('aria-selected')).toBe('true')
    expect(savedSpy).toHaveBeenCalledTimes(2)
    expect(savedSpy).toHaveBeenLastCalledWith('c2c')
    expect(wrapper.text()).not.toContain('未保存')
  })

  it('高级 JSON 编辑区跟踪未保存状态、展示非法 JSON 错误，并在确认切换场景后重置收起', async () => {
    vi.spyOn(api, 'savedQQPanel').mockResolvedValue({ ok: true, persist: true, saved: null })

    wrapper = mount(Host, {
      props: { plugins: PLUGINS_FIXTURE },
      attachTo: document.body,
    })
    await flushPromises()

    const toggle = wrapper.findAll('button').find((b) => b.text().includes('高级：直接编辑请求体'))!
    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(wrapper.text()).not.toContain('未保存')

    const textarea = wrapper.get<HTMLTextAreaElement>('#panel-raw')
    await textarea.setValue('{ bad json')
    expect(wrapper.text()).toContain('未保存')
    expect(wrapper.get('#panel-raw-error').text()).toContain('不是合法的 JSON')
    expect(wrapper.findAll('button').find((b) => b.text().includes('按这份请求体发送'))!.attributes('disabled')).toBeDefined()

    // 切到单聊并确认 -> 高级编辑区收起并清空未保存状态
    const c2cTab = wrapper.findAll('button[role="tab"]').find((b) => b.text().includes('单聊'))!
    await c2cTab.trigger('click')
    await nextTick()
    const confirmDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    const confirmBtn = [...confirmDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('不保存，切换'))!
    confirmBtn.click()
    await flushPromises()

    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(wrapper.text()).not.toContain('未保存')
  })

  it('高级 JSON 请求在途时切换场景，旧响应返回不会覆盖新场景快照或误标未保存', async () => {
    vi.spyOn(api, 'savedQQPanel').mockResolvedValue({ ok: true, persist: true, saved: null })
    let resolveSend!: (value: { ok: boolean; status: number; data: unknown }) => void
    const sendSpy = vi.spyOn(api, 'sendQQPanels').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve
        }),
    )
    const panelsSpy = vi.spyOn(api, 'qqPanels').mockResolvedValue({ ok: true, status: 200, data: [] })

    wrapper = mount(Host, {
      props: { plugins: PLUGINS_FIXTURE },
      attachTo: document.body,
    })
    await flushPromises()

    const toggle = () => wrapper!.findAll('button').find((b) => b.text().includes('高级：直接编辑请求体'))!
    const groupTab = () => wrapper!.findAll('button[role="tab"]').find((b) => b.text().includes('群聊'))!
    const c2cTab = () => wrapper!.findAll('button[role="tab"]').find((b) => b.text().includes('单聊'))!

    // 在群聊下展开高级 JSON 编辑区、修改并提交（保持请求在途）
    await toggle().trigger('click')
    const textarea = wrapper.get<HTMLTextAreaElement>('#panel-raw')
    await textarea.setValue('{"scene":"group","custom":true}')
    expect(wrapper.text()).toContain('未保存')

    const rawSubmitBtn = wrapper.findAll('button').find((b) => b.text().includes('按这份请求体发送'))!
    await rawSubmitBtn.trigger('click')
    expect(sendSpy).toHaveBeenCalledTimes(1)

    // 请求尚未返回时切到单聊并确认丢弃未保存修改
    await c2cTab().trigger('click')
    await nextTick()
    const confirmDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    const confirmBtn = [...confirmDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('不保存，切换'))!
    confirmBtn.click()
    await flushPromises()
    expect(c2cTab().attributes('aria-selected')).toBe('true')

    // 在单聊下重新展开高级 JSON 编辑区：此时是干净的 c2c 草稿，不显示「未保存」
    await toggle().trigger('click')
    expect(toggle().attributes('aria-expanded')).toBe('true')
    expect(wrapper.text()).not.toContain('未保存')

    // 旧的群聊提交响应返回：不得覆盖单聊快照、不得误标未保存、也不得拉取单聊面板列表
    resolveSend({ ok: true, status: 200, data: { panel_id: 'panel-group-1' } })
    await flushPromises()

    expect(wrapper.text()).not.toContain('未保存')
    expect(panelsSpy).not.toHaveBeenCalled()

    // 验证单聊确实没有被误标 dirty：切回群聊不应弹出未保存确认框
    await groupTab().trigger('click')
    await flushPromises()
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(groupTab().attributes('aria-selected')).toBe('true')
  })
})
