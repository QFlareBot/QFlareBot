/**
 * 每个请求都要用的两样东西——面板保存的凭证（rt:bot）和 AccessToken（rt:token）——在 isolate 内缓存，
 * 省掉每个请求的 KV 读。要守住的是缓存不能让换号后的请求用上旧凭证、旧 token。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QQBotClient } from '@qqbot/api'
import { kvTokenCache, readSnapshot, readStoredBotConfig, resetSnapshotCache, writeBotConfig, writeSnapshot } from './store.js'
import { createKV } from './testing/mocks.js'
import type { RuntimeEnv } from './types.js'

/** 记下每次 KV 读写的键 */
function countingEnv() {
  const kv = createKV()
  const reads: string[] = []
  const writes: Array<{ key: string; value: string }> = []
  const raw = kv as unknown as {
    get(key: string, type?: string): Promise<unknown>
    put(key: string, value: string, options?: unknown): Promise<void>
  }
  const get = raw.get.bind(kv)
  const put = raw.put.bind(kv)
  raw.get = (key, type) => {
    reads.push(key)
    return get(key, type)
  }
  raw.put = (key, value, options) => {
    writes.push({ key, value })
    return put(key, value, options)
  }
  return { env: { KV: kv } as unknown as RuntimeEnv, kv, reads, writes }
}

const now = () => Math.floor(Date.now() / 1000)

beforeEach(() => resetSnapshotCache())
afterEach(() => vi.useRealTimers())

it('迟到的 KV 读取保留读取期间已经提交的快照', async () => {
  const { env, kv } = countingEnv()
  let finishRead!: (value: unknown) => void
  const read = new Promise<unknown>((resolve) => { finishRead = resolve })
  vi.spyOn(kv, 'get').mockImplementationOnce(() => read as ReturnType<typeof kv.get>)
  const pending = readSnapshot(env, true)
  const current = await writeSnapshot(env, { revision: 0, plugins: {}, safeMode: true })
  finishRead({ revision: 0, plugins: {} })
  expect(await pending).toEqual(current)
  expect(await readSnapshot(env)).toEqual(current)
})

it('本地写入后 65 秒内拒绝被更低 revision 的陈旧 KV 读取回滚，等/高版本与超时后正常放行', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { env, kv, reads } = countingEnv()
  const written = await writeSnapshot(env, { revision: 0, plugins: {}, safeMode: true })
  expect(written.revision).toBe(1)

  // 超过 10 秒读缓存、仍在 65 秒 KV 最终一致保护窗口内：陈旧 KV（低 revision）不能回滚本地写入
  vi.setSystemTime(Date.now() + 15_000)
  kv.store.set('rt:snapshot', JSON.stringify({ revision: 0, plugins: {} }))
  expect(await readSnapshot(env, true)).toEqual(written)
  reads.length = 0
  // 非强制读取撞到陈旧 KV 时也不回滚，且顺带延后下次轮询避免每请求反复回源
  expect(await readSnapshot(env)).toEqual(written)
  expect(await readSnapshot(env)).toEqual(written)
  expect(reads).toEqual(['rt:snapshot'])

  // 读到相同 revision 仍保留原 writtenAt，后续若命中落后边缘节点仍不回滚
  kv.store.set('rt:snapshot', JSON.stringify(written))
  expect(await readSnapshot(env, true)).toEqual(written)
  vi.setSystemTime(Date.now() + 20_000)
  kv.store.set('rt:snapshot', JSON.stringify({ revision: 0, plugins: {} }))
  expect(await readSnapshot(env, true)).toEqual(written)

  // 超过 65 秒保护窗口后允许接受更低 revision（如人工重置 KV）
  vi.setSystemTime(Date.now() + 30_000)
  expect(await readSnapshot(env, true)).toEqual({ revision: 0, plugins: {} })

  // 保护窗口内更高 revision 立即生效
  const written2 = await writeSnapshot(env, { revision: 0, plugins: {}, safeMode: true })
  expect(written2.revision).toBe(1)
  vi.setSystemTime(Date.now() + 15_000)
  const newer = { revision: 2, plugins: {}, logContent: true }
  kv.store.set('rt:snapshot', JSON.stringify(newer))
  expect(await readSnapshot(env, true)).toEqual(newer)
})

