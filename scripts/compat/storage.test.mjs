import { expect, it, onTestFinished } from 'vitest'
import { meterStorage } from './storage.mjs'

const sqlite = process.getBuiltinModule?.('node:sqlite')

function fixture() {
  const connection = new sqlite.DatabaseSync(':memory:')
  onTestFinished(() => connection.close())
  const env = { KV: {} }
  const take = meterStorage(env, connection)
  return { db: env.DB, take }
}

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
