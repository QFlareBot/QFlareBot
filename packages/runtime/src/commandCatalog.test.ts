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

  it('在未调用 bindSession 的新 ContextFactory 中恢复工具调用时，core.commands 按 ticket.actor 过滤且不污染共享状态', async () => {
    const provider = definePlugin({
      name: 'catalog-tool',
      version: '1.0.0',
      apiVersion: 7,
      depends: { [CORE_COMMANDS_SERVICE]: '*' },
      tools: {
        names: {
          description: '列出当前发起人可见的命令名',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => ({
            status: 'success',
            output: {
              names: ctx
                .service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
                .list()
                .commands.map((c) => c.name),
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
    const registry = new PluginRegistry([alpha, mod, viewer, provider, consumer])
    const snapshot: Snapshot = {
      revision: 1,
      plugins: {
        alpha: { enabled: true, groups: { mode: 'deny', ids: ['G_DENY'] } },
      },
      admins: ['U_ADMIN'],
    }
    const newFactory = () =>
      new ContextFactory({
        env,
        execCtx: createExecutionContext(),
        registry,
        snapshot,
        botId: 'test-bot',
        api: createRecordingApi(),
      })

    // 1. 签发普通成员（在 alpha 被禁用的群 G_DENY 中）的票据
    const captureMemberGroup = newFactory()
    captureMemberGroup.bindSession(
      createMockSession({ scene: 'group', targetId: 'G_DENY', userId: 'U1', memberRole: 'member', isBotAdmin: false }),
    )
    const memberGroupTicket = await captureMemberGroup
      .for(registry.get('agent')!)
      .service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
      .capture()

    // 2. 签发频道普通成员票据（alpha 未被群规则拦截，但 sign 限 group/c2c，mute 限 group）
    const captureGuild = newFactory()
    captureGuild.bindSession(
      createMockSession({ scene: 'guild', targetId: 'CH1', userId: 'U2', memberRole: 'member', isBotAdmin: false }),
    )
    const guildTicket = await captureGuild
      .for(registry.get('agent')!)
      .service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
      .capture()

    // 3. 在全新的、未 bindSession（模拟 Cron / HTTP / DO 回调恢复）的 ContextFactory 上执行
    const resumed = newFactory()
    const resumedTools = resumed.for(registry.get('agent')!).service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const [descriptor] = await resumedTools.list()
    expect(descriptor?.id).toBe('catalog-tool.names')

    const memberRes = await resumedTools.invoke(descriptor!.id, {}, {
      invocation: memberGroupTicket,
      callId: 'resume-member-group',
      expectedRevision: descriptor!.revision,
    })
    // alpha 在 G_DENY 被拒绝，mod 的 mute/reboot 权限不足，只应看到 viewer:list
    expect(memberRes).toEqual({ status: 'success', output: { names: ['list'] } })

    const guildRes = await resumedTools.invoke(descriptor!.id, {}, {
      invocation: guildTicket,
      callId: 'resume-guild',
      expectedRevision: descriptor!.revision,
    })
    // 频道场景过滤掉 sign(group/c2c) 和 mute(group)，reboot(bot_admin) 权限不足
    expect(guildRes).toEqual({ status: 'success', output: { names: ['ping', 'list'] } })

    // 共享的 ContextFactory 自身未绑定 actor，路由侧直接读取不应被工具调用污染
    const routeNames = resumed
      .for(registry.get('viewer')!)
      .service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
      .list()
      .commands.map((c) => c.name)
    expect(routeNames).toEqual(['ping', 'sign', 'mute', 'reboot', 'list'])
  })

  it('快照刷新撤销 Bot 管理员权限后，同一请求内工具调用 core.commands.list 立即隐藏超管指令', async () => {
    const provider = definePlugin({
      name: 'catalog-tool',
      version: '1.0.0',
      apiVersion: 7,
      depends: { [CORE_COMMANDS_SERVICE]: '*' },
      tools: {
        names: {
          description: '列出当前发起人可见的命令名',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => ({
            status: 'success',
            output: {
              names: ctx
                .service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
                .list()
                .commands.map((c) => c.name),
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
    let currentSnapshot: Snapshot = { revision: 1, plugins: {}, admins: ['U_ADMIN'] }
    const factory = new ContextFactory({
      env,
      execCtx: createExecutionContext(),
      registry,
      snapshot: currentSnapshot,
      refreshSnapshot: async () => currentSnapshot,
      botId: 'test-bot',
      api: createRecordingApi(),
    })
    factory.bindSession(
      createMockSession({ scene: 'group', targetId: 'G1', userId: 'U_ADMIN', memberRole: 'member', isBotAdmin: true }),
    )

    const tools = factory.for(registry.get('agent')!).service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const invocation = await tools.capture()
    const [descriptor] = await tools.list(invocation)

    // 撤销前：Bot 管理员可见全部命令（含 mute 与 reboot）
    const before = await tools.invoke(descriptor!.id, {}, {
      invocation,
      callId: 'before-revoke',
      expectedRevision: descriptor!.revision,
    })
    expect(before).toEqual({ status: 'success', output: { names: ['ping', 'sign', 'mute', 'reboot'] } })

    // 快照刷新撤销 U_ADMIN 的 Bot 管理员身份（替换整个快照对象以模拟 KV 刷新）
    currentSnapshot = { revision: 2, plugins: {}, admins: [] }
    const after = await tools.invoke(descriptor!.id, {}, {
      invocation,
      callId: 'after-revoke',
      expectedRevision: descriptor!.revision,
    })
    // 撤销后：bot_admin 的 reboot 与 group_admin 的 mute 均须隐藏
    expect(after).toEqual({ status: 'success', output: { names: ['ping', 'sign'] } })
  })

  it('service 绑定工具及其上游服务依赖 core.commands 时，按调用身份隔离且不命中陈旧服务缓存', async () => {
    const helperPlugin = definePlugin({
      name: 'catalog-helper',
      version: '1.0.0',
      apiVersion: 7,
      depends: { [CORE_COMMANDS_SERVICE]: '*' },
      services: {
        // 刻意在工厂创建期捕获 core.commands 引用，验证不会拿到未绑定或陈旧 actor 的实例
        commandNames: (ctx) => {
          const commands = ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
          return {
            list: () => commands.list().commands.map((c) => c.name),
          }
        },
      },
      tools: {
        viaService: {
          description: '通过服务绑定返回当前可见命令',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          service: 'commandNames',
          method: 'list',
          mapInput: () => [],
          mapOutput: (names) => ({ status: 'success', output: { names } }),
        },
      },
    })
    const delegator = definePlugin({
      name: 'catalog-delegator',
      version: '1.0.0',
      apiVersion: 7,
      depends: { commandNames: '*' },
      tools: {
        viaDep: {
          description: '通过间接依赖服务返回当前可见命令',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => ({
            status: 'success',
            output: {
              names: ctx.service<{ list(): string[] }>('commandNames').list(),
            },
          }),
        },
      },
    })
    const consumer = definePlugin({
      name: 'agent',
      version: '1.0.0',
      depends: { [CORE_TOOLS_SERVICE]: '*', commandNames: '*' },
    })
    const env = createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' })
    const registry = new PluginRegistry([alpha, mod, helperPlugin, delegator, consumer])
    const snapshot: Snapshot = { revision: 1, plugins: {}, admins: ['U_ADMIN'] }
    const newFactory = () =>
      new ContextFactory({
        env,
        execCtx: createExecutionContext(),
        registry,
        snapshot,
        botId: 'test-bot',
        api: createRecordingApi(),
      })

    const fMember = newFactory()
    fMember.bindSession(
      createMockSession({ scene: 'guild', targetId: 'CH1', userId: 'U_USER', memberRole: 'member', isBotAdmin: false }),
    )
    const memberTicket = await fMember
      .for(registry.get('agent')!)
      .service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
      .capture()

    const fAdmin = newFactory()
    fAdmin.bindSession(
      createMockSession({ scene: 'group', targetId: 'G1', userId: 'U_ADMIN', memberRole: 'member', isBotAdmin: true }),
    )
    const adminTicket = await fAdmin
      .for(registry.get('agent')!)
      .service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
      .capture()

    // 在未 bindSession 的恢复工厂上先预热普通服务缓存（actor 为 undefined）
    const resumed = newFactory()
    const ordinaryCtx = await resumed.prepare(registry.get('agent')!)
    expect(ordinaryCtx.service<{ list(): string[] }>('commandNames').list()).toEqual([
      'ping',
      'sign',
      'mute',
      'reboot',
    ])

    const tools = ordinaryCtx.service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const svcTool = (await tools.describe('catalog-helper.viaService'))!
    const depTool = (await tools.describe('catalog-delegator.viaDep'))!

    // 同一 ContextFactory 上并发以不同身份调用 service 绑定工具和间接依赖工具，互不串扰
    const [svcMember, svcAdmin, depMember, depAdmin] = await Promise.all([
      tools.invoke(svcTool.id, {}, {
        invocation: memberTicket,
        callId: 'svc-member',
        expectedRevision: svcTool.revision,
      }),
      tools.invoke(svcTool.id, {}, {
        invocation: adminTicket,
        callId: 'svc-admin',
        expectedRevision: svcTool.revision,
      }),
      tools.invoke(depTool.id, {}, {
        invocation: memberTicket,
        callId: 'dep-member',
        expectedRevision: depTool.revision,
      }),
      tools.invoke(depTool.id, {}, {
        invocation: adminTicket,
        callId: 'dep-admin',
        expectedRevision: depTool.revision,
      }),
    ])

    expect(svcMember).toEqual({ status: 'success', output: { names: ['ping'] } })
    expect(svcAdmin).toEqual({ status: 'success', output: { names: ['ping', 'sign', 'mute', 'reboot'] } })
    expect(depMember).toEqual({ status: 'success', output: { names: ['ping'] } })
    expect(depAdmin).toEqual({ status: 'success', output: { names: ['ping', 'sign', 'mute', 'reboot'] } })
  })
})
