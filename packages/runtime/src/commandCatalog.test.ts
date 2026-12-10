import {
  COMMAND_CATALOG_CONTRACT_VERSION,
  CORE_COMMANDS_SERVICE,
  CORE_TOOLS_SERVICE,
  definePlugin,
  extractManifest,
  type CommandCatalogSnapshot,
  type CoreCommandsService,
  type Manifest,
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

  it('安全模式（safeMode: true）下 core.commands 返回空 plugins 与 commands，与事件分发保持一致', async () => {
    const { registry, factory } = makeFactory({
      snapshot: { revision: 1, plugins: {}, safeMode: true, commandPrefixes: ['!'] },
    })
    const svc = factory.for(registry.get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE)

    // 无事件 actor（如 HTTP 路由）及 includeUnpermitted: true 均须返回空目录
    expect(svc.list()).toEqual({ prefixes: ['!'], plugins: [], commands: [] })
    expect(svc.list({ includeUnpermitted: true })).toEqual({ prefixes: ['!'], plugins: [], commands: [] })

    // 绑定 Bot 管理员会话也须返回空目录
    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', isBotAdmin: true }))
    expect(svc.list({ includeUnpermitted: true })).toEqual({ prefixes: ['!'], plugins: [], commands: [] })
  })

  it('工具提供者清单缺少 depends 字段时仍可正常准备并执行，不抛 TypeError', async () => {
    const toolPlugin = definePlugin({
      name: 'no-depends-tool',
      version: '1.0.0',
      tools: {
        echo: {
          description: '回显',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: () => ({ status: 'success', output: { ok: true } }),
        },
      },
    })
    const consumer = definePlugin({
      name: 'agent',
      version: '1.0.0',
      depends: { [CORE_TOOLS_SERVICE]: '*' },
    })
    // 构造不含 depends 属性的旧格式/手工清单
    const manifestWithoutDepends = {
      ...extractManifest(toolPlugin),
      depends: undefined,
    } as unknown as Manifest
    const env = createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' })
    const registry = new PluginRegistry([
      consumer,
      { manifest: manifestWithoutDepends, load: async () => ({ default: toolPlugin }) },
    ])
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
    const result = await tools.invoke(descriptor!.id, {}, {
      invocation,
      callId: 'no-deps-1',
      expectedRevision: descriptor!.revision,
    })
    expect(result).toEqual({ status: 'success', output: { ok: true } })
  })

  it('refreshSnapshot 更新插件配置后，工具调用 forWithActor 的 ctx.config 反映最新快照而非陈旧缓存', async () => {
    const configurable = definePlugin({
      name: 'cfg-tool',
      version: '1.0.0',
      defaultConfig: { tag: 'default' },
      tools: {
        readCfg: {
          description: '读取最新插件配置',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => ({
            status: 'success',
            output: {
              tag: (ctx.config as { tag: string }).tag,
              botAdmins: ctx.botAdmins,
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
    const registry = new PluginRegistry([configurable, consumer])
    let currentSnapshot: Snapshot = {
      revision: 1,
      plugins: { 'cfg-tool': { enabled: true, config: { tag: 'v1' } } },
      admins: ['A1'],
    }
    const factory = new ContextFactory({
      env,
      execCtx: createExecutionContext(),
      registry,
      snapshot: currentSnapshot,
      refreshSnapshot: async () => currentSnapshot,
      botId: 'test-bot',
      api: createRecordingApi(),
    })
    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', userId: 'U1' }))

    // 先缓存普通上下文（v1）
    expect((factory.for(registry.get('cfg-tool')!).config as { tag: string }).tag).toBe('v1')

    const tools = factory.for(registry.get('agent')!).service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const invocation = await tools.capture()
    const [descriptor] = await tools.list(invocation)

    // 快照刷新为 v2 后再调用工具：ctx.config 与 ctx.botAdmins 均须反映 v2
    currentSnapshot = {
      revision: 2,
      plugins: { 'cfg-tool': { enabled: true, config: { tag: 'v2' } } },
      admins: ['A2'],
    }
    const result = await tools.invoke(descriptor!.id, {}, {
      invocation,
      callId: 'cfg-v2',
      expectedRevision: descriptor!.revision,
    })
    expect(result).toEqual({
      status: 'success',
      output: { tag: 'v2', botAdmins: ['A2'] },
    })
  })

  it('prepareToolProvider 期间并发 refreshSnapshot 切换服务提供者时，Pass 1 与 Pass 2 保持一致不竞态报错', async () => {
    const scopedProv = definePlugin({
      name: 'prov-scoped',
      version: '1.0.0',
      apiVersion: 7,
      depends: { [CORE_COMMANDS_SERVICE]: '*' },
      services: {
        shared: (ctx) => ({
          from: 'scoped',
          count: ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list().commands.length,
        }),
      },
    })
    const plainProv = definePlugin({
      name: 'prov-plain',
      version: '1.0.0',
      services: {
        shared: () => ({ from: 'plain', count: -1 }),
      },
    })
    const toolHost = definePlugin({
      name: 'tool-host',
      version: '1.0.0',
      depends: { shared: '*' },
      tools: {
        inspect: {
          description: '读取依赖服务来源',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => ({
            status: 'success',
            output: ctx.service<{ from: string; count: number }>('shared'),
          }),
        },
      },
    })
    const consumer = definePlugin({
      name: 'agent',
      version: '1.0.0',
      depends: { [CORE_TOOLS_SERVICE]: '*' },
    })

    // 方向 1：Pass 1 看到 scopedProv（依赖 core.commands），加载中途快照切换为 plainProv（不依赖 core.commands）
    {
      resetLifecycle()
      let currentSnapshot: Snapshot = {
        revision: 1,
        plugins: {},
        serviceProviders: { shared: 'prov-scoped' },
      }
      let releaseLoad!: () => void
      const loadGate = new Promise<void>((resolve) => {
        releaseLoad = resolve
      })
      let loadEntered!: () => void
      const enteredPromise = new Promise<void>((resolve) => {
        loadEntered = resolve
      })
      const env = createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' })
      const registry = new PluginRegistry([
        alpha,
        {
          manifest: extractManifest(scopedProv),
          load: async () => {
            loadEntered()
            await loadGate
            return { default: scopedProv }
          },
        },
        plainProv,
        toolHost,
        consumer,
      ])
      const factory = new ContextFactory({
        env,
        execCtx: createExecutionContext(),
        registry,
        snapshot: currentSnapshot,
        refreshSnapshot: async () => currentSnapshot,
        botId: 'test-bot',
        api: createRecordingApi(),
      })
      factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', userId: 'U1' }))
      const tools = factory.for(registry.get('agent')!).service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
      const invocation = await tools.capture()
      const [descriptor] = await tools.list(invocation)

      // 启动第一次调用，在 Pass 1 等待 scopedProv.load() 时通过并发调用刷新快照切换到 plainProv
      const firstCall = tools.invoke(descriptor!.id, {}, {
        invocation,
        callId: 'race-1',
        expectedRevision: descriptor!.revision,
      })
      await enteredPromise
      currentSnapshot = {
        revision: 2,
        plugins: {},
        serviceProviders: { shared: 'prov-plain' },
      }
      const secondCall = tools.invoke(descriptor!.id, {}, {
        invocation,
        callId: 'race-2',
        expectedRevision: descriptor!.revision,
      })
      releaseLoad()

      const [r1, r2] = await Promise.all([firstCall, secondCall])
      expect(r1).toEqual({ status: 'success', output: { from: 'scoped', count: 2 } })
      expect(r2).toEqual({ status: 'success', output: { from: 'plain', count: -1 } })
    }

    // 方向 2：Pass 1 看到 plainProv，加载中途快照切换为 scopedProv
    {
      resetLifecycle()
      let currentSnapshot: Snapshot = {
        revision: 1,
        plugins: {},
        serviceProviders: { shared: 'prov-plain' },
      }
      let releaseLoad!: () => void
      const loadGate = new Promise<void>((resolve) => {
        releaseLoad = resolve
      })
      let loadEntered!: () => void
      const enteredPromise = new Promise<void>((resolve) => {
        loadEntered = resolve
      })
      const env = createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' })
      const registry = new PluginRegistry([
        alpha,
        scopedProv,
        {
          manifest: extractManifest(plainProv),
          load: async () => {
            loadEntered()
            await loadGate
            return { default: plainProv }
          },
        },
        toolHost,
        consumer,
      ])
      const factory = new ContextFactory({
        env,
        execCtx: createExecutionContext(),
        registry,
        snapshot: currentSnapshot,
        refreshSnapshot: async () => currentSnapshot,
        botId: 'test-bot',
        api: createRecordingApi(),
      })
      factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', userId: 'U1' }))
      const tools = factory.for(registry.get('agent')!).service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
      const invocation = await tools.capture()
      const [descriptor] = await tools.list(invocation)

      const firstCall = tools.invoke(descriptor!.id, {}, {
        invocation,
        callId: 'race-rev-1',
        expectedRevision: descriptor!.revision,
      })
      await enteredPromise
      currentSnapshot = {
        revision: 2,
        plugins: {},
        serviceProviders: { shared: 'prov-scoped' },
      }
      const secondCall = tools.invoke(descriptor!.id, {}, {
        invocation,
        callId: 'race-rev-2',
        expectedRevision: descriptor!.revision,
      })
      releaseLoad()

      const [r1, r2] = await Promise.all([firstCall, secondCall])
      expect(r1).toEqual({ status: 'success', output: { from: 'plain', count: -1 } })
      expect(r2).toEqual({ status: 'success', output: { from: 'scoped', count: 2 } })
    }
  })

  it('依赖成环且依赖 core.commands 的 service 绑定工具在单次调用内只实例化一次并共享同一实例', async () => {
    let createdCount = 0
    const cycleA = definePlugin({
      name: 'cycle-a',
      version: '1.0.0',
      apiVersion: 7,
      depends: { [CORE_COMMANDS_SERVICE]: '*', cycleB: '*' },
      services: {
        cycleA: (ctx) => {
          createdCount += 1
          const id = createdCount
          const commands = ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
          return {
            id,
            run: () => ({
              selfId: id,
              seenByB: ctx.service<{ getAId(): number }>('cycleB').getAId(),
              names: commands.list().commands.map((c) => c.name),
            }),
          }
        },
      },
      tools: {
        run: {
          description: '运行成环服务绑定工具',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          service: 'cycleA',
          method: 'run',
          mapInput: () => [],
          mapOutput: (output) => ({ status: 'success', output }),
        },
      },
    })
    const cycleB = definePlugin({
      name: 'cycle-b',
      version: '1.0.0',
      depends: { cycleA: '*' },
      services: {
        cycleB: (ctx) => {
          const a = ctx.service<{ id: number }>('cycleA')
          return { getAId: () => a.id }
        },
      },
    })
    const consumer = definePlugin({
      name: 'agent',
      version: '1.0.0',
      depends: { [CORE_TOOLS_SERVICE]: '*' },
    })
    const env = createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' })
    const registry = new PluginRegistry([alpha, mod, cycleA, cycleB, consumer])
    const factory = new ContextFactory({
      env,
      execCtx: createExecutionContext(),
      registry,
      snapshot: { revision: 1, plugins: {}, admins: ['U_ADMIN'] },
      botId: 'test-bot',
      api: createRecordingApi(),
    })

    // 1. 普通成员调用：cycleA 工厂仅构造一次，cycleB 与工具方法共享同一实例
    factory.bindSession(
      createMockSession({ scene: 'guild', targetId: 'CH1', userId: 'U_USER', isBotAdmin: false }),
    )
    const tools = factory.for(registry.get('agent')!).service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const memberTicket = await tools.capture()
    const descriptor = (await tools.describe('cycle-a.run'))!

    const res1 = await tools.invoke(descriptor.id, {}, {
      invocation: memberTicket,
      callId: 'cycle-1',
      expectedRevision: descriptor.revision,
    })
    expect(createdCount).toBe(1)
    expect(res1).toEqual({
      status: 'success',
      output: { selfId: 1, seenByB: 1, names: ['ping'] },
    })

    // 2. 另一身份再次调用：重新构造独立实例（共 2 次），不串用旧 actor
    factory.bindSession(
      createMockSession({ scene: 'group', targetId: 'G1', userId: 'U_ADMIN', isBotAdmin: true }),
    )
    const adminTicket = await tools.capture()
    const res2 = await tools.invoke(descriptor.id, {}, {
      invocation: adminTicket,
      callId: 'cycle-2',
      expectedRevision: descriptor.revision,
    })
    expect(createdCount).toBe(2)
    expect(res2).toEqual({
      status: 'success',
      output: { selfId: 2, seenByB: 2, names: ['ping', 'sign', 'mute', 'reboot'] },
    })
  })

  it('可选依赖生命周期初始化失败时，工具调用绝不将其视为就绪或实例化服务工厂', async () => {
    let optFactoryCalls = 0
    const brokenOpt = definePlugin({
      name: 'broken-opt',
      version: '1.0.0',
      hooks: {
        onBoot() {
          throw new Error('可选依赖建表失败')
        },
      },
      services: {
        optSvc: () => {
          optFactoryCalls += 1
          return { ok: true }
        },
      },
    })
    const toolWithOpt = definePlugin({
      name: 'tool-with-opt',
      version: '1.0.0',
      depends: { optSvc: 'optional' },
      hooks: {
        onBoot(ctx) {
          // 即使自身 onBoot 尝试读取该可选服务，也不能触发失败依赖的工厂实例化
          try {
            ctx.service('optSvc')
          } catch {
            // 预期不可用
          }
        },
      },
      tools: {
        probe: {
          description: '探测可选依赖状态',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => {
            try {
              ctx.service('optSvc')
              return { status: 'success', output: { available: true } }
            } catch (err) {
              return {
                status: 'success',
                output: { available: false, reason: err instanceof Error ? err.message : String(err) },
              }
            }
          },
        },
      },
    })
    const consumer = definePlugin({
      name: 'agent',
      version: '1.0.0',
      depends: { [CORE_TOOLS_SERVICE]: '*' },
    })
    const env = createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' })
    const registry = new PluginRegistry([brokenOpt, toolWithOpt, consumer])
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

    const res = await tools.invoke(descriptor!.id, {}, {
      invocation,
      callId: 'broken-opt-1',
      expectedRevision: descriptor!.revision,
    })
    expect(optFactoryCalls).toBe(0)
    expect(res).toMatchObject({
      status: 'success',
      output: {
        available: false,
        reason: expect.stringContaining('可选依赖建表失败'),
      },
    })
  })

  it('prepareToolProvider 向 ensureReady/contexts.prepare 透传锁定 snapshot、failedProviders 与 skipActorScoped', async () => {
    const provA = definePlugin({
      name: 'prov-a',
      version: '1.0.0',
      services: { dep: () => ({ from: 'a' }) },
    })
    const provB = definePlugin({
      name: 'prov-b',
      version: '1.0.0',
      services: { dep: () => ({ from: 'b' }) },
    })
    let optFactoryCalls = 0
    const optProv = definePlugin({
      name: 'opt-prov',
      version: '1.0.0',
      services: {
        opt: () => {
          optFactoryCalls += 1
          return { ok: true }
        },
      },
    })
    let scopedFactoryCalls = 0
    const scopedProv = definePlugin({
      name: 'scoped-prov',
      version: '1.0.0',
      apiVersion: 7,
      depends: { [CORE_COMMANDS_SERVICE]: '*' },
      services: {
        scoped: (ctx) => {
          scopedFactoryCalls += 1
          return {
            prefixes: ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list().prefixes,
          }
        },
      },
    })

    let bootSeenDep: string | undefined
    let bootSawOptError: string | undefined
    let bootConfigTag: string | undefined
    const toolHost = definePlugin({
      name: 'boot-tool',
      version: '1.0.0',
      defaultConfig: { tag: 'default' },
      depends: { dep: '*', opt: 'optional', scoped: '*' },
      hooks: {
        onBoot(ctx) {
          bootSeenDep = ctx.service<{ from: string }>('dep').from
          bootConfigTag = (ctx.config as { tag: string }).tag
          try {
            ctx.service('opt')
          } catch (err) {
            bootSawOptError = err instanceof Error ? err.message : String(err)
          }
        },
      },
      tools: {
        run: {
          description: '验证锁定快照透传至生命周期钩子',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => ({
            status: 'success',
            output: {
              dep: ctx.service<{ from: string }>('dep').from,
              prefixes: ctx.service<{ prefixes: string[] }>('scoped').prefixes,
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

    let currentSnapshot: Snapshot = {
      revision: 1,
      commandPrefixes: ['!'],
      serviceProviders: { dep: 'prov-a' },
      plugins: {
        'opt-prov': { enabled: false },
        'boot-tool': { enabled: true, config: { tag: 'v1' } },
      },
    }

    let loadEntered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      loadEntered = resolve
    })
    let releaseLoad!: () => void
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve
    })

    const env = createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' })
    const registry = new PluginRegistry([
      alpha,
      {
        manifest: extractManifest(provA),
        load: async () => {
          loadEntered()
          await loadGate
          return { default: provA }
        },
      },
      provB,
      optProv,
      scopedProv,
      toolHost,
      consumer,
    ])
    const factory = new ContextFactory({
      env,
      execCtx: createExecutionContext(),
      registry,
      snapshot: currentSnapshot,
      refreshSnapshot: async () => currentSnapshot,
      botId: 'test-bot',
      api: createRecordingApi(),
    })
    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', userId: 'U1' }))
    const tools = factory.for(registry.get('agent')!).service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const invocation = await tools.capture()
    const descriptor = (await tools.describe('boot-tool.run'))!

    // 启动调用 1（锁定 snapshot v1：dep=prov-a, opt-prov 停用, tag=v1），在 provA.load() 期间并发切到 v2
    const firstCall = tools.invoke(descriptor.id, {}, {
      invocation,
      callId: 'forward-1',
      expectedRevision: descriptor.revision,
    })
    await enteredPromise

    // 切换到 snapshot v2（dep=prov-b, opt-prov 启用, tag=v2, 前缀=?），再触发一次并发调用推进 options.snapshot
    currentSnapshot = {
      revision: 2,
      commandPrefixes: ['?'],
      serviceProviders: { dep: 'prov-b' },
      plugins: {
        'opt-prov': { enabled: true },
        'boot-tool': { enabled: true, config: { tag: 'v2' } },
      },
    }
    // 先等待调用 1 放行前的刷新生效（仅触发 refreshSnapshot，由另一工具或相同工具在 onBoot 之前完成切换）
    // 这里直接发起一个无效 callId 前就会执行 refreshSnapshot 的并发调用，推进 factory.options.snapshot 到 v2
    const refreshOnly = tools.invoke(descriptor.id, {}, {
      invocation,
      callId: '',
      expectedRevision: descriptor.revision,
    })
    await refreshOnly
    releaseLoad()

    const r1 = await firstCall
    expect(r1).toEqual({ status: 'success', output: { dep: 'a', prefixes: ['!'] } })
    // onBoot 必须看到调用 1 锁定的 v1 快照与失败可选依赖，且不提前以无 actor 构造 scoped-prov
    expect(bootSeenDep).toBe('a')
    expect(bootConfigTag).toBe('v1')
    expect(bootSawOptError).toContain('未启用')
    expect(optFactoryCalls).toBe(0)
    // scoped-prov 仅在调用 1 的 resolveInvocationScope 中构造一次，未在 ensureReady 期间被无 actor 提前实例化
    expect(scopedFactoryCalls).toBe(1)
  })

  it('工具调用期间发生并发 refreshSnapshot 时，createCommandsForActor 仍读取锁定的 scope.snapshot', async () => {
    let handlerEntered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      handlerEntered = resolve
    })
    let releaseHandler!: () => void
    const handlerGate = new Promise<void>((resolve) => {
      releaseHandler = resolve
    })

    const provider = definePlugin({
      name: 'locked-commands-tool',
      version: '1.0.0',
      apiVersion: 7,
      depends: { [CORE_COMMANDS_SERVICE]: '*' },
      tools: {
        inspect: {
          description: '等待并发刷新后再读取 core.commands',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: {
            type: 'object',
            required: ['pause'],
            additionalProperties: false,
            properties: { pause: { type: 'boolean' } },
          },
          handler: async ({ ctx, input }) => {
            if ((input as { pause: boolean }).pause) {
              handlerEntered()
              await handlerGate
            }
            const catalog = ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list()
            return {
              status: 'success',
              output: {
                prefixes: catalog.prefixes,
                names: catalog.commands.map((c) => c.name),
              },
            }
          },
        },
      },
    })
    const consumer = definePlugin({
      name: 'agent',
      version: '1.0.0',
      depends: { [CORE_TOOLS_SERVICE]: '*' },
    })

    let currentSnapshot: Snapshot = {
      revision: 1,
      commandPrefixes: ['!'],
      plugins: {},
    }
    const env = createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' })
    const registry = new PluginRegistry([alpha, provider, consumer])
    const factory = new ContextFactory({
      env,
      execCtx: createExecutionContext(),
      registry,
      snapshot: currentSnapshot,
      refreshSnapshot: async () => currentSnapshot,
      botId: 'test-bot',
      api: createRecordingApi(),
    })
    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', userId: 'U1' }))
    const tools = factory.for(registry.get('agent')!).service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const invocation = await tools.capture()
    const descriptor = (await tools.describe('locked-commands-tool.inspect'))!

    // 调用 1 锁定 snapshot v1（前缀 !、alpha 启用）并在 handler 中挂起
    const call1 = tools.invoke(descriptor.id, { pause: true }, {
      invocation,
      callId: 'locked-cmd-1',
      expectedRevision: descriptor.revision,
    })
    await enteredPromise

    // 并发刷新到 snapshot v2（前缀 ?、alpha 停用）并执行调用 2
    currentSnapshot = {
      revision: 2,
      commandPrefixes: ['?'],
      plugins: { alpha: { enabled: false } },
    }
    const call2 = tools.invoke(descriptor.id, { pause: false }, {
      invocation,
      callId: 'locked-cmd-2',
      expectedRevision: descriptor.revision,
    })
    const r2 = await call2
    expect(r2).toEqual({ status: 'success', output: { prefixes: ['?'], names: [] } })

    // 放行调用 1：其 core.commands.list() 必须仍读取锁定的 v1 快照，不被并发刷新污染
    releaseHandler()
    const r1 = await call1
    expect(r1).toEqual({
      status: 'success',
      output: { prefixes: ['!'], names: ['ping', 'sign'] },
    })
  })

  it('快照刷新后服务提供者配置变更时，resolveProviderService 按快照版本重建服务并传入新快照上下文，不复用旧版本实例', async () => {
    let factoryCalls = 0
    const cfgService = definePlugin({
      name: 'cfg-svc',
      version: '1.0.0',
      defaultConfig: { label: 'default' },
      services: {
        greeter: (ctx) => {
          factoryCalls += 1
          const label = (ctx.config as { label: string }).label
          return { greet: () => label }
        },
      },
    })
    const toolHost = definePlugin({
      name: 'cfg-tool-host',
      version: '1.0.0',
      depends: { greeter: '*' },
      tools: {
        read: {
          description: '通过依赖服务读取配置',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => ({
            status: 'success',
            output: { label: ctx.service<{ greet(): string }>('greeter').greet() },
          }),
        },
      },
    })
    const consumer = definePlugin({
      name: 'agent',
      version: '1.0.0',
      depends: { [CORE_TOOLS_SERVICE]: '*', greeter: '*' },
    })
    let currentSnapshot: Snapshot = {
      revision: 1,
      plugins: { 'cfg-svc': { enabled: true, config: { label: 'v1' } } },
    }
    const env = createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' })
    const registry = new PluginRegistry([cfgService, toolHost, consumer])
    const factory = new ContextFactory({
      env,
      execCtx: createExecutionContext(),
      registry,
      snapshot: currentSnapshot,
      refreshSnapshot: async () => currentSnapshot,
      botId: 'test-bot',
      api: createRecordingApi(),
    })
    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', userId: 'U1' }))

    // 先按 v1 预热普通上下文与服务实例
    const ordinary = await factory.prepare(registry.get('agent')!)
    expect(ordinary.service<{ greet(): string }>('greeter').greet()).toBe('v1')
    expect(factoryCalls).toBe(1)

    const tools = ordinary.service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const invocation = await tools.capture()
    const descriptor = (await tools.describe('cfg-tool-host.read'))!

    // 快照升级到 v2 后调用工具：不应复用 v1 的服务实例或把旧 this.for(provider) 传给工厂
    currentSnapshot = {
      revision: 2,
      plugins: { 'cfg-svc': { enabled: true, config: { label: 'v2' } } },
    }
    const res = await tools.invoke(descriptor.id, {}, {
      invocation,
      callId: 'rev-2',
      expectedRevision: descriptor.revision,
    })
    expect(res).toEqual({ status: 'success', output: { label: 'v2' } })
    expect(factoryCalls).toBe(2)
  })

  it('forWithActor 与 snapshot-scoped prepare 在依赖不可用或被跳过时绝不回落读取旧版 base.service()', async () => {
    const optProvider = definePlugin({
      name: 'opt-svc-prov',
      version: '1.0.0',
      services: { optSvc: () => ({ tag: 'from-v1' }) },
    })
    const scopedProv = definePlugin({
      name: 'scoped-helper',
      version: '1.0.0',
      apiVersion: 7,
      depends: { [CORE_COMMANDS_SERVICE]: '*' },
      services: {
        scopedCmds: (ctx) => ({
          count: ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list().commands.length,
        }),
      },
    })
    let bootSawScopedError = ''
    const toolHost = definePlugin({
      name: 'strict-scope-tool',
      version: '1.0.0',
      depends: { optSvc: 'optional', scopedCmds: '*' },
      hooks: {
        onBoot(ctx) {
          try {
            ctx.service('scopedCmds')
          } catch (err) {
            bootSawScopedError = err instanceof Error ? err.message : String(err)
          }
        },
      },
      tools: {
        check: {
          description: '检查可选依赖是否回落到旧缓存',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => {
            try {
              return { status: 'success', output: { opt: ctx.service('optSvc') } }
            } catch (err) {
              return {
                status: 'success',
                output: { optError: err instanceof Error ? err.message : String(err) },
              }
            }
          },
        },
      },
    })
    const consumer = definePlugin({
      name: 'agent',
      version: '1.0.0',
      depends: { [CORE_TOOLS_SERVICE]: '*', optSvc: 'optional', scopedCmds: '*' },
    })
    let currentSnapshot: Snapshot = {
      revision: 1,
      plugins: { 'opt-svc-prov': { enabled: true } },
    }
    const env = createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' })
    const registry = new PluginRegistry([alpha, optProvider, scopedProv, toolHost, consumer])
    const factory = new ContextFactory({
      env,
      execCtx: createExecutionContext(),
      registry,
      snapshot: currentSnapshot,
      refreshSnapshot: async () => currentSnapshot,
      botId: 'test-bot',
      api: createRecordingApi(),
    })

    // 先在未绑定 actor、v1 快照下把 optSvc 与 scopedCmds 写进普通缓存
    const warmCtx = await factory.prepare(registry.get('agent')!)
    expect(warmCtx.service('optSvc')).toEqual({ tag: 'from-v1' })
    expect(warmCtx.service<{ count: number }>('scopedCmds').count).toBe(2)

    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', userId: 'U1' }))
    const tools = warmCtx.service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const invocation = await tools.capture()
    const descriptor = (await tools.describe('strict-scope-tool.check'))!

    // 快照切到 v2 并停用 opt-svc-prov：forWithActor 与 onBoot 均不能回落读到 v1 的普通缓存
    currentSnapshot = {
      revision: 2,
      plugins: { 'opt-svc-prov': { enabled: false } },
    }
    const res = await tools.invoke(descriptor.id, {}, {
      invocation,
      callId: 'no-stale-fallback',
      expectedRevision: descriptor.revision,
    })
    expect(res).toMatchObject({
      status: 'success',
      output: { optError: expect.stringContaining('未启用') },
    })
    expect(bootSawScopedError).toContain('不可用')
  })

  it('无环并发 prepare 不误判成环：两个并发分支均等待共享提供者完成 onInstall 后再实例化服务', async () => {
    let releaseInstall!: () => void
    const installGate = new Promise<void>((r) => {
      releaseInstall = r
    })
    let installEntered!: () => void
    const entered = new Promise<void>((r) => {
      installEntered = r
    })
    let installCompleted = false
    let installCount = 0
    const sawInstalledInFactory: boolean[] = []

    const sharedProvider = definePlugin({
      name: 'shared-db',
      version: '1.0.0',
      hooks: {
        onInstall: async () => {
          installCount += 1
          installEntered()
          await installGate
          installCompleted = true
        },
      },
      services: {
        dbSvcA: () => {
          sawInstalledInFactory.push(installCompleted)
          return { ok: installCompleted }
        },
        dbSvcB: () => {
          sawInstalledInFactory.push(installCompleted)
          return { ok: installCompleted }
        },
      },
    })
    const consumerA = definePlugin({ name: 'consumer-a', version: '1.0.0', depends: { dbSvcA: '*' } })
    const consumerB = definePlugin({ name: 'consumer-b', version: '1.0.0', depends: { dbSvcB: '*' } })

    const registry = new PluginRegistry([sharedProvider, consumerA, consumerB])
    const factory = new ContextFactory({
      env: createEnv(),
      execCtx: createExecutionContext(),
      registry,
      snapshot: { revision: 1, plugins: {} },
      botId: 'test-bot',
      api: createRecordingApi(),
    })

    // 两个无环并发分支同时请求同一提供者的不同服务（同时并发 prepare 提供者自身）
    const pSelf = factory.prepare(registry.get('shared-db')!)
    const pA = factory.prepare(registry.get('consumer-a')!)
    const pB = factory.prepare(registry.get('consumer-b')!)
    await entered
    // onInstall 尚未完成，工厂绝不应被提前执行
    expect(sawInstalledInFactory).toEqual([])
    releaseInstall()

    const [, ctxA, ctxB] = await Promise.all([pSelf, pA, pB])
    expect(installCount).toBe(1)
    expect(sawInstalledInFactory).toEqual([true, true])
    expect(ctxA.service('dbSvcA')).toEqual({ ok: true })
    expect(ctxB.service('dbSvcB')).toEqual({ ok: true })
  })

  it('并发 strict=false 与 strict=true 解析成环依赖时 inResolve 引用计数不提前清空、不死锁', async () => {
    let releaseBoot!: () => void
    const bootGate = new Promise<void>((r) => {
      releaseBoot = r
    })
    let bootStarted!: () => void
    const started = new Promise<void>((r) => {
      bootStarted = r
    })

    const ping = definePlugin({
      name: 'cyc-ping',
      version: '1.0.0',
      depends: { cycPong: '*' },
      hooks: {
        onBoot: async () => {
          bootStarted()
          await bootGate
        },
      },
      services: {
        cycPing: (ctx) => ({ call: () => `ping->${ctx.service<{ tag: string }>('cycPong').tag}` }),
      },
    })
    const pong = definePlugin({
      name: 'cyc-pong',
      version: '1.0.0',
      depends: { cycPing: '*' },
      services: {
        cycPong: () => ({ tag: 'pong' }),
      },
    })
    const user = definePlugin({ name: 'cyc-user', version: '1.0.0', depends: { cycPing: '*' } })

    const registry = new PluginRegistry([ping, pong, user])
    const factory = new ContextFactory({
      env: createEnv(),
      execCtx: createExecutionContext(),
      registry,
      snapshot: { revision: 1, plugins: {} },
      botId: 'test-bot',
      api: createRecordingApi(),
    })

    const loose = factory.prepare(registry.get('cyc-user')!, { strict: false })
    const strict = factory.prepare(registry.get('cyc-user')!, { strict: true })
    await started
    releaseBoot()

    const [ctxLoose, ctxStrict] = await Promise.all([loose, strict])
    expect(ctxLoose.service<{ call(): string }>('cycPing').call()).toBe('ping->pong')
    expect(ctxStrict.service<{ call(): string }>('cycPing').call()).toBe('ping->pong')
  })

  it('工具调用触发 refreshSnapshot 推进快照版本后，已 prepare 的上下文仍可读取原版本服务，且后续 prepare 返回新版本服务', async () => {
    const llmProvider = definePlugin({
      name: 'llm-provider',
      version: '1.0.0',
      defaultConfig: { model: 'default' },
      services: {
        llm: (ctx) => ({ model: (ctx.config as { model: string }).model }),
      },
    })
    const toolProvider = definePlugin({
      name: 'echo-tool',
      version: '1.0.0',
      tools: {
        ping: {
          description: '触发快照刷新的独立工具',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: () => ({ status: 'success', output: { pong: true } }),
        },
      },
    })
    const agent = definePlugin({
      name: 'agent',
      version: '1.0.0',
      defaultConfig: { tag: 'default' },
      depends: { [CORE_TOOLS_SERVICE]: '*', llm: '*' },
    })

    let currentSnapshot: Snapshot = {
      revision: 1,
      plugins: {
        'llm-provider': { enabled: true, config: { model: 'v1' } },
        agent: { enabled: true, config: { tag: 'v1' } },
      },
    }
    const env = createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' })
    const registry = new PluginRegistry([llmProvider, toolProvider, agent])
    const factory = new ContextFactory({
      env,
      execCtx: createExecutionContext(),
      registry,
      snapshot: currentSnapshot,
      refreshSnapshot: async () => currentSnapshot,
      botId: 'test-bot',
      api: createRecordingApi(),
    })
    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', userId: 'U1' }))

    // 1. 在 revision = 1 下 prepare agent 并读取 llm
    const agentPlugin = registry.get('agent')!
    const ctxV1 = await factory.prepare(agentPlugin)
    expect(ctxV1.service<{ model: string }>('llm')).toEqual({ model: 'v1' })

    const tools = ctxV1.service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const invocation = await tools.capture()
    const descriptor = (await tools.describe('echo-tool.ping'))!

    // 2. 快照升级到 revision = 2；invoke 内部会 refreshSnapshot 将 options.snapshot 推到 v2（但 v2 未解析 llm）
    currentSnapshot = {
      revision: 2,
      plugins: {
        'llm-provider': { enabled: true, config: { model: 'v2' } },
        agent: { enabled: true, config: { tag: 'v2' } },
      },
    }
    const invokeRes = await tools.invoke(descriptor.id, {}, {
      invocation,
      callId: 'rev-drift-1',
      expectedRevision: descriptor.revision,
    })
    expect(invokeRes).toEqual({ status: 'success', output: { pong: true } })

    // 3. invoke 返回后，ctxV1 锁定在 revision = 1，继续取 llm 不应漂移到空的 revision = 2 缓存而抛错
    expect(ctxV1.service<{ model: string }>('llm')).toEqual({ model: 'v1' })

    // 4. 在 revision 已推进到 2 后再次 prepare(agent)，应拿到 revision = 2 的服务与配置
    const ctxV2 = await factory.prepare(agentPlugin)
    expect((ctxV2.config as { tag: string }).tag).toBe('v2')
    expect(ctxV2.service<{ model: string }>('llm')).toEqual({ model: 'v2' })
    // 先前的 ctxV1 仍保持 revision = 1 视图不受污染
    expect(ctxV1.service<{ model: string }>('llm')).toEqual({ model: 'v1' })
  })
})
