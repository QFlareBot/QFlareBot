import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '../../api/client.js'
import { useToast } from '../../composables/useToast.js'
import type { PluginInfo } from '../../api/types.js'
import PluginRulesCard from './PluginRulesCard.vue'

const refresh = vi.fn()
vi.mock('../../composables/useStatus.js', () => ({ useStatus: () => ({ refresh }) }))

const plugin = { name: 'gallery', priority: 0, groups: null, commands: [{ name: 'pixiv random' }] } as PluginInfo
const rule = { alias: '抽卡', command: 'pixiv random', args: '猫' }
let wrapper: VueWrapper
const click = (text: string) => wrapper.findAll('button').find((b) => b.text() === text)!.trigger('click')

afterEach(() => {
  wrapper.unmount()
  refresh.mockClear()
  vi.restoreAllMocks()
})

describe('插件运行规则', () => {
  it('刷新只同步没有动过的字段，撤销回到最新值，切换插件清空草稿', async () => {
    const patch = vi.spyOn(api, 'patchPlugin').mockResolvedValue({ ok: true, revision: 2 })
    wrapper = mount(PluginRulesCard, { props: { plugin } })
    const priority = () => wrapper.get<HTMLInputElement>('#priority')
    const alias = () => wrapper.get<HTMLInputElement>('input[placeholder="别名"]')
    await priority().setValue('7')
    const remote = { ...plugin, commandAliases: [rule] }
    await wrapper.setProps({ plugin: remote })
    expect(priority().element.value).toBe('7')
    expect(alias().element.value).toBe('抽卡')
    await click('撤销修改')
    await alias().setValue('来一张')
    await wrapper.setProps({ plugin: { ...remote, priority: 3 } })
    expect(priority().element.value).toBe('3')
    expect(alias().element.value).toBe('来一张')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(patch.mock.calls).toEqual([['gallery', { commandAliases: [{ ...rule, alias: '来一张' }] }, { commandAliases: [rule] }]])
    await wrapper.setProps({ plugin: { ...plugin, name: 'other' } })
    expect(wrapper.text()).not.toContain('未保存')
    expect(wrapper.find('input[placeholder="别名"]').exists()).toBe(false)
  })

  it('原有空白名单不算改动，可撤销、可单独保存别名', async () => {
    const patch = vi.spyOn(api, 'patchPlugin').mockResolvedValue({ ok: true, revision: 2 })
    const scoped = { ...plugin, groups: { mode: 'allow' as const, ids: [] }, commandAliases: [rule] }
    wrapper = mount(PluginRulesCard, { props: { plugin: scoped } })
    expect(wrapper.text()).not.toContain('未保存')
    await wrapper.get('#group-ids').setValue('G1')
    await click('撤销修改')
    expect(wrapper.text()).not.toContain('未保存')
    await wrapper.get('[aria-label="删除第 1 个别名"]').trigger('click')
    await wrapper.get('form').trigger('submit')
    expect(patch.mock.calls).toEqual([['gallery', { commandAliases: [] }, { commandAliases: [rule] }]])
  })

  it('保留未填完的优先级和群范围，主动清空白名单仍提示补填', async () => {
    const patch = vi.spyOn(api, 'patchPlugin').mockResolvedValue({ ok: true, revision: 2 })
    const scoped = { ...plugin, groups: { mode: 'allow' as const, ids: ['G1'] } }
    wrapper = mount(PluginRulesCard, { props: { plugin: scoped } })
    await wrapper.get('#priority').setValue('-')
    await wrapper.get('#group-ids').setValue('')
    await wrapper.setProps({ plugin: { ...scoped, priority: 5, commandAliases: [rule] } })
    expect(wrapper.get<HTMLInputElement>('#priority').element.value).toBe('-')
    expect(wrapper.get<HTMLInputElement>('#group-ids').element.value).toBe('')
    await wrapper.get('#priority').setValue('5')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.text()).toContain('至少填一个群 ID')
    expect(patch).not.toHaveBeenCalled()
    await wrapper.get('#group-ids').setValue('G2')
    await click('添加一个群')
    await wrapper.get('[aria-label="群 ID 第 2 条"]').setValue('G2')
    await wrapper.get('form').trigger('submit')
    expect(patch.mock.calls).toEqual([['gallery', { groups: { mode: 'allow', ids: ['G2'] } }, { groups: scoped.groups }]])
    await wrapper.setProps({ plugin: { ...scoped, priority: 5, groups: { mode: 'allow', ids: ['G2'] }, commandAliases: [rule] } })
    expect(wrapper.text()).not.toContain('未保存')
  })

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
    expect(patch.mock.calls).toEqual([['gallery', { commandAliases: [rule] }, { commandAliases: [] }]])
    await wrapper.setProps({ plugin: { ...plugin, commandAliases: [rule] } })
    expect(wrapper.text()).not.toContain('未保存')
    expect(wrapper.get<HTMLInputElement>('input[placeholder="别名"]').element.value).toBe('抽卡')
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
    expect(patch.mock.calls).toEqual([
      ['gallery', { priority: 7 }, { priority: 0 }],
      ['gallery', { commandAliases: [] }, { commandAliases: [rule] }],
    ])
    expect(stale.commandAliases).toEqual([rule])
  })

  it('两处都编辑别名时保留草稿，手动改回原值后只保存优先级', async () => {
    const patch = vi.spyOn(api, 'patchPlugin').mockResolvedValue({ ok: true, revision: 3 })
    wrapper = mount(PluginRulesCard, { props: { plugin: { ...plugin, commandAliases: [rule] } } })
    const alias = wrapper.get<HTMLInputElement>('input[placeholder="别名"]')
    await alias.setValue('我的抽卡')
    const remote = { ...plugin, commandAliases: [rule, { ...rule, alias: '新别名' }] }
    await wrapper.setProps({ plugin: remote })
    await wrapper.setProps({ plugin: { ...remote } })
    await wrapper.get('form').trigger('submit')
    expect(patch).not.toHaveBeenCalled()
    expect(useToast().toasts.value.at(-1)?.message).toContain('撤销修改')
    expect(alias.element.value).toBe('我的抽卡')
    await alias.setValue(rule.alias)
    await wrapper.get('#priority').setValue('7')
    await wrapper.get('form').trigger('submit')
    expect(patch.mock.calls).toEqual([['gallery', { priority: 7 }, { priority: 0 }]])
  })

  it('群名单冲突后刷新，仍不覆盖别处的修改，撤销可恢复最新名单', async () => {
    const patch = vi.spyOn(api, 'patchPlugin').mockRejectedValue(new ApiError(409, '冲突', [], 'plugin_rules_changed'))
    const scoped = { ...plugin, groups: { mode: 'allow' as const, ids: ['G1'] } }
    wrapper = mount(PluginRulesCard, { props: { plugin: scoped } })
    await wrapper.get('#group-ids').setValue('G2')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(refresh).toHaveBeenCalledOnce()
    await wrapper.setProps({ plugin: { ...scoped, groups: { mode: 'allow', ids: ['G1', 'G3'] } } })
    await wrapper.get('form').trigger('submit')
    expect(patch).toHaveBeenCalledOnce()
    expect(wrapper.get<HTMLInputElement>('#group-ids').element.value).toBe('G2')
    await click('撤销修改')
    expect(wrapper.get<HTMLInputElement>('[aria-label="群 ID 第 2 条"]').element.value).toBe('G3')
    expect(wrapper.text()).not.toContain('未保存')
  })
})
