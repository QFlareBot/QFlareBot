import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import QButton from './QButton.vue'

describe('QButton', () => {
  it('默认渲染 button，并保持 type="button"', () => {
    const wrapper = mount(QButton, { slots: { default: '保存' } })
    expect(wrapper.element.tagName).toBe('BUTTON')
    expect(wrapper.attributes('type')).toBe('button')
    expect(wrapper.text()).toBe('保存')
  })

  it('传 href 且 target="_blank" 时渲染 a 并自动补安全 rel', () => {
    const wrapper = mount(QButton, {
      props: { href: 'https://example.com', target: '_blank' },
      slots: { default: '文档' },
    })
    expect(wrapper.element.tagName).toBe('A')
    expect(wrapper.attributes('href')).toBe('https://example.com')
    expect(wrapper.attributes('target')).toBe('_blank')
    expect(wrapper.attributes('rel')).toBe('noopener noreferrer')
  })

  it('传 to 时通过全局 RouterLink 渲染为链接，且内部不嵌套 button', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div />' } },
        { path: '/market', component: { template: '<div />' } },
      ],
    })
    await router.push('/')
    await router.isReady()

    const wrapper = mount(QButton, {
      props: { to: '/market' },
      slots: { default: '插件市场' },
      global: { plugins: [router] },
    })
    expect(wrapper.element.tagName).toBe('A')
    expect(wrapper.attributes('href')).toBe('/market')
    expect(wrapper.find('button').exists()).toBe(false)
  })

  it('传 to 且 target="_blank" 时自动补安全 rel="noopener noreferrer"', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div />' } },
        { path: '/market', component: { template: '<div />' } },
      ],
    })
    await router.push('/')
    await router.isReady()

    const wrapper = mount(QButton, {
      props: { to: '/market', target: '_blank' },
      slots: { default: '新标签打开' },
      global: { plugins: [router] },
    })
    expect(wrapper.element.tagName).toBe('A')
    expect(wrapper.attributes('target')).toBe('_blank')
    expect(wrapper.attributes('rel')).toBe('noopener noreferrer')
  })

  it('链接形态在 disabled 或 loading 时退化为 span[role="link"][aria-disabled="true"]，且不触发 @click', async () => {
    for (const props of [
      { to: '/market', disabled: true },
      { to: '/market', loading: true },
      { href: 'https://example.com', disabled: true },
      { href: 'https://example.com', loading: true },
    ]) {
      const onClick = vi.fn()
      const onClickCapture = vi.fn()
      const wrapper = mount(QButton, {
        props,
        attrs: {
          class: 'extra-btn',
          title: '暂不可用',
          'data-testid': 'disabled-link',
          onClick,
          onClickCapture,
        },
        slots: { default: '前往' },
      })
      expect(wrapper.element.tagName).toBe('SPAN')
      expect(wrapper.attributes('role')).toBe('link')
      expect(wrapper.attributes('aria-disabled')).toBe('true')
      expect(wrapper.attributes('href')).toBeUndefined()
      expect(wrapper.attributes('title')).toBe('暂不可用')
      expect(wrapper.attributes('data-testid')).toBe('disabled-link')
      expect(wrapper.classes()).toContain('extra-btn')

      await wrapper.trigger('click')
      expect(onClick).not.toHaveBeenCalled()
      expect(onClickCapture).not.toHaveBeenCalled()
    }
  })

  it('禁用链接会过滤外层传入的 tabindex，避免退化后的 span 仍可键盘聚焦', () => {
    const wrapper = mount(QButton, {
      props: { to: '/x', disabled: true },
      attrs: { tabindex: '0' },
      slots: { default: '禁用链接' },
    })
    expect(wrapper.element.tagName).toBe('SPAN')
    expect(wrapper.attributes('tabindex')).toBeUndefined()
  })

  it('destructive 变体使用语义令牌 text-on-danger 而非硬编码 text-white', () => {
    const wrapper = mount(QButton, { props: { variant: 'destructive' }, slots: { default: '确认删除' } })
    expect(wrapper.classes()).toContain('text-on-danger')
    expect(wrapper.classes()).not.toContain('text-white')
  })
})
