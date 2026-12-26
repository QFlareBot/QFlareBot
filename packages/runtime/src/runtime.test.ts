import { definePlugin, extractManifest } from '@qqbot/sdk'
import { getKeyPair, hexToBytes } from '@qqbot/api'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRuntime } from './runtime.js'
import { toAttachments } from './attachments.js'
import { buildSession } from './session.js'
import { parseBareCommand, parseCommand } from './dispatcher.js'
import { resetSnapshotCache } from './store.js'
import { resetLifecycle } from './lifecycle.js'
import {
  createEnv,
  createExecutionContext,
  createQQFetch,
  groupMessagePayload,
  signedRequest,
  TEST_SECRET,
} from './testing/mocks.js'

const BASE = 'https://bot.test'

function makePlugins() {
  const calls: string[] = []
  const installs: string[] = []
  const echo = definePlugin<{ prefix: string }>({
    name: 'echo',
    version: '1.0.0',
    defaultConfig: { prefix: '[echo]' },
    commands: {
      echo: {
        aliases: ['say'],
        async handler({ session, ctx, argText }) {
          calls.push(`echo:${argText}`)
          await session.reply(`${ctx.config.prefix} ${argText}`)
        },
      },
    },
    regex: [
      {
        pattern: '^ping$',
        flags: 'i',
        async handler({ session }) {
          calls.push('regex:ping')
          await session.reply('pong')
        },
      },
    ],
    events: [
      {
        event: 'qq.group.robot_added',
        async handler({ session }) {
          calls.push('event:robot_added')
          await session.send('大家好')
        },
      },
    ],
    hooks: {
      async onInstall() {
        installs.push('echo')
      },
    },
  })

  const guard = definePlugin({
    name: 'guard',
    version: '1.0.0',
    middleware: async ({ session }, next) => {
      calls.push('mw:guard')
      if (session.content.includes('屏蔽')) return
      await next()
    },
  })

  const broken = definePlugin({
    name: 'broken',
    version: '1.0.0',
    commands: {
      echo: {
        priority: 10,
        async handler() {
          calls.push('broken:echo')
          throw new Error('boom')
        },
      },
    },
  })

  const greeter = definePlugin({
    name: 'greeter',
    version: '1.0.0',
    services: { greet: () => (name: string) => `你好，${name}` },
  })

  const consumer = definePlugin({
    name: 'consumer',
    version: '1.0.0',
    depends: { greet: '*' },
    commands: {
      hi: {
        async handler({ session, ctx, argText }) {
          const greet = ctx.service<(n: string) => string>('greet')
          await session.reply(greet(argText))
        },
      },
    },
  })

  return { calls, installs, echo, guard, broken, greeter, consumer }
}

beforeEach(() => {
  resetSnapshotCache()
  resetLifecycle()
})

describe('webhook', () => {
  it('op 13 返回可被派生公钥验证的签名', async () => {
    const runtime = createRuntime({ plugins: [] })
    const env = createEnv()
    const body = { op: 13, d: { plain_token: 'Arq0D5A61EgUu4OxUvOp', event_ts: '1725442341' } }
    const res = await runtime.fetch!(await signedRequest(`${BASE}/webhook`, body), env, createExecutionContext())
    expect(res.status).toBe(200)
    const data = (await res.json()) as { plain_token: string; signature: string }
    expect(data.plain_token).toBe('Arq0D5A61EgUu4OxUvOp')

    const { publicKey } = await getKeyPair(TEST_SECRET)
    const ok = await crypto.subtle.verify(
      { name: 'Ed25519' },
      publicKey,
      hexToBytes(data.signature),
      new TextEncoder().encode('1725442341Arq0D5A61EgUu4OxUvOp'),
    )
    expect(ok).toBe(true)
  })

  it('签名错误与时间戳过期被拦截', async () => {
    const runtime = createRuntime({ plugins: [] })
    const env = createEnv()
    const payload = groupMessagePayload('hi', 'dup')

    const bad = await runtime.fetch!(await signedRequest(`${BASE}/webhook`, payload, 'wrong-secret'), env, createExecutionContext())
    expect(bad.status).toBe(401)

    const stale = await runtime.fetch!(
      await signedRequest(`${BASE}/webhook`, payload, TEST_SECRET, Math.floor(Date.now() / 1000) - 3600),
      env,
      createExecutionContext(),
    )
    expect(stale.status).toBe(401)
  })

  it('同一事件投递两次只分发一次，第二次照样 ACK', async () => {
    const { echo, calls } = makePlugins()
    const qq = createQQFetch()
    const runtime = createRuntime({ plugins: [echo], fetchImpl: qq.fetchImpl })
    const env = createEnv()
    const payload = groupMessagePayload('/echo 重复', 'dup')

    for (const _ of [1, 2]) {
      const execCtx = createExecutionContext()
      const res = await runtime.fetch!(await signedRequest(`${BASE}/webhook`, payload), env, execCtx)
      // 重复事件也要回 ACK，否则 QQ 会继续重投
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ op: 12 })
      await execCtx.flush()
    }

    expect(calls).toEqual(['echo:重复'])
    expect(qq.sent).toHaveLength(1)
  })

  it('未配置机器人时返回 503', async () => {
    const runtime = createRuntime({ plugins: [] })
    const env = createEnv({ BOT_APPID: undefined, BOT_SECRET: undefined })
    const res = await runtime.fetch!(await signedRequest(`${BASE}/webhook`, { op: 13, d: {} }), env, createExecutionContext())
    expect(res.status).toBe(503)
  })

  it('事件被分发到命令处理器并通过 OpenAPI 被动回复', async () => {
    const { echo, calls, installs } = makePlugins()
    const qq = createQQFetch()
    const runtime = createRuntime({ plugins: [echo], fetchImpl: qq.fetchImpl })
    const env = createEnv()
    const execCtx = createExecutionContext()

    const res = await runtime.fetch!(await signedRequest(`${BASE}/webhook`, groupMessagePayload('/echo 你好 世界')), env, execCtx)
    expect(res.status).toBe(200)
    await execCtx.flush()

    expect(installs).toEqual(['echo'])
    expect(calls).toEqual(['echo:你好 世界'])
    expect(qq.sent).toHaveLength(1)
    expect(qq.sent[0]!.url).toBe('https://api.bot.qq.com/v2/groups/G1/messages')
    expect(qq.sent[0]!.body).toMatchObject({ msg_type: 0, content: '[echo] 你好 世界', msg_seq: 1 })
    expect(String(qq.sent[0]!.body.msg_id)).toMatch(/^ROBOT1\.0_/)
    expect(env.KV.store.get('rt:installed:echo')).toBe('1.0.0')
  })
})

