/**
 * 运行时侧 sqlScope 与 createScopedDB 包装测试（纯 SQL 解析测试在 @qqbot/sdk/src/sqlScope.test.ts）。
 */
import { describe, expect, it } from 'vitest'
import { createScopedDB } from './scoped.js'
import { prefixesCollide, tablePrefix } from './sqlScope.js'

const squash = (sql: string) => sql.replace(/\s+/g, ' ').trim()

describe('prefixesCollide', () => {
  it('- 与 _ 混用会落到同一前缀，同名不算碰撞', () => {
    expect(tablePrefix('my-plugin')).toBe(tablePrefix('my_plugin'))
    expect(prefixesCollide('my-plugin', 'my_plugin')).toBe(true)
    expect(prefixesCollide('hello', 'hello2')).toBe(false)
    expect(prefixesCollide('hello', 'hello')).toBe(false)
  })
})

describe('createScopedDB', () => {
  function recordingD1() {
    const seen: string[] = []
    const d1 = {
      async exec(sql: string) {
        seen.push(sql)
        return { count: 0, duration: 0 }
      },
    } as unknown as D1Database
    return { d1, seen }
  }

  function batchingD1() {
    const batches: Array<Array<{ sql: string; params: unknown[] }>> = []
    const d1 = {
      prepare(sql: string) {
        const stmt = { sql, params: [] as unknown[], bind: (...p: unknown[]) => ({ ...stmt, params: p }) }
        return stmt
      },
      async batch(statements: Array<{ sql: string; params: unknown[] }>) {
        batches.push(statements.map(({ sql, params }) => ({ sql, params })))
        return statements.map((s) =>
          s.sql.startsWith('SELECT') ? { results: [{ id: 1 }], meta: { changes: 0 } } : { results: [], meta: { changes: 2 } },
        )
      },
    } as unknown as D1Database
    return { d1, batches }
  }

  it('exec 展开表前缀并压行，纯注释/空白不调用 D1', async () => {
    const { d1, seen } = recordingD1()
    const db = createScopedDB(d1, 'hello')
    await db.exec(`
      CREATE TABLE IF NOT EXISTS {notes} (
        id TEXT PRIMARY KEY, -- 主键
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS {notes_ts} ON {notes}(ts);
    `)
    await db.exec('-- 以后再建表\n')
    await db.exec('   ')

    expect(seen).toHaveLength(1)
    expect(seen[0]).not.toMatch(/[\r\n]/)
    expect(squash(seen[0]!)).toBe(
      'CREATE TABLE IF NOT EXISTS p_hello_notes ( id TEXT PRIMARY KEY, ts INTEGER NOT NULL ); CREATE INDEX IF NOT EXISTS p_hello_notes_ts ON p_hello_notes(ts);',
    )
  })

  it('batch 展开前缀并整批发送，有越界时整批拒绝，空数组跳过，未绑 D1 报错', async () => {
    const { d1, batches } = batchingD1()
    const db = createScopedDB(d1, 'hello')
    const results = await db.batch([
      { sql: 'UPDATE {notes} SET v = ? WHERE id = ?', params: [1, 'a'] },
      { sql: 'SELECT id FROM {notes}' },
    ])
    expect(batches).toEqual([
      [
        { sql: 'UPDATE p_hello_notes SET v = ? WHERE id = ?', params: [1, 'a'] },
        { sql: 'SELECT id FROM p_hello_notes', params: [] },
      ],
    ])
    expect(results).toEqual([
      { changes: 2, results: [] },
      { changes: 0, results: [{ id: 1 }] },
    ])

    await expect(db.batch([{ sql: 'UPDATE {notes} SET v = 1' }, { sql: 'DELETE FROM rt_installs' }])).rejects.toThrow(
      /不属于本插件的表名 rt_installs/,
    )
    expect(await db.batch([])).toEqual([])
    expect(batches).toHaveLength(1)
    await expect(createScopedDB(undefined, 'hello').batch([{ sql: 'SELECT 1' }])).rejects.toThrow(/未绑定 D1/)
  })
})
