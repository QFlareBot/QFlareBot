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
})
