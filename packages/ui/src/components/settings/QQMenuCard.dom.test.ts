import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useConfirmHost } from '../../composables/useConfirm.js'
import QQMenuCard from './QQMenuCard.vue'

let wrapper: VueWrapper | null = null

afterEach(() => {
  useConfirmHost().settle(null)
  wrapper?.unmount()
  wrapper = null
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('QQMenuCard', () => {
  it('子菜单项值输入框失焦报错后切换动作类型，新露出的空输入框不会立刻闪红', async () => {
    wrapper = mount(QQMenuCard, { attachTo: document.body })
    await wrapper.findAll('button').find((b) => b.text().includes('添加菜单项'))!.trigger('click')

    // 顶层项切到「子菜单」
    await wrapper.get('button[id$="-type"]').trigger('click')
    const menuOption = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes('子菜单'))!
    menuOption.click()
    await flushPromises()

    const subValueInput = () => wrapper!.get<HTMLInputElement>('input[id*="-sv-"]')
    await subValueInput().trigger('blur')
    expect(subValueInput().attributes('aria-invalid')).toBe('true')

    // 切换子项动作为「跳转链接」→ 清除失焦状态
    await wrapper.get('button[id*="-st-"]').trigger('click')
    const linkOption = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes('跳转链接'))!
    linkOption.click()
    await flushPromises()
    expect(subValueInput().attributes('aria-invalid')).toBeUndefined()

    // 再次失焦才恢复校验错误
    await subValueInput().trigger('blur')
    expect(subValueInput().attributes('aria-invalid')).toBe('true')
  })
})
