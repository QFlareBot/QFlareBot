import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../../api/client.js'
import type { TestEventResult } from '../../api/types.js'
import { resetStatus } from '../../composables/useStatus.js'
import ChatMessage from './ChatMessage.vue'
import SimulatorPanel from './SimulatorPanel.vue'

let wrapper: VueWrapper

function mountSimulator(commandPrefixes?: string[], streams: TestEventResult['streams'] = []) {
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
    ok: true, matched: [], errors: [], outbox: [], acks: [], recalls: [], streams,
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
