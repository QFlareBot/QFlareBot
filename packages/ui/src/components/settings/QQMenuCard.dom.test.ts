import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client.js'
import { useConfirmHost } from '../../composables/useConfirm.js'
import MenuItemCard from './MenuItemCard.vue'
import QQMenuCard from './QQMenuCard.vue'

let wrapper: VueWrapper | null = null

afterEach(() => {
  useConfirmHost().settle(null)
  wrapper?.unmount()
  wrapper = null
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

function findButton(w: VueWrapper, text: string) {
  const btn = w.findAll('button').find((b) => b.text().includes(text))
  if (!btn) throw new Error(`button not found: ${text}`)
  return btn
}

describe('QQMenuCard', () => {
  it('点击「读取当前菜单」从 api.qqMenu 回填可视化菜单项卡片', async () => {
    vi.spyOn(api, 'qqMenu').mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        menu: {
          items: [
            { type: 'send_message', name: '帮助', send_message: '/help' },
            { type: 'link', name: '官网', link: 'https://example.com' },
          ],
        },
      },
    })

    wrapper = mount(QQMenuCard)
    await findButton(wrapper, '读取当前菜单').trigger('click')
    await flushPromises()

    const cards = wrapper.findAllComponents(MenuItemCard)
    expect(cards).toHaveLength(2)
    expect((cards[0]!.get('input[id$="-name"]').element as HTMLInputElement).value).toBe('帮助')
    expect((cards[0]!.get('input[id$="-msg"]').element as HTMLInputElement).value).toBe('/help')
    expect((cards[1]!.get('input[id$="-name"]').element as HTMLInputElement).value).toBe('官网')
    expect(wrapper.text()).toContain('已读取当前菜单（共 2 项）')
  })

  it('新增空名称菜单项时显示校验错误并禁用保存按钮', async () => {
    wrapper = mount(QQMenuCard)
    await findButton(wrapper, '添加菜单项').trigger('click')

    expect(wrapper.findAllComponents(MenuItemCard)).toHaveLength(1)
    expect(wrapper.text()).toContain('第 1 项：请填写菜单名称')
    expect(findButton(wrapper, '保存到 QQ').attributes('disabled')).toBeDefined()
  })

  it('填写合法 send_message 项后允许保存，并向 api.saveQQMenu 提交精确的 { menu: { items } }', async () => {
    const saveSpy = vi.spyOn(api, 'saveQQMenu').mockResolvedValue({ ok: true, status: 200, data: {} })

    wrapper = mount(QQMenuCard)
    await findButton(wrapper, '添加菜单项').trigger('click')

    const card = wrapper.getComponent(MenuItemCard)
    await card.get('input[id$="-name"]').setValue('帮助')
    await card.get('input[id$="-msg"]').setValue('/help')

    const saveBtn = findButton(wrapper, '保存到 QQ')
    expect(saveBtn.attributes('disabled')).toBeUndefined()

    await saveBtn.trigger('click')
    await flushPromises()

    expect(saveSpy).toHaveBeenCalledTimes(1)
    expect(saveSpy).toHaveBeenCalledWith({
      menu: {
        items: [{ type: 'send_message', name: '帮助', send_message: '/help' }],
      },
    })
  })

  it('展开「高级：直接编辑请求体」填入非法 JSON 时展示字段内联错误，不崩溃也不渲染原始 QCode 转储', async () => {
    wrapper = mount(QQMenuCard)
    const toggle = findButton(wrapper, '高级：直接编辑请求体')
    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')

    const textarea = wrapper.get('#menu-raw')
    await textarea.setValue('{ broken json')

    const err = wrapper.get('#menu-raw-error')
    expect(err.attributes('role')).toBe('alert')
    expect(err.text()).toContain('不是合法的 JSON')
    expect(textarea.attributes('aria-invalid')).toBe('true')
    expect(findButton(wrapper, '按这份请求体保存').attributes('disabled')).toBeDefined()
    expect(wrapper.find('pre').exists()).toBe(false)
  })

  it('读取包裹在 { data: { menu } } 且全部为不支持项的响应时，提示含不支持项（警告色）并在 JSON 编辑区保留原始菜单', async () => {
    vi.spyOn(api, 'qqMenu').mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        data: {
          menu: {
            version: 2,
            items: [{ type: 'unknown_action', name: '神秘按钮' }],
          },
        },
      },
    })

    wrapper = mount(QQMenuCard)
    await findButton(wrapper, '读取当前菜单').trigger('click')
    await flushPromises()

    expect(wrapper.findAllComponents(MenuItemCard)).toHaveLength(0)
    expect(wrapper.text()).not.toContain('当前线上没有配置单聊菜单')

    const statuses = wrapper.findAll('[role="status"]')
    const resultStatus = statuses.find((el) => el.text().includes('暂不支持的项'))
    expect(resultStatus).toBeDefined()
    expect(resultStatus!.classes()).toContain('bg-warning-bg')
    expect(resultStatus!.classes()).toContain('text-warning')
    expect(resultStatus!.classes()).not.toContain('bg-success-bg')

    await findButton(wrapper, '高级：直接编辑请求体').trigger('click')
    const rawValue = (wrapper.get('#menu-raw').element as HTMLTextAreaElement).value
    expect(JSON.parse(rawValue)).toEqual({
      menu: {
        version: 2,
        items: [{ type: 'unknown_action', name: '神秘按钮' }],
      },
    })
  })

  it('子菜单项值输入框失焦报错后切换动作类型，新露出的空输入框不会立刻闪红', async () => {
    wrapper = mount(QQMenuCard, { attachTo: document.body })
    await findButton(wrapper, '添加菜单项').trigger('click')

    // 把顶层项类型切到「子菜单」
    await wrapper.get('button[id$="-type"]').trigger('click')
    const menuOption = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes('子菜单'))!
    menuOption.click()
    await flushPromises()

    // 子项值框失焦 -> 触发必填错误
    const subValueInput = () => wrapper!.get<HTMLInputElement>('input[id*="-sv-"]')
    await subValueInput().trigger('blur')
    expect(subValueInput().attributes('aria-invalid')).toBe('true')
    expect(wrapper.text()).toContain('请填写要发送的消息内容')

    // 切换子项动作为「跳转链接」-> 清除失焦状态，空链接框不立刻闪红
    await wrapper.get('button[id*="-st-"]').trigger('click')
    const linkOption = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes('跳转链接'))!
    linkOption.click()
    await flushPromises()

    expect(subValueInput().attributes('aria-invalid')).toBeUndefined()
    expect(wrapper.find('[id*="-sve-"]').exists()).toBe(false)

    // 再次失焦后正常提示
    await subValueInput().trigger('blur')
    expect(subValueInput().attributes('aria-invalid')).toBe('true')
    expect(wrapper.get('[id*="-sve-"]').text()).toBe('请填写跳转链接')
  })
})
