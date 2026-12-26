import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client.js'
import type { PluginInfo } from '../../api/types.js'
import PluginRulesCard from './PluginRulesCard.vue'

vi.mock('../../composables/useStatus.js', () => ({ useStatus: () => ({ refresh: vi.fn() }) }))

const plugin = { name: 'gallery', priority: 0, groups: null, commands: [{ name: 'pixiv random' }] } as PluginInfo
const rule = { alias: '抽卡', command: 'pixiv random', args: '猫' }
let wrapper: VueWrapper
const click = (text: string) => wrapper.findAll('button').find((b) => b.text() === text)!.trigger('click')

afterEach(() => {
  wrapper.unmount()
  vi.restoreAllMocks()
})

describe('插件运行规则', () => {
  it('没有命令的旧插件不增加控件，添加别名只提交该字段，保留插件声明的优先级', async () => {
    const patch = vi.spyOn(api, 'patchPlugin').mockResolvedValue({ ok: true, revision: 2 })
    wrapper = mount(PluginRulesCard, { props: { plugin: { ...plugin, commands: [] } } })
    expect(wrapper.text()).not.toContain('指令别名')
    await wrapper.setProps({ plugin })
    await click('添加别名')
    await wrapper.get('input[placeholder="别名"]').setValue(' 抽卡 ')
    await wrapper.get('input[placeholder="预设参数（选填）"]').setValue('猫')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(patch.mock.calls).toEqual([['gallery', { commandAliases: [rule] }]])
    await wrapper.setProps({ plugin: { ...plugin, commandAliases: [rule] } })
    expect(wrapper.text()).not.toContain('未保存')
    await wrapper.get('[aria-label="删除第 1 个别名"]').trigger('click')
    await click('撤销修改')
    expect(wrapper.get<HTMLInputElement>('input[placeholder="别名"]').element.value).toBe('抽卡')
  })

  it('升级后已失效的规则仍能删除，单独保存优先级时不重发失效项', async () => {
    const patch = vi.spyOn(api, 'patchPlugin').mockResolvedValue({ ok: true, revision: 3 })
    const stale = { ...plugin, commands: [], commandAliases: [rule] }
    wrapper = mount(PluginRulesCard, { props: { plugin: stale } })
    expect(wrapper.text()).toContain('已失效 · pixiv random')
    await wrapper.get('input#priority').setValue('7')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await wrapper.setProps({ plugin: { ...stale, priority: 7 } })
    await wrapper.get('[aria-label="删除第 1 个别名"]').trigger('click')
    await wrapper.get('form').trigger('submit')
    expect(patch.mock.calls).toEqual([['gallery', { priority: 7 }], ['gallery', { commandAliases: [] }]])
    expect(stale.commandAliases).toEqual([rule])
  })
})