describe('面板保存的凭证（rt:bot）', () => {
  it('10 秒内只读一次 KV，没配凭证（null）也缓存', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { env, kv, reads } = countingEnv()

    expect(await readStoredBotConfig(env)).toBeNull()
    kv.store.set('rt:bot', JSON.stringify({ appId: '111', secret: 's1' }))
    expect(await readStoredBotConfig(env)).toBeNull()
    expect(reads).toEqual(['rt:bot'])

    vi.setSystemTime(Date.now() + 10_000)
    expect(await readStoredBotConfig(env)).toEqual({ appId: '111', secret: 's1' })
    expect(reads).toEqual(['rt:bot', 'rt:bot'])
    // force 绕过缓存
    await readStoredBotConfig(env, true)
    expect(reads).toHaveLength(3)
  })

  it('writeBotConfig 顺手刷新缓存：保存后本 isolate 立刻用上新凭证，不读 KV', async () => {
    const { env, kv, reads } = countingEnv()
    kv.store.set('rt:bot', JSON.stringify({ appId: '111', secret: 's1' }))
    expect(await readStoredBotConfig(env)).toEqual({ appId: '111', secret: 's1' })

    await writeBotConfig(env, { appId: '222', secret: 's2' })
    expect(await readStoredBotConfig(env)).toEqual({ appId: '222', secret: 's2' })
    expect(reads).toEqual(['rt:bot'])
    expect(JSON.parse(kv.store.get('rt:bot')!)).toEqual({ appId: '222', secret: 's2' })
  })

  it('迟到的并发 readStoredBotConfig 在 writeBotConfig 之后完成时不会覆盖新凭证', async () => {
    const { env, kv, reads } = countingEnv()
    let finishRead!: (value: unknown) => void
    const pendingRead = new Promise<unknown>((resolve) => { finishRead = resolve })
    vi.spyOn(kv, 'get').mockImplementationOnce(() => pendingRead as ReturnType<typeof kv.get>)

    const slowRead = readStoredBotConfig(env, true)
    await writeBotConfig(env, { appId: '222', secret: 's2' })
    finishRead({ appId: '111', secret: 's1' })

    expect(await slowRead).toEqual({ appId: '222', secret: 's2' })
    // 后续读取直接命中新凭证缓存，不回退到旧值也不再读 KV
    expect(await readStoredBotConfig(env)).toEqual({ appId: '222', secret: 's2' })
    expect(reads).toEqual([])
  })

  it('botConfigCache 按 KVNamespace 隔离，不同环境的缓存互不串扰', async () => {
    const a = countingEnv()
    const b = countingEnv()
    a.kv.store.set('rt:bot', JSON.stringify({ appId: '111', secret: 's1' }))
    b.kv.store.set('rt:bot', JSON.stringify({ appId: '222', secret: 's2' }))

    expect(await readStoredBotConfig(a.env)).toEqual({ appId: '111', secret: 's1' })
    expect(await readStoredBotConfig(b.env)).toEqual({ appId: '222', secret: 's2' })
    expect(a.reads).toEqual(['rt:bot'])
    expect(b.reads).toEqual(['rt:bot'])

    await writeBotConfig(a.env, { appId: '333', secret: 's3' })
    expect(await readStoredBotConfig(a.env)).toEqual({ appId: '333', secret: 's3' })
    expect(await readStoredBotConfig(b.env)).toEqual({ appId: '222', secret: 's2' })
  })
})