describe('dispatcher（经 /admin/test-event 干跑）', () => {
  async function testEvent(runtime: ReturnType<typeof createRuntime>, env = createEnv(), body: Record<string, unknown>) {
    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/test-event`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
      createExecutionContext(),
    )
    expect(res.status).toBe(200)
    return (await res.json()) as {
      session: { event: string; scene: string; canReply: boolean; interaction: { type: string; buttonId: string } | null }
      matched: Array<{ plugin: string; kind: string; name: string }>
      errors: Array<{ plugin: string; stage: string; message: string }>
      outbox: Array<{ target: { scene: string; id: string }; message: unknown; options?: { messageId?: string; eventId?: string; msgSeq?: number } }>
      acks: Array<{ interactionId: string; code: number }>
      recalls: string[]
      streams: Array<{ index: number; content: string; final: boolean }>
    }
  }

  it('高优先级命令先执行，出错被隔离，block 阻止后续命令', async () => {
    const { echo, broken, calls } = makePlugins()
    const runtime = createRuntime({ plugins: [echo, broken] })
    const r = await testEvent(runtime, undefined, { content: '/echo x' })

    expect(calls).toEqual(['broken:echo'])
    expect(r.matched.map((m) => m.plugin)).toEqual(['broken'])
    expect(r.errors).toEqual([{ plugin: 'broken', stage: 'command:echo', message: 'boom' }])
    expect(r.outbox).toEqual([])
  })

  it('别名、正则与事件规则都能命中，配置来自快照', async () => {
    const { echo } = makePlugins()
    const runtime = createRuntime({ plugins: [echo] })
    const env = createEnv()
    env.KV.store.set('rt:snapshot', JSON.stringify({ revision: 1, plugins: { echo: { enabled: true, config: { prefix: '>>' } } } }))

    const alias = await testEvent(runtime, env, { content: '/say hi' })
    expect(alias.outbox[0]).toMatchObject({ message: '>> hi', options: { msgSeq: 1 } })

    const regex = await testEvent(runtime, env, { content: 'PING' })
    expect(regex.matched[0]).toMatchObject({ kind: 'regex' })
    expect(regex.outbox[0]).toMatchObject({ message: 'pong' })

    const event = await testEvent(runtime, env, { rawType: 'GROUP_ADD_ROBOT', content: '' })
    expect(event.matched[0]).toMatchObject({ kind: 'event', name: 'qq.group.robot_added' })
    expect(event.outbox[0]).toMatchObject({ message: '大家好' })
    expect(event.outbox[0]!.options).toBeUndefined()
  })

  it('中间件可以短路，禁用的插件不参与', async () => {
    const { echo, guard, calls } = makePlugins()
    const runtime = createRuntime({ plugins: [guard, echo] })

    const blocked = await testEvent(runtime, undefined, { content: '/echo 屏蔽' })
    expect(calls).toEqual(['mw:guard'])
    expect(blocked.matched).toEqual([])

    const env = createEnv()
    env.KV.store.set('rt:snapshot', JSON.stringify({ revision: 1, plugins: { guard: { enabled: false } } }))
    resetSnapshotCache()
    const passed = await testEvent(runtime, env, { content: '/echo 屏蔽' })
    expect(passed.matched.map((m) => m.plugin)).toEqual(['echo'])
  })

  it('服务由提供者插件注入；提供者禁用时调用方报错', async () => {
    const { greeter, consumer } = makePlugins()
    const runtime = createRuntime({ plugins: [greeter, consumer] })

    const ok = await testEvent(runtime, undefined, { content: '/hi 小明' })
    expect(ok.outbox[0]).toMatchObject({ message: '你好，小明' })

    const env = createEnv()
    env.KV.store.set('rt:snapshot', JSON.stringify({ revision: 1, plugins: { greeter: { enabled: false } } }))
    resetSnapshotCache()
    const failed = await testEvent(runtime, env, { content: '/hi 小明' })
    expect(failed.errors[0]?.message).toContain('未启用')
  })

  it('懒加载条目求值失败只影响自己', async () => {
    const { echo } = makePlugins()
    const runtime = createRuntime({
      plugins: [
        echo,
        { manifest: { ...(await import('@qqbot/sdk')).extractManifest(echo, {}), name: 'bad' }, load: async () => { throw new Error('syntax') } },
      ],
    })
    const r = await testEvent(runtime, undefined, { content: '/echo ok' })
    expect(r.matched.map((m) => m.plugin)).toEqual(['echo'])
    expect(r.outbox).toHaveLength(1)
  })

  it('安全模式跳过所有插件', async () => {
    const { echo } = makePlugins()
    const runtime = createRuntime({ plugins: [echo] })
    const env = createEnv()
    env.KV.store.set('rt:snapshot', JSON.stringify({ revision: 1, plugins: {}, safeMode: true }))
    const r = await testEvent(runtime, env, { content: '/echo x' })
    expect(r.matched).toEqual([])
  })
})


describe('交互与扩展能力（干跑）', () => {
  async function testEvent(runtime: ReturnType<typeof createRuntime>, env = createEnv(), body: Record<string, unknown>) {
    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/test-event`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin-token' },
        body: JSON.stringify(body),
      }),
      env,
      createExecutionContext(),
    )
    return (await res.json()) as {
      session: { event: string; scene: string; canReply: boolean; interaction: { type: string; buttonId: string } | null }
      matched: Array<{ plugin: string; kind: string; name: string }>
      errors: Array<{ plugin: string; stage: string; message: string }>
      outbox: Array<{ target: { scene: string; id: string }; message: unknown; options?: { messageId?: string; eventId?: string; msgSeq?: number } }>
      acks: Array<{ interactionId: string; code: number }>
      recalls: string[]
      streams: Array<{ index: number; content: string; final: boolean }>
    }
  }

  const panel = definePlugin({
    name: 'panel',
    version: '1.0.0',
    buttons: {
      confirm: {
        dataPattern: '^order:',
        async handler({ session, buttonData }) {
          await session.reply(`已确认 ${buttonData}`)
        },
      },
      deny: { async handler() { return 4 } },
      manual: {
        async handler({ interaction, session }) {
          await interaction.ack(3)
          await session.reply('手动 ack')
        },
      },
    },
    events: [
      {
        event: 'qq.group.robot_added',
        async handler({ session }) {
          await session.reply('感谢邀请（event_id 被动回复）')
        },
      },
    ],
    commands: {
      quote: { async handler({ session }) { await session.reply({ text: '引用你', quote: true }) } },
      undo: {
        async handler({ session }) {
          await session.reply('先发一条')
          await session.recall()
        },
      },
      stream: {
        async handler({ session }) {
          const w = session.stream()
          await w.write('你')
          await w.end('好')
        },
      },
    },
  })

  it('按键点击：识别场景与用户、匹配 buttons、处理器未 ack 时自动以 0 回应', async () => {
    const runtime = createRuntime({ plugins: [panel] })
    const r = await testEvent(runtime, undefined, { buttonId: 'confirm', buttonData: 'order:42', scene: 'group', targetId: 'G9', userId: 'U9' })
    expect(r.session).toMatchObject({ event: 'qq.interaction', scene: 'group', canReply: true, interaction: { type: 'button', buttonId: 'confirm' } })
    expect(r.matched).toEqual([{ plugin: 'panel', kind: 'button', name: 'confirm' }])
    expect(r.outbox[0]).toMatchObject({ target: { scene: 'group', id: 'G9' }, message: '已确认 order:42', options: { msgSeq: 1 } })
    expect(r.outbox[0]!.options!.eventId).toMatch(/^INTERACTION_CREATE:/)
    expect(r.outbox[0]!.options!.messageId).toBeUndefined()
    expect(r.acks).toEqual([{ interactionId: expect.any(String), code: 0 }])
  })

  it('dataPattern 不匹配不命中，但仍自动 ack；返回值作为 code；手动 ack 不重复', async () => {
    const runtime = createRuntime({ plugins: [panel] })
    const miss = await testEvent(runtime, undefined, { buttonId: 'confirm', buttonData: 'other' })
    expect(miss.matched).toEqual([])
    expect(miss.acks.map((a) => a.code)).toEqual([0])

    const deny = await testEvent(runtime, undefined, { buttonId: 'deny', scene: 'c2c', userId: 'U1' })
    expect(deny.session.scene).toBe('c2c')
    expect(deny.acks.map((a) => a.code)).toEqual([4])

    const manual = await testEvent(runtime, undefined, { buttonId: 'manual' })
    expect(manual.acks.map((a) => a.code)).toEqual([3])
    expect(manual.outbox).toHaveLength(1)
  })

  it('GROUP_ADD_ROBOT 等事件可用 event_id 被动回复', async () => {
    const runtime = createRuntime({ plugins: [panel] })
    const r = await testEvent(runtime, undefined, { rawType: 'GROUP_ADD_ROBOT', content: '' })
    expect(r.session.canReply).toBe(true)
    expect(r.outbox[0]!.options).toMatchObject({ eventId: expect.stringMatching(/^GROUP_ADD_ROBOT:/), msgSeq: 1 })
  })

  it('单聊干跑记录流式回复的消息序号，便于分组展示', async () => {
    const r = await testEvent(createRuntime({ plugins: [panel] }), undefined, { scene: 'c2c', content: '/stream' })
    expect(r.streams).toEqual([
      { msgSeq: 1, index: 0, content: '你', final: false },
      { msgSeq: 1, index: 1, content: '好', final: true },
    ])
  })

  it('recall 默认撤回最后一条成功发送的消息', async () => {
    const runtime = createRuntime({ plugins: [panel] })
    const r = await testEvent(runtime, undefined, { content: '/undo' })
    expect(r.recalls).toEqual(['dry-run-1'])
  })
})

