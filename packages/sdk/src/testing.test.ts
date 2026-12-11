/**
 * 测试替身要和线上一致：线上会拒绝的写法，本地测试里也得拒绝，否则测试全绿、装上机器人才报错。
 */
import { describe, expect, it } from 'vitest'
import type { DBStatement, ScopedDB } from './context.js'
import { definePlugin } from './plugin.js'
import { createMockContext, createMockSession, runButton, runCommand } from './testing.js'

function recordingDB() {
  const seen: Array<{ method: string; sql: string; params: unknown[] }> = []
  const db: ScopedDB = {
    table: (n) => `fake_${n}`,
    async exec(sql) {
      seen.push({ method: 'exec', sql, params: [] })
    },
    async run(sql, ...params) {
      seen.push({ method: 'run', sql, params })
      return { changes: 1 }
    },
    async all<T>(sql: string, ...params: unknown[]) {
      seen.push({ method: 'all', sql, params })
      return [{ id: 1 }] as T[]
    },
    async first<T>(sql: string, ...params: unknown[]) {
      seen.push({ method: 'first', sql, params })
      return { id: 1 } as T
    },
  }
  return { db, seen }
}

const plugin = { name: 'hello' }

describe('mock ctx.db 线上一致性', () => {
  it('强制走表名检查与 exec 压行校验，未提供 db 时先查表名再报错', async () => {
    const { db, seen } = recordingDB()
    const ctx = createMockContext(plugin, { db })
    await expect(ctx.db.run('DELETE FROM rt_installs')).rejects.toThrow(/不属于本插件的表名/)
    await expect(ctx.db.exec("INSERT INTO {notes} (v) VALUES ('a\nb')")).rejects.toThrow(/引号内不能换行/)
    expect(seen).toEqual([])

    await ctx.db.run('INSERT INTO {notes} (id) VALUES (?)', 1)
    expect(seen).toEqual([{ method: 'run', sql: 'INSERT INTO {notes} (id) VALUES (?)', params: [1] }])

    const bare = createMockContext(plugin)
    await expect(bare.db.run('SELECT * FROM rt_installs')).rejects.toThrow(/不属于本插件的表名/)
    await expect(bare.db.run('SELECT * FROM {notes}')).rejects.toThrow(/mock 环境未提供 db/)
    await expect(bare.db.batch([{ sql: 'SELECT * FROM {notes}' }])).rejects.toThrow(/mock 环境未提供 db/)
  })

  it('rewriteSql: true 时展开前缀并压行；batch 整批预检且老替身无 batch 时显式报错', async () => {
    const { db, seen } = recordingDB()
    const batches: DBStatement[][] = []
    const ctx = createMockContext(
      { name: 'my-plugin' },
      {
        rewriteSql: true,
        db: {
          ...db,
          batch: async <T>(s: readonly DBStatement[]) => {
            batches.push([...s])
            return s.map(() => ({ changes: 1, results: [] as T[] }))
          },
        },
      },
    )
    await ctx.db.exec('CREATE TABLE IF NOT EXISTS {notes} (\n  id INTEGER PRIMARY KEY -- 主键\n);')
    await ctx.db.run('INSERT INTO {notes} (id) VALUES (?)', 1)
    await ctx.db.batch([{ sql: 'UPDATE {notes} SET body = ? WHERE id = ?', params: ['ok', 1] }])

    expect(seen[0]!.sql.replace(/\s+/g, ' ').trim()).toBe('CREATE TABLE IF NOT EXISTS p_my_plugin_notes ( id INTEGER PRIMARY KEY );')
    expect(seen[1]!.sql).toBe('INSERT INTO p_my_plugin_notes (id) VALUES (?)')
    expect(batches).toEqual([[{ sql: 'UPDATE p_my_plugin_notes SET body = ? WHERE id = ?', params: ['ok', 1] }]])

    // batch 有一条越界整批不发；空数组直接返回
    await expect(ctx.db.batch([{ sql: 'UPDATE {notes} SET v = 1' }, { sql: 'DELETE FROM rt_installs' }])).rejects.toThrow(
      /不属于本插件的表名/,
    )
    expect(await ctx.db.batch([])).toEqual([])
    expect(batches).toHaveLength(1)

    // 替身未实现 batch 时显式报错
    const noBatch = createMockContext(plugin, { db })
    await expect(noBatch.db.batch([{ sql: 'UPDATE {notes} SET v = 1' }])).rejects.toThrow(/没有实现 batch/)
  })
})

