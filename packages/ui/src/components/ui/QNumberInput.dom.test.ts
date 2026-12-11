import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { defineComponent, ref } from 'vue'
import QNumberInput from './QNumberInput.vue'

let wrapper: VueWrapper | null = null

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('QNumberInput', () => {
  it('atMin / atMax 跟随实时草稿（超界时允许反向步进回合法区间），非法草稿回退到 modelValue', async () => {
    const value = ref<number | undefined>(5000)
    const Host = defineComponent({
      components: { QNumberInput },
      setup: () => ({ value }),
      template: '<QNumberInput v-model="value" :min="5000" :max="30000" integer label="超时" />',
    })

    wrapper = mount(Host, { attachTo: document.body })
    const input = wrapper.get<HTMLInputElement>('input')
    const decBtn = wrapper.get<HTMLButtonElement>('button[aria-label="减小超时"]')
    const incBtn = wrapper.get<HTMLButtonElement>('button[aria-label="增大超时"]')

    expect([decBtn.element.disabled, incBtn.element.disabled]).toEqual([true, false])

    await input.setValue('99999')
    expect([decBtn.element.disabled, incBtn.element.disabled]).toEqual([false, true])

    await decBtn.trigger('click', { detail: 0 })
    expect(value.value).toBe(30000)
    expect([decBtn.element.disabled, incBtn.element.disabled]).toEqual([false, true])

    await input.setValue('100')
    expect([decBtn.element.disabled, incBtn.element.disabled]).toEqual([true, false])
    await input.trigger('keydown', { key: 'ArrowUp' })
    expect(value.value).toBe(5000)

    await input.setValue('abc')
    expect([decBtn.element.disabled, incBtn.element.disabled]).toEqual([true, false])
  })
})