describe('admin', () => {
  it('PATCH 插件状态写入快照并递增 revision', async () => {
    const { echo } = makePlugins()
    const frameworkBuild = { builtAt: 123, commit: 'a'.repeat(40), repository: 'user/bot' }
    const runtime = createRuntime({ plugins: [echo], projection: 'sha256-abc', commandPrefixes: ['!'], frameworkBuild })
    const env = createEnv()
    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/plugins/echo`, {
        method: 'PATCH',
        headers: { authorization: 'Bearer admin-token' },
        body: JSON.stringify({ enabled: false, config: { prefix: '!' } }),
      }),
      env,
      createExecutionContext(),
    )
    expect(await res.json()).toMatchObject({ ok: true, revision: 1, state: { enabled: false, config: { prefix: '!' } } })

    const status = await runtime.fetch!(
      new Request(`${BASE}/admin/status`, { headers: { authorization: 'Bearer admin-token' } }),
      env,
      createExecutionContext(),
    )
    expect(await status.json()).toMatchObject({
      projection: 'sha256-abc',
      frameworkBuild,
      snapshot: { commandPrefixes: ['!'] },
      // installed=false：仓库内置插件，面板不显示卸载入口（改 qqbot.manifest.json 重新构建才下架）
      plugins: [{ name: 'echo', enabled: false, installed: false, commands: [{ name: 'echo', aliases: ['say'] }] }],
    })
  })

  it('PATCH 插件 priority 必须是整数：小数或非数字返回 400 且不写快照', async () => {
    const { echo } = makePlugins()
    const runtime = createRuntime({ plugins: [echo] })
    const env = createEnv()
    const headers = { authorization: 'Bearer admin-token', 'content-type': 'application/json' }

    for (const bad of [2.5, -0.1, '10', null, true]) {
      const res = await runtime.fetch!(
        new Request(`${BASE}/admin/plugins/echo`, { method: 'PATCH', headers, body: JSON.stringify({ priority: bad }) }),
        env,
        createExecutionContext(),
      )
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ ok: false, error: expect.stringContaining('priority') })
    }

    const before = await runtime.fetch!(
      new Request(`${BASE}/admin/status`, { headers: { authorization: 'Bearer admin-token' } }),
      env,
      createExecutionContext(),
    )
    expect(await before.json()).toMatchObject({ snapshot: { revision: 0 }, plugins: [{ name: 'echo', priority: 0 }] })

    const ok = await runtime.fetch!(
      new Request(`${BASE}/admin/plugins/echo`, { method: 'PATCH', headers, body: JSON.stringify({ priority: -5 }) }),
      env,
      createExecutionContext(),
    )
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ ok: true, revision: 1, state: { priority: -5 } })
  })

  it('别名整组校验后保存，冲突时不写入，其他字段独立更新，清空后立即失效', async () => {
    const { echo, calls } = makePlugins()
    const other = definePlugin({ name: 'other', commands: { hi: () => 'hi' } })
    const runtime = createRuntime({ plugins: [echo, other] })
    const env = createEnv()
    const request = (path: string, method: string, data?: unknown) => runtime.fetch!(
      new Request(`${BASE}/admin/${path}`, {
        method, headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' }, body: JSON.stringify(data),
      }),
      env, createExecutionContext(),
    )
    const patch = (commandAliases: unknown) => request('plugins/echo', 'PATCH', { commandAliases })
    const rule = { alias: '说  话', command: 'echo', args: ' 你好 ' }
    for (const bad of [false, [null], [{ ...rule, command: 'hi' }], [{ ...rule, args: 3 }],
      ...[' ', '/说话', 'Echo', 'sAy', 'hi', 'HI more', '说 话'].map((alias) => [rule, { ...rule, alias }])]) {
      expect((await patch(bad)).status).toBe(400)
    }
    const saved = [{ alias: '说 话', command: 'echo', args: '你好' }]
    expect(await (await patch([rule])).json()).toMatchObject({ revision: 1, state: { commandAliases: saved } })
    const conflict = await request('plugins/other', 'PATCH', { commandAliases: [{ alias: '说 话', command: 'hi' }] })
    expect(conflict.status).toBe(400)
    await request('plugins/echo', 'PATCH', { priority: 4 })
    expect(await (await request('status', 'GET')).json()).toMatchObject({
      plugins: [{ name: 'echo', commandAliases: saved, priority: 4 }, { name: 'other', commandAliases: [] }],
    })
    await request('test-event', 'POST', { content: '/说 话 世界' })
    expect(calls).toContain('echo:你好 世界')
    expect((await patch(null)).status).toBe(200)
    const after = await request('test-event', 'POST', { content: '/说 话 世界' })
    expect(await after.json()).toMatchObject({ matched: [] })
  })

  it('保存运行规则只核对提交字段的原值，冲突时整次不写，旧客户端仍可直接修改', async () => {
    const runtime = createRuntime({ plugins: [makePlugins().echo] })
    const env = createEnv()
    const patch = (body: unknown) => runtime.fetch!(new Request(`${BASE}/admin/plugins/echo`, {
      method: 'PATCH', headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), env, createExecutionContext())
    const groups = { mode: 'allow', ids: ['G1'] }
    const commandAliases = [{ alias: '说', command: 'echo' }]
    expect((await patch({ groups, commandAliases })).status).toBe(200)
    for (const change of [{ groups: null }, { commandAliases: [] }]) {
      const res = await patch({ ...change, priority: 7, expectedRules: { priority: 0, groups: null, commandAliases: [] } })
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ code: 'plugin_rules_changed' })
    }
    const ok = await patch({ priority: 2, expectedRules: { priority: 0 } })
    expect(await ok.json()).toMatchObject({ revision: 2, state: { priority: 2, groups, commandAliases } })
  })

  describe('按群生效范围', () => {
    const headers = { authorization: 'Bearer admin-token', 'content-type': 'application/json' }
    const patch = (runtime: ReturnType<typeof createRuntime>, env: ReturnType<typeof createEnv>, groups: unknown) =>
      runtime.fetch!(
        new Request(`${BASE}/admin/plugins/echo`, { method: 'PATCH', headers, body: JSON.stringify({ groups }) }),
        env,
        createExecutionContext(),
      )
    const send = async (runtime: ReturnType<typeof createRuntime>, env: ReturnType<typeof createEnv>, body: Record<string, unknown>) => {
      const res = await runtime.fetch!(
        new Request(`${BASE}/admin/test-event`, { method: 'POST', headers, body: JSON.stringify(body) }),
        env,
        createExecutionContext(),
      )
      return ((await res.json()) as { matched: unknown[] }).matched
    }

    it('allow 只在列出的群生效，单聊不受影响；群 ID 去空白去重', async () => {
      const { echo } = makePlugins()
      const runtime = createRuntime({ plugins: [echo] })
      const env = createEnv()
      const res = await patch(runtime, env, { mode: 'allow', ids: [' G1 ', 'G1', ''] })
      expect(await res.json()).toMatchObject({ ok: true, state: { groups: { mode: 'allow', ids: ['G1'] } } })

      expect(await send(runtime, env, { targetId: 'G1', content: '/echo hi' })).toHaveLength(1)
      expect(await send(runtime, env, { targetId: 'G2', content: '/echo hi' })).toEqual([])
      expect(await send(runtime, env, { scene: 'c2c', targetId: 'U1', content: '/echo hi' })).toHaveLength(1)
    })

    it('deny 在列出的群不生效；groups: null 恢复所有群', async () => {
      const { echo } = makePlugins()
      const runtime = createRuntime({ plugins: [echo] })
      const env = createEnv()
      await patch(runtime, env, { mode: 'deny', ids: ['G1'] })
      expect(await send(runtime, env, { targetId: 'G1', content: 'ping' })).toEqual([])
      expect(await send(runtime, env, { targetId: 'G2', content: 'ping' })).toHaveLength(1)

      const cleared = await patch(runtime, env, null)
      expect(((await cleared.json()) as { state: Record<string, unknown> }).state).not.toHaveProperty('groups')
      expect(await send(runtime, env, { targetId: 'G1', content: 'ping' })).toHaveLength(1)
    })

    it('格式不对的 groups 返回 400，快照不变', async () => {
      const { echo } = makePlugins()
      const runtime = createRuntime({ plugins: [echo] })
      const env = createEnv()
      for (const bad of [{ mode: 'only', ids: ['G1'] }, { mode: 'allow' }, { mode: 'allow', ids: [1] }, 'G1']) {
        expect((await patch(runtime, env, bad)).status).toBe(400)
      }
      expect(await send(runtime, env, { targetId: 'G1', content: '/echo hi' })).toHaveLength(1)
    })
  })
})

describe('scheduled', () => {
  it('当前分钟没有插件任务时不读机器人凭证或快照', async () => {
    const handler = vi.fn()
    const runtime = createRuntime({ plugins: [definePlugin({
      name: 'clock',
      cron: [{ name: 'hourly', cron: '0 * * * *', handler }],
    })] })
    const env = createEnv({ BOT_APPID: undefined, BOT_SECRET: undefined, DB: undefined })
    const get = vi.spyOn(env.KV, 'get')
    const at = Date.UTC(2026, 8, 1, 12, 1)
    await runtime.scheduled!({ scheduledTime: at } as ScheduledController, env, createExecutionContext())
    expect(handler).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
  })

  it('按插件 cron 表达式分发', async () => {
    const ran: string[] = []
    const plugin = definePlugin({
      name: 'timer',
      version: '1.0.0',
      cron: [
        { name: 'hourly', cron: '0 * * * *', handler: async ({ job }) => void ran.push(job) },
        { name: 'noon', cron: '0 12 * * *', handler: async ({ job }) => void ran.push(job) },
      ],
    })
    const runtime = createRuntime({ plugins: [plugin] })
    const at = Date.UTC(2026, 8, 18, 9, 0)
    await runtime.scheduled!({ scheduledTime: at, cron: '* * * * *', noRetry() {} } as ScheduledController, createEnv(), createExecutionContext())
    expect(ran).toEqual(['hourly'])
  })

  it('同名任务按各自的声明执行，连表达式也相同时各跑一次', async () => {
    const ran: string[] = []
    const plugin = definePlugin({
      name: 'reports',
      cron: [
        { name: 'report', cron: '0 9 * * *', handler: () => void ran.push('morning') },
        { name: 'report', cron: '0 18 * * *', handler: () => void ran.push('evening') },
        { name: 'report', cron: '0 18 * * *', handler: () => void ran.push('archive') },
      ],
    })
    const runtime = createRuntime({ plugins: [plugin] })
    const env = createEnv()
    for (const hour of [9, 18]) {
      const scheduledTime = Date.UTC(2026, 8, 18, hour)
      await runtime.scheduled!({ scheduledTime } as ScheduledController, env, createExecutionContext())
    }
    expect(ran).toEqual(['morning', 'evening', 'archive'])
  })

  it('旧清单重排后，同名同表达式任务按出现顺序各跑一次，唯一名称仍按名匹配', async () => {
    const ran: string[] = []
    const plugin = definePlugin({
      name: 'reports',
      version: '1.0.0',
      cron: [
        { name: 'other', cron: '0 12 * * *', handler: () => void ran.push('other') },
        { name: 'report', cron: '0 9 * * *', handler: () => void ran.push('first') },
        { name: 'report', cron: '0 9 * * *', handler: () => void ran.push('second') },
      ],
    })
    const manifest = extractManifest(plugin)
    manifest.cron = [...manifest.cron.slice(1), { name: 'other', cron: '0 9 * * *' }]
    const runtime = createRuntime({ plugins: [{ manifest, load: async () => ({ default: plugin }) }] })
    const scheduledTime = Date.UTC(2026, 8, 18, 9)
    await runtime.scheduled!({ scheduledTime } as ScheduledController, createEnv(), createExecutionContext())
    expect(ran).toEqual(['first', 'second', 'other'])
  })

  it.each(['onInstall', 'onBoot'] as const)('%s 失败只跳过当前插件，退避后下轮调度可恢复', async (hook) => {
    const initialize = vi.fn().mockRejectedValueOnce(new Error('暂时不可用')).mockResolvedValue(undefined)
    const run = vi.fn()
    const other = vi.fn()
    const runtime = createRuntime({ plugins: [
      definePlugin({ name: 'flaky', hooks: { [hook]: initialize }, cron: { tick: { cron: '* * * * *', handler: run } } }),
      definePlugin({ name: 'other', cron: { tick: { cron: '* * * * *', handler: other } } }),
    ] })
    const env = createEnv()
    const tick = () => runtime.scheduled!({ scheduledTime: Date.now() } as ScheduledController, env, createExecutionContext())
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 8, 18, 9))
    try {
      await tick()
      expect(run).not.toHaveBeenCalled()
      expect(other).toHaveBeenCalledOnce()
      clock.mockReturnValue(Date.now() + 60_000)
      await tick()
      expect(initialize).toHaveBeenCalledTimes(2)
      expect(run).toHaveBeenCalledOnce()
    } finally {
      clock.mockRestore()
    }
  })

  it('写版本标记失败不耽误定时任务，同一 isolate 不重复建表，下次冷启动补写', async () => {
    const onInstall = vi.fn()
    const run = vi.fn()
    const plugin = definePlugin({
      name: 'reminder', version: '1.1.0', hooks: { onInstall },
      cron: { tick: { cron: '* * * * *', handler: run } },
    })
    const runtime = createRuntime({ plugins: [plugin] })
    const env = createEnv()
    const key = 'rt:installed:reminder'
    await env.KV.put(key, '1.0.0')
    const put = vi.spyOn(env.KV, 'put').mockRejectedValueOnce(new Error('KV unavailable'))
    const tick = () => runtime.scheduled!({ scheduledTime: Date.now() } as ScheduledController, env, createExecutionContext())
    await tick()
    await tick()
    expect(run).toHaveBeenCalledTimes(2)
    expect(onInstall).toHaveBeenCalledOnce()
    expect(put).toHaveBeenCalledOnce()
    resetLifecycle()
    await tick()
    expect(onInstall).toHaveBeenCalledTimes(2)
    expect(await env.KV.get(key)).toBe('1.1.0')
  })

  it('冷启动定时任务调 ctx.service() 会先跑服务提供者的 onInstall / onBoot', async () => {
    const order: string[] = []
    const provider = definePlugin({
      name: 'cron-provider',
      version: '1.0.0',
      hooks: {
        onInstall: async () => void order.push('provider:install'),
        onBoot: async () => void order.push('provider:boot'),
      },
      services: {
        svc: () => {
          order.push('provider:factory')
          return () => order.push('svc:called')
        },
      },
    })
    const runner = definePlugin({
      name: 'cron-runner',
      version: '1.0.0',
      depends: { svc: '*' },
      cron: [{ name: 'tick', cron: '* * * * *', handler: ({ ctx }) => void ctx.service<() => void>('svc')() }],
    })
    const runtime = createRuntime({ plugins: [provider, runner] })
    await runtime.scheduled!(
      { scheduledTime: Date.UTC(2026, 8, 18, 9, 0), cron: '* * * * *', noRetry() {} } as ScheduledController,
      createEnv(),
      createExecutionContext(),
    )
    expect(order).toEqual(['provider:install', 'provider:boot', 'provider:factory', 'svc:called'])
  })

  it.each(['*', 'optional'])('提供者启动失败时仍可用其服务，定时任务与钩子复用上下文（依赖 %s）', async (dep) => {
    const source = definePlugin({
      name: 'source',
      hooks: { onBoot() { throw new Error('启动失败') } },
      services: { value: () => 42 },
    })
    const relay = definePlugin({
      name: 'relay',
      depends: { value: 'optional' },
      services: { read: (ctx) => () => ctx.service<number>('value') },
    })
    const contexts = new Set<object>()
    const values: number[] = []
    const runner = definePlugin({
      name: 'runner',
      depends: { value: dep, read: '*' },
      hooks: {
        onInstall: (ctx) => void contexts.add(ctx),
        onBoot(ctx) {
          contexts.add(ctx)
          values.push(ctx.service<number>('value'))
        },
      },
      cron: [{
        name: 'tick',
        cron: '* * * * *',
        handler({ ctx }) {
          contexts.add(ctx)
          values.push(ctx.service<() => number>('read')())
        },
      }],
    })
    const runtime = createRuntime({ plugins: [source, relay, runner] })
    await runtime.scheduled!({ scheduledTime: Date.now() } as ScheduledController, createEnv(), createExecutionContext())
    expect(values).toEqual([42, 42])
    expect(contexts.size).toBe(1)
  })

  it('并发冷启动时，另一请求的成功不会掩盖本轮钩子的失败，也不受本轮失败影响', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const initialize = vi.fn().mockImplementationOnce(async () => {
      started.resolve()
      await release.promise
      throw new Error('本轮启动失败')
    })
    const run = vi.fn()
    const plugin = definePlugin({
      name: 'timer',
      hooks: { onBoot: initialize },
      cron: { tick: { cron: '* * * * *', handler: run } },
    })
    const runtime = createRuntime({ plugins: [plugin] })
    const env = createEnv()
    const tick = () => runtime.scheduled!({ scheduledTime: Date.now() } as ScheduledController, env, createExecutionContext())
    const first = tick()
    await started.promise
    await tick()
    expect(run).toHaveBeenCalledOnce()
    release.resolve()
    await first
    expect(run).toHaveBeenCalledOnce()
    await tick()
    expect(run).toHaveBeenCalledTimes(2)
    expect(initialize).toHaveBeenCalledTimes(2)
  })

  it('独立插件的定时任务并发执行，慢插件不会阻塞其他插件', async () => {
    const events: string[] = []
    const gate = Promise.withResolvers<void>()
    const slow = definePlugin({
      name: 'slow-cron',
      version: '1.0.0',
      cron: [
        {
          name: 'slow-job',
          cron: '* * * * *',
          async handler() {
            events.push('slow:start')
            await gate.promise
            events.push('slow:end')
          },
        },
      ],
    })
    const fast = definePlugin({
      name: 'fast-cron',
      version: '1.0.0',
      cron: [
        {
          name: 'fast-job',
          cron: '* * * * *',
          async handler() {
            events.push('fast:run')
            gate.resolve()
          },
        },
      ],
    })
    const runtime = createRuntime({ plugins: [slow, fast] })
    await runtime.scheduled!(
      { scheduledTime: Date.UTC(2026, 8, 18, 9, 0), cron: '* * * * *', noRetry() {} } as ScheduledController,
      createEnv(),
      createExecutionContext(),
    )
    expect(events).toEqual(['slow:start', 'fast:run', 'slow:end'])
  })

  it('单个插件定时任务抛错不影响其他插件并发完成，安全模式下跳过所有插件定时任务', async () => {
    const ran: string[] = []
    const bad = definePlugin({
      name: 'bad-cron',
      version: '1.0.0',
      cron: [{ name: 'fail', cron: '* * * * *', async handler() { throw new Error('cron boom') } }],
    })
    const good = definePlugin({
      name: 'good-cron',
      version: '1.0.0',
      cron: [{ name: 'ok', cron: '* * * * *', async handler() { ran.push('good') } }],
    })
    const runtime = createRuntime({ plugins: [bad, good] })
    await runtime.scheduled!(
      { scheduledTime: Date.UTC(2026, 8, 18, 9, 0), cron: '* * * * *', noRetry() {} } as ScheduledController,
      createEnv(),
      createExecutionContext(),
    )
    expect(ran).toEqual(['good'])

    ran.length = 0
    const safeEnv = createEnv()
    safeEnv.KV.store.set('rt:snapshot', JSON.stringify({ revision: 1, plugins: {}, safeMode: true }))
    resetSnapshotCache()
    await runtime.scheduled!(
      { scheduledTime: Date.UTC(2026, 8, 18, 9, 0), cron: '* * * * *', noRetry() {} } as ScheduledController,
      safeEnv,
      createExecutionContext(),
    )
    expect(ran).toEqual([])
  })
})

vi.spyOn(console, 'log').mockImplementation(() => {})
vi.spyOn(console, 'warn').mockImplementation(() => {})
vi.spyOn(console, 'error').mockImplementation(() => {})

describe('语法糖：返回值即回复', () => {
  async function testEvent(runtime: ReturnType<typeof createRuntime>, body: Record<string, unknown>) {
    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/test-event`, { method: 'POST', headers: { authorization: 'Bearer admin-token' }, body: JSON.stringify(body) }),
      createEnv(),
      createExecutionContext(),
    )
    return (await res.json()) as { matched: Array<{ kind: string; name: string }>; outbox: Array<{ message: unknown; options?: { msgSeq?: number; eventId?: string } }>; acks: Array<{ code: number }> }
  }
  const sugar = definePlugin<{ n: number }>({
    name: 'sugar',
    version: '1.0.0',
    defaultConfig: { n: 3 },
    commands: {
      hi: ({ argText }) => `你好 ${argText}`,
      pic: () => ({ image: { url: 'https://x/a.png' } }),
      async *count({ ctx }) {
        for (let i = 1; i <= ctx.config.n; i++) yield `${i}`
      },
      quiet: () => undefined,
    },
    regex: { '/^ping$/i': () => 'pong', '^echo (.+)$': ({ match }) => match[1]! },
    events: { 'qq.group.robot_added': () => '欢迎' },
    buttons: { ok: ({ buttonData }) => `确认 ${buttonData}`, no: () => 4 },
  })

  it('字符串、对象、生成器、undefined 四种返回值', async () => {
    const runtime = createRuntime({ plugins: [sugar] })
    expect((await testEvent(runtime, { content: '/hi 世界' })).outbox.map((o) => o.message)).toEqual(['你好 世界'])
    expect((await testEvent(runtime, { content: '/pic' })).outbox[0]!.message).toEqual({ image: { url: 'https://x/a.png' } })
    const gen = await testEvent(runtime, { content: '/count' })
    expect(gen.outbox.map((o) => [o.message, o.options!.msgSeq])).toEqual([['1', 1], ['2', 2], ['3', 3]])
    expect((await testEvent(runtime, { content: '/quiet' })).outbox).toEqual([])
  })

  it('regex 记录式（含 flags）、events 记录式、buttons 返回消息或 code', async () => {
    const runtime = createRuntime({ plugins: [sugar] })
    expect((await testEvent(runtime, { content: 'PING' })).outbox[0]!.message).toBe('pong')
    expect((await testEvent(runtime, { content: 'echo 回声' })).outbox[0]!.message).toBe('回声')
    const ev = await testEvent(runtime, { rawType: 'GROUP_ADD_ROBOT' })
    expect(ev.outbox[0]).toMatchObject({ message: '欢迎', options: { eventId: expect.stringMatching(/^GROUP_ADD_ROBOT:/) } })
    const ok = await testEvent(runtime, { buttonId: 'ok', buttonData: '1' })
    expect(ok.outbox[0]!.message).toBe('确认 1')
    expect(ok.acks.map((a) => a.code)).toEqual([0])
    const no = await testEvent(runtime, { buttonId: 'no' })
    expect(no.outbox).toEqual([])
    expect(no.acks.map((a) => a.code)).toEqual([4])
  })
})

