import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { nextTick, ref } from 'vue'
import type { JsonSchema } from '../../api/types.js'
import { SECRET_PLACEHOLDER_PREFIX } from '../../lib/schemaForm.js'
import SchemaMap from './SchemaMap.vue'

let wrapper: VueWrapper | null = null

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('SchemaMap', () => {
  it('additionalProperties: true 时清空已有的对象/数组 JSON 值，保持 JSON 文本框不卸载且可继续输入新 JSON', async () => {
    wrapper = mount(SchemaMap, {
      props: {
        schema: { type: 'object', additionalProperties: true },
        modelValue: { cfg: { a: 1 }, tags: ['x'] },
        path: 'extra',
        id: 'cfg-extra',
        label: '扩展项',
      },
    })

    const textareas = wrapper.findAll('textarea')
    expect(textareas).toHaveLength(2)
    const cfgTextareaEl = textareas[0]!.element

    // 清空文本：值为 undefined 时仍应保留同一个 <textarea>，不翻成 <input>
    await textareas[0]!.setValue('')
    await nextTick()

    expect(wrapper.findAll('textarea')).toHaveLength(2)
    expect(wrapper.findAll('textarea')[0]!.element).toBe(cfgTextareaEl)
    expect(wrapper.text()).toContain('还没填值')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()

    // 输入未完成的非法 JSON：仍留在同一个 <textarea> 并提示格式错误
    await wrapper.findAll('textarea')[0]!.setValue('{')
    await nextTick()
    expect(wrapper.findAll('textarea')[0]!.element).toBe(cfgTextareaEl)
    expect(wrapper.text()).toContain('不是合法的 JSON')

    // 输入新的合法 JSON：保持对象类型发出，不会变成字符串
    await wrapper.findAll('textarea')[0]!.setValue('{"b": 2}')
    await nextTick()
    expect(wrapper.findAll('textarea')[0]!.element).toBe(cfgTextareaEl)
    const emitted = wrapper.emitted('update:modelValue')
    expect(emitted).toBeDefined()
    expect(emitted![emitted!.length - 1]).toEqual([{ cfg: { b: 2 }, tags: ['x'] }])

    // 新添加的行仍默认按字符串单行输入编辑
    const addBtn = wrapper.findAll('button').find((b) => b.text().includes('添加一项'))!
    await addBtn.trigger('click')
    await nextTick()
    // 原有 2 个 JSON 行的键框 + 新增行的键框和值框 = 4 个 <input>
    expect(wrapper.findAll('input')).toHaveLength(4)
  })

  it('值对象含 writeOnly 的 key 属性时，DOM id 唯一，点击「更换」聚焦到密钥输入框而非映射键输入框', async () => {
    const schema: JsonSchema = {
      type: 'object',
      additionalProperties: {
        type: 'object',
        properties: {
          key: { type: 'string', title: 'API Key', writeOnly: true },
          url: { type: 'string', title: '地址' },
        },
      },
    }

    wrapper = mount(SchemaMap, {
      props: {
        schema,
        modelValue: {
          openai: {
            key: `${SECRET_PLACEHOLDER_PREFIX}/providers/openai/key`,
            url: 'https://api.example.com',
          },
        },
        path: 'providers',
        id: 'cfg-providers',
        label: '服务商',
      },
      attachTo: document.body,
    })

    const assertUniqueIds = () => {
      const ids = wrapper!.findAll('[id]').map((el) => el.attributes('id')!)
      expect(new Set(ids).size).toBe(ids.length)
    }
    assertUniqueIds()

    const mapKeyInput = wrapper.find<HTMLInputElement>('input[placeholder="键"]')
    expect(mapKeyInput.element.value).toBe('openai')

    const replaceBtn = wrapper.findAll('button').find((b) => b.text().trim() === '更换')!
    expect(replaceBtn).toBeDefined()
    await replaceBtn.trigger('click')
    await nextTick()

    assertUniqueIds()

    const secretInput = wrapper.find<HTMLInputElement>('input[type="password"]')
    expect(secretInput.exists()).toBe(true)
    expect(secretInput.attributes('id')).not.toBe(mapKeyInput.attributes('id'))
    expect(document.activeElement).toBe(secretInput.element)
    expect(document.activeElement).not.toBe(mapKeyInput.element)
  })

  it('响应式 ref 包裹的 schema 含对象/数组 default 时，点击「添加一项」不会因 Proxy 抛 DataCloneError', async () => {
    const reactiveSchema = ref<JsonSchema>({
      type: 'object',
      additionalProperties: {
        type: 'object',
        properties: {
          headers: { type: 'object', default: { accept: 'application/json' } },
          scopes: { type: 'array', items: { type: 'string' }, default: ['read'] },
        },
      },
    })

    wrapper = mount(SchemaMap, {
      props: {
        schema: reactiveSchema.value,
        modelValue: {},
        path: 'targets',
        id: 'cfg-targets',
        label: '目标',
      },
      attachTo: document.body,
    })

    const addBtn = wrapper.findAll('button').find((b) => b.text().includes('添加一项'))!
    await addBtn.trigger('click')
    await nextTick()

    expect(wrapper.findAll('input[placeholder="键"]')).toHaveLength(1)
  })
})
