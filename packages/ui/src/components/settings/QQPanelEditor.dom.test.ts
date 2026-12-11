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
  it('高级 JSON 请求在途时确认切换场景，旧响应返回不会覆盖新场景或误标未保存', async () => {
    vi.spyOn(api, 'savedQQPanel').mockResolvedValue({ ok: true, persist: true, saved: null })
    let resolveSend!: (value: { ok: boolean; status: number; data: unknown }) => void
    const sendSpy = vi.spyOn(api, 'sendQQPanels').mockImplementation(() => new Promise((r) => { resolveSend = r }))
    const panelsSpy = vi.spyOn(api, 'qqPanels').mockResolvedValue({ ok: true, status: 200, data: [] })

    wrapper = mount(Host, { props: { plugins: PLUGINS_FIXTURE }, attachTo: document.body })
    await flushPromises()

    const toggle = () => wrapper!.findAll('button').find((b) => b.attributes('aria-controls') === 'panel-raw' || b.text().includes('直接编辑请求体'))!
    const tabs = () => wrapper!.findAll<HTMLButtonElement>('button[role="tab"]')

    await toggle().trigger('click')
    await wrapper.get<HTMLTextAreaElement>('#panel-raw').setValue('{"scene":"group","custom":true}')
    await wrapper.findAll('button').find((b) => b.text().includes('按这份请求体发送'))!.trigger('click')
    expect(sendSpy).toHaveBeenCalledTimes(1)

    // 切到单聊，先取消保留群聊，再确认丢弃并切换
    await tabs()[1]!.trigger('click')
    await nextTick()
    const cancelBtns = [...document.body.querySelector<HTMLElement>('[role="alertdialog"]')!.querySelectorAll<HTMLButtonElement>('button')]
    cancelBtns[0]!.click()
    await flushPromises()
    expect(tabs()[0]!.attributes('aria-selected')).toBe('true')

    await tabs()[1]!.trigger('click')
    await nextTick()
    const confirmBtns = [...document.body.querySelector<HTMLElement>('[role="alertdialog"]')!.querySelectorAll<HTMLButtonElement>('button')]
    confirmBtns[confirmBtns.length - 1]!.click()
    await flushPromises()
    expect(tabs()[1]!.attributes('aria-selected')).toBe('true')
    expect(toggle().attributes('aria-expanded')).toBe('false')

    // 旧响应到达不得污染新场景的 dirty 状态或触发拉取
    resolveSend({ ok: true, status: 200, data: { panel_id: 'panel-group-1' } })
    await flushPromises()
    expect(panelsSpy).not.toHaveBeenCalled()

    await tabs()[0]!.trigger('click')
    await flushPromises()
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(tabs()[0]!.attributes('aria-selected')).toBe('true')
  })
})