describe('无前缀命令（bare）', () => {
  async function testEvent(runtime: ReturnType<typeof createRuntime>, env = createEnv(), body: Record<string, unknown>) {
    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/test-event`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
      createExecutionContext(),
    )
    expect(res.status).toBe(200)
    return (await res.json()) as {
      matched: Array<{ plugin: string; kind: string; name: string }>
      outbox: Array<{ message: unknown }>
    }
  }

  function makeBarePlugins() {
    const calls: string[] = []
    const bare = definePlugin({
      name: 'bare',
      version: '1.0.0',
      commands: {
        sign: {
          bare: true,
          async handler({ argText }) {
            calls.push(`sign:${argText}`)
            return '已签到'
          },
        },
        echo: {
          async handler({ argText }) {
            calls.push(`echo:${argText}`)
            return `echo ${argText}`
          },
        },
      },
    })
    return { calls, bare }
  }

  it('@ 机器人（at_message）与单聊时普通命令也免前缀', async () => {
    const { bare, calls } = makeBarePlugins()
    const runtime = createRuntime({ plugins: [bare] })

    const at = await testEvent(runtime, undefined, { content: 'echo 你好' })
    expect(at.matched).toEqual([{ plugin: 'bare', kind: 'command', name: 'echo' }])
    expect(at.outbox[0]!.message).toBe('echo 你好')

    const c2c = await testEvent(runtime, undefined, { scene: 'c2c', targetId: 'U1', content: 'echo 在吗' })
    expect(c2c.outbox[0]!.message).toBe('echo 在吗')
    expect(calls).toEqual(['echo:你好', 'echo:在吗'])
  })

  it('群全量消息没 @ 机器人：只有 bare 命令按首词命中', async () => {
    const { bare, calls } = makeBarePlugins()
    const runtime = createRuntime({ plugins: [bare] })

    const hit = await testEvent(runtime, undefined, { rawType: 'GROUP_MESSAGE_CREATE', content: 'sign 早起' })
    expect(hit.matched).toEqual([{ plugin: 'bare', kind: 'command', name: 'sign' }])
    expect(hit.outbox[0]!.message).toBe('已签到')
    expect(calls).toEqual(['sign:早起'])

    const miss = await testEvent(runtime, undefined, { rawType: 'GROUP_MESSAGE_CREATE', content: 'echo 你好' })
    expect(miss.matched).toEqual([])
    expect(miss.outbox).toEqual([])

    // 带前缀照常命中
    expect(
      (await testEvent(runtime, undefined, { rawType: 'GROUP_MESSAGE_CREATE', content: '/echo 你好' })).outbox[0]!.message,
    ).toBe('echo 你好')
  })

  it('群全量消息按 is_you 认 @：@ 本机器人免前缀，@ 别的机器人不算', async () => {
    const { bare } = makeBarePlugins()
    const runtime = createRuntime({ plugins: [bare] })

    const me = await testEvent(runtime, undefined, {
      rawType: 'GROUP_MESSAGE_CREATE',
      content: '<@A1B2C3> echo 你好',
      raw: { mentions: [{ id: 'A1B2C3', username: '本机器人', bot: true, is_you: true }] },
    })
    expect(me.outbox[0]!.message).toBe('echo 你好')

    const other = await testEvent(runtime, undefined, {
      rawType: 'GROUP_MESSAGE_CREATE',
      content: '<@D4E5F6> echo 你好',
      raw: { mentions: [{ id: 'D4E5F6', username: '别的机器人', bot: true, is_you: false }] },
    })
    expect(other.matched).toEqual([])
  })

  it('bare 命令带前缀调用同样命中，命令词大小写不敏感', async () => {
    const { bare } = makeBarePlugins()
    const runtime = createRuntime({ plugins: [bare] })
    expect((await testEvent(runtime, undefined, { content: '/sign' })).outbox[0]!.message).toBe('已签到')
    expect((await testEvent(runtime, undefined, { content: 'SIGN' })).outbox[0]!.message).toBe('已签到')
  })

  it.each([true, false])('频道全量消息只使用属于当前机器人的用户 ID（资料匹配：%s）', async (sameBot) => {
    const { bare } = makeBarePlugins()
    const runtime = createRuntime({ plugins: [bare] })
    const env = createEnv()
    env.KV.store.set('rt:snapshot', JSON.stringify({
      revision: 1,
      plugins: {},
      bot: { appId: sameBot ? env.BOT_APPID : 'another-app', userId: '456' },
    }))
    const result = await testEvent(runtime, env, {
      scene: 'guild', rawType: 'MESSAGE_CREATE', content: '<@!456> echo hi',
      raw: { mentions: [{ id: '456', bot: true }] },
    })
    expect(result.outbox.map((item) => item.message)).toEqual(sameBot ? ['echo hi'] : [])
  })

  it('bare 命令受 scenes 限制', async () => {
    const c2cOnly = definePlugin({
      name: 'c2conly',
      version: '1.0.0',
      commands: { sign: { bare: true, scenes: ['c2c'], handler: () => '已签到' } },
    })
    const runtime = createRuntime({ plugins: [c2cOnly] })
    expect((await testEvent(runtime, undefined, { content: 'sign' })).matched).toEqual([])
    expect(
      (await testEvent(runtime, undefined, { scene: 'c2c', targetId: 'U1', content: 'sign' })).outbox[0]!.message,
    ).toBe('已签到')
  })
})

describe('子命令（命令名带空格）', () => {
  async function testEvent(runtime: ReturnType<typeof createRuntime>, body: Record<string, unknown>) {
    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/test-event`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      createEnv(),
      createExecutionContext(),
    )
    return (await res.json()) as { matched: Array<{ plugin: string; name: string }> }
  }

  function makePixiv() {
    const calls: Array<{ name: string; command: string; args: string[]; argText: string }> = []
    const record =
      (name: string) =>
      ({ command, args, argText }: { command: string; args: string[]; argText: string }) => {
        calls.push({ name, command, args, argText })
        return name
      }
    const pixiv = definePlugin({
      name: 'pixiv',
      version: '1.0.0',
      commands: {
        pixiv: record('pixiv'),
        'pixiv random': record('pixiv random'),
        'pixiv illust': { permission: 'bot_admin', handler: record('pixiv illust') },
      },
    })
    return { pixiv, calls }
  }

  it('最长的命令名胜出；参数从子命令后面开始，原文保留换行', async () => {
    const { pixiv, calls } = makePixiv()
    const runtime = createRuntime({ plugins: [pixiv] })

    expect((await testEvent(runtime, { content: '/pixiv random 大图' })).matched).toEqual([
      { plugin: 'pixiv', kind: 'command', name: 'pixiv random' },
    ])
    await testEvent(runtime, { content: '/Pixiv   RANDOM 第一行\n第二行' })
    // @ 机器人免前缀同样认子命令
    await testEvent(runtime, { content: 'pixiv random' })
    expect(calls).toEqual([
      { name: 'pixiv random', command: 'pixiv random', args: ['大图'], argText: '大图' },
      { name: 'pixiv random', command: 'Pixiv RANDOM', args: ['第一行', '第二行'], argText: '第一行\n第二行' },
      { name: 'pixiv random', command: 'pixiv random', args: [], argText: '' },
    ])
  })

  it('对不上子命令时落回父命令，参数照常给', async () => {
    const { pixiv, calls } = makePixiv()
    const runtime = createRuntime({ plugins: [pixiv] })
    await testEvent(runtime, { content: '/pixiv' })
    await testEvent(runtime, { content: '/pixiv 别的 x' })
    // 只有前一半对上（random 后面没空格）不算子命令
    await testEvent(runtime, { content: '/pixiv randomly' })
    expect(calls.map((c) => [c.name, c.args])).toEqual([
      ['pixiv', []],
      ['pixiv', ['别的', 'x']],
      ['pixiv', ['randomly']],
    ])
  })

  it('子命令权限不够时不退回父命令', async () => {
    const { pixiv, calls } = makePixiv()
    const runtime = createRuntime({ plugins: [pixiv] })
    expect((await testEvent(runtime, { content: '/pixiv illust 123' })).matched).toEqual([])
    expect(calls).toEqual([])
  })

  it('跨插件也是最长的命令名胜出', async () => {
    const parent = definePlugin({ name: 'parent', version: '1.0.0', commands: { pixiv: () => 'parent' } })
    const child = definePlugin({ name: 'child', version: '1.0.0', commands: { 'pixiv random': () => 'child' } })
    const runtime = createRuntime({ plugins: [parent, child] })
    expect((await testEvent(runtime, { content: '/pixiv random' })).matched).toEqual([
      { plugin: 'child', kind: 'command', name: 'pixiv random' },
    ])
    expect((await testEvent(runtime, { content: '/pixiv' })).matched).toEqual([{ plugin: 'parent', kind: 'command', name: 'pixiv' }])
  })
})

