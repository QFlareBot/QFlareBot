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
  wrapper = mount(QSelect, { props: { modelValue, options: OPTIONS }, attachTo: document.body })
  return wrapper
}

describe('QSelect', () => {
  it('支持方向键与 Enter 选值，并在外部 pointerdown / focusin / Escape / disabled 时收起浮层', async () => {
    const outside = document.createElement('button')
    document.body.appendChild(outside)

    const w = mountSelect('send_message')
    const trigger = w.get('button[role="combobox"]')

    await trigger.trigger('click')
    await trigger.trigger('keydown', { key: 'ArrowDown' })
    await trigger.trigger('keydown', { key: 'Enter' })
    expect(w.emitted('update:modelValue')).toEqual([['link']])
    expect(document.body.querySelector('[role="listbox"]')).toBeNull()

    await trigger.trigger('click')
    outside.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await nextTick()
    expect(document.body.querySelector('[role="listbox"]')).toBeNull()

    await trigger.trigger('click')
    outside.focus()
    await nextTick()
    expect(document.body.querySelector('[role="listbox"]')).toBeNull()

    await trigger.trigger('click')
    await trigger.trigger('keydown', { key: 'Escape' })
    expect(document.body.querySelector('[role="listbox"]')).toBeNull()

    await trigger.trigger('click')
    await w.setProps({ disabled: true } as Record<string, unknown>)
    expect(document.body.querySelector('[role="listbox"]')).toBeNull()
  })
})
