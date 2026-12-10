import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { defineComponent, nextTick, ref } from 'vue'
import QSegmented from './QSegmented.vue'

const OPTIONS = [
  { value: 'general', label: '常规' },
  { value: 'permission', label: '权限' },
  { value: 'advanced', label: '高级' },
]

let wrapper: VueWrapper | null = null

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('QSegmented', () => {
  it('同步更新 modelValue 时，ArrowRight / ArrowLeft / Home / End 都能把焦点移到新选中的标签', async () => {
    const Host = defineComponent({
      components: { QSegmented },
      setup() {
        const tab = ref('general')
        return { tab, options: OPTIONS }
      },
      template: '<QSegmented v-model="tab" :options="options" label="设置分区" />',
    })

    wrapper = mount(Host, { attachTo: document.body })
    const tabs = () => wrapper!.findAll<HTMLButtonElement>('[role="tab"]')

    tabs()[0]!.element.focus()
    expect(document.activeElement).toBe(tabs()[0]!.element)

    await tabs()[0]!.trigger('keydown', { key: 'ArrowRight' })
    await nextTick()
    expect(tabs()[1]!.attributes('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(tabs()[1]!.element)

    await tabs()[1]!.trigger('keydown', { key: 'End' })
    await nextTick()
    expect(tabs()[2]!.attributes('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(tabs()[2]!.element)

    await tabs()[2]!.trigger('keydown', { key: 'ArrowLeft' })
    await nextTick()
    expect(tabs()[1]!.attributes('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(tabs()[1]!.element)

    await tabs()[1]!.trigger('keydown', { key: 'Home' })
    await nextTick()
    expect(tabs()[0]!.attributes('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(tabs()[0]!.element)
  })

  it('父组件异步更新 modelValue（如 useQueryTab / Vue Router replace）时，等新值落定再把焦点移到目标标签', async () => {
    const pending: Array<() => void> = []
    const Host = defineComponent({
      components: { QSegmented },
      setup() {
        const tab = ref('general')
        const onUpdate = (next: string) => {
          pending.push(() => {
            tab.value = next
          })
        }
        return { tab, options: OPTIONS, onUpdate }
      },
      template: '<QSegmented :model-value="tab" :options="options" label="设置分区" @update:model-value="onUpdate" />',
    })

    wrapper = mount(Host, { attachTo: document.body })
    const tabs = () => wrapper!.findAll<HTMLButtonElement>('[role="tab"]')

    const step = async (fromIdx: number, key: string, expectedIdx: number) => {
      await tabs()[fromIdx]!.trigger('keydown', { key })
      await nextTick()
      // 模拟路由尚未 resolve：此时 modelValue 仍未变化
      expect(tabs()[fromIdx]!.attributes('aria-selected')).toBe('true')
      // 路由异步提交新 query
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
      pending.shift()!()
      await nextTick()
      await nextTick()
      expect(tabs()[expectedIdx]!.attributes('aria-selected')).toBe('true')
      expect(document.activeElement).toBe(tabs()[expectedIdx]!.element)
    }

    tabs()[0]!.element.focus()
    await step(0, 'ArrowRight', 1)
    await step(1, 'End', 2)
    await step(2, 'ArrowLeft', 1)
    await step(1, 'Home', 0)
  })

  it('异步更新落定前焦点离开标签栏时，不抢回焦点', async () => {
    const outside = document.createElement('button')
    outside.textContent = '外部按钮'
    document.body.appendChild(outside)

    let commit: (() => void) | null = null
    const Host = defineComponent({
      components: { QSegmented },
      setup() {
        const tab = ref('general')
        const onUpdate = (next: string) => {
          commit = () => {
            tab.value = next
          }
        }
        return { tab, options: OPTIONS, onUpdate }
      },
      template: '<QSegmented :model-value="tab" :options="options" label="设置分区" @update:model-value="onUpdate" />',
    })

    wrapper = mount(Host, { attachTo: document.body })
    const tabs = wrapper.findAll<HTMLButtonElement>('[role="tab"]')
    tabs[0]!.element.focus()

    await tabs[0]!.trigger('keydown', { key: 'ArrowRight' })
    outside.focus()
    await nextTick()

    commit!()
    await nextTick()
    await nextTick()
    expect(tabs[1]!.attributes('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(outside)
  })

  it('外部改写 modelValue 或按 Home/End 命中当前项时清除待聚焦标记，后续不会误抢焦点', async () => {
    const tab = ref('general')
    let commit: (() => void) | null = null
    const Host = defineComponent({
      components: { QSegmented },
      setup() {
        const onUpdate = (next: string) => {
          commit = () => {
            tab.value = next
          }
        }
        return { tab, options: OPTIONS, onUpdate }
      },
      template: '<QSegmented :model-value="tab" :options="options" label="设置分区" @update:model-value="onUpdate" />',
    })

    wrapper = mount(Host, { attachTo: document.body })
    const tabs = wrapper.findAll<HTMLButtonElement>('[role="tab"]')
    tabs[0]!.element.focus()

    // 1) 按 ArrowRight 准备切到 permission，但在落定前被外部直接切到了 advanced
    await tabs[0]!.trigger('keydown', { key: 'ArrowRight' })
    tab.value = 'advanced'
    await nextTick()
    await nextTick()
    expect(tabs[2]!.attributes('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(tabs[0]!.element)

    // 之后即便外部或延迟回调再切回 permission，也不应再把焦点拉过去
    commit!()
    await nextTick()
    await nextTick()
    expect(tabs[1]!.attributes('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(tabs[0]!.element)

    // 2) 回到 general 后按 ArrowRight 再按 Home（命中当前项），延迟提交的 permission 同样不能抢焦点
    tab.value = 'general'
    await nextTick()
    tabs[0]!.element.focus()
    await tabs[0]!.trigger('keydown', { key: 'ArrowRight' })
    await tabs[0]!.trigger('keydown', { key: 'Home' })
    commit!()
    await nextTick()
    await nextTick()
    expect(tabs[1]!.attributes('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(tabs[0]!.element)
  })
})