describe('无前缀解析与头像', () => {
  it('parseBareCommand 取首词，空内容返回 null', () => {
    expect(parseBareCommand('sign 早起')).toEqual({ word: 'sign', args: ['早起'], argText: '早起', text: 'sign 早起', bare: true })
    expect(parseBareCommand('')).toBeNull()
    expect(parseCommand('/echo x', ['/'])).toMatchObject({ word: 'echo', bare: false })
  })

  it('avatarUrl 按官方 CDN 规范拼接（默认 640）', () => {
    const sender = { sendMessage: async () => ({ ok: true, status: 200, raw: null }) }
    const s = buildSession(groupMessagePayload('签到'), { botId: '1903864677', sender, maxPassiveReplies: 5 })
    expect(s.avatarUrl).toBe('https://thirdqq.qlogo.cn/qqapp/1903864677/U1/640')
  })
})

describe('三层权限', () => {
  async function testEvent(runtime: ReturnType<typeof createRuntime>, env = createEnv(), body: Record<string, unknown>) {
    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/test-event`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
      createExecutionContext(),
    )
    expect(res.status).toBe(200)
    return (await res.json()) as { matched: Array<{ plugin: string }>; outbox: Array<{ message: unknown }> }
  }

  const admin = definePlugin({
    name: 'admin',
    version: '1.0.0',
    commands: { ban: { permission: 'bot_admin', handler: ({ argText }) => `封禁 ${argText}` } },
  })
  const group = definePlugin({
    name: 'group',
    version: '1.0.0',
    commands: { mute: { permission: 'group_admin', handler: ({ argText }) => `已禁言 ${argText}` } },
    regex: [{ pattern: '^静言 (.+)$', permission: 'group_admin', handler: ({ match }) => `已静言 ${match[1]}` }],
  })
  const open = definePlugin({
    name: 'open',
    version: '1.0.0',
    commands: { hello: () => 'hi' },
    regex: [{ pattern: '.*', handler: () => 'caught' }],
  })

  function withSnapshot(fields: Record<string, unknown>) {
    const env = createEnv()
    env.KV.store.set('rt:snapshot', JSON.stringify({ revision: 1, plugins: {}, ...fields }))
    resetSnapshotCache()
    return env
  }

  it('普通成员触发 bot_admin 命令被静默跳过；名单内用户通过', async () => {
    const runtime = createRuntime({ plugins: [admin] })
    expect((await testEvent(runtime, undefined, { content: '/ban 张三' })).outbox).toEqual([])

    const env = withSnapshot({ admins: ['test-user'] })
    expect((await testEvent(runtime, env, { content: '/ban 张三' })).outbox[0]!.message).toBe('封禁 张三')
  })

  it('群管理员与群主通过 group_admin，普通成员不行；正则同样受控', async () => {
    const runtime = createRuntime({ plugins: [group] })
    expect((await testEvent(runtime, undefined, { content: '/mute 李四' })).outbox).toEqual([])
    expect((await testEvent(runtime, undefined, { content: '/mute 李四', raw: { member_role: 'member' } })).outbox).toEqual([])

    const adminRole = await testEvent(runtime, undefined, { content: '/mute 李四', raw: { member_role: 'admin' } })
    expect(adminRole.outbox[0]!.message).toBe('已禁言 李四')
    const owner = await testEvent(runtime, undefined, { content: '静言 李四', raw: { member_role: 'OWNER' } })
    expect(owner.outbox[0]!.message).toBe('已静言 李四')
  })

  it('单聊层级塌缩：group_admin 只有 Bot 管理员能用', async () => {
    const runtime = createRuntime({ plugins: [group] })
    expect((await testEvent(runtime, undefined, { scene: 'c2c', targetId: 'U1', content: '/mute 李四' })).outbox).toEqual([])

    const env = withSnapshot({ admins: ['test-user'] })
    expect(
      (await testEvent(runtime, env, { scene: 'c2c', targetId: 'U1', content: '/mute 李四' })).outbox[0]!.message,
    ).toBe('已禁言 李四')
  })

  it('session.isBotAdmin 和 ctx.botAdmins 来自同一份名单，按钮回调里也有', async () => {
    const seen: Array<{ isBotAdmin: boolean; botAdmins?: readonly string[]; frozen?: boolean }> = []
    const probe = definePlugin({
      name: 'probe',
      version: '1.0.0',
      commands: {
        who: ({ session, ctx }) =>
          void seen.push({ isBotAdmin: session.isBotAdmin, botAdmins: ctx.botAdmins, frozen: Object.isFrozen(ctx.botAdmins) }),
      },
      buttons: { op: ({ session }) => void seen.push({ isBotAdmin: session.isBotAdmin }) },
    })
    const runtime = createRuntime({ plugins: [probe] })

    // 快照形状不对（KV 里没有保证）：当没设，不能让分发整个抛
    await testEvent(runtime, withSnapshot({ admins: {} }), { content: '/who' })
    expect(seen.pop()).toEqual({ isBotAdmin: false, botAdmins: [], frozen: true })

    const env = withSnapshot({ admins: ['test-user', 42, ''] })
    await testEvent(runtime, env, { content: '/who' })
    // 冻结的副本：插件改不动 isolate 里缓存着的快照
    expect(seen.pop()).toEqual({ isBotAdmin: true, botAdmins: ['test-user'], frozen: true })
    await testEvent(runtime, env, { content: '/who', userId: 'someone' })
    expect(seen.pop()).toMatchObject({ isBotAdmin: false, botAdmins: ['test-user'] })
    // 按钮回调不带群角色，Bot 管理员身份照样有
    await testEvent(runtime, env, { buttonId: 'op', scene: 'group', targetId: 'G1' })
    expect(seen.pop()).toEqual({ isBotAdmin: true })
  })

  it('统一回复仅在没有其他候选命中时触发，不遮蔽其他插件', async () => {
    const env = withSnapshot({ permissionDeniedReply: '权限不足' })

    // 只有高权限命令、无其他候选：回复统一文案
    const solo = createRuntime({ plugins: [admin] })
    expect((await testEvent(solo, env, { content: '/ban 张三' })).outbox[0]!.message).toBe('权限不足')
    // 完全没有候选命中的消息不回复
    expect((await testEvent(solo, env, { content: '/hello' })).outbox).toEqual([])

    // 有普通成员可命中的候选时，不遮蔽、也不补拒绝文案
    const shadowed = createRuntime({ plugins: [admin, open] })
    expect((await testEvent(shadowed, env, { content: '/ban 张三' })).outbox.map((o) => o.message)).toEqual(['caught'])
  })

  it('session.memberRole 来自入站角色并归一化，未知值与单聊为 undefined', () => {
    const sender = { sendMessage: async () => ({ ok: true, status: 200, raw: null }) }
    const opts = { botId: 'b', sender, maxPassiveReplies: 5 }

    const plain = buildSession(groupMessagePayload('hi'), opts)
    expect(plain.memberRole).toBeUndefined()

    const owner = buildSession(
      {
        op: 0,
        id: 'GROUP_AT_MESSAGE_CREATE:x',
        t: 'GROUP_AT_MESSAGE_CREATE',
        d: { id: 'm', content: 'hi', author: { member_openid: 'U1', member_role: 'OWNER' }, group_openid: 'G1' },
      },
      opts,
    )
    expect(owner.memberRole).toBe('owner')

    const c2c = buildSession(
      { op: 0, id: 'C2C:x', t: 'C2C_MESSAGE_CREATE', d: { id: 'm', content: 'hi', author: { member_role: 'admin' } } },
      opts,
    )
    expect(c2c.memberRole).toBeUndefined()
  })

  it('session.isBotAdmin 按名单比对 userId；没传名单、拿不到 userId 都不是', () => {
    const sender = { sendMessage: async () => ({ ok: true, status: 200, raw: null }) }
    const opts = { botId: 'b', sender, maxPassiveReplies: 5 }
    const payload = (d: Record<string, unknown>) => ({ op: 0, id: 'x', t: 'GROUP_AT_MESSAGE_CREATE', d: { id: 'm', content: 'hi', group_openid: 'G1', ...d } })

    expect(buildSession(payload({ author: { member_openid: 'U1' } }), { ...opts, botAdmins: ['U1'] }).isBotAdmin).toBe(true)
    expect(buildSession(payload({ author: { member_openid: 'U2' } }), { ...opts, botAdmins: ['U1'] }).isBotAdmin).toBe(false)
    expect(buildSession(payload({ author: { member_openid: 'U1' } }), opts).isBotAdmin).toBe(false)
    expect(buildSession(payload({ author: {} }), { ...opts, botAdmins: [''] }).isBotAdmin).toBe(false)
  })
})

describe('第一批打包：mentions / atMe / 机器人资料', () => {
  const sender = { sendMessage: async () => ({ ok: true, status: 200, raw: null }) }
  const opts = { botId: 'b', sender, maxPassiveReplies: 5 }

  it('专用 @ 事件兼容省略自身提及；全量消息不能只凭 bot 标记认自己', () => {
    const at = buildSession(groupMessagePayload('hi'), opts)
    expect(at.atMe).toBe(true)
    expect(at.mentions).toEqual([])

    const groupFull = (mentions?: Array<Record<string, unknown>>) =>
      buildSession(
        {
          op: 0,
          id: 'GROUP_MESSAGE_CREATE:x',
          t: 'GROUP_MESSAGE_CREATE',
          d: { id: 'm', content: 'hi', author: { member_openid: 'U1' }, group_openid: 'G1', ...(mentions ? { mentions } : {}) },
        },
        opts,
      )

    const mentioned = groupFull([{ id: 'BOT', username: 'bot', bot: true, is_you: true }])
    expect(mentioned.atMe).toBe(true)
    expect(mentioned.mentions).toEqual([{ id: 'BOT', username: 'bot', bot: true }])
    // @ 的是群里别的机器人：bot 标记为真，但不是本机器人
    expect(groupFull([{ id: 'OTHER', username: 'other', bot: true, is_you: false }]).atMe).toBe(false)
    expect(groupFull().atMe).toBe(false)

    const guildFull = buildSession(
      {
        op: 0,
        id: 'MESSAGE_CREATE:z',
        t: 'MESSAGE_CREATE',
        d: { id: 'm3', content: 'hi', author: { id: 'U2' }, channel_id: 'C1', guild_id: 'GD1', mentions: [{ id: 'BOT', bot: true }] },
      },
      opts,
    )
    expect(guildFull.atMe).toBe(false)
  })

  it('群消息的被 @ 者取 member_openid / nickname，@ 本机器人的那一项标成 bot', () => {
    const s = buildSession(
      {
        op: 0,
        id: 'GROUP_AT_MESSAGE_CREATE:m',
        t: 'GROUP_AT_MESSAGE_CREATE',
        d: {
          id: 'm',
          content: '<@B0AB0AB0> /购买奴隶 <@A1B2C3D4>',
          author: { member_openid: 'U1' },
          group_openid: 'G1',
          mentions: [
            { scope: 'single', member_openid: 'B0AB0AB0', nickname: '机器人', is_you: true },
            { scope: 'single', member_openid: 'A1B2C3D4', nickname: '小明', bot: false, is_you: false },
          ],
        },
      },
      opts,
    )
    expect(s.content).toBe('/购买奴隶')
    expect(s.mentions).toEqual([
      { id: 'B0AB0AB0', username: '机器人', bot: true, scope: 'single' },
      { id: 'A1B2C3D4', username: '小明', bot: false, scope: 'single' },
    ])
  })

  it('单聊天然 atMe，交互事件恒为 false', () => {
    const c2c = buildSession(
      { op: 0, id: 'C2C:x', t: 'C2C_MESSAGE_CREATE', d: { id: 'm', content: 'hi', author: { user_openid: 'U9' } } },
      opts,
    )
    expect(c2c.atMe).toBe(true)

    const interaction = buildSession(
      { op: 0, id: 'I:x', t: 'INTERACTION_CREATE', d: { id: 'i', type: 11, scene: 'group', group_openid: 'G1', data: { type: 11, resolved: { button_id: 'k' } } } },
      opts,
    )
    expect(interaction.atMe).toBe(false)
  })

  it('botName/botAvatar 来自 SessionOptions，未配置为空串', () => {
    expect(buildSession(groupMessagePayload('hi'), { ...opts, botName: '小助手', botAvatar: 'https://a/640' }).botName).toBe('小助手')
    expect(buildSession(groupMessagePayload('hi'), opts).botAvatar).toBe('')
  })

  it('面板保存凭证时拉取 /users/@me 存进快照', async () => {
    const qq = createQQFetch()
    const runtime = createRuntime({ plugins: [], fetchImpl: qq.fetchImpl })
    const env = createEnv()
    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/bot`, {
        method: 'PUT',
        headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
        body: JSON.stringify({ appId: '123', secret: TEST_SECRET }),
      }),
      env,
      createExecutionContext(),
    )
    expect(await res.json()).toMatchObject({ ok: true, appId: '123' })
    expect(JSON.parse(env.KV.store.get('rt:snapshot')!)).toMatchObject({
      bot: { userId: 'bot-1', name: '测试机器人', avatar: 'https://thirdqq.qlogo.cn/bot/640' },
    })
  })

  it('扫码创建：建任务 → 轮询等待 → 完成后解密、验证并保存凭证', async () => {
    const qq = createQQFetch()
    let bindKey = ''
    let polls = 0
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/lite/create_bind_task')) {
        bindKey = JSON.parse(String(init?.body)).key
        return new Response(JSON.stringify({ retcode: 0, data: { task_id: 'task-1' } }))
      }
      if (url.endsWith('/lite/poll_bind_result')) {
        if (++polls === 1) return new Response(JSON.stringify({ retcode: 0, data: { status: 1 } }))
        // 按 q.qq.com 的格式加密：base64(nonce ‖ 密文 ‖ tag)
        const key = await crypto.subtle.importKey('raw', Uint8Array.from(atob(bindKey), (c) => c.charCodeAt(0)), 'AES-GCM', false, ['encrypt'])
        const iv = crypto.getRandomValues(new Uint8Array(12))
        const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(TEST_SECRET)))
        const encrypted = btoa(String.fromCharCode(...iv, ...sealed))
        return new Response(JSON.stringify({ retcode: 0, data: { status: 2, bot_appid: '456', bot_encrypt_secret: encrypted, user_openid: 'U1' } }))
      }
      return qq.fetchImpl(input, init)
    }
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv()
    const call = (path: string, body?: unknown) =>
      runtime.fetch!(
        new Request(`${BASE}/admin${path}`, {
          method: 'POST',
          headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        }),
        env,
        createExecutionContext(),
      )

    const task = (await (await call('/bot/bind')).json()) as { taskId: string; key: string; qrUrl: string }
    expect(task).toMatchObject({ taskId: 'task-1', key: bindKey, qrUrl: expect.stringContaining('connect.html?task_id=task-1') })

    expect(await (await call('/bot/bind/poll', { taskId: task.taskId, key: task.key })).json()).toEqual({ ok: true, status: 'pending' })
    expect(await (await call('/bot/bind/poll', { taskId: task.taskId, key: task.key })).json()).toEqual({ ok: true, status: 'created', appId: '456' })
    expect(JSON.parse(env.KV.store.get('rt:bot')!)).toEqual({ appId: '456', secret: TEST_SECRET })
  })
})

