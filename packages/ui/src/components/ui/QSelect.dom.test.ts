import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'
import QSelect from './QSelect.vue'

const OPTIONS = [
  { value: 'send_message', label: '发送消息' },
  { value: 'link', label: '跳转链接' },
  { value: 'switch', label: '开关按钮' },
]

let wrapper: VueWrapper | null = null

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

function mountSelect(modelValue = 'send_message') {
  wrapper = mount(QSelect, {
    props: { modelValue, options: OPTIONS },
    attachTo: document.body,
  })
  return wrapper
}

describe('QSelect', () => {
  it('点击触发按钮展开 listbox，并正确关联 aria-expanded 与 aria-controls', async () => {
    const w = mountSelect()
    const trigger = w.get('button[role="combobox"]')
    expect(trigger.attributes('aria-expanded')).toBe('false')
    expect(document.body.querySelector('[role="listbox"]')).toBeNull()

    await trigger.trigger('click')
    expect(trigger.attributes('aria-expanded')).toBe('true')

    const listId = trigger.attributes('aria-controls')!
    const listbox = document.getElementById(listId)
    expect(listbox?.getAttribute('role')).toBe('listbox')
    expect(listbox?.querySelectorAll('[role="option"]').length).toBe(3)
  })

  it('支持方向键移动高亮并按 Enter 选中，发出 update:modelValue', async () => {
    const w = mountSelect('send_message')
    const trigger = w.get('button[role="combobox"]')

    await trigger.trigger('click')
    await trigger.trigger('keydown', { key: 'ArrowDown' })
    await trigger.trigger('keydown', { key: 'Enter' })

    expect(w.emitted('update:modelValue')).toEqual([['link']])
    expect(trigger.attributes('aria-expanded')).toBe('false')
  })

  it('在已挂载到 body 的浮层内交互或聚焦不会误收起列表（回归：不靠触发器 @blur 收起）', async () => {
    const w = mountSelect()
    const trigger = w.get('button[role="combobox"]')
    await trigger.trigger('click')

    const option = document.body.querySelector<HTMLElement>('[role="option"]')!
    option.setAttribute('tabindex', '-1')
    option.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    option.focus()
    await nextTick()

    expect(document.activeElement).toBe(option)
    expect(trigger.attributes('aria-expanded')).toBe('true')
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull()
  })

  it('外部 pointerdown、外部 focusin 与 Escape 都能收起浮层', async () => {
    const outside = document.createElement('button')
    outside.textContent = '外部按钮'
    document.body.appendChild(outside)

    const w = mountSelect()
    const trigger = w.get('button[role="combobox"]')

    // 外部 pointerdown 收起
    await trigger.trigger('click')
    expect(trigger.attributes('aria-expanded')).toBe('true')
    outside.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await nextTick()
    expect(trigger.attributes('aria-expanded')).toBe('false')

    // 外部 focusin 收起
    await trigger.trigger('click')
    expect(trigger.attributes('aria-expanded')).toBe('true')
    outside.focus()
    await nextTick()
    expect(trigger.attributes('aria-expanded')).toBe('false')

    // Escape 收起
    await trigger.trigger('click')
    expect(trigger.attributes('aria-expanded')).toBe('true')
    await trigger.trigger('keydown', { key: 'Escape' })
    expect(trigger.attributes('aria-expanded')).toBe('false')
  })

  it('展开状态下切换为 disabled 时自动收起 listbox', async () => {
    const w = mountSelect()
    const trigger = w.get('button[role="combobox"]')

    await trigger.trigger('click')
    expect(trigger.attributes('aria-expanded')).toBe('true')
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull()

    await w.setProps({ disabled: true } as Record<string, unknown>)
    expect(trigger.attributes('aria-expanded')).toBe('false')
    expect(document.body.querySelector('[role="listbox"]')).toBeNull()
  })
})
