import { describe, expect, it } from 'vitest'
import { runButton, runCommand } from '@qqbot/sdk/testing'
import plugin from './index.js'

describe('example plugin', () => {
  it('hello 用默认配置或面板配置回复问候语', async () => {
    expect((await runCommand(plugin, 'hello', '世界')).replies).toEqual(['你好 世界'])
    expect((await runCommand(plugin, 'hello')).replies).toEqual(['你好'])
    expect((await runCommand(plugin, 'hello', 'Bob', { ctx: { config: { greeting: 'Hi' } } })).replies).toEqual(['Hi Bob'])
  })

  it('生成器逐条回复', async () => {
    expect((await runCommand(plugin, 'count', '2')).replies).toEqual(['1', '2'])
  })

  it('remember 校验参数并写入 KV', async () => {
    const empty = await runCommand(plugin, 'remember', '   ')
    expect(empty.replies).toEqual(['用法：/remember <内容>'])
    expect(empty.ctx.kv.data.size).toBe(0)

    const saved = await runCommand(plugin, 'remember', '买牛奶')
    expect(saved.replies).toEqual(['记住了'])
    expect(saved.ctx.kv.data.get(`note:${saved.userId}`)).toBe('买牛奶')
  })

  it('按键回调返回消息', async () => {
    const { session, code } = await runButton(plugin, 'confirm', 'yes')
    expect(session.replies).toEqual(['已确认（yes）'])
    expect(code).toBeUndefined()
  })
})