describe('切换机器人', () => {
  /** 按 AppID 回不同资料；bad 里的 AppID 换 token 失败 */
  function botFetch(bad: Set<string> = new Set(), failedProfiles: Set<string> = new Set()) {
    let lastAppId = ''
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.includes('getAppAccessToken')) {
        lastAppId = JSON.parse(String(init?.body)).appId
        if (bad.has(lastAppId)) return new Response(JSON.stringify({ code: 100016, message: 'invalid appid or secret' }), { status: 400 })
        return new Response(JSON.stringify({ access_token: `tok-${lastAppId}`, expires_in: 7200 }))
      }
      if (url.includes('/users/@me')) {
        const appId = new Headers(init?.headers).get('x-union-appid')
        if (failedProfiles.has(appId!)) return new Response('{}', { status: 500 })
        return new Response(JSON.stringify({ id: `user-${appId}`, username: `机器人${appId}`, avatar: `https://a/${appId}` }))
      }
      return new Response('{}')
    }
    return fetchImpl
  }

  function setup(bad?: Set<string>, env = createEnv({ BOT_APPID: undefined, BOT_SECRET: undefined }), failedProfiles?: Set<string>) {
    const runtime = createRuntime({ plugins: [], fetchImpl: botFetch(bad, failedProfiles) })
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await runtime.fetch!(
        new Request(`${BASE}/admin${path}`, {
          method,
          headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        env,
        createExecutionContext(),
      )
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    }
    return { env, call }
  }

  it('换 AppID 时旧的连同资料存下来，列表不回显 AppSecret；同一个号重存不进列表', async () => {
    const { env, call } = setup()
    await call('PUT', '/bot', { appId: '111', secret: 'secret-111' })
    await call('PUT', '/bot', { appId: '111', secret: 'secret-111b' })
    expect(env.KV.store.has('rt:bot_saved')).toBe(false)

    await call('PUT', '/bot', { appId: '222', secret: 'secret-222' })
    expect(JSON.parse(env.KV.store.get('rt:bot')!)).toEqual({ appId: '222', secret: 'secret-222' })
    expect(JSON.parse(env.KV.store.get('rt:bot_saved')!)).toEqual([
      { appId: '111', secret: 'secret-111b', userId: 'user-111', name: '机器人111', avatar: 'https://a/111', savedAt: expect.any(Number) },
    ])
    const listed = await call('GET', '/bot/saved')
    expect(listed.body).toEqual({ ok: true, bots: [{ appId: '111', name: '机器人111', savedAt: expect.any(Number) }] })
    expect(JSON.stringify(listed.body)).not.toContain('secret-111')
    expect((await call('GET', '/status')).body.bot).toEqual({ appId: '222', source: 'kv', name: '机器人222' })
  })

  it('切回已保存的机器人：当前的换进列表，切回的移出列表，快照资料跟着换', async () => {
    const { env, call } = setup()
    await call('PUT', '/bot', { appId: '111', secret: 'secret-111' })
    await call('PUT', '/bot', { appId: '222', secret: 'secret-222' })

    expect(await call('POST', '/bot/switch', { appId: '111' })).toEqual({ status: 200, body: { ok: true, appId: '111' } })
    expect(JSON.parse(env.KV.store.get('rt:bot')!)).toEqual({ appId: '111', secret: 'secret-111' })
    expect((await call('GET', '/bot/saved')).body.bots).toEqual([{ appId: '222', name: '机器人222', savedAt: expect.any(Number) }])
    expect(JSON.parse(env.KV.store.get('rt:snapshot')!).bot).toEqual({ appId: '111', userId: 'user-111', name: '机器人111', avatar: 'https://a/111' })

    expect((await call('POST', '/bot/switch', { appId: '333' })).status).toBe(404)
    expect((await call('POST', '/bot/switch', {})).status).toBe(400)
  })

  it('切回旧号时资料接口失败：恢复该号保存的用户 ID，不沿用当前号的 ID', async () => {
    const failedProfiles = new Set<string>()
    const { env, call } = setup(undefined, undefined, failedProfiles)
    await call('PUT', '/bot', { appId: '111', secret: 'secret-111' })
    await call('PUT', '/bot', { appId: '222', secret: 'secret-222' })
    failedProfiles.add('111')

    expect((await call('POST', '/bot/switch', { appId: '111' })).status).toBe(200)
    expect(JSON.parse(env.KV.store.get('rt:snapshot')!).bot).toEqual({
      appId: '111', userId: 'user-111', name: '机器人111', avatar: 'https://a/111',
    })
    expect(JSON.parse(env.KV.store.get('rt:bot_saved')!)[0]).toMatchObject({ appId: '222', userId: 'user-222' })
  })

  it('快照保存冲突时不切号；重试后保留其他设置并正确归档机器人资料', async () => {
    const { env, call } = setup()
    await call('PUT', '/bot', { appId: '111', secret: 'first' })
    await call('PUT', '/bot', { appId: '222', secret: 'second' })
    const before = new Map(env.KV.store)
    const put = env.KV.put.bind(env.KV)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    vi.spyOn(env.KV, 'put').mockImplementationOnce(async (...args) => {
      entered.resolve()
      await resume.promise
      await put(...args)
    })
    const settings = call('PATCH', '/snapshot', { safeMode: true })
    await entered.promise
    try {
      expect((await call('POST', '/bot/switch', { appId: '111' })).status).toBe(409)
      expect(env.KV.store).toEqual(before)
    } finally {
      resume.resolve()
      await settings
    }
    expect((await call('POST', '/bot/switch', { appId: '111' })).status).toBe(200)
    expect(await env.KV.get('rt:bot', 'json')).toMatchObject({ appId: '111' })
    expect(await env.KV.get('rt:snapshot', 'json')).toMatchObject({ safeMode: true, bot: { appId: '111', userId: 'user-111' } })
    expect(await env.KV.get('rt:bot_saved', 'json')).toEqual([expect.objectContaining({ appId: '222', userId: 'user-222' })])
  })

  it('新凭证写入失败时保留未标 AppID 的旧资料，后续快照保存可用', async () => {
    const { env, call } = setup()
    env.KV.store.set('rt:bot', JSON.stringify({ appId: '111', secret: 'first' }))
    env.KV.store.set('rt:snapshot', JSON.stringify({ revision: 1, plugins: {}, bot: { userId: 'user-111', name: '原来的名字' } }))
    const before = new Map(env.KV.store)
    vi.spyOn(env.KV, 'put').mockRejectedValueOnce(new Error('KV unavailable'))
    expect((await call('PUT', '/bot', { appId: '222', secret: 'second' })).status).toBe(500)
    expect(env.KV.store).toEqual(before)
    expect((await call('PATCH', '/snapshot', { safeMode: true })).status).toBe(200)
  })

  it('切换时鉴权失败（比如平台上重置了 AppSecret）：什么都不改', async () => {
    const bad = new Set<string>()
    const { env, call } = setup(bad)
    await call('PUT', '/bot', { appId: '111', secret: 'secret-111' })
    await call('PUT', '/bot', { appId: '222', secret: 'secret-222' })
    const before = { bot: env.KV.store.get('rt:bot'), saved: env.KV.store.get('rt:bot_saved') }

    bad.add('111')
    const res = await call('POST', '/bot/switch', { appId: '111' })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/鉴权失败/)
    expect({ bot: env.KV.store.get('rt:bot'), saved: env.KV.store.get('rt:bot_saved') }).toEqual(before)
  })

  it('删除已保存的机器人；删光后连键一起删', async () => {
    const { env, call } = setup()
    await call('PUT', '/bot', { appId: '111', secret: 'secret-111' })
    await call('PUT', '/bot', { appId: '222', secret: 'secret-222' })

    expect(await call('DELETE', '/bot/saved/111')).toEqual({ status: 200, body: { ok: true, appId: '111' } })
    expect(env.KV.store.has('rt:bot_saved')).toBe(false)
    expect((await call('DELETE', '/bot/saved/111')).status).toBe(404)
    expect(JSON.parse(env.KV.store.get('rt:bot')!).appId).toBe('222')
  })

  it('删除已保存机器人与并发删除/换号互斥（409），且正常删除不递增快照 revision', async () => {
    const { env, call } = setup()
    await call('PUT', '/bot', { appId: '111', secret: 'secret-111' })
    await call('PUT', '/bot', { appId: '222', secret: 'secret-222' })
    await call('PUT', '/bot', { appId: '333', secret: 'secret-333' })
    const revisionBefore = (JSON.parse(env.KV.store.get('rt:snapshot')!) as { revision: number }).revision

    const put = env.KV.put.bind(env.KV)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    vi.spyOn(env.KV, 'put').mockImplementationOnce(async (...args) => {
      entered.resolve()
      await resume.promise
      await put(...args)
    })

    const firstDelete = call('DELETE', '/bot/saved/111')
    await entered.promise
    try {
      expect((await call('DELETE', '/bot/saved/222')).status).toBe(409)
      expect((await call('POST', '/bot/switch', { appId: '222' })).status).toBe(409)
    } finally {
      resume.resolve()
    }
    expect(await firstDelete).toEqual({ status: 200, body: { ok: true, appId: '111' } })
    expect((await call('GET', '/bot/saved')).body.bots).toEqual([expect.objectContaining({ appId: '222' })])
    expect((JSON.parse(env.KV.store.get('rt:snapshot')!) as { revision: number }).revision).toBe(revisionBefore)

    // 锁释放后可继续删除，且仍不递增快照 revision
    expect(await call('DELETE', '/bot/saved/222')).toEqual({ status: 200, body: { ok: true, appId: '222' } })
    expect(env.KV.store.has('rt:bot_saved')).toBe(false)
    expect((JSON.parse(env.KV.store.get('rt:snapshot')!) as { revision: number }).revision).toBe(revisionBefore)
  })

  it('凭证来自 Worker Secret 时拒绝切换', async () => {
    const env = createEnv()
    env.KV.store.set('rt:bot_saved', JSON.stringify([{ appId: '111', secret: 'secret-111', savedAt: 1 }]))
    const { call } = setup(undefined, env)
    const res = await call('POST', '/bot/switch', { appId: '111' })
    expect(res.status).toBe(409)
    expect(env.KV.store.has('rt:bot')).toBe(false)
  })

  it('只配了 BOT_SECRET、没配 BOT_APPID：凭证实际来自 KV，状态如实报 kv，也能切换', async () => {
    const { env, call } = setup(undefined, createEnv({ BOT_APPID: undefined }))
    await call('PUT', '/bot', { appId: '111', secret: 'secret-111' })
    await call('PUT', '/bot', { appId: '222', secret: 'secret-222' })
    expect((await call('GET', '/status')).body.bot).toMatchObject({ appId: '222', source: 'kv' })
    expect((await call('POST', '/bot/switch', { appId: '111' })).status).toBe(200)
    expect(JSON.parse(env.KV.store.get('rt:bot')!).appId).toBe('111')
  })

  it('老快照的机器人资料没标 appId：按属于当前机器人处理，换号时跟着存下来', async () => {
    const { env, call } = setup()
    env.KV.store.set('rt:bot', JSON.stringify({ appId: '111', secret: 'secret-111' }))
    env.KV.store.set('rt:snapshot', JSON.stringify({ revision: 3, plugins: {}, bot: { userId: 'user-111', name: '老名字', avatar: 'https://old' } }))
    await call('PUT', '/bot', { appId: '222', secret: 'secret-222' })
    expect(JSON.parse(env.KV.store.get('rt:bot_saved')!)[0]).toMatchObject({ appId: '111', name: '老名字', avatar: 'https://old' })
  })

  it('换号时拉不到新号资料：快照里不留上一个的用户 ID 和名字', async () => {
    const { env, call } = setup()
    const runtime = createRuntime({
      plugins: [],
      fetchImpl: async (input) =>
        String(input).includes('getAppAccessToken')
          ? new Response(JSON.stringify({ access_token: 't', expires_in: 7200 }))
          : new Response('{}', { status: 500 }),
    })
    env.KV.store.set('rt:bot', JSON.stringify({ appId: '111', secret: 'secret-111' }))
    env.KV.store.set('rt:snapshot', JSON.stringify({ revision: 3, plugins: {}, bot: { userId: 'user-111', name: '老名字', avatar: 'https://old' } }))
    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/bot`, {
        method: 'PUT',
        headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
        body: JSON.stringify({ appId: '222', secret: 'secret-222' }),
      }),
      env,
      createExecutionContext(),
    )
    expect(res.status).toBe(200)
    expect(JSON.parse(env.KV.store.get('rt:snapshot')!).bot).toBeUndefined()
    expect((await call('GET', '/status')).body.bot).toEqual({ appId: '222', source: 'kv', name: '' })
  })
})

describe('QQ 全局配置代理（指令面板 / 分享链接）', () => {
  function adminRequest(method: string, path: string, body?: unknown) {
    return new Request(`${BASE}/admin${path}`, {
      method,
      headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  }

  it('GET/POST/DELETE /admin/qq/panels 校验 scope 并透传到 QQ', async () => {
    const qq = createQQFetch()
    const runtime = createRuntime({ plugins: [], fetchImpl: qq.fetchImpl })
    const env = createEnv()

    const missingScope = await runtime.fetch!(adminRequest('GET', '/qq/panels'), env, createExecutionContext())
    expect(missingScope.status).toBe(400)

    const view = await runtime.fetch!(adminRequest('GET', '/qq/panels?scope=group'), env, createExecutionContext())
    expect(view.status).toBe(200)
    expect(await view.json()).toMatchObject({ ok: true, status: 200, data: { records: [], is_end: true } })

    const created = await runtime.fetch!(
      adminRequest('POST', '/qq/panels', { scope: 'group', target_type: 'all', panel: { items: [] } }),
      env,
      createExecutionContext(),
    )
    expect(created.status).toBe(200)
    expect((await created.json()).data).toMatchObject({ panel_id: 'p1' })

    const removed = await runtime.fetch!(adminRequest('DELETE', '/qq/panels/p1'), env, createExecutionContext())
    expect(removed.status).toBe(200)
    expect((await removed.json()).ok).toBe(true)

    const encodedRemove = await runtime.fetch!(adminRequest('DELETE', '/qq/panels/..%2Fmenu'), env, createExecutionContext())
    expect(encodedRemove.status).toBe(200)
    expect(qq.sent.some((s) => s.url.endsWith('/v2/panels/..%2Fmenu'))).toBe(true)

    const sent = qq.sent.filter((s) => s.url.includes('/v2/panels')).find((s) => s.body.scope === 'group')
    expect(sent).toBeDefined()
    expect(sent!.body).toMatchObject({ scope: 'group', target_type: 'all', panel: { items: [] } })
  })

  it('POST /admin/qq/url-link 透传并返回链接', async () => {
    const qq = createQQFetch()
    const runtime = createRuntime({ plugins: [], fetchImpl: qq.fetchImpl })
    const env = createEnv()
    const res = await runtime.fetch!(adminRequest('POST', '/qq/url-link', {}), env, createExecutionContext())
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true, data: { url: 'https://q.qq.com/bot/invite' } })
  })

  it('POST /admin/send 发送失败也回 200，平台的错误原因在 result.error 里', async () => {
    const qq = createQQFetch()
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/v2/groups/bad/')
        ? new Response(JSON.stringify({ code: 11255, message: '机器人不在群里' }), { status: 400 })
        : qq.fetchImpl(input, init)) as typeof fetch
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv()
    const send = async (targetId: string) => {
      const res = await runtime.fetch!(adminRequest('POST', '/send', { scene: 'group', targetId, message: 'hi' }), env, createExecutionContext())
      return { status: res.status, body: (await res.json()) as { ok: boolean; result: { ok: boolean; error?: string } } }
    }
    expect(await send('G1')).toMatchObject({ status: 200, body: { ok: true, result: { ok: true } } })
    const bad = await send('bad')
    expect(bad).toMatchObject({ status: 200, body: { ok: false, result: { ok: false } } })
    expect(bad.body.result.error).toContain('机器人不在群里')
  })

  it('上次发送的面板存 D1，按场景分开；格式不对拒收；没绑 D1 时 persist: false', async () => {
    const runtime = createRuntime({ plugins: [], fetchImpl: createQQFetch().fetchImpl })
    const env = createEnv()
    const read = async (e = env) =>
      (await (await runtime.fetch!(adminRequest('GET', '/qq/panels/saved?scope=group'), e, createExecutionContext())).json()) as {
        persist: boolean
        saved: { items: unknown[]; sentAt: number } | null
      }
    expect(await read()).toMatchObject({ persist: true, saved: null })

    const items = [{ key: 'echo/echo', name: 'echo', desc: '回显', selected: true }]
    const put = await runtime.fetch!(adminRequest('PUT', '/qq/panels/saved', { scope: 'group', items }), env, createExecutionContext())
    expect(await put.json()).toMatchObject({ ok: true, persist: true, sentAt: expect.any(Number) })
    expect((await read()).saved).toMatchObject({ items, sentAt: expect.any(Number) })
    const c2c = await runtime.fetch!(adminRequest('GET', '/qq/panels/saved?scope=c2c'), env, createExecutionContext())
    expect((await c2c.json()).saved).toBeNull()

    const bad = await runtime.fetch!(adminRequest('PUT', '/qq/panels/saved', { scope: 'group', items: [{ key: 1 }] }), env, createExecutionContext())
    expect(bad.status).toBe(400)
    expect((await runtime.fetch!(adminRequest('GET', '/qq/panels/saved?scope=x'), env, createExecutionContext())).status).toBe(400)

    expect(await read(createEnv({ DB: undefined }))).toMatchObject({ persist: false, saved: null })
  })

  it('换 token 失败（凭证不对）时照样回 200 并带上原因，不是一个 500', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) =>
      String(input).includes('getAppAccessToken')
        ? new Response(JSON.stringify({ code: 100016, message: 'invalid appid or secret' }), { status: 200 })
        : new Response('{}')) as typeof fetch
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv()
    for (const req of [adminRequest('POST', '/qq/url-link', {}), adminRequest('GET', '/qq/panels?scope=group')]) {
      const res = await runtime.fetch!(req, env, createExecutionContext())
      expect(res.status).toBe(200)
      const body = (await res.json()) as { ok: boolean; status: number; data: { message: string } }
      expect(body.ok).toBe(false)
      expect(body.data.message).toContain('invalid appid or secret')
    }
  })

  it('机器人未配置时返回 503', async () => {
    const runtime = createRuntime({ plugins: [], fetchImpl: (async () => new Response('{}')) as typeof fetch })
    const env = createEnv({ BOT_SECRET: undefined, BOT_APPID: undefined })
    const res = await runtime.fetch!(adminRequest('GET', '/qq/panels'), env, createExecutionContext())
    expect(res.status).toBe(503)
  })
})

describe('自定义菜单端点', () => {
  function adminRequest(method: string, path: string, body?: unknown) {
    return new Request(`${BASE}/admin${path}`, {
      method,
      headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  }

  it('GET 回显当前菜单，PUT 校验 menu 字段并透传', async () => {
    const qq = createQQFetch()
    const runtime = createRuntime({ plugins: [], fetchImpl: qq.fetchImpl })
    const env = createEnv()

    const view = await runtime.fetch!(adminRequest('GET', '/qq/menu'), env, createExecutionContext())
    expect(view.status).toBe(200)
    expect(await view.json()).toMatchObject({ ok: true, data: { version: 1 } })

    const missing = await runtime.fetch!(adminRequest('PUT', '/qq/menu', {}), env, createExecutionContext())
    expect(missing.status).toBe(400)

    const menu = { menu: { items: [{ type: 'send_message', name: '帮助', send_message: '/help' }] } }
    const saved = await runtime.fetch!(adminRequest('PUT', '/qq/menu', menu), env, createExecutionContext())
    expect(saved.status).toBe(200)
    expect((await saved.json()).ok).toBe(true)
    const sent = qq.sent.filter((s) => s.url.includes('/v2/menu')).find((s) => s.body.menu)
    expect(sent!.body).toEqual(menu)
  })
})

describe('已卸载插件残留配置脱敏与附件 URL 规范化', () => {
  it('GET /admin/snapshot 对不在当前部署中的插件配置脱敏，PUT /admin/snapshot 往返保留原值', async () => {
    const runtime = createRuntime({ plugins: [] })
    const env = createEnv()
    env.KV.store.set(
      'rt:snapshot',
      JSON.stringify({
        revision: 2,
        plugins: {
          removed_llm: { enabled: true, config: { api_key: 'sk-secret-retained', model: 'gpt' } },
          empty_plugin: { enabled: false },
        },
      }),
    )
    const headers = { authorization: 'Bearer admin-token', 'content-type': 'application/json' }
    const getRes = await runtime.fetch!(new Request(`${BASE}/admin/snapshot`, { headers }), env, createExecutionContext())
    expect(getRes.status).toBe(200)
    const getBody = (await getRes.json()) as { snapshot: Record<string, unknown> }
    expect(JSON.stringify(getBody)).not.toContain('sk-secret-retained')
    expect((getBody.snapshot.plugins as Record<string, unknown>).empty_plugin).toEqual({ enabled: false })

    // 整份 PUT 回去，改个顶层开关：残留配置真值不被占位符覆写，响应仍然不漏明文
    const putRes = await runtime.fetch!(
      new Request(`${BASE}/admin/snapshot`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ ...getBody.snapshot, safeMode: true }),
      }),
      env,
      createExecutionContext(),
    )
    expect(putRes.status).toBe(200)
    expect(JSON.stringify(await putRes.json())).not.toContain('sk-secret-retained')
    expect(JSON.parse(env.KV.store.get('rt:snapshot')!)).toMatchObject({
      safeMode: true,
      plugins: { removed_llm: { enabled: true, config: { api_key: 'sk-secret-retained', model: 'gpt' } } },
    })
  })

  it('PUT /admin/snapshot 拒绝数组 plugins 或非普通对象请求体，合法快照照常保存', async () => {
    const runtime = createRuntime({ plugins: [] })
    const env = createEnv()
    const initial = { revision: 2, plugins: { echo: { enabled: true } } }
    env.KV.store.set('rt:snapshot', JSON.stringify(initial))
    const put = (body: unknown) =>
      runtime.fetch!(
        new Request(`${BASE}/admin/snapshot`, {
          method: 'PUT',
          headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        env,
        createExecutionContext(),
      )

    for (const bad of [{ plugins: [] }, { plugins: ['echo'] }, { plugins: null }, []]) {
      expect((await put(bad)).status).toBe(400)
    }
    expect(JSON.parse(env.KV.store.get('rt:snapshot')!)).toEqual(initial)

    const ok = await put({ plugins: { echo: { enabled: false } } })
    expect(ok.status).toBe(200)
    expect(JSON.parse(env.KV.store.get('rt:snapshot')!)).toMatchObject({
      revision: 3,
      plugins: { echo: { enabled: false } },
    })
  })

  it('PATCH /admin/snapshot 拒绝原型链键（toString / valueOf / constructor），返回 400 且不修改 KV', async () => {
    const runtime = createRuntime({ plugins: [] })
    const env = createEnv()
    const initial = { revision: 2, plugins: { echo: { enabled: true } } }
    env.KV.store.set('rt:snapshot', JSON.stringify(initial))
    const patch = (body: Record<string, unknown>) =>
      runtime.fetch!(
        new Request(`${BASE}/admin/snapshot`, {
          method: 'PATCH',
          headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        env,
        createExecutionContext(),
      )

    for (const bad of [{ toString: 'evil' }, { valueOf: 1 }, { constructor: 'x' }]) {
      expect((await patch(bad)).status).toBe(400)
    }
    expect(JSON.parse(env.KV.store.get('rt:snapshot')!)).toEqual(initial)
  })

  it('toAttachments 规范化协议相对、http 前缀域名与端口，并过滤空串与非法协议', () => {
    const out = toAttachments([
      { url: 'https://cdn.qq.com/a.png', filename: 'a.png' },
      { url: 'http://cdn.qq.com/b.png' },
      { url: '//cdn.qq.com/c.png' },
      { url: 'http.example.com/d.png' },
      { url: 'cdn.qq.com:8443/e.png' },
      { url: '  img.example.com/f.png  ' },
      { url: '' },
      { url: '   ' },
      { url: '/relative/path.png' },
      { url: '///evil.example/x.png' },
      { url: 'javascript:alert(1)' },
      { url: 'data:image/png;base64,AA==' },
      { url: 'ftp://files.example.com/g.png' },
    ])
    expect(out.map((a) => a.url)).toEqual([
      'https://cdn.qq.com/a.png',
      'http://cdn.qq.com/b.png',
      'https://cdn.qq.com/c.png',
      'https://http.example.com/d.png',
      'https://cdn.qq.com:8443/e.png',
      'https://img.example.com/f.png',
    ])
  })
})
