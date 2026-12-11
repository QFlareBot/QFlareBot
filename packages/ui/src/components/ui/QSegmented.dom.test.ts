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

function mountSegmented(asyncCommit = false) {
  const tab = ref('general')
  const pending: Array<() => void> = []
  const Host = defineComponent({
    components: { QSegmented },
    setup() {
      const onUpdate = (next: string) => {
        if (asyncCommit) pending.push(() => { tab.value = next })
        else tab.value = next
      }
      return { tab, options: OPTIONS, onUpdate }
    },
    template: '<QSegmented :model-value="tab" :options="options" label="设置分区" @update:model-value="onUpdate" />',
  })
  wrapper = mount(Host, { attachTo: document.body })
  return {
    tab,
    tabs: () => wrapper!.findAll<HTMLButtonElement>('[role="tab"]'),
    commitNext: async () => {
      pending.shift()!()
      await nextTick()
      await nextTick()
    },
  }
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('QSegmented', () => {
  it('同步与异步更新 modelValue 时，方向键/Home/End 都会把焦点移到新选中标签', async () => {
    const sync = mountSegmented(false)
    sync.tabs()[0]!.element.focus()
    await sync.tabs()[0]!.trigger('keydown', { key: 'End' })
    await nextTick()
    expect(document.activeElement).toBe(sync.tabs()[2]!.element)

    wrapper!.unmount()
    const asyncSeg = mountSegmented(true)
    asyncSeg.tabs()[0]!.element.focus()
    for (const [from, key, to] of [[0, 'ArrowRight', 1], [1, 'End', 2], [2, 'ArrowLeft', 1], [1, 'Home', 0]] as const) {
      await asyncSeg.tabs()[from]!.trigger('keydown', { key })
      await nextTick()
      expect(asyncSeg.tabs()[from]!.attributes('aria-selected')).toBe('true')
      await asyncSeg.commitNext()
      expect(asyncSeg.tabs()[to]!.attributes('aria-selected')).toBe('true')
      expect(document.activeElement).toBe(asyncSeg.tabs()[to]!.element)
    }
  })

  it('异步落定前焦点离开、被外部改写或按 Home/End 命中当前项时，不误抢焦点', async () => {
    const outside = document.createElement('button')
    document.body.appendChild(outside)

    const { tab, tabs, commitNext } = mountSegmented(true)
    tabs()[0]!.element.focus()
    await tabs()[0]!.trigger('keydown', { key: 'ArrowRight' })
    outside.focus()
    await nextTick()
    await commitNext()
    expect(document.activeElement).toBe(outside)

    // 外部覆盖 + 延迟回调到达：不再把焦点拉到旧目标
    tab.value = 'general'
    await nextTick()
    tabs()[0]!.element.focus()
    await tabs()[0]!.trigger('keydown', { key: 'ArrowRight' })
    tab.value = 'advanced'
    await nextTick()
    await commitNext()
    expect(document.activeElement).toBe(tabs()[0]!.element)

    // 按 Home 命中当前项清除待聚焦标记
    tab.value = 'general'
    await nextTick()
    tabs()[0]!.element.focus()
    await tabs()[0]!.trigger('keydown', { key: 'ArrowRight' })
    await tabs()[0]!.trigger('keydown', { key: 'Home' })
    await commitNext()
    expect(document.activeElement).toBe(tabs()[0]!.element)
  })
})
