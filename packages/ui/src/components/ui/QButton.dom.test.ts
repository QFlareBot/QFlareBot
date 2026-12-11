import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import QButton from './QButton.vue'

describe('QButton', () => {
  it('禁用或加载中的链接退化为 span[role="link"]，屏蔽 onClick/onClickCapture 并过滤 tabindex', async () => {
    for (const props of [{ to: '/market', disabled: true }, { href: 'https://example.com', loading: true }]) {
      const onClick = vi.fn()
      const onClickCapture = vi.fn()
      const wrapper = mount(QButton, {
        props,
        attrs: { tabindex: '0', onClick, onClickCapture },
        slots: { default: '前往' },
      })
      expect(wrapper.element.tagName).toBe('SPAN')
      expect(wrapper.attributes('role')).toBe('link')
      expect(wrapper.attributes('aria-disabled')).toBe('true')
      expect(wrapper.attributes('href')).toBeUndefined()
      expect(wrapper.attributes('tabindex')).toBeUndefined()
      await wrapper.trigger('click')
      expect(onClick).not.toHaveBeenCalled()
      expect(onClickCapture).not.toHaveBeenCalled()
    }
  })

  it('target="_blank" 的外链自动补齐 rel="noopener noreferrer"', () => {
    const wrapper = mount(QButton, { props: { href: 'https://example.com', target: '_blank' }, slots: { default: '文档' } })
    expect(wrapper.element.tagName).toBe('A')
    expect(wrapper.attributes('rel')).toBe('noopener noreferrer')
  })
})
