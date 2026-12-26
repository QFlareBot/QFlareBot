import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../../api/client.js'
import type { TestEventResult } from '../../api/types.js'
import { resetStatus } from '../../composables/useStatus.js'
import ChatMessage from './ChatMessage.vue'
import SimulatorPanel from './SimulatorPanel.vue'

let wrapper: VueWrapper

function mountSimulator(
  commandPrefixes?: string[],
  streams: TestEventResult['streams'] = [],
  outbox: TestEventResult['outbox'] = [],
  diagnostics: Pick<TestEventResult, 'logs' | 'denied'> = {},
) {
  vi.spyOn(api, 'status').mockResolvedValue({
    ok: true, runtime: '0.9.2', projection: null, bot: null, webhookPath: '/webhook', stats: null,
    bindings: { kv: true, d1: true, r2: false },
    snapshot: { revision: 1, safeMode: false, logContent: false, commandPrefixes },
    plugins: [{
      name: 'sid', displayName: '会话信息', version: '1', description: '', enabled: true, priority: 0, groups: null,
      config: null, configSchema: null, permissions: [], error: null, installed: false, origin: null, removing: false,
      depends: [], services: [], dependents: [], events: [], buttons: [], cron: [], routes: [], ui: null,
      commands: [{ name: 'sid', aliases: ['id'] }],
    }],
  })
  const send = vi.spyOn(api, 'testEvent').mockResolvedValue({
    ok: true, matched: [], errors: [], outbox, acks: [], recalls: [], streams, ...diagnostics,
    session: { event: 'qq.c2c.message', scene: 'c2c', userId: 'U', content: '', canReply: true, interaction: null },
  })
  wrapper = mount(SimulatorPanel)
  return send
}

afterEach(() => {
  wrapper.unmount()
  resetStatus()
  vi.restoreAllMocks()
})

it.each([
  { prefixes: ['!', '/'], prefix: '!' },
  { prefixes: [null, '!', 2] as unknown as string[], prefix: '!' },
  { prefixes: [], prefix: '' },
  { prefixes: undefined, prefix: '/' },
])('模拟器预填、快捷发送与命令补全跟随前缀 $prefixes', async ({ prefixes, prefix }) => {
  const send = mountSimulator(prefixes)
  await flushPromises()
  const input = wrapper.get<HTMLInputElement>('[aria-label="消息内容"]')
  expect(input.element.value).toBe(prefix + 'sid')
  await wrapper.findAll('button').find((b) => b.text() === prefix + 'id')!.trigger('click')
  await flushPromises()
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: prefix + 'id' }))
  expect(wrapper.text()).toContain('没有回复')
  await wrapper.findAll('button').find((b) => b.text() === prefix + 'sid')!.trigger('click')
  expect(input.element.value).toBe(prefix + 'sid')
  expect(send).toHaveBeenCalledTimes(1)
})

it('重叠前缀下仅给歧义命令加空格，预填、提示、快捷发送和补全保持一致', async () => {
  const send = mountSimulator(['!', '!si', '/'])
  await flushPromises()
  const input = wrapper.get<HTMLInputElement>('[aria-label="消息内容"]')
  expect(input.element.value).toBe('! sid')
  expect(input.element.placeholder).toContain('! sid')
  await wrapper.findAll('button').find((b) => b.text() === '! sid')!.trigger('click')
  await flushPromises()
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: '! sid' }))
  await wrapper.findAll('button').find((b) => b.text() === '!id')!.trigger('click')
  expect(input.element.value).toBe('!id')
  await wrapper.findAll('button').find((b) => b.text() === '! sid')!.trigger('click')
  expect(input.element.value).toBe('! sid')
})

it('只把运行时诊断作为未命中提示，插件日志保留在详情中', async () => {
  mountSimulator(undefined, [], [], { logs: [
    { ts: 1, level: 'debug', scope: 'plugin:demo', message: '插件自己的提示' },
    { ts: 2, level: 'debug', scope: 'runtime:command', message: 'sid / sid 不支持当前场景。' },
  ] })
  await flushPromises()
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.text()).toContain('不支持当前场景')
  expect(wrapper.text()).not.toContain('插件自己的提示')
  expect(wrapper.text()).not.toContain('静默处理')
  await wrapper.findAll('button').find((b) => b.text().includes('处理器命中'))!.trigger('click')
  expect(wrapper.get('pre code').text()).toContain('插件自己的提示')
})

const regexDenied = { plugin: 'guard', kind: 'regex', name: '^/' } as const
const commandDenied = { plugin: 'sid', kind: 'command', name: 'sid' } as const

it.each([
  { denied: [regexDenied], label: '正则' },
  { denied: [commandDenied], label: '命令' },
  { denied: [regexDenied, commandDenied], label: '命令和正则' },
])('权限不足提示区分$label', async ({ denied, label }) => {
  mountSimulator(undefined, [], [], { denied })
  await flushPromises()
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.text()).toContain(`命中${label}但权限不足`)
  expect(wrapper.text()).not.toContain('静默处理')
})

it('正则权限拒绝不遮住指令被禁用的诊断', async () => {
  mountSimulator(undefined, [], [], {
    denied: [regexDenied],
    logs: [{ ts: 1, level: 'debug', scope: 'runtime:command', message: 'sid / sid 所属插件已禁用。' }],
  })
  await flushPromises()
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.text()).toContain('sid / sid 所属插件已禁用。')
  expect(wrapper.text()).not.toContain('命中命令但权限不足')
  expect(wrapper.text()).toContain('1 个权限拒绝')
})

it.each([
  { prefixes: ['', 'si'], expected: 'si sid' },
  { prefixes: ['!', '!si', '! si'], expected: '! si sid' },
])('旧配置 $prefixes 加空格仍有歧义时选用最长前缀', async ({ prefixes, expected }) => {
  mountSimulator(prefixes)
  await flushPromises()
  expect(wrapper.get<HTMLInputElement>('[aria-label="消息内容"]').element.value).toBe(expected)
})

it('流式回复按消息序号穿插在普通回复之间，保留原始分片', async () => {
  const target = { scene: 'c2c', id: 'U' }
  mountSimulator(undefined, [
    { msgSeq: 1, index: 0, content: '首', final: false },
    { msgSeq: 3, index: 0, content: '最后', final: true },
    { msgSeq: 1, index: 1, content: '先', final: true },
  ], [{ target, message: '接着', options: { msgSeq: 2 } }])
  await flushPromises()
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.findAllComponents(ChatMessage).map((reply) => reply.props('message'))).toEqual(['首先', '接着', '最后'])
})

it('流式回复按消息序号分组，兼容旧版顺序分片，展开详情保留原分片', async () => {
  const streams = [
    { msgSeq: 1, index: 0, content: '早', final: false },
    { msgSeq: 2, index: 0, content: '晚', final: false },
    { msgSeq: 2, index: 1, content: '安', final: true },
    { msgSeq: 1, index: 1, content: '上好', final: true },
    { index: 0, content: '你', final: false },
    { index: 1, content: '好', final: true },
    { index: 0, content: '再见', final: true },
  ]
  mountSimulator(undefined, streams)
  await flushPromises()
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.findAllComponents(ChatMessage).map((reply) => reply.props('message'))).toEqual(['早上好', '晚安', '你好', '再见'])
  expect(wrapper.text()).not.toContain('没有回复')
  await wrapper.findAll('button').find((b) => b.text().includes('处理器命中'))!.trigger('click')
  expect(JSON.parse(wrapper.get('pre code').text())).toEqual(streams)
})
