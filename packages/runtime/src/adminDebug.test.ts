import { definePlugin, extractManifest, type PluginToolRegistry } from '@qqbot/sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAuthCooldown } from './adminLogin.js'
import { resetApiTokensSchema } from './apiTokens.js'
import { resetLifecycle } from './lifecycle.js'
import { resetManifestSchema } from './manifestStore.js'
import { refIndexes } from './refIndex.js'
import { createRuntime } from './runtime.js'
import { resetSnapshotCache } from './store.js'
import { createEnv, createExecutionContext } from './testing/mocks.js'

const BASE = 'https://bot.test'
const ADMIN = 'admin-secret'

function adminReq(path: string, init: RequestInit = {}) {
  return new Request(`${BASE}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${ADMIN}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
  })
}

function makeRichPlugin() {
  return definePlugin({
    name: 'rich',
    version: '1.0.0',
    commands: {
      adminonly: {
        permission: 'bot_admin',
        handler: ({ session, ctx }) => {
          ctx.logger.info('admin command ran', { userId: session.userId, admins: ctx.botAdmins })
          return `hello admin ${session.userId}`
        },
      },
      modonly: {
        permission: 'group_admin',
        handler: ({ session }) => `role=${session.memberRole}`,
      },
      barecmd: {
        bare: true,
        handler: ({ session }) => `bare scene=${session.scene} atMe=${session.atMe}`,
      },
      inspect: {
        handler: async ({ session, ctx }) => {
          ctx.logger.debug('inspecting', { groupNickname: session.groupNickname })
          await session.typing(5)
          await ctx.api.sendMessage({ scene: 'group', id: session.targetId }, 'via-ctx-api')
          const info = await ctx.api.group.info(session.targetId)
          ctx.waitUntil(
            Promise.resolve().then(() => {
              ctx.logger.info('bg task done', { groupName: info.group_name })
            }),
          )
          return JSON.stringify({
            scene: session.scene,
            mentions: session.mentions.map((m) => m.id),
            quote: session.quote?.content ?? null,
            attachments: session.attachments.length,
          })
        },
      },
    },
    buttons: {
      menu_item: {
        handler: ({ interaction, buttonData }) => `type=${interaction.type} data=${buttonData}`,
      },
    },
    cron: [
      {
        name: 'morning',
        cron: '0 8 * * *',
        handler: async ({ ctx, scheduledAt }) => {
          ctx.logger.info('morning cron', { scheduledAt })
          await ctx.api.sendMessage({ scene: 'group', id: 'g-notify' }, '早安')
        },
      },
      {
        name: 'broken',
        cron: '0 9 * * *',
        handler: () => {
          throw new Error('cron boom')
        },
      },
    ],
    tools: {
      sum: {
        description: '求和',
        permission: 'member',
        sideEffect: 'none',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { a: { type: 'number' }, b: { type: 'number' } },
          required: ['a', 'b'],
        },
        handler: async ({ input, ctx, actor }) => {
          const { a, b } = input as { a: number; b: number }
          ctx.logger.info('sum called', { a, b, actor })
          await ctx.api.me()
          return { status: 'success', output: { total: a + b, isBotAdmin: actor.isBotAdmin } }
        },
      },
      secret_op: {
        description: '仅管理员工具',
        permission: 'bot_admin',
        sideEffect: 'workspace_write',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        handler: () => ({ status: 'success', output: { ok: true } }),
      },
    },
  })
}

function resetAllState() {
  resetSnapshotCache()
  resetLifecycle()
  resetManifestSchema()
  resetApiTokensSchema()
  resetAuthCooldown()
  refIndexes.clear()
}

beforeEach(resetAllState)
afterEach(resetAllState)

describe('增强模拟调试 POST /admin/test-event', () => {
  it.each([
    [{ content: '查看', atMe: false }, {}, '缺少指令前缀'],
    [{ content: '/show' }, {}, '当前前缀为「!」'],
    [{ content: '!show', scene: 'c2c' }, {}, '不支持当前场景'],
    [{ content: '!show' }, { enabled: false }, '已禁用'],
    [{ content: '!查看' }, { groups: { mode: 'allow', ids: ['G1'] } }, '群过滤'],
    [{ content: '!show' }, { groups: { mode: 'deny', ids: ['test-group'] } }, '群过滤'],
    [{ content: '!other' }, {}, '没有匹配的指令'],
    [{ content: '<@ABC> !show', atMe: false }, {}, '发给了其他人'],
  ])('只读清单诊断未命中，不加载插件 %j %j', async (body, state, reason) => {
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    env.KV.store.set('rt:snapshot', JSON.stringify({
      revision: 1, commandPrefixes: ['!'],
      plugins: { demo: { enabled: true, commandAliases: [{ alias: '查看', command: 'show', args: 'preset' }], ...state } },
    }))
    const plugin = definePlugin({ name: 'demo', commands: { show: { scenes: ['group'], handler: () => 'ok' } } })
    const load = vi.fn(async () => ({ default: plugin }))
    const runtime = createRuntime({ plugins: [{ manifest: extractManifest(plugin, { version: '1' }), load }] })
    const res = await runtime.fetch!(
      adminReq('/admin/test-event', { method: 'POST', body: JSON.stringify(body) }), env, createExecutionContext(),
    )
    expect(await res.json()).toMatchObject({
      matched: [], denied: [], errors: [], outbox: [],
      logs: [{ scope: 'runtime:command', message: expect.stringContaining(reason) }],
    })
    expect(load).not.toHaveBeenCalled()
  })

  it('诊断最长匹配与优先处理，只执行一次胜出的处理器', async () => {
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    const skipped = vi.fn(() => 'skipped')
    const winner = vi.fn(() => 'ok')
    const runtime = createRuntime({ plugins: [
      definePlugin({ name: 'demo', commands: { show: skipped, 'show list': skipped } }),
      definePlugin({ name: 'first', commands: { 'show list': { priority: 10, handler: winner } } }),
    ] })
    const res = await runtime.fetch!(
      adminReq('/admin/test-event', { method: 'POST', body: JSON.stringify({ content: 'show list' }) }), env, createExecutionContext(),
    )
    expect(await res.json()).toMatchObject({
      matched: [{ plugin: 'first', kind: 'command', name: 'show list' }], outbox: [{ message: 'ok' }],
      logs: [
        { scope: 'runtime:command', message: expect.stringContaining('更长的指令') },
        { scope: 'runtime:command', message: expect.stringContaining('first / show list 优先处理') },
      ],
    })
    expect(winner).toHaveBeenCalledTimes(1)
    expect(skipped).not.toHaveBeenCalled()
  })

  it('记录权限拒绝 denied 并支持 memberRole 模拟群管理员', async () => {
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    const runtime = createRuntime({ plugins: [makeRichPlugin()] })

    const deniedRes = await runtime.fetch!(
      adminReq('/admin/test-event', { method: 'POST', body: JSON.stringify({ content: '/adminonly', userId: 'u-normal' }) }),
      env,
      createExecutionContext(),
    )
    expect(deniedRes.status).toBe(200)
    expect(await deniedRes.json()).toMatchObject({
      matched: [],
      denied: [{ plugin: 'rich', kind: 'command', name: 'adminonly' }],
      session: { isBotAdmin: false },
    })

    const modRes = await runtime.fetch!(
      adminReq('/admin/test-event', { method: 'POST', body: JSON.stringify({ content: '/modonly', memberRole: 'admin' }) }),
      env,
      createExecutionContext(),
    )
    expect(await modRes.json()).toMatchObject({
      session: { memberRole: 'admin' },
      outbox: [{ message: 'role=admin' }],
    })
  })

  it('支持 asBotAdmin 临时提权与降权且不修改真实快照', async () => {
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    const runtime = createRuntime({ plugins: [makeRichPlugin()] })

    // 提权
    const upRes = await runtime.fetch!(
      adminReq('/admin/test-event', {
        method: 'POST',
        body: JSON.stringify({ content: '/adminonly', userId: 'u-temp-admin', asBotAdmin: true }),
      }),
      env,
      createExecutionContext(),
    )
    const upBody = (await upRes.json()) as {
      session: { isBotAdmin: boolean }
      outbox: Array<{ message: unknown }>
      logs: Array<{ scope: string; message: string; data?: { admins?: string[] } }>
    }
    expect(upBody.session.isBotAdmin).toBe(true)
    expect(upBody.outbox[0]?.message).toBe('hello admin u-temp-admin')
    expect(upBody.logs.some((l) => l.scope === 'plugin:rich' && l.data?.admins?.includes('u-temp-admin'))).toBe(true)

    // 先把 u-real-admin 放进真实 admins，再传 asBotAdmin: false 验证降权
    await runtime.fetch!(
      adminReq('/admin/snapshot', { method: 'PATCH', body: JSON.stringify({ admins: ['u-real-admin'] }) }),
      env,
      createExecutionContext(),
    )
    const downRes = await runtime.fetch!(
      adminReq('/admin/test-event', {
        method: 'POST',
        body: JSON.stringify({ content: '/adminonly', userId: 'u-real-admin', asBotAdmin: false }),
      }),
      env,
      createExecutionContext(),
    )
    expect(await downRes.json()).toMatchObject({
      session: { isBotAdmin: false },
      denied: [{ plugin: 'rich', kind: 'command', name: 'adminonly' }],
    })
  })

  it('干跑 asBotAdmin: true 透传至跨插件 core.tools.invoke 验签', async () => {
    const callerPlugin = definePlugin({
      name: 'caller',
      version: '1.0.0',
      depends: { 'core.tools': '^1' },
      commands: {
        runsecret: async ({ ctx }) => {
          const tools = ctx.service<PluginToolRegistry>('core.tools')
          const inv = await tools.capture()
          const target = (await tools.list(inv)).find((t) => t.id === 'rich.secret_op')
          if (!target) return 'not-listed'
          const res = await tools.invoke('rich.secret_op', {}, {
            invocation: inv,
            expectedRevision: target.revision,
            callId: 'c-1',
          })
          return `status=${res.status}`
        },
      },
    })
    const env = createEnv({ ADMIN_TOKEN: ADMIN, BOT_APPID: 'app-1', BOT_SECRET: 'sec-1' })
    const runtime = createRuntime({ plugins: [makeRichPlugin(), callerPlugin] })

    const okRes = await runtime.fetch!(
      adminReq('/admin/test-event', {
        method: 'POST',
        body: JSON.stringify({ content: '/runsecret', userId: 'u-temp-admin', asBotAdmin: true }),
      }),
      env,
      createExecutionContext(),
    )
    expect(await okRes.json()).toMatchObject({ outbox: [{ message: 'status=success' }] })

    const deniedRes = await runtime.fetch!(
      adminReq('/admin/test-event', {
        method: 'POST',
        body: JSON.stringify({ content: '/runsecret', userId: 'u-temp-admin' }),
      }),
      env,
      createExecutionContext(),
    )
    expect(await deniedRes.json()).toMatchObject({ outbox: [{ message: 'not-listed' }] })
  })

  it('完整模拟 mentions/quote/attachments/typing、拦截 ctx.api 并刷新 waitUntil 日志且不触发真实 fetch', async () => {
    const fetchSpy = vi.fn<typeof fetch>()
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    const runtime = createRuntime({ plugins: [makeRichPlugin()], fetchImpl: fetchSpy })

    const res = await runtime.fetch!(
      adminReq('/admin/test-event', {
        method: 'POST',
        body: JSON.stringify({
          scene: 'c2c',
          userId: 'u-1',
          groupNickname: '群名片',
          content: '/inspect',
          mentions: [{ id: 'u-2', username: 'Bob' }],
          quote: { content: '被引用的消息', messageId: 'm-99' },
          attachments: [{ url: 'https://img.test/a.png', contentType: 'image/png' }],
        }),
      }),
      env,
      createExecutionContext(),
    )
    const body = (await res.json()) as {
      outbox: Array<{ message: unknown }>
      typing: Array<{ userOpenid: string; seconds?: number }>
      apiCalls: Array<{ method: string }>
      logs: Array<{ message: string }>
    }
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(body.typing).toHaveLength(1)
    expect(body.apiCalls.map((c) => c.method)).toEqual(['sendMessage', 'group.info'])
    expect(body.outbox.map((m) => m.message)).toContain('via-ctx-api')
    const replyJson = JSON.parse(String(body.outbox.find((m) => String(m.message).startsWith('{'))?.message))
    expect(replyJson).toEqual({ scene: 'c2c', mentions: ['u-2'], quote: '被引用的消息', attachments: 1 })
    expect(body.logs.some((l) => l.message === 'bg task done')).toBe(true)
  })

  it('干跑 waitUntil 后台任务抛错既不触发 unhandledRejection 也记入 error 日志', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const plugin = definePlugin({
        name: 'bgerr',
        version: '1.0.0',
        commands: {
          failbg: async ({ ctx }) => {
            ctx.waitUntil(Promise.reject(new Error('bg task exploded')))
            // 显式让出两个微任务轮次，确保在进入 flush() 前拒绝已完成传播
            await Promise.resolve()
            await Promise.resolve()
            return 'done'
          },
        },
      })
      const env = createEnv({ ADMIN_TOKEN: ADMIN })
      const runtime = createRuntime({ plugins: [plugin] })

      const res = await runtime.fetch!(
        adminReq('/admin/test-event', { method: 'POST', body: JSON.stringify({ content: '/failbg' }) }),
        env,
        createExecutionContext(),
      )
      const body = (await res.json()) as {
        outbox: Array<{ message: unknown }>
        logs: Array<{ level: string; scope: string; message: string; data?: { message?: string } }>
      }
      expect(body.outbox[0]?.message).toBe('done')
      expect(unhandled).toEqual([])
      expect(body.logs).toContainEqual(
        expect.objectContaining({
          level: 'error',
          scope: 'waitUntil',
          data: expect.objectContaining({ message: 'bg task exploded' }),
        }),
      )
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('支持 atMe: false、atMe: true 叠加 quote、guild_dm 私信场景与菜单回调 interactionType', async () => {
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    const runtime = createRuntime({ plugins: [makeRichPlugin()] })

    const noAt = await runtime.fetch!(
      adminReq('/admin/test-event', { method: 'POST', body: JSON.stringify({ scene: 'group', content: 'barecmd', atMe: false }) }),
      env,
      createExecutionContext(),
    )
    expect(await noAt.json()).toMatchObject({
      session: { rawType: 'GROUP_MESSAGE_CREATE', atMe: false },
      outbox: [{ message: 'bare scene=group atMe=false' }],
    })

    const quoteAt = await runtime.fetch!(
      adminReq('/admin/test-event', {
        method: 'POST',
        body: JSON.stringify({ scene: 'group', content: 'barecmd', atMe: true, quote: { content: '前文', messageId: 'm-1' } }),
      }),
      env,
      createExecutionContext(),
    )
    expect(await quoteAt.json()).toMatchObject({
      session: { atMe: true },
      outbox: [{ message: 'bare scene=group atMe=true' }],
    })

    const guildDm = await runtime.fetch!(
      adminReq('/admin/test-event', {
        method: 'POST',
        body: JSON.stringify({ scene: 'guild_dm', targetId: 'g-dm-1', content: 'barecmd' }),
      }),
      env,
      createExecutionContext(),
    )
    expect(await guildDm.json()).toMatchObject({
      session: { rawType: 'DIRECT_MESSAGE_CREATE', scene: 'guild_dm', targetId: 'g-dm-1' },
      outbox: [{ message: 'bare scene=guild_dm atMe=true' }],
    })

    const menu = await runtime.fetch!(
      adminReq('/admin/test-event', {
        method: 'POST',
        body: JSON.stringify({ scene: 'c2c', interactionType: 'menu', buttonId: 'menu_item', buttonData: 'abc' }),
      }),
      env,
      createExecutionContext(),
    )
    expect(await menu.json()).toMatchObject({
      session: { interaction: { type: 'menu', buttonId: 'menu_item', buttonData: 'abc' } },
      outbox: [{ message: 'type=menu data=abc' }],
    })
  })

  it('quote.refIndex 不污染 quote.messageId、忽略非法数组 quote、且干跑 RefIndexTable 与全局表双向隔离', async () => {
    const plugin = definePlugin({
      name: 'qprobe',
      version: '1.0.0',
      commands: {
        q: ({ session }) => JSON.stringify(session.quote ?? null),
      },
    })
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    const runtime = createRuntime({ plugins: [plugin] })

    refIndexes.remember({ scene: 'group', id: 'test-group' }, 'REFIDX_GLOBAL_1', 'real-msg-1')

    const customRef = await runtime.fetch!(
      adminReq('/admin/test-event', {
        method: 'POST',
        body: JSON.stringify({
          content: '/q',
          messageId: 'dry-msg-1',
          raw: { message_scene: { ext: ['msg_idx=REFIDX_DRY_ONLY_1'] } },
          quote: { content: '前文', refIndex: 'my-ref-1' },
        }),
      }),
      env,
      createExecutionContext(),
    )
    const customQuote = JSON.parse(String(((await customRef.json()) as { outbox: Array<{ message: unknown }> }).outbox[0]?.message))
    expect(customQuote).toMatchObject({ messageId: '', refIndex: 'my-ref-1', content: '前文' })
    expect(refIndexes.lookup({ scene: 'group', id: 'test-group' }, 'REFIDX_DRY_ONLY_1')).toBeUndefined()

    const globalRef = await runtime.fetch!(
      adminReq('/admin/test-event', {
        method: 'POST',
        body: JSON.stringify({ content: '/q', quote: { content: '全局', refIndex: 'REFIDX_GLOBAL_1' } }),
      }),
      env,
      createExecutionContext(),
    )
    const globalQuote = JSON.parse(String(((await globalRef.json()) as { outbox: Array<{ message: unknown }> }).outbox[0]?.message))
    expect(globalQuote).toMatchObject({ messageId: '', refIndex: 'REFIDX_GLOBAL_1' })

    const arrayQuote = await runtime.fetch!(
      adminReq('/admin/test-event', { method: 'POST', body: JSON.stringify({ content: '/q', quote: ['bad'] }) }),
      env,
      createExecutionContext(),
    )
    expect(await arrayQuote.json()).toMatchObject({ outbox: [{ message: 'null' }] })
  })

  it('拒绝非法/非对象 JSON 并安全处理 Proxy Symbol/toJSON 与共享/循环引用日志', async () => {
    const plugin = definePlugin({
      name: 'edge',
      version: '1.0.0',
      commands: {
        check: ({ ctx }) => {
          const shared = { x: 1 }
          const cyclic: Record<string, unknown> = { name: 'loop' }
          cyclic.self = cyclic
          ctx.logger.info('refs', { a: shared, b: shared, cyclic })
          Object.prototype.toString.call(ctx.api.group)
          JSON.stringify(ctx.api.group)
          return 'ok'
        },
      },
    })
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    const runtime = createRuntime({ plugins: [plugin] })

    expect((await runtime.fetch!(adminReq('/admin/test-event', { method: 'POST', body: '"hello"' }), env, createExecutionContext())).status).toBe(400)
    expect((await runtime.fetch!(adminReq('/admin/test-event', { method: 'POST', body: '{bad' }), env, createExecutionContext())).status).toBe(400)

    const res = await runtime.fetch!(
      adminReq('/admin/test-event', { method: 'POST', body: JSON.stringify({ content: '/check' }) }),
      env,
      createExecutionContext(),
    )
    const body = (await res.json()) as {
      apiCalls: unknown[]
      logs: Array<{ message: string; data?: { a: { x: number }; b: { x: number }; cyclic: { self: string } } }>
    }
    expect(body.apiCalls).toEqual([])
    const entry = body.logs.find((l) => l.message === 'refs')
    expect(entry?.data?.a).toEqual({ x: 1 })
    expect(entry?.data?.b).toEqual({ x: 1 })
    expect(entry?.data?.cyclic.self).toBe('[Circular]')
  })
})

describe('手动触发 Cron POST /admin/debug/cron', () => {
  it('模拟 Cron 整批拒绝领取任务的写入，随后真实调度仍能提交', async () => {
    const plugin = definePlugin({
      name: 'queue',
      cron: {
        sweep: {
          cron: '* * * * *',
          async handler({ ctx }) {
            await ctx.db.batch([
              { sql: 'SELECT id FROM {pending}' },
              { sql: 'UPDATE {pending} SET claimed = 1 RETURNING id' },
            ])
          },
        },
      },
    })
    const runtime = createRuntime({ plugins: [plugin] })
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    const batch = vi.spyOn(env.DB, 'batch').mockResolvedValue([])
    const body = JSON.stringify({ plugin: 'queue', force: true })
    const res = await runtime.fetch!(adminReq('/admin/debug/cron', { method: 'POST', body }), env, createExecutionContext())
    expect(await res.json()).toMatchObject({
      ok: false,
      errors: [{ stage: 'cron:sweep', message: expect.stringContaining('只读') }],
    })
    expect(batch).not.toHaveBeenCalled()
    await runtime.scheduled!({ scheduledTime: Date.now() } as ScheduledController, env, createExecutionContext())
    expect(batch).toHaveBeenCalledOnce()
  })

  it('首次模拟时拦下建表，不影响紧接着的真实初始化', async () => {
    const tick = vi.fn()
    const plugin = definePlugin({
      name: 'queue',
      hooks: { onInstall: ({ db }) => db.exec('CREATE TABLE IF NOT EXISTS {pending} (id TEXT)') },
      cron: { sweep: { cron: '* * * * *', handler: tick } },
    })
    const runtime = createRuntime({ plugins: [plugin] })
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    const exec = vi.spyOn(env.DB, 'exec')
    const body = JSON.stringify({ plugin: 'queue' })
    const res = await runtime.fetch!(adminReq('/admin/debug/cron', { method: 'POST', body }), env, createExecutionContext())
    expect(await res.json()).toMatchObject({ ok: false, errors: [{ stage: 'prepare', message: expect.stringContaining('只读') }] })
    expect(exec).not.toHaveBeenCalled()
    expect(tick).not.toHaveBeenCalled()
    await runtime.scheduled!({ scheduledTime: Date.now() } as ScheduledController, env, createExecutionContext())
    expect(exec).toHaveBeenCalledWith('CREATE TABLE IF NOT EXISTS p_queue_pending (id TEXT)')
    expect(tick).toHaveBeenCalledOnce()
  })

  it('旧清单只有一个同名任务时，调试和自动调度都优先匹配相同表达式', async () => {
    const ran: number[] = []
    const plugin = definePlugin({
      name: 'reports',
      version: '1.0.0',
      cron: [
        { name: 'report', cron: '0 10 * * *', handler: () => void ran.push(10) },
        { name: 'report', cron: '0 9 * * *', handler: () => void ran.push(9) },
      ],
    })
    const manifest = extractManifest(plugin)
    manifest.cron[0]!.name = 'old-name'
    const runtime = createRuntime({ plugins: [{ manifest, load: async () => ({ default: plugin }) }] })
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    const body = JSON.stringify({ plugin: 'reports', job: 'report' })
    const res = await runtime.fetch!(adminReq('/admin/debug/cron', { method: 'POST', body }), env, createExecutionContext())
    expect(await res.json()).toMatchObject({ ok: true })
    await runtime.scheduled!({ scheduledTime: Date.UTC(2026, 8, 18, 9) } as ScheduledController, env, createExecutionContext())
    expect(ran).toEqual([9, 9])
  })

  it.each(['*', 'optional'])('调试冷启动沿用定时任务的依赖解析，不让消费方进入退避（依赖 %s）', async (dep) => {
    const source = definePlugin({
      name: 'source',
      hooks: { onBoot() { throw new Error('启动失败') } },
      services: { value: () => 42 },
    })
    const seen: number[] = []
    const runner = definePlugin({
      name: 'runner',
      depends: { value: dep },
      hooks: { onBoot: (ctx) => void seen.push(ctx.service<number>('value')) },
      cron: { tick: { cron: '* * * * *', handler: ({ ctx }) => void seen.push(ctx.service<number>('value')) } },
    })
    const runtime = createRuntime({ plugins: [source, runner] })
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    const body = JSON.stringify({ plugin: 'runner' })
    const res = await runtime.fetch!(adminReq('/admin/debug/cron', { method: 'POST', body }), env, createExecutionContext())
    await runtime.scheduled!({ scheduledTime: Date.now() } as ScheduledController, env, createExecutionContext())
    expect(await res.json()).toMatchObject({ ok: true })
    expect(seen).toEqual([42, 42, 42])
  })

  it('同名任务按名调试仍执行首条，all 则按声明顺序分别执行', async () => {
    const ran: string[] = []
    const plugin = definePlugin({
      name: 'reports',
      cron: [
        { name: 'report', cron: '0 9 * * *', handler: () => void ran.push('morning') },
        { name: 'report', cron: '0 18 * * *', handler: () => void ran.push('evening') },
      ],
    })
    const runtime = createRuntime({ plugins: [plugin] })
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    for (const selection of [{ job: 'report' }, { all: true }]) {
      const body = JSON.stringify({ plugin: 'reports', ...selection })
      const res = await runtime.fetch!(adminReq('/admin/debug/cron', { method: 'POST', body }), env, createExecutionContext())
      expect(await res.json()).toMatchObject({ ok: true })
    }
    expect(ran).toEqual(['morning', 'morning', 'evening'])
  })

  it('多任务未指定 job 且未传 all: true 时返回 400 及可用任务列表', async () => {
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    const runtime = createRuntime({ plugins: [makeRichPlugin()] })

    const res = await runtime.fetch!(
      adminReq('/admin/debug/cron', { method: 'POST', body: JSON.stringify({ plugin: 'rich' }) }),
      env,
      createExecutionContext(),
    )
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ ok: false, availableJobs: ['morning', 'broken'] })
  })

  it('按 job 与自定义 scheduledAt 干跑拦截 ctx.api 并捕获日志，all: true 汇总全部结果', async () => {
    const fetchSpy = vi.fn<typeof fetch>()
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    const runtime = createRuntime({ plugins: [makeRichPlugin()], fetchImpl: fetchSpy })

    const single = await runtime.fetch!(
      adminReq('/admin/debug/cron', {
        method: 'POST',
        body: JSON.stringify({ plugin: 'rich', job: 'morning', scheduledAt: '2026-12-12T08:00:00Z' }),
      }),
      env,
      createExecutionContext(),
    )
    expect(single.status).toBe(200)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(await single.json()).toMatchObject({
      ok: true,
      scheduledAt: Date.parse('2026-12-12T08:00:00Z'),
      jobs: [expect.objectContaining({ name: 'morning', ok: true })],
      outbox: [{ message: '早安' }],
      apiCalls: [{ method: 'sendMessage' }],
    })

    const allRes = await runtime.fetch!(
      adminReq('/admin/debug/cron', { method: 'POST', body: JSON.stringify({ plugin: 'rich', all: true }) }),
      env,
      createExecutionContext(),
    )
    expect(await allRes.json()).toMatchObject({
      ok: false,
      jobs: [expect.objectContaining({ name: 'morning', ok: true }), expect.objectContaining({ name: 'broken', ok: false })],
      errors: [{ job: 'broken', stage: 'cron:broken', message: 'cron boom' }],
    })
  })

  it('安全模式返回 503、禁用插件返回 409，传 force: true 穿透，onBoot 失败返回 prepare 错误', async () => {
    const bootFailPlugin = definePlugin({
      name: 'bootfail',
      version: '1.0.0',
      cron: [{ name: 'tick', cron: '0 * * * *', handler: () => {} }],
      hooks: {
        onBoot: () => {
          throw new Error('boot exploded')
        },
      },
    })
    const env = createEnv({ ADMIN_TOKEN: ADMIN })
    const runtime = createRuntime({ plugins: [makeRichPlugin(), bootFailPlugin] })

    await runtime.fetch!(
      adminReq('/admin/plugins/bootfail', { method: 'PATCH', body: JSON.stringify({ enabled: false }) }),
      env,
      createExecutionContext(),
    )
    expect(
      (await runtime.fetch!(adminReq('/admin/debug/cron', { method: 'POST', body: JSON.stringify({ plugin: 'bootfail' }) }), env, createExecutionContext())).status,
    ).toBe(409)

    const prepFail = await runtime.fetch!(
      adminReq('/admin/debug/cron', { method: 'POST', body: JSON.stringify({ plugin: 'bootfail', force: true }) }),
      env,
      createExecutionContext(),
    )
    expect(prepFail.status).toBe(200)
    expect(await prepFail.json()).toMatchObject({
      ok: false,
      jobs: [],
      errors: [{ job: '', stage: 'prepare', message: expect.stringContaining('boot exploded') }],
    })

    await runtime.fetch!(
      adminReq('/admin/snapshot', { method: 'PATCH', body: JSON.stringify({ safeMode: true }) }),
      env,
      createExecutionContext(),
    )
    expect(
      (await runtime.fetch!(adminReq('/admin/debug/cron', { method: 'POST', body: JSON.stringify({ plugin: 'rich', job: 'morning' }) }), env, createExecutionContext())).status,
    ).toBe(503)
    expect(
      (await runtime.fetch!(adminReq('/admin/debug/cron', { method: 'POST', body: JSON.stringify({ plugin: 'rich', job: 'morning', force: true }) }), env, createExecutionContext())).status,
    ).toBe(200)
  })
})

describe('直接调用工具 POST /admin/tools/:id/call', () => {
  it('无需配置 Bot 凭证即可干跑执行工具并捕获 ctx.api 与日志', async () => {
    const fetchSpy = vi.fn<typeof fetch>()
    const env = createEnv({ ADMIN_TOKEN: ADMIN, BOT_APPID: undefined, BOT_SECRET: undefined })
    const runtime = createRuntime({ plugins: [makeRichPlugin()], fetchImpl: fetchSpy })

    const res = await runtime.fetch!(
      adminReq('/admin/tools/rich.sum/call', {
        method: 'POST',
        body: JSON.stringify({ input: { a: 2, b: 3 }, actor: { userId: 'u1', isBotAdmin: true } }),
      }),
      env,
      createExecutionContext(),
    )
    expect(res.status).toBe(200)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(await res.json()).toMatchObject({
      result: { status: 'success', output: { total: 5, isBotAdmin: true } },
      apiCalls: [{ method: 'me' }],
    })
  })

  it('校验入参 schema、权限、caller 策略、404 工具不存在与 400 非法载荷', async () => {
    const env = createEnv({ ADMIN_TOKEN: ADMIN, BOT_APPID: undefined, BOT_SECRET: undefined })
    const runtime = createRuntime({ plugins: [makeRichPlugin()] })

    const badInput = await runtime.fetch!(
      adminReq('/admin/tools/rich.sum/call', { method: 'POST', body: JSON.stringify({ input: { a: 'bad' } }) }),
      env,
      createExecutionContext(),
    )
    expect(await badInput.json()).toMatchObject({ result: { status: 'failed', error: { code: 'invalid_input' } } })

    const denied = await runtime.fetch!(
      adminReq('/admin/tools/rich.secret_op/call', {
        method: 'POST',
        body: JSON.stringify({ input: {}, actor: { userId: 'normal', isBotAdmin: false } }),
      }),
      env,
      createExecutionContext(),
    )
    expect(await denied.json()).toMatchObject({ result: { status: 'permission_denied' } })

    await runtime.fetch!(
      adminReq('/admin/tools/policy', { method: 'PUT', body: JSON.stringify({ consumers: { caller: { deny: ['rich.sum'] } } }) }),
      env,
      createExecutionContext(),
    )
    const callerDenied = await runtime.fetch!(
      adminReq('/admin/tools/rich.sum/call', { method: 'POST', body: JSON.stringify({ input: { a: 1, b: 2 }, caller: 'caller' }) }),
      env,
      createExecutionContext(),
    )
    expect(await callerDenied.json()).toMatchObject({ result: { status: 'permission_denied' } })

    expect((await runtime.fetch!(adminReq('/admin/tools/rich.nope/call', { method: 'POST', body: '{}' }), env, createExecutionContext())).status).toBe(404)
    expect((await runtime.fetch!(adminReq('/admin/tools/rich.sum/call', { method: 'POST', body: '"str"' }), env, createExecutionContext())).status).toBe(400)
    expect(
      (await runtime.fetch!(adminReq('/admin/tools/rich.sum/call', { method: 'POST', body: JSON.stringify({ input: { a: 1, b: 2 }, timeoutMs: -5 }) }), env, createExecutionContext())).status,
    ).toBe(400)
  })
})
