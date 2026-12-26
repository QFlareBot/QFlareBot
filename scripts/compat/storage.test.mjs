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
