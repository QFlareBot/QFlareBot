import { expect, it, onTestFinished, vi } from 'vitest'
import { listInFlightInstalls } from '../../packages/runtime/src/manifestStore.ts'
import { meterStorage, openDatabase } from './storage.mjs'

it.runIf(process.getBuiltinModule?.('node:sqlite'))('构建复核沿用在途索引，只在面板首查时补建超时索引', async () => {
  const sql = openDatabase()
  onTestFinished(() => sql.close())
  const env = { KV: {} }
  const take = meterStorage(env, sql)
  const db = env.DB
  await listInFlightInstalls(db)
  sql.exec(`INSERT INTO rt_installs (id, action, manifest_hash, status, ts, build_uuid, error) VALUES
    ('old', 'build', 'h', 'failed', 1, 'a', 'timeout'),
    ('retry', 'build', 'h', 'failed', 2, 'b', 'timeout'),
    ('new', 'build', 'h', 'building', 3, 'c', NULL),
    ('pending', 'install', 'h', 'pending', 0, NULL, NULL)`)
  take()
  const prepare = vi.spyOn(db, 'prepare')
  expect((await listInFlightInstalls(db, 2)).map((r) => r.id)).toEqual(['new', 'retry', 'pending'])
  expect(take()).toEqual({ d1: 2 })
  await listInFlightInstalls(db, 2)
  expect(take()).toEqual({ d1: 1 })
  const query = prepare.mock.lastCall[0]
  const plan = sql.prepare('EXPLAIN QUERY PLAN ' + query).all(2).map((r) => r.detail).join('\n')
  expect(plan).toContain('rt_installs_in_flight_ts')
  expect(plan).toContain('rt_installs_retry_ts')
  expect((await listInFlightInstalls(db)).map((r) => r.id)).toEqual(['new', 'pending'])
})
