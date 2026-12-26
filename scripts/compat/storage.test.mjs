import { expect, it, onTestFinished } from 'vitest'
import { createKV } from '../../packages/runtime/src/testing/mocks.ts'
import { meterStorage, openDatabase } from './storage.mjs'

const sqlite = process.getBuiltinModule?.('node:sqlite')

function fixture() {
  const connection = openDatabase()
  onTestFinished(() => connection.close())
  const env = { KV: createKV() }
  const take = meterStorage(env, connection)
  return { db: env.DB, kv: env.KV, take }
}

it.runIf(sqlite)('KV 单键和批量读取都支持 JSON 选项，越界的请求不计入读取量', async () => {
  const { kv, take } = fixture()
  const keys = Array.from({ length: 100 }, (_, i) => String(i))
  kv.store.set('0', '{"v":1}')
  expect(await kv.get('0', { type: 'json' })).toEqual({ v: 1 })
  expect((await kv.get(keys, { type: 'json' })).get('0')).toEqual({ v: 1 })
  for (const invalid of [[], [...keys, '100']]) await expect(kv.get(invalid)).rejects.toThrow('100')
  expect(take()).toEqual({ 'kv.get': 101 })
})

it.runIf(sqlite)('允许双引号字符串、分号和尾注释，prepare 不静默丢弃第二句', async () => {
  const { db } = fixture()
  expect(await db.prepare('SELECT "旧;值" AS v; /* ; */ -- 注释').first('v')).toBe('旧;值')
  await db.exec('CREATE TABLE t(id INTEGER)')
  await expect(db.prepare('INSERT INTO t VALUES (1); -- ok\nSELECT * FROM missing').run()).rejects.toThrow('单条 SQL')
  expect(await db.prepare('SELECT * FROM t').first()).toBeNull()
})

it.runIf(sqlite)('重复 bind 保留各自的布尔参数，每条语句最多 100 个参数', async () => {
  const { db } = fixture()
  const read = db.prepare('SELECT ? AS v')
  const rows = await db.batch([read.bind(false), read.bind(true)])
  expect(rows.map((r) => r.results[0].v)).toEqual([0, 1])
  const many = (n) => db.prepare('SELECT ' + Array(n).fill('?').join(',')).bind(...Array(n).fill(0)).all()
  await many(100)
  await expect(many(101)).rejects.toThrow('100')
})

it.runIf(sqlite)('按 SQLite 的实际占位符检查缺参、编号和重复引用', async () => {
  const { db, take } = fixture()
  const read = db.prepare(`SELECT '?1' AS [??], ?2 AS b, /* ?101 */ ?1 AS a, ?2 AS c, ? AS d, "?" AS e -- ?`)
  expect(await read.bind(1, 2, 3).first()).toMatchObject({ a: 1, b: 2, c: 2, d: 3, e: '?' })
  await expect(read.bind(1, 2).first()).rejects.toThrow('参数')
  await expect(db.prepare('SELECT ?101').all()).rejects.toThrow('100')
  await expect(db.batch([db.prepare('SELECT ?, ?').bind(1)])).rejects.toThrow('参数')
  expect(await db.prepare('SELECT ?3 AS x').bind(1, 2, 3).first('x')).toBe(3)
  expect(take()).toEqual({ d1: 5 })
})

it.runIf(sqlite)('单条语句 OR FAIL 也要回滚，保留执行计数', async () => {
  const { db, take } = fixture()
  await db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY)')
  take()
  const insert = db.prepare('INSERT OR FAIL INTO t VALUES (1), (1)')
  await expect(insert.run()).rejects.toThrow('UNIQUE')
  expect(take()).toEqual({ d1: 1, changes: 1 })
  expect(await db.prepare('SELECT * FROM t').first()).toBeNull()
})

