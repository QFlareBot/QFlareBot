import { describe, expect, it } from 'vitest'
import { runButton, runCommand } from '@qqbot/sdk/testing'
import plugin from './index.js'

describe('example plugin', () => {
  it('hello 用默认配置回复问候语与参数', async () => {
    expect((await runCommand(plugin, 'hello', '世界')).replies).toEqual(['你好 世界'])
    expect((await runCommand(plugin, 'hello')).replies).toEqual(['你好'])
  })

  it('使用面板保存的配置', async () => {
    const session = await runCommand(plugin, 'hello', 'Bob', { ctx: { config: { greeting: 'Hi' } } })
    expect(session.replies).toEqual(['Hi Bob'])
  })

  it('生成器逐条回复', async () => {
    expect((await runCommand(plugin, 'count', '2')).replies).toEqual(['1', '2'])
  })

  it('count 对越界与非法输入做边界收敛', async () => {
    expect((await runCommand(plugin, 'count')).replies).toEqual(['1', '2', '3'])
    expect((await runCommand(plugin, 'count', '0')).replies).toEqual(['1', '2', '3'])
    expect((await runCommand(plugin, 'count', '-2')).replies).toEqual(['1'])
    expect((await runCommand(plugin, 'count', '0.5')).replies).toEqual(['1'])
    expect((await runCommand(plugin, 'count', '2.9')).replies).toEqual(['1', '2'])
    expect((await runCommand(plugin, 'count', '99')).replies).toEqual(['1', '2', '3', '4', '5'])
    expect((await runCommand(plugin, 'count', 'abc')).replies).toEqual(['1', '2', '3'])
  })

  it('remember 空输入返回用法提示且不写 KV，非空内容才写入', async () => {
    const empty = await runCommand(plugin, 'remember')
    expect(empty.replies).toEqual(['用法：/remember <内容>'])
    expect(empty.ctx.kv.data.size).toBe(0)

    const blank = await runCommand(plugin, 'remember', '   ')
    expect(blank.replies).toEqual(['用法：/remember <内容>'])
    expect(blank.ctx.kv.data.size).toBe(0)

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