describe('token 的 isolate 内副本', () => {
  it('set 之后 get 直接用内存，不再读 KV；KV 里照样写一份给别的 isolate', async () => {
    const { env, kv, reads } = countingEnv()
    const cache = kvTokenCache(env, '111')
    await cache.set({ token: 't1', expiresAt: now() + 7200 })
    expect(await cache.get()).toEqual({ token: 't1', expiresAt: expect.any(Number) })
    // 每个请求新建一次，同一个号仍然命中内存
    expect(await kvTokenCache(env, '111').get()).toMatchObject({ token: 't1' })
    expect(reads).toEqual([])
    expect(JSON.parse(kv.store.get('rt:token')!)).toMatchObject({ token: 't1', appId: '111' })
  })

  it('从 KV 读到一次后记进内存', async () => {
    const { env, kv, reads } = countingEnv()
    kv.store.set('rt:token', JSON.stringify({ token: 't1', expiresAt: now() + 7200, appId: '111' }))
    await kvTokenCache(env, '111').get()
    await kvTokenCache(env, '111').get()
    expect(reads).toEqual(['rt:token'])
  })

  it('快过期（提前量之内）的不用内存，回头读 KV 拿别的 isolate 换好的', async () => {
    const { env, kv, reads } = countingEnv()
    const cache = kvTokenCache(env, '111')
    await cache.set({ token: 'old', expiresAt: now() + 30 })
    kv.store.set('rt:token', JSON.stringify({ token: 'new', expiresAt: now() + 7200, appId: '111' }))
    expect(await cache.get()).toMatchObject({ token: 'new' })
    expect(reads).toEqual(['rt:token'])
  })

  it('按 AppID 分开：别的号的内存副本、KV 里标着别的号的 token 都不认；老运行时写的没标号照旧认', async () => {
    const { env, kv } = countingEnv()
    await kvTokenCache(env, '111').set({ token: 't111', expiresAt: now() + 7200 })
    expect(await kvTokenCache(env, '222').get()).toBeNull()

    kv.store.set('rt:token', JSON.stringify({ token: 'legacy', expiresAt: now() + 7200 }))
    expect(await kvTokenCache(env, '222').get()).toMatchObject({ token: 'legacy' })
  })

  it('writeBotConfig 换号时清掉内存里的 token', async () => {
    const { env } = countingEnv()
    await kvTokenCache(env, '111').set({ token: 't1', expiresAt: now() + 7200 })
    await writeBotConfig(env, { appId: '111', secret: 'reset' })
    expect(await kvTokenCache(env, '111').get()).toBeNull()
  })

  it('writeBotConfig 删除 rt:token 遇 KV 限流/失败时不抛错，凭证照常生效且内存 token 已清空', async () => {
    const { env, kv } = countingEnv()
    await kvTokenCache(env, '111').set({ token: 't1', expiresAt: now() + 7200 })
    vi.spyOn(kv, 'delete').mockRejectedValueOnce(new Error('KV delete() rate limit exceeded'))

    await expect(writeBotConfig(env, { appId: '222', secret: 's2' })).resolves.toBeUndefined()
    expect(JSON.parse(kv.store.get('rt:bot')!)).toEqual({ appId: '222', secret: 's2' })
    expect(await readStoredBotConfig(env)).toEqual({ appId: '222', secret: 's2' })
    // 新号忽略 KV 里残留的旧号 token
    expect(await kvTokenCache(env, '222').get()).toBeNull()
    // 旧号的内存副本也已清空（删掉 KV 中的残余后不会再从内存读出）
    kv.store.delete('rt:token')
    expect(await kvTokenCache(env, '111').get()).toBeNull()
  })

  it('KV 写失败（写额度用完）不抛错，本 isolate 照样用内存里这份', async () => {
    const { env, kv, reads } = countingEnv()
    ;(kv as unknown as { put: () => Promise<void> }).put = async () => {
      throw new Error('KV put() limit exceeded for the day')
    }
    const cache = kvTokenCache(env, '111')
    await expect(cache.set({ token: 't1', expiresAt: now() + 7200 })).resolves.toBeUndefined()
    expect(await cache.get()).toMatchObject({ token: 't1' })
    expect(reads).toEqual([])
  })

  it('传入空 token 仅清掉内存缓存，不向 KV 写空墓碑', async () => {
    const { env, kv, reads, writes } = countingEnv()
    const cache = kvTokenCache(env, '111')
    await cache.set({ token: 't1', expiresAt: now() + 7200 })
    expect(writes).toHaveLength(1)

    await cache.set({ token: '', expiresAt: 0 })
    // 未向 KV 写空墓碑
    expect(writes).toHaveLength(1)
    expect(JSON.parse(kv.store.get('rt:token')!)).toMatchObject({ token: 't1', appId: '111' })

    // 内存已清空，下次 get 会回源读 KV（从而能看到别的 isolate 轮换的新 token）
    kv.store.set('rt:token', JSON.stringify({ token: 't2', expiresAt: now() + 7200, appId: '111' }))
    expect(await cache.get()).toMatchObject({ token: 't2' })
    expect(reads).toEqual(['rt:token'])
  })

  it('401 刷新最多执行 1 次 KV.put("rt:token")，且别的 isolate 已轮换时零写入直接复用', async () => {
    const { env, kv, writes } = countingEnv()
    const cache = kvTokenCache(env, '111')
    await cache.set({ token: 'old', expiresAt: now() + 7200 })
    writes.length = 0

    // 场景 1：KV 中还是 old，401 刷新向 QQ 换新，只写 1 次 KV（不写空墓碑）
    const fetch1 = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input).endsWith('/app/getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'fresh', expires_in: 7200 }))
      }
      const auth = (init?.headers as Record<string, string>).authorization
      return auth === 'QQBot fresh'
        ? new Response(JSON.stringify({ id: 'm1' }))
        : new Response(JSON.stringify({ code: 11243 }), { status: 401 })
    })
    const client1 = new QQBotClient({ appId: '111', secret: 's1', fetchImpl: fetch1, tokenCache: cache })
    expect((await client1.sendMessage({ scene: 'c2c', id: 'U1' }, 'hi')).ok).toBe(true)
    expect(writes).toHaveLength(1)
    expect(writes[0]!.key).toBe('rt:token')
    expect(JSON.parse(writes[0]!.value)).toMatchObject({ token: 'fresh', appId: '111' })

    // 场景 2：本 isolate 内存里是 fresh，另一个 isolate 已经把 KV 轮换成了 rotated；
    // 401 后清内存回源 KV，直接复用 rotated，0 次 KV.put、0 次换 token 请求
    writes.length = 0
    kv.store.set('rt:token', JSON.stringify({ token: 'rotated', expiresAt: now() + 7200, appId: '111' }))
    const fetch2 = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input).endsWith('/app/getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'should-not-call', expires_in: 7200 }))
      }
      const auth = (init?.headers as Record<string, string>).authorization
      return auth === 'QQBot rotated'
        ? new Response(JSON.stringify({ id: 'm2' }))
        : new Response(JSON.stringify({ code: 11243 }), { status: 401 })
    })
    const client2 = new QQBotClient({ appId: '111', secret: 's1', fetchImpl: fetch2, tokenCache: kvTokenCache(env, '111') })
    expect((await client2.sendMessage({ scene: 'c2c', id: 'U1' }, 'hi')).ok).toBe(true)
    expect(writes).toHaveLength(0)
    expect(fetch2.mock.calls.filter(([u]) => String(u).endsWith('/app/getAppAccessToken'))).toHaveLength(0)
    expect(fetch2.mock.calls.map(([, init]) => (init!.headers as Record<string, string>).authorization)).toEqual([
      'QQBot fresh',
      'QQBot rotated',
    ])
  })
})