describe('mock session 线上约束', () => {
  it('被动回复达上限拒绝写入，typing 不占额度，stream 独立缓冲且结束幂等', async () => {
    const session = createMockSession({ maxPassiveReplies: 2 })
    await session.typing(5)
    const a = session.stream()
    const b = session.stream()
    await a.write('a')
    await b.write('b')
    expect((await a.end('1')).ok).toBe(true)
    await a.end('重复结束')
    expect((await a.write('关闭后')).ok).toBe(false)
    expect((await b.end('2')).ok).toBe(true)
    expect((await session.reply('超限')).ok).toBe(false)
    expect(session.replies).toEqual(['a1', 'b2'])
    expect(session.typingSeconds).toEqual([5])

    const spammer = definePlugin({
      name: 'spam',
      commands: { async *spam() { for (let i = 1; i <= 7; i++) yield `${i}` } },
    })
    expect((await runCommand(spammer, 'spam')).replies).toEqual(['1', '2', '3', '4', '5'])
    expect((await runCommand(spammer, 'spam', '', { session: { maxPassiveReplies: 10 } })).replies).toHaveLength(7)
  })

  it('canReply 默认按 messageId / EVENT_ID_REPLYABLE 推导并支持覆盖；interaction.ack 幂等', async () => {
    expect(createMockSession().canReply).toBe(true)
    expect(createMockSession({ messageId: null, interaction: { buttonId: 'ok' } }).canReply).toBe(true)
    expect(createMockSession({ messageId: null, rawType: 'GROUP_ADD_ROBOT' }).canReply).toBe(true)
    expect(createMockSession({ messageId: null, event: 'qq.group.robot_added' }).canReply).toBe(true)

    const nonReplyable = createMockSession({ messageId: null, event: 'qq.group.robot_removed' })
    expect(nonReplyable.canReply).toBe(false)
    expect((await nonReplyable.reply('hi')).ok).toBe(false)
    expect(nonReplyable.replies).toEqual([])
    expect(createMockSession({ messageId: null, canReply: true }).canReply).toBe(true)
    expect((await createMockSession({ canReply: false }).reply('hi')).ok).toBe(false)

    const interactive = createMockSession({ interaction: { buttonId: 'ok' } })
    expect(await interactive.interaction!.ack(0)).toBe(true)
    expect(await interactive.interaction!.ack(4)).toBe(false)
    expect(interactive.acks).toEqual([0])
  })
})

describe('flushWaitUntil 与 runCommand / runButton', () => {
  it('flushWaitUntil 等待链式后台任务并暴露且清空异常', async () => {
    const ctx = createMockContext(plugin)
    const order: string[] = []
    ctx.waitUntil(
      Promise.resolve().then(() => {
        order.push('first')
        ctx.waitUntil(Promise.resolve().then(() => void order.push('second')))
      }),
    )
    await ctx.flushWaitUntil()
    expect(order).toEqual(['first', 'second'])

    ctx.waitUntil(Promise.reject(new Error('bg-fail')))
    await expect(ctx.flushWaitUntil()).rejects.toThrow('bg-fail')
    await expect(ctx.flushWaitUntil()).resolves.toBeUndefined()
  })

  it('runCommand / runButton 忽略大小写与多余空格，支持跨调用复用 ctx', async () => {
    const p = definePlugin({
      name: 'counter',
      commands: {
        'Pixiv Random': {
          aliases: ['PR'],
          async handler({ ctx, argText }) {
            const count = Number((await ctx.kv.get('count')) ?? '0') + 1
            await ctx.kv.put('count', String(count))
            ctx.waitUntil(ctx.kv.put('last', argText))
            return `#${count}:${argText}`
          },
        },
      },
      buttons: {
        reset: {
          async handler({ ctx }) {
            await ctx.kv.delete('count')
            return 0
          },
        },
      },
    })

    const first = await runCommand(p, 'pixiv  random', 'cat')
    expect(first.replies).toEqual(['#1:cat'])
    await first.ctx.flushWaitUntil()
    expect(first.ctx.kv.data.get('last')).toBe('cat')

    const shared = createMockContext(p)
    expect((await runCommand(p, 'pr', 'dog', { ctx: shared })).replies).toEqual(['#1:dog'])
    expect((await runCommand(p, 'PIXIV RANDOM', 'bird', { ctx: shared })).replies).toEqual(['#2:bird'])
    const btn = await runButton(p, 'reset', '', { ctx: shared })
    expect(btn.code).toBe(0)
    expect(shared.kv.data.has('count')).toBe(false)
  })
})
