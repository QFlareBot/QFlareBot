import {
  COMMAND_CATALOG_CONTRACT_VERSION,
  CORE_COMMANDS_SERVICE,
  CORE_TOOLS_SERVICE,
  definePlugin,
  type CommandCatalogSnapshot,
  type CoreCommandsService,
  type PluginToolRegistry,
} from '@qqbot/sdk'
import { createMockSession, createRecordingApi } from '@qqbot/sdk/testing'
import { beforeEach, describe, expect, it } from 'vitest'
import { ContextFactory } from './context.js'
import { resetLifecycle } from './lifecycle.js'
import { PluginRegistry } from './registry.js'
import { createRuntime } from './runtime.js'
import { resetSnapshotCache } from './store.js'
import { createEnv, createExecutionContext } from './testing/mocks.js'
import type { Snapshot } from './types.js'

const BASE = 'https://bot.test'
const adminHeaders = { authorization: 'Bearer admin-token', 'content-type': 'application/json' }

beforeEach(() => {
  resetSnapshotCache()
  resetLifecycle()
})

const viewer = definePlugin({
  name: 'viewer',
  displayName: '目录查看器',
  version: '1.0.0',
  apiVersion: 7,
  depends: { [CORE_COMMANDS_SERVICE]: '*' },
  commands: {
    list: ({ ctx, argText }) =>
      JSON.stringify(
        ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list({
          includeUnpermitted: argText === 'all',
        }),
      ),
  },
  routes: [
    {
      method: 'GET',
      path: '/catalog',
      handler: ({ ctx }) =>
        Response.json(ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list()),
    },
  ],
})

const alpha = definePlugin({
  name: 'alpha',
  displayName: '常用工具',
  description: '基础查询与签到',
  version: '1.0.0',
  commands: {
    ping: {
      aliases: ['p'],
      description: '连通性检查',
      usage: '/ping',
      handler: () => 'pong',
    },
    sign: {
      description: '每日签到',
      bare: true,
      scenes: ['group', 'c2c'],
      handler: () => 'ok',
    },
  },
})

const mod = definePlugin({
  name: 'mod',
  displayName: '群管插件',
  version: '1.0.0',
  commands: {
    mute: {
      description: '禁言成员',
      permission: 'group_admin',
      scenes: ['group'],
      handler: () => 'muted',
    },
    reboot: {
      description: '重建索引',
      permission: 'bot_admin',
      handler: () => 'done',
    },
  },
})

const serviceOnly = definePlugin({
  name: 't2i-mock',
  displayName: '纯服务插件',
  version: '1.0.0',
  services: { render: () => () => 'img' },
})

function makeFactory(options: {
  plugins?: Parameters<typeof PluginRegistry>[0]
  snapshot?: Snapshot
  commandPrefixes?: string[]
} = {}) {
  const registry = new PluginRegistry(options.plugins ?? [alpha, mod, serviceOnly, viewer])
  const factory = new ContextFactory({
    env: createEnv(),
    execCtx: createExecutionContext(),
    registry,
    snapshot: options.snapshot ?? { revision: 1, plugins: {} },
    botId: 'test-bot',
    api: createRecordingApi(),
    ...(options.commandPrefixes !== undefined ? { commandPrefixes: options.commandPrefixes } : {}),
  })
  return { registry, factory }
}

