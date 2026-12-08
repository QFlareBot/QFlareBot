/**
 * Webhook 入口的两条安全 / 可观测约束：
 *  - op 13 回调验证不能沦为签名机：它签 `event_ts + plain_token`，事件验签用同一把钥匙验 `时间戳 + body`，
 *    签名不符时还照签任意内容，伪造事件就能拿到有效签名
 *  - 事件处理在 waitUntil 里被平台 30 秒掐断时，至少要留下一行告警
 */
import { definePlugin } from '@qqbot/sdk'
import { getKeyPair, hexToBytes } from '@qqbot/api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { claimEvent } from './dedupe.js'
import { createRuntime } from './runtime.js'
import { resetLifecycle } from './lifecycle.js'
import { resetSnapshotCache } from './store.js'
import {
  createEnv,
  createExecutionContext,
  createQQFetch,
  groupMessagePayload,
  signedRequest,
  TEST_SECRET,
} from './testing/mocks.js'

const BASE = 'https://bot.test'

beforeEach(() => {
  resetSnapshotCache()
  resetLifecycle()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** 用 secret 签一个 op 13 请求；secret 不对就是签名不符的请求 */
async function callbackVerify(d: Record<string, unknown>, secret = TEST_SECRET) {
  const runtime = createRuntime({ plugins: [] })
  return runtime.fetch!(await signedRequest(`${BASE}/webhook`, { op: 13, d }, secret), createEnv(), createExecutionContext())
}

async function signatureCovers(signature: string, message: string): Promise<boolean> {
  const { publicKey } = await getKeyPair(TEST_SECRET)
  return crypto.subtle.verify({ name: 'Ed25519' }, publicKey, hexToBytes(signature), new TextEncoder().encode(message))
}

describe('op 13 回调验证', () => {
  /** 攻击者想要签名的请求体：一个能被分发的群消息事件 */
  const forged = JSON.stringify(groupMessagePayload('/echo 伪造', 'forged'))

  it('签名不符、plain_token 是 JSON：拒绝，不替它签名', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ts = String(Math.floor(Date.now() / 1000))
    // 签下来就是 `ts + forged`，正好是一次合法事件推送要验的内容
    const res = await callbackVerify({ plain_token: forged, event_ts: ts }, 'wrong-secret')
    expect(res.status).toBe(401)
    expect(await res.json()).not.toHaveProperty('signature')
  })

  it('签名不符、格式不对（event_ts 非纯数字或过长，plain_token 带空白或过长）：同样拒绝', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const d of [
      { plain_token: 'abc', event_ts: '1725442341{' },
      { plain_token: 'abc', event_ts: '1'.repeat(21) },
      { plain_token: 'has space', event_ts: '1725442341' },
      { plain_token: 'x'.repeat(257), event_ts: '1725442341' },
    ]) {
      expect((await callbackVerify(d, 'wrong-secret')).status).toBe(401)
    }
  })

  it('签名不符、plain_token 是普通字母数字（含 base64 字符）：照旧签名，保证平台配置总能完成', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const token of ['Arq0D5A61EgUu4OxUvOp', 'a+b/c=d_e-f.g']) {
      const res = await callbackVerify({ plain_token: token, event_ts: '1725442341' }, 'wrong-secret')
      expect(res.status).toBe(200)
      const data = (await res.json()) as { plain_token: string; signature: string }
      expect(data.plain_token).toBe(token)
      expect(await signatureCovers(data.signature, `1725442341${token}`)).toBe(true)
    }
  })

  it('签名有效：任意 plain_token 都照签（请求确实来自持有密钥的平台）', async () => {
    const res = await callbackVerify({ plain_token: forged, event_ts: '1725442341' })
    expect(res.status).toBe(200)
    const data = (await res.json()) as { signature: string }
    expect(await signatureCovers(data.signature, `1725442341${forged}`)).toBe(true)
  })
})

