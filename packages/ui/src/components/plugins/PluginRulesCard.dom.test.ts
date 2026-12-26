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
    expect(patch.mock.calls).toEqual([['gallery', { commandAliases: [{ ...rule, alias: '来一张' }] }]])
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
    expect(patch.mock.calls).toEqual([['gallery', { commandAliases: [] }]])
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
    expect(patch.mock.calls).toEqual([['gallery', { groups: { mode: 'allow', ids: ['G2'] } }]])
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
    expect(patch.mock.calls).toEqual([['gallery', { commandAliases: [rule] }]])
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
    expect(patch.mock.calls).toEqual([['gallery', { priority: 7 }], ['gallery', { commandAliases: [] }]])
    expect(stale.commandAliases).toEqual([rule])
  })
})