describe('core.commands 命令目录服务', () => {
  it('未在 depends 中声明 core.commands 时调用 ctx.service 报错', () => {
    const sneaky = definePlugin({ name: 'sneaky', version: '1.0.0' })
    const { registry, factory } = makeFactory({ plugins: [alpha, sneaky] })
    const ctx = factory.for(registry.get('sneaky')!)
    expect(() => ctx.service(CORE_COMMANDS_SERVICE)).toThrow('没有在 depends 中声明服务 core.commands')
  })

  it('暴露契约版本、保留注册顺序、省略无命令插件，且返回独立副本', () => {
    const { registry, factory } = makeFactory()
    const svc = factory.for(registry.get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
    expect(svc.contractVersion).toBe(COMMAND_CATALOG_CONTRACT_VERSION)

    const first = svc.list()
    expect(first.prefixes).toEqual(['/'])
    expect(first.plugins.map((p) => p.plugin)).toEqual(['alpha', 'mod', 'viewer'])
    expect(first.commands.map((c) => `${c.plugin}:${c.name}`)).toEqual([
      'alpha:ping',
      'alpha:sign',
      'mod:mute',
      'mod:reboot',
      'viewer:list',
    ])
    expect(first.commands[0]).toEqual({
      plugin: 'alpha',
      pluginDisplayName: '常用工具',
      name: 'ping',
      aliases: ['p'],
      description: '连通性检查',
      usage: '/ping',
      bare: false,
      permission: 'member',
      permitted: true,
    })

    // 修改返回值不会污染后续读取
    first.prefixes.push('!')
    first.commands[0]!.aliases.push('mutated')
    const second = svc.list()
    expect(second.prefixes).toEqual(['/'])
    expect(second.commands[0]!.aliases).toEqual(['p'])
  })

  it('过滤已停用插件与按群 allow / deny 限制的插件', () => {
    const { registry, factory } = makeFactory({
      snapshot: {
        revision: 1,
        plugins: {
          alpha: { enabled: false },
          mod: { enabled: true, groups: { mode: 'allow', ids: ['G_ALLOW'] } },
        },
      },
    })
    const svc = factory.for(registry.get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE)

    // 不在 allow 群中：排除 alpha（停用）和 mod（不在 allow 名单）
    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G_OTHER', isBotAdmin: true }))
    expect(svc.list().plugins.map((p) => p.plugin)).toEqual(['viewer'])

    // 在 allow 群中：包含 mod
    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G_ALLOW', isBotAdmin: true }))
    expect(svc.list().plugins.map((p) => p.plugin)).toEqual(['mod', 'viewer'])

    // 单聊不受群 allow 限制，但 mute 仍受 scenes: ['group'] 限制
    factory.bindSession(createMockSession({ scene: 'c2c', targetId: 'U1', isBotAdmin: true }))
    expect(svc.list().commands.map((c) => c.name)).toEqual(['reboot', 'list'])

    // deny 群范围：在名单群内被排除，其他群保留
    const deny = makeFactory({
      snapshot: {
        revision: 1,
        plugins: {
          alpha: { enabled: true, groups: { mode: 'deny', ids: ['G_BAN'] } },
        },
      },
    })
    const denySvc = deny.factory.for(deny.registry.get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
    deny.factory.bindSession(createMockSession({ scene: 'group', targetId: 'G_BAN' }))
    expect(denySvc.list().plugins.map((p) => p.plugin)).toEqual(['viewer'])
    deny.factory.bindSession(createMockSession({ scene: 'group', targetId: 'G_OK' }))
    expect(denySvc.list().plugins.map((p) => p.plugin)).toEqual(['alpha', 'viewer'])
  })

  it('按场景与三级权限过滤，includeUnpermitted 保留权限不足项并标记 permitted: false', () => {
    const { registry, factory } = makeFactory()
    const svc = factory.for(registry.get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE)

    // 群普通成员：看不到 mod（它的两条命令都需要更高权限），因此 mod 整组省略
    factory.bindSession(createMockSession({ scene: 'group', memberRole: 'member', isBotAdmin: false }))
    const memberDefault = svc.list()
    expect(memberDefault.plugins.map((p) => p.plugin)).toEqual(['alpha', 'viewer'])
    expect(memberDefault.commands.every((c) => c.permitted)).toBe(true)

    const memberAll = svc.list({ includeUnpermitted: true })
    expect(memberAll.plugins.map((p) => p.plugin)).toEqual(['alpha', 'mod', 'viewer'])
    expect(memberAll.commands.find((c) => c.name === 'mute')?.permitted).toBe(false)
    expect(memberAll.commands.find((c) => c.name === 'reboot')?.permitted).toBe(false)

    // 群管理员 / 群主：能看到 mute，看不到 reboot
    factory.bindSession(createMockSession({ scene: 'group', memberRole: 'admin', isBotAdmin: false }))
    expect(svc.list().commands.map((c) => c.name)).toEqual(['ping', 'sign', 'mute', 'list'])
    factory.bindSession(createMockSession({ scene: 'group', memberRole: 'owner', isBotAdmin: false }))
    expect(svc.list().commands.map((c) => c.name)).toEqual(['ping', 'sign', 'mute', 'list'])

    // Bot 管理员：群聊能看到全部
    factory.bindSession(createMockSession({ scene: 'group', memberRole: 'member', isBotAdmin: true }))
    expect(svc.list().commands.map((c) => c.name)).toEqual(['ping', 'sign', 'mute', 'reboot', 'list'])

    // 频道场景：sign（group/c2c）与 mute（group）都被场景过滤掉，即使 includeUnpermitted 也不显示
    factory.bindSession(createMockSession({ scene: 'guild', targetId: 'CH1', isBotAdmin: false }))
    expect(svc.list({ includeUnpermitted: true }).commands.map((c) => [c.name, c.permitted])).toEqual([
      ['ping', true],
      ['reboot', false],
      ['list', true],
    ])
  })

  it('生效前缀遵循 dispatcher 规则：快照覆盖优先，未设回落到运行时配置，空数组原样保留', () => {
    const customDefault = makeFactory({ commandPrefixes: ['!'] })
    expect(
      customDefault.factory
        .for(customDefault.registry.get('viewer')!)
        .service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
        .list().prefixes,
    ).toEqual(['!'])

    const overridden = makeFactory({
      commandPrefixes: ['!'],
      snapshot: { revision: 1, plugins: {}, commandPrefixes: ['.', '/'] },
    })
    expect(
      overridden.factory
        .for(overridden.registry.get('viewer')!)
        .service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
        .list().prefixes,
    ).toEqual(['.', '/'])

    const cleared = makeFactory({
      commandPrefixes: ['/'],
      snapshot: { revision: 1, plugins: {}, commandPrefixes: [] },
    })
    expect(
      cleared.factory
        .for(cleared.registry.get('viewer')!)
        .service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
        .list().prefixes,
    ).toEqual([])
  })

  it('在事件上下文和 HTTP 路由上下文经由 createRuntime 正常工作', async () => {
    const runtime = createRuntime({ plugins: [alpha, mod, viewer], commandPrefixes: ['!'] })
    const env = createEnv()
    env.KV.store.set(
      'rt:snapshot',
      JSON.stringify({
        revision: 1,
        plugins: { alpha: { enabled: true } },
        commandPrefixes: ['?'],
        admins: ['U_ADMIN'],
      } satisfies Snapshot),
    )

    // 1. 真实事件分发（普通成员）
    const memberRes = await runtime.fetch!(
      new Request(`${BASE}/admin/test-event`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ content: '?list', scene: 'group', targetId: 'G1', userId: 'U_USER' }),
      }),
      env,
      createExecutionContext(),
    )
    expect(memberRes.status).toBe(200)
    const memberBody = (await memberRes.json()) as { outbox: Array<{ message: string }>; errors: unknown[] }
    expect(memberBody.errors).toEqual([])
    const memberCatalog = JSON.parse(memberBody.outbox[0]!.message) as CommandCatalogSnapshot
    expect(memberCatalog.prefixes).toEqual(['?'])
    expect(memberCatalog.commands.map((c) => c.name)).toEqual(['ping', 'sign', 'list'])

    // 2. 真实事件分发（Bot 管理员）
    const adminRes = await runtime.fetch!(
      new Request(`${BASE}/admin/test-event`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ content: '?list', scene: 'group', targetId: 'G1', userId: 'U_ADMIN' }),
      }),
      env,
      createExecutionContext(),
    )
    const adminBody = (await adminRes.json()) as { outbox: Array<{ message: string }> }
    const adminCatalog = JSON.parse(adminBody.outbox[0]!.message) as CommandCatalogSnapshot
    expect(adminCatalog.commands.map((c) => c.name)).toEqual(['ping', 'sign', 'mute', 'reboot', 'list'])

    // 3. HTTP 路由（无事件 actor）：返回全部启用插件的命令，permitted 均为 true
    const routeRes = await runtime.fetch!(
      new Request(`${BASE}/p/viewer/catalog`),
      env,
      createExecutionContext(),
    )
    expect(routeRes.status).toBe(200)
    const routeCatalog = (await routeRes.json()) as CommandCatalogSnapshot
    expect(routeCatalog.prefixes).toEqual(['?'])
    expect(routeCatalog.commands.map((c) => [c.name, c.permitted])).toEqual([
      ['ping', true],
      ['sign', true],
      ['mute', true],
      ['reboot', true],
      ['list', true],
    ])
  })

  it('工具提供者依赖 core.commands 时，经 core.tools 调用可正常准备并访问命令目录', async () => {
    const provider = definePlugin({
      name: 'catalog-tool',
      version: '1.0.0',
      apiVersion: 7,
      depends: { [CORE_COMMANDS_SERVICE]: '*' },
      tools: {
        count: {
          description: '返回当前会话可用指令数',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => ({
            status: 'success',
            output: {
              count: ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list().commands.length,
            },
          }),
        },
      },
    })
    const consumer = definePlugin({
      name: 'agent',
      version: '1.0.0',
      depends: { [CORE_TOOLS_SERVICE]: '*' },
    })
    const env = createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' })
    const registry = new PluginRegistry([alpha, mod, provider, consumer])
    const factory = new ContextFactory({
      env,
      execCtx: createExecutionContext(),
      registry,
      snapshot: { revision: 1, plugins: {} },
      botId: 'test-bot',
      api: createRecordingApi(),
    })
    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', userId: 'U1' }))

    const tools = factory.for(registry.get('agent')!).service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const invocation = await tools.capture()
    const [descriptor] = await tools.list(invocation)
    expect(descriptor?.id).toBe('catalog-tool.count')
    const result = await tools.invoke(descriptor!.id, {}, {
      invocation,
      callId: 'c1',
      expectedRevision: descriptor!.revision,
    })
    expect(result).toEqual({ status: 'success', output: { count: 2 } })
  })
})
