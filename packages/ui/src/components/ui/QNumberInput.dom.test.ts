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
  it('integer 模式输入小数草稿 1.5 后按 + / - 对齐到合法整数并清除报错，不发出 2.5', async () => {
    const problems: string[] = []
    const value = ref<number | undefined>(0)
    const Host = defineComponent({
      components: { QNumberInput },
      setup: () => ({ value, onProblem: (m: string) => problems.push(m) }),
      template: '<QNumberInput v-model="value" integer label="优先级" @problem="onProblem" />',
    })

    wrapper = mount(Host, { attachTo: document.body })
    const input = wrapper.get<HTMLInputElement>('input')
    const decBtn = wrapper.get<HTMLButtonElement>('button[aria-label="减小优先级"]')
    const incBtn = wrapper.get<HTMLButtonElement>('button[aria-label="增大优先级"]')

    await input.setValue('1.5')
    expect(problems.at(-1)).toBe('请输入整数')
    expect(value.value).toBe(0)

    // 读屏/键盘 click（detail === 0）增大 → 2（整数）
    await incBtn.trigger('click', { detail: 0 })
    expect(input.element.value).toBe('2')
    expect(problems.at(-1)).toBe('')
    expect(value.value).toBe(2)

    // 再输入 1.5 按减小 → 1（整数）
    await input.setValue('1.5')
    expect(problems.at(-1)).toBe('请输入整数')
    await decBtn.trigger('click', { detail: 0 })
    expect(input.element.value).toBe('1')
    expect(problems.at(-1)).toBe('')
    expect(value.value).toBe(1)
  })

  it('atMin / atMax 跟随输入框实时草稿，超上限时允许按 − 退回范围并禁用 +（不反向锁死）', async () => {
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

    // 初始位于 min：− 禁用、+ 可用
    expect(decBtn.element.disabled).toBe(true)
    expect(incBtn.element.disabled).toBe(false)

    // 输入远超 max 的 99999：应立刻解锁 −、锁定 +
    await input.setValue('99999')
    expect(decBtn.element.disabled).toBe(false)
    expect(incBtn.element.disabled).toBe(true)

    // 按 − 退回合法上限 30000
    await decBtn.trigger('click', { detail: 0 })
    expect(input.element.value).toBe('30000')
    expect(value.value).toBe(30000)
    expect(decBtn.element.disabled).toBe(false)
    expect(incBtn.element.disabled).toBe(true)

    // 再输入低于 min 的 100：应锁定 −、解锁 +
    await input.setValue('100')
    expect(decBtn.element.disabled).toBe(true)
    expect(incBtn.element.disabled).toBe(false)

    // 按 ArrowUp 回到合法下限 5000
    await input.trigger('keydown', { key: 'ArrowUp' })
    expect(input.element.value).toBe('5000')
    expect(value.value).toBe(5000)
  })

  it('草稿无法解析为数字时回退到 modelValue 判断范围锁', async () => {
    wrapper = mount(QNumberInput, {
      props: { modelValue: 5000, min: 5000, max: 30000, integer: true, label: '超时' },
      attachTo: document.body,
    })
    const input = wrapper.get<HTMLInputElement>('input')
    const decBtn = wrapper.get<HTMLButtonElement>('button[aria-label="减小超时"]')
    const incBtn = wrapper.get<HTMLButtonElement>('button[aria-label="增大超时"]')

    await input.setValue('abc')
    expect(decBtn.element.disabled).toBe(true)
    expect(incBtn.element.disabled).toBe(false)
  })
})