describe('Webhook 事件去重键', () => {
  it.each([undefined, ''])('ID 为 %j 时，等长事件分别分发，原文重投只处理一次', async (id) => {
    const groups: string[] = []
    const watcher = definePlugin({
      name: 'watcher',
      version: '1.0.0',
      events: [{
        event: 'qq.group.robot_added',
        handler({ session }) {
          groups.push(session.targetId)
        },
      }],
    })
    const runtime = createRuntime({ plugins: [watcher] })
    const env = createEnv()
    const first = { op: 0, t: 'GROUP_ADD_ROBOT', id, d: { id, group_openid: '群甲' } }
    const second = { ...first, d: { ...first.d, group_openid: '群乙' } }
    const legacyKey = `${first.t}:${JSON.stringify(first).length}`
    await claimEvent(env, legacyKey, 600)

    for (const payload of [first, second, first]) {
      const ctx = createExecutionContext()
      const res = await runtime.fetch!(await signedRequest(`${BASE}/webhook`, payload), env, ctx)
      expect(await res.json()).toEqual({ op: 12 })
      await ctx.flush()
    }
    expect(groups).toEqual(['群甲', '群乙'])
  })

  it('带平台 ID 或数据 ID 的回调继续命中升级前的去重记录', async () => {
    const env = createEnv()
    const runtime = createRuntime({ plugins: [] })
    const payload = { op: 0, t: 'GROUP_ADD_ROBOT', d: { id: 'data-id' } }
    const digest = vi.spyOn(crypto.subtle, 'digest')
    const existingIds = ['GROUP_ADD_ROBOT:0', 'GROUP_ADD_ROBOT:data-id', 'outer-id']
    for (const key of existingIds) await claimEvent(env, key, 600)

    for (const event of [
      { ...payload, id: 'outer-id', d: { id: 'different' } },
      payload,
      { ...payload, id: '' },
      { ...payload, id: '', d: { id: 0 } },
    ]) {
      const ctx = createExecutionContext()
      await runtime.fetch!(await signedRequest(`${BASE}/webhook`, event), env, ctx)
      await ctx.flush()
    }
    expect(digest).not.toHaveBeenCalled()
    expect([...env.DB.ring.values()].sort()).toEqual(existingIds)
  })

  it('非字符串/数字的异常 ID 也按原始正文去重，不把不同事件拼成同一个键', async () => {
    const groups: string[] = []
    const watcher = definePlugin({
      name: 'watcher',
      version: '1.0.0',
      events: [{
        event: 'qq.group.robot_added',
        handler({ session }) {
          groups.push(session.targetId)
        },
      }],
    })
    const runtime = createRuntime({ plugins: [watcher] })
    const env = createEnv()
    const first = { op: 0, t: 'GROUP_ADD_ROBOT', id: 0 as unknown as string, d: { id: { nested: 1 }, group_openid: '群甲' } }
    const second = { op: 0, t: 'GROUP_ADD_ROBOT', id: 0 as unknown as string, d: { id: { nested: 2 }, group_openid: '群乙' } }

    for (const payload of [first, second, first]) {
      const ctx = createExecutionContext()
      await runtime.fetch!(await signedRequest(`${BASE}/webhook`, payload), env, ctx)
      await ctx.flush()
    }
    expect(groups).toEqual(['群甲', '群乙'])
    expect([...env.DB.ring.values()].every((key) => key.startsWith('body-sha256:'))).toBe(true)
  })

  it('缺少 ID 时先回 ACK，摘要算好后才登记', async () => {
    let release!: (digest: ArrayBuffer) => void
    const digest = new Promise<ArrayBuffer>((resolve) => { release = resolve })
    vi.spyOn(crypto.subtle, 'digest').mockReturnValueOnce(digest)
    const runtime = createRuntime({ plugins: [] })
    const env = createEnv()
    const ctx = createExecutionContext()
    const req = await signedRequest(`${BASE}/webhook`, { op: 0, t: 'GROUP_ADD_ROBOT', d: { group_openid: 'grp' } })
    const res = await runtime.fetch!(req, env, ctx)
    expect(await res.json()).toEqual({ op: 12 })
    expect(env.DB.ring.size).toBe(0)

    release(new ArrayBuffer(32))
    await ctx.flush()
    expect(env.DB.ring.size).toBe(1)
  })
})

describe('事件处理 30 秒上限', () => {
  function warnings(spy: ReturnType<typeof vi.spyOn>) {
    return spy.mock.calls.map(([line]) => JSON.parse(String(line)) as { message: string; data?: unknown })
  }

  it('分发超过 25 秒时告警（带 id、event），跑完后定时器被清掉', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const slow = definePlugin({
      name: 'slow',
      version: '1.0.0',
      commands: {
        slow: async () => {
          await gate
          return '终于好了'
        },
      },
    })
    const runtime = createRuntime({ plugins: [slow], fetchImpl: createQQFetch().fetchImpl })
    const execCtx = createExecutionContext()
    const payload = groupMessagePayload('/slow', 'slow-1')

    const res = await runtime.fetch!(await signedRequest(`${BASE}/webhook`, payload), createEnv(), execCtx)
    expect(res.status).toBe(200)
    await vi.advanceTimersByTimeAsync(24_999)
    expect(warnings(warn)).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(warnings(warn)).toEqual([
      { level: 'warn', scope: 'runtime', message: expect.stringContaining('25 秒'), data: { id: payload.id, event: 'qq.group.at_message' } },
    ])

    release()
    await execCtx.flush()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('正常分发完不留定时器，也不告警', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const quick = definePlugin({ name: 'quick', version: '1.0.0', commands: { hi: () => '你好' } })
    const qq = createQQFetch()
    const runtime = createRuntime({ plugins: [quick], fetchImpl: qq.fetchImpl })
    const execCtx = createExecutionContext()

    await runtime.fetch!(await signedRequest(`${BASE}/webhook`, groupMessagePayload('/hi')), createEnv(), execCtx)
    await execCtx.flush()
    expect(qq.sent).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(warnings(warn)).toEqual([])
  })
})

describe('Webhook 请求体大小上限与方法校验', () => {
  it('content-length 超出 1 MiB 直接返回 413', async () => {
    const runtime = createRuntime({ plugins: [] })
    const res = await runtime.fetch!(
      new Request(`${BASE}/webhook`, {
        method: 'POST',
        headers: { 'content-length': String(2 * 1024 * 1024), 'content-type': 'application/json' },
        body: '{}',
      }),
      createEnv(),
      createExecutionContext(),
    )
    expect(res.status).toBe(413)
  })

  it('无 content-length 的流式超限请求体中途取消并返回 413', async () => {
    const runtime = createRuntime({ plugins: [] })
    let cancelled = false
    let pulls = 0
    const chunk = new Uint8Array(256 * 1024)
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        if (pulls > 20) controller.close()
        else controller.enqueue(chunk)
      },
      cancel() {
        cancelled = true
      },
    })
    const req = new Request(`${BASE}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      // @ts-expect-error Node undici requires duplex for ReadableStream request body
      duplex: 'half',
    })
    const res = await runtime.fetch!(req, createEnv(), createExecutionContext())
    expect(res.status).toBe(413)
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThan(10)
  })

  it('非 POST 请求返回 405', async () => {
    const runtime = createRuntime({ plugins: [] })
    const res = await runtime.fetch!(new Request(`${BASE}/webhook`, { method: 'GET' }), createEnv(), createExecutionContext())
    expect(res.status).toBe(405)
  })
})