it.runIf(sqlite)('大整数按 D1 的数字格式读回，不因读取行号或 RETURNING 误报失败', async () => {
  const { db, take } = fixture()
  const id = '9007199254740993'
  await db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)')
  take()
  const insert = await db.prepare('INSERT INTO t(id) VALUES (?)').bind(id).run()
  expect(insert.meta.last_row_id).toBe(Number(id))
  const updated = await db.prepare("UPDATE t SET v = 'ok' RETURNING id").run()
  expect(updated.results).toEqual([{ id: Number(id) }])
  expect(await db.prepare('SELECT CAST(id AS TEXT), v FROM t').raw()).toEqual([[id, 'ok']])
  expect(await db.prepare('SELECT 5 AS n UNION ALL SELECT id FROM t').first('n')).toBe(5)
  expect(take()).toEqual({ d1: 4, changes: 2 })
})

it.runIf(sqlite)('字节数组与 ArrayBuffer 往返 BLOB，各查询入口均返回字节数组', async () => {
  const { db } = fixture()
  const bytes = [0, 65, 255]
  const read = db.prepare('SELECT ? AS data')
  expect(await read.bind(bytes).first('data')).toEqual(bytes)
  expect(await read.bind(Uint8Array.from(bytes).buffer).raw()).toEqual([[bytes]])
  expect((await read.bind(Uint8Array.from([1, ...bytes]).subarray(1)).all()).results).toEqual([{ data: bytes }])
  expect((await db.batch([read.bind([])]))[0].results).toEqual([{ data: [] }])
  await db.exec('CREATE TABLE t(v BLOB)')
  expect((await db.prepare('INSERT INTO t VALUES (?) RETURNING v').bind(bytes).run()).results).toEqual([{ v: bytes }])
  expect(await db.prepare('SELECT typeof(v) AS t FROM t').first('t')).toBe('blob')
  // Miniflare 按元素转字节，DataView 没有可枚举的数组元素。
  expect(await read.bind(new Uint16Array([65535])).first('data')).toEqual([255])
  expect(await read.bind(new DataView(new ArrayBuffer(2))).first('data')).toEqual([])
  expect(await read.bind([1.5, 255.9]).first('data')).toEqual([1, 255])
  for (const bad of [[256], [-1], [NaN], ['1']]) expect(() => read.bind(bad)).toThrow('字节数组')
})

it.runIf(sqlite)('失败的 batch 不回滚同时发起的独立写入，计数保留回滚的改动', async () => {
  const { db, take } = fixture()
  await db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY)')
  take()
  const insert = (id) => db.prepare('INSERT INTO t VALUES (?)').bind(id)
  const failed = db.batch([insert(1), db.prepare('INSERT INTO missing VALUES (2)')])
  const write = insert(3).run()
  await expect(failed).rejects.toThrow('no such table')
  expect((await write).meta).toEqual({ changes: 1, last_row_id: 3 })
  expect(take()).toEqual({ d1: 3, changes: 2 })
  expect(await db.prepare('SELECT id FROM t').raw()).toEqual([[3]])
})

it.runIf(sqlite)('exec 中途失败时回滚前面已执行的语句', async () => {
  const { db } = fixture()
  await db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY)')
  await expect(db.exec('INSERT INTO t VALUES (1)\nINSERT INTO missing VALUES (2)')).rejects.toThrow('no such table')
  expect(await db.prepare('SELECT * FROM t').first()).toBeNull()
})

it.runIf(sqlite)('run 和 batch 均统计级联删除，后续 DDL 不沿用前一条的改动数', async () => {
  const { db, take } = fixture()
  await db.exec(`CREATE TABLE p(id INTEGER PRIMARY KEY)
    CREATE TABLE c(pid INTEGER REFERENCES p(id) ON DELETE CASCADE)
    INSERT INTO p VALUES (1), (2)
    INSERT INTO c VALUES (1), (1), (2), (2)`)
  take()
  const remove = (id) => db.prepare('DELETE FROM p WHERE id = ?').bind(id)
  const one = await remove(1).run()
  const [two, read] = await db.batch([remove(2), db.prepare('SELECT * FROM c')])
  const ddl = await db.prepare('CREATE TABLE extra (id INTEGER)').run()
  expect([one, two, read, ddl].map((r) => r.meta.changes)).toEqual([3, 3, 0, 0])
  expect(take()).toEqual({ d1: 4, changes: 6 })
})
