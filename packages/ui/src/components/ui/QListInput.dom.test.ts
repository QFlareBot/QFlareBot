import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { defineComponent, nextTick, ref } from 'vue'
import QListInput from './QListInput.vue'

let wrapper: VueWrapper | null = null

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('QListInput', () => {
  it('删除第 0 行时即便退场节点仍在 TransitionGroup DOM 中保留，焦点也落到存活行而非退场输入框', async () => {
    const Host = defineComponent({
      components: { QListInput },
      setup() {
        const items = ref(['alpha', 'beta'])
        return { items }
      },
      template: '<QListInput v-model="items" label="管理员" />',
    })

    wrapper = mount(Host, {
      attachTo: document.body,
      global: { stubs: { transitionGroup: false } },
    })

    // 模拟浏览器里 <TransitionGroup name="list"> 的 320ms 退场动画：延迟真正从 DOM 移除被删节点
    const listEl = wrapper.element.firstElementChild as HTMLElement
    const origRemoveChild = listEl.removeChild.bind(listEl)
    let finishLeave: (() => void) | null = null
    listEl.removeChild = ((child: Node) => {
      finishLeave = () => origRemoveChild(child)
      return child
    }) as typeof listEl.removeChild

    await wrapper.findAll('button[aria-label^="删除"]')[0]!.trigger('click')
    await nextTick()

    const inputs = listEl.querySelectorAll<HTMLInputElement>('input')
    expect(inputs.length).toBe(2)
    expect(inputs[0]!.value).toBe('alpha')
    expect(inputs[1]!.value).toBe('beta')
    // 焦点必须落在存活的 beta 输入框，而不是退场中的 alpha 输入框
    expect(document.activeElement).toBe(inputs[1])

    // 320ms 后退场节点真正卸载，焦点保持在 beta 上不掉回 document.body
    expect(finishLeave).not.toBeNull()
    finishLeave!()
    expect(listEl.querySelectorAll('input').length).toBe(1)
    expect(document.activeElement).toBe(inputs[1])
  })

  it('新增行聚焦新行，删除非首行聚焦前一行，仅剩一行时清空并保持焦点', async () => {
    const Host = defineComponent({
      components: { QListInput },
      setup() {
        const items = ref(['one', 'two'])
        return { items }
      },
      template: '<QListInput v-model="items" label="群 ID" />',
    })

    wrapper = mount(Host, { attachTo: document.body })

    // 点击「添加一条」→ 聚焦第 3 行
    await wrapper.find('button:not([aria-label])').trigger('click')
    await nextTick()
    let inputs = wrapper.findAll<HTMLInputElement>('input')
    expect(inputs).toHaveLength(3)
    expect(document.activeElement).toBe(inputs[2]!.element)

    // 删除最后一行 → 聚焦第 2 行
    await wrapper.findAll('button[aria-label^="删除"]')[2]!.trigger('click')
    await nextTick()
    inputs = wrapper.findAll<HTMLInputElement>('input')
    expect(inputs).toHaveLength(2)
    expect(document.activeElement).toBe(inputs[1]!.element)

    // 删掉第 1 行后再删仅剩的一行 → 清空内容并保持焦点
    await wrapper.findAll('button[aria-label^="删除"]')[0]!.trigger('click')
    await nextTick()
    await wrapper.findAll('button[aria-label^="删除"]')[0]!.trigger('click')
    await nextTick()
    inputs = wrapper.findAll<HTMLInputElement>('input')
    expect(inputs).toHaveLength(1)
    expect(inputs[0]!.element.value).toBe('')
    expect(document.activeElement).toBe(inputs[0]!.element)
  })
})
