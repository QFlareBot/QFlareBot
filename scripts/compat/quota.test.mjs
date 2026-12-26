// pnpm test 直接守住常见路径的上限。test:compat 把同一份探针放进两个提交，逐项比较实测值。
import { writeFileSync } from 'node:fs'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { resetEventsSchema, setLiveDebug } from '../../packages/runtime/src/events.ts'
import { createRuntime } from '../../packages/runtime/src/runtime.ts'
import { createExecutionContext } from '../../packages/runtime/src/testing/executionContext.ts'
import {
  createEnv, createQQFetch, groupMessagePayload, signedRequest,
} from '../../packages/runtime/src/testing/mocks.ts'
import { prepareCron, replayRequest, resetRuntime } from './fixtures.mjs'
import { meterStorage, openDatabase } from './storage.mjs'
import { quotaIncreases } from './report.mjs'

// 早期 Node 22 没有内置 SQLite，仍可跑框架其余单测。
const sqlite = process.getBuiltinModule?.('node:sqlite')

it('flush 等到嵌套的后台任务结束，循环追加则明确失败', async () => {
  const ctx = createExecutionContext()
  let remaining = 2
  async function task() {
    await nextTurn()
    if (--remaining) ctx.waitUntil(task())
  }
  ctx.waitUntil(task())
  await ctx.flush()
  expect(remaining).toBe(0)
  remaining = 101
  ctx.waitUntil(task())
  await expect(ctx.flush()).rejects.toThrow('waitUntil')
})

it('flush 等待其余写入完成后再报首错，下一轮不重复报错', async () => {
  const ctx = createExecutionContext()
  const { KV } = createEnv()
  const first = new Error('first')
  ctx.waitUntil(nextTurn().then(async () => {
    ctx.waitUntil(Promise.reject(first))
    await nextTurn()
    ctx.waitUntil(nextTurn().then(() => KV.put('test', '1')))
    throw new Error('second')
  }))
  await expect(ctx.flush()).rejects.toBe(first)
  expect(await KV.get('test')).toBe('1')
  await ctx.flush()
})

it.each([[0, 1], [200, 1], [0, 6]])('干跑在 %i 条日志、%i 轮任务后保留全部动作和一次后台失败', async (count, rounds) => {
  const env = createEnv()
  function ping({ ctx, session }) {
    for (let i = 0; i < count; i++) ctx.logger.info('filler')
    async function task(n) {
      await nextTurn()
      if (n > 1) return ctx.waitUntil(task(n - 1))
      await session.typing(5)
      await session.reply('追加回复')
      await session.recall()
      await ctx.api.me()
      await ctx.kv.put('done', '1')
      throw new Error('写入后失败')
    }
    ctx.waitUntil(task(rounds))
    return 'pong'
  }
  const app = createRuntime({ plugins: [{ name: 'background', commands: { ping } }] })
  const [, body] = await replayRequest(app, new Request('https://local.test/admin/test-event', {
    method: 'POST', headers: { authorization: 'Bearer admin-token' }, body: JSON.stringify({ content: '/ping', scene: 'c2c' }),
  }), env)
  expect(body.outbox.map((o) => o.message)).toEqual(['pong', '追加回复'])
  expect(body.apiCalls.map((a) => a.method)).toEqual(['me'])
  expect(body.recalls).toEqual(['dry-run-2'])
  expect(body.typing).toMatchObject([{ userOpenid: 'test-user', seconds: 5, options: { msgSeq: 2 } }])
  expect(body.errors).toEqual([{ stage: 'waitUntil', message: '写入后失败' }])
  expect(env.KV.store.get('p:background:done')).toBe('1')
})

it.runIf(sqlite)('额度探针本身不计入 SQL，batch 按子语句计，KV 操作分开计', async () => {
  const db = openDatabase()
  try {
    const env = createEnv()
    const take = meterStorage(env, db)
    await env.DB.exec('CREATE TABLE t(id INTEGER PRIMARY KEY)\nINSERT INTO t VALUES (1)')
    expect(take()).toEqual({ d1: 2, changes: 1 })
    const read = env.DB.prepare('SELECT * FROM t')
    expect(take()).toEqual({})
    await env.DB.batch([env.DB.prepare('UPDATE t SET id = 2'), read])
    await env.KV.put('test', '1')
    await env.KV.get('test')
    await env.KV.list()
    await env.KV.delete('test')
    expect(take()).toEqual({ d1: 2, changes: 1, 'kv.put': 1, 'kv.get': 1, 'kv.list': 1, 'kv.delete': 1 })
    env.KV.store.set('hit', '1')
    expect(await env.KV.get(['hit', 'miss'])).toEqual(new Map([['hit', '1'], ['miss', null]]))
    expect(take()).toEqual({ 'kv.get': 2 })
  } finally {
    db.close()
  }
})

const start = Date.UTC(2026, 11, 20, 3)

async function measureScene(scene, usage) {
  resetRuntime()
  const db = openDatabase()
  try {
    const env = createEnv()
    const take = meterStorage(env, db)
    const qq = createQQFetch()
    const plugin = { name: 'demo', commands: { ping: () => 'pong' } }
    const app = createRuntime({ plugins: [plugin], fetchImpl: qq.fetchImpl })
    if (scene === 'cron') {
      await prepareCron(env.DB, take)
      // 前两分钟无任务，第三分钟会顺带检查构建账本。
      for (const [i, label] of ['cold', 'warm', 'ledger'].entries()) {
        vi.setSystemTime(start + (i + 1) * 60_000)
        const ctx = createExecutionContext()
        await app.scheduled({ scheduledTime: Date.now() }, env, ctx)
        await ctx.flush()
        usage['cron-' + label] = take()
      }
      return
    }

    if (scene === 'kv-only') env.DB = undefined
    else {
      // 模拟已有调试表但开关关闭的实例。预置开销不计入冷请求。
      await setLiveDebug(env, false)
      resetEventsSchema()
      take()
    }
    const content = scene === 'miss' ? '你好' : scene === 'non-at' ? 'ping' : '/ping'
    async function send(label, id, replies) {
      const payload = groupMessagePayload(content, id)
      if (scene === 'non-at') {
        payload.t = 'GROUP_MESSAGE_CREATE'
        payload.id = payload.t + ':' + id
      }
      const ctx = createExecutionContext()
      const res = await app.fetch(await signedRequest('https://local.test/webhook', payload), env, ctx)
      await ctx.flush()
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ op: 12 })
      expect(qq.sent).toHaveLength(replies)
      usage[scene + '-' + label] = take()
    }
    const hit = scene === 'command' || scene === 'kv-only'
    await send('cold', '1', hit ? 1 : 0)
    await send('warm', '2', hit ? 2 : 0)
    if (hit) await send('duplicate', '2', 2)
  } finally {
    db.close()
  }
}

it.runIf(sqlite)('检查普通消息、命令、重投和空闲定时任务的 D1/KV 用量', async () => {
  const usage = {}
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(start)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const warn = vi.spyOn(console, 'warn')
  const error = vi.spyOn(console, 'error')
  try {
    for (const scene of ['miss', 'non-at', 'command', 'kv-only', 'cron']) await measureScene(scene, usage)
    expect(warn).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
    if (process.env.COMPAT_QUOTA) writeFileSync(process.env.COMPAT_QUOTA, JSON.stringify(usage))
    else expect(quotaIncreases(usage)).toEqual([])
  } finally {
    vi.useRealTimers()
    vi.restoreAllMocks()
  }
})
