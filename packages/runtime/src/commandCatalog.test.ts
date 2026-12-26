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
      JSON.stringify(ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list({ includeUnpermitted: argText === 'all' })),
  },
  routes: [
    { method: 'GET', path: '/catalog', handler: ({ ctx }) => Response.json(ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list()) },
  ],
})

const alpha = definePlugin({
  name: 'alpha',
  displayName: '常用工具',
  description: '基础查询与签到',
  version: '1.0.0',
  commands: {
    ping: { aliases: ['p'], description: '连通性检查', usage: '/ping', handler: () => 'pong' },
    sign: { description: '每日签到', bare: true, scenes: ['group', 'c2c'], handler: () => 'ok' },
  },
})

const mod = definePlugin({
  name: 'mod',
  displayName: '群管插件',
  version: '1.0.0',
  commands: {
    mute: { description: '禁言成员', permission: 'group_admin', scenes: ['group'], handler: () => 'muted' },
    reboot: { description: '重建索引', permission: 'bot_admin', handler: () => 'done' },
  },
})

const serviceOnly = definePlugin({
  name: 't2i-mock',
  version: '1.0.0',
  services: { render: () => () => 'img' },
})

function makeFactory(options: { plugins?: Parameters<typeof PluginRegistry>[0]; snapshot?: Snapshot; commandPrefixes?: string[] } = {}) {
  const registry = new PluginRegistry(options.plugins ?? [alpha, mod, serviceOnly, viewer])
  const factory = new ContextFactory({
    env: createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' }),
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
  it('未声明依赖报错；声明后暴露契约版本、保序、省略无命令插件且返回防御副本', () => {
    const sneaky = definePlugin({ name: 'sneaky', version: '1.0.0' })
    const s = makeFactory({ plugins: [alpha, sneaky] })
    expect(() => s.factory.for(s.registry.get('sneaky')!).service(CORE_COMMANDS_SERVICE)).toThrow('没有在 depends 中声明服务 core.commands')

    const { registry, factory } = makeFactory()
    const svc = factory.for(registry.get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
    expect(svc.contractVersion).toBe(COMMAND_CATALOG_CONTRACT_VERSION)

    const first = svc.list()
    expect(first.prefixes).toEqual(['/'])
    expect(first.plugins.map((p) => p.plugin)).toEqual(['alpha', 'mod', 'viewer'])
    expect(first.commands.map((c) => `${c.plugin}:${c.name}`)).toEqual(['alpha:ping', 'alpha:sign', 'mod:mute', 'mod:reboot', 'viewer:list'])
    expect(first.commands[0]).toMatchObject({ plugin: 'alpha', name: 'ping', aliases: ['p'], bare: false, permission: 'member', permitted: true })

    first.prefixes.push('!')
    first.commands[0]!.aliases.push('mutated')
    const second = svc.list()
    expect(second.prefixes).toEqual(['/'])
    expect(second.commands[0]!.aliases).toEqual(['p'])
  })

  it('旧插件的非字符串命令说明不进入搜索目录，仍保留原指令', () => {
    const legacy = definePlugin({
      name: 'legacy', apiVersion: 1,
      commands: { old: { description: { zh: '说明' } as unknown as string, handler: () => 'ok' } },
    })
    const { registry, factory } = makeFactory({ plugins: [legacy, alpha, viewer] })
    const { commands } = factory.for(registry.get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list()
    expect(commands[0]!.name).toBe('old')
    expect(commands[0]).not.toHaveProperty('description')
    expect(commands[1]!.description).toBe('连通性检查')
  })

  it('目录只展示生效的别名，忽略坏快照、已删除的目标和升级后出现的原生指令', () => {
    const snapshot: Snapshot = {
      revision: 1,
      plugins: {
        alpha: { enabled: true, commandAliases: [
          { alias: '测速', command: 'ping', args: '固定参数' },
          { alias: '计时', command: 'removed' },
          { alias: 'LIST 全部', command: 'ping' },
          null as never,
        ] },
        mod: { enabled: true, commandAliases: [{ alias: '测速', command: 'removed' }] },
      },
    }
    const read = (plugins: Parameters<typeof makeFactory>[0] = {}) => {
      const { registry, factory } = makeFactory({ snapshot, ...plugins })
      const svc = factory.for(registry.get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
      const list = svc.list()
      expect(JSON.stringify(list)).not.toContain('固定参数')
      return list.commands[0]!.aliases
    }
    expect(read()).toEqual(['p', '测速'])
    const upgraded = definePlugin({ name: 'mod', commands: { 测速: () => 'ok' } })
    expect(read({ plugins: [alpha, viewer, upgraded] })).toEqual(['p'])
  })

  it('按停用状态、群 allow/deny、场景、三级权限与 safeMode 过滤', () => {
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

    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G_OTHER', isBotAdmin: true }))
    expect(svc.list().plugins.map((p) => p.plugin)).toEqual(['viewer'])

    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G_ALLOW', isBotAdmin: true }))
    expect(svc.list().plugins.map((p) => p.plugin)).toEqual(['mod', 'viewer'])

    factory.bindSession(createMockSession({ scene: 'c2c', targetId: 'U1', isBotAdmin: true }))
    expect(svc.list().commands.map((c) => c.name)).toEqual(['reboot', 'list'])

    const deny = makeFactory({ snapshot: { revision: 1, plugins: { alpha: { enabled: true, groups: { mode: 'deny', ids: ['G_BAN'] } } } } })
    const denySvc = deny.factory.for(deny.registry.get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
    deny.factory.bindSession(createMockSession({ scene: 'group', targetId: 'G_BAN' }))
    expect(denySvc.list().plugins.map((p) => p.plugin)).toEqual(['viewer'])
    deny.factory.bindSession(createMockSession({ scene: 'group', targetId: 'G_OK' }))
    expect(denySvc.list().plugins.map((p) => p.plugin)).toEqual(['alpha', 'viewer'])

    // 权限与 includeUnpermitted
    const perm = makeFactory()
    const permSvc = perm.factory.for(perm.registry.get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
    perm.factory.bindSession(createMockSession({ scene: 'group', memberRole: 'member', isBotAdmin: false }))
    expect(permSvc.list().plugins.map((p) => p.plugin)).toEqual(['alpha', 'viewer'])
    expect(permSvc.list({ includeUnpermitted: true }).commands.filter((c) => !c.permitted).map((c) => c.name)).toEqual(['mute', 'reboot'])

    perm.factory.bindSession(createMockSession({ scene: 'group', memberRole: 'admin', isBotAdmin: false }))
    expect(permSvc.list().commands.map((c) => c.name)).toEqual(['ping', 'sign', 'mute', 'list'])

    perm.factory.bindSession(createMockSession({ scene: 'guild', targetId: 'CH1', isBotAdmin: false }))
    expect(permSvc.list({ includeUnpermitted: true }).commands.map((c) => [c.name, c.permitted])).toEqual([
      ['ping', true],
      ['reboot', false],
      ['list', true],
    ])

    // safeMode 一律返回空目录
    const safe = makeFactory({ snapshot: { revision: 1, plugins: {}, safeMode: true, commandPrefixes: ['!'] } })
    const safeSvc = safe.factory.for(safe.registry.get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
    safe.factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', isBotAdmin: true }))
    expect(safeSvc.list({ includeUnpermitted: true })).toEqual({ prefixes: ['!'], plugins: [], commands: [] })
  })

  it('生效前缀优先快照覆盖、回落运行时配置，并保留空数组', () => {
    expect(makeFactory({ commandPrefixes: ['!'] }).factory.for(new PluginRegistry([viewer]).get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list().prefixes).toEqual(['!'])
    const over = makeFactory({ commandPrefixes: ['!'], snapshot: { revision: 1, plugins: {}, commandPrefixes: ['.', '/'] } })
    expect(over.factory.for(over.registry.get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list().prefixes).toEqual(['.', '/'])
    const empty = makeFactory({ commandPrefixes: ['/'], snapshot: { revision: 1, plugins: {}, commandPrefixes: [] } })
    expect(empty.factory.for(empty.registry.get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list().prefixes).toEqual([])
  })

  it('保存别名时检查有效前缀，修改前缀会同步暂停或恢复目录和分发中的别名', async () => {
    const runtime = createRuntime({ plugins: [alpha, viewer], commandPrefixes: ['!', '!!'] })
    const env = createEnv()
    const patch = (path: string, data: unknown) => runtime.fetch!(
      new Request(`${BASE}/admin/${path}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify(data) }),
      env, createExecutionContext(),
    )
    const aliases = async () => {
      const res = await runtime.fetch!(new Request(`${BASE}/p/viewer/catalog`), env, createExecutionContext())
      return ((await res.json()) as CommandCatalogSnapshot).commands[1]!.aliases
    }
    const send = async (content: string) => {
      const res = await runtime.fetch!(
        new Request(`${BASE}/admin/test-event`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ content }) }),
        env, createExecutionContext(),
      )
      return ((await res.json()) as { matched: { name: string }[] }).matched.map((m) => m.name)
    }
    const save = (alias: string) => patch('plugins/alpha', { commandAliases: [{ alias, command: 'sign' }] })
    expect((await save('!ping')).status).toBe(400)
    expect((await save('xping')).status).toBe(200)
    expect(await aliases()).toEqual(['xping'])
    expect(await send('!xping')).toEqual(['sign'])
    await patch('snapshot', { commandPrefixes: ['!', '!x'] })
    expect(await aliases()).toEqual([])
    expect(await send('!xping')).toEqual(['ping'])
    expect(await send('xping')).toEqual([])
    expect((await save('xping')).status).toBe(400)
    await patch('snapshot', { commandPrefixes: ['', '!', '!X'] })
    expect(await aliases()).toEqual(['xping'])
    expect(await send('xping')).toEqual(['sign'])
    expect(await send('!xPING')).toEqual(['sign'])
    expect(await send('!Xping')).toEqual(['ping'])
    await patch('snapshot', { commandPrefixes: ['!'] })
    expect((await save('!ping')).status).toBe(200)
    expect(await send('!!ping')).toEqual(['sign'])
    await patch('snapshot', { commandPrefixes: ['!', '!!'] })
    expect(await aliases()).toEqual([])
    expect(await send('!!ping')).toEqual(['ping'])
  })

  it('旧快照混入非字符串时，命令目录保留合法前缀及其顺序', () => {
    const commandPrefixes = [null, '!', 2, ''] as unknown as string[]
    const { factory, registry } = makeFactory({ snapshot: { revision: 1, plugins: {}, commandPrefixes } })
    const catalog = factory.for(registry.get('viewer')!).service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
    expect(catalog.list().prefixes).toEqual(['!', ''])
  })

  it('在事件上下文和 HTTP 路由上下文经由 createRuntime 正常工作', async () => {
    const runtime = createRuntime({ plugins: [alpha, mod, viewer], commandPrefixes: ['!'] })
    const env = createEnv()
    env.KV.store.set('rt:snapshot', JSON.stringify({ revision: 1, plugins: { alpha: { enabled: true } }, commandPrefixes: ['?'], admins: ['U_ADMIN'] } satisfies Snapshot))

    const runEvent = async (userId: string) => {
      const res = await runtime.fetch!(
        new Request(`${BASE}/admin/test-event`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ content: '?list', scene: 'group', targetId: 'G1', userId }) }),
        env,
        createExecutionContext(),
      )
      const body = (await res.json()) as { outbox: Array<{ message: string }>; errors: unknown[] }
      expect(body.errors).toEqual([])
      return JSON.parse(body.outbox[0]!.message) as CommandCatalogSnapshot
    }

    const memberCatalog = await runEvent('U_USER')
    expect(memberCatalog.prefixes).toEqual(['?'])
    expect(memberCatalog.commands.map((c) => c.name)).toEqual(['ping', 'sign', 'list'])
    expect((await runEvent('U_ADMIN')).commands.map((c) => c.name)).toEqual(['ping', 'sign', 'mute', 'reboot', 'list'])

    const routeCatalog = (await (await runtime.fetch!(new Request(`${BASE}/p/viewer/catalog`), env, createExecutionContext())).json()) as CommandCatalogSnapshot
    expect(routeCatalog.commands.map((c) => [c.name, c.permitted])).toEqual([
      ['ping', true], ['sign', true], ['mute', true], ['reboot', true], ['list', true],
    ])
  })

  it('经 core.tools 恢复或并发调用（含 service 绑定与间接依赖）时按 ticket.actor 隔离，不命中陈旧缓存且不污染共享实例', async () => {
    const helperPlugin = definePlugin({
      name: 'catalog-helper',
      version: '1.0.0',
      apiVersion: 7,
      depends: { [CORE_COMMANDS_SERVICE]: '*' },
      services: {
        commandNames: (ctx) => {
          const commands = ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
          return { list: () => commands.list().commands.map((c) => c.name) }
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
          description: '通过间接依赖返回当前可见命令',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => ({ status: 'success', output: { names: ctx.service<{ list(): string[] }>('commandNames').list() } }),
        },
      },
    })
    const agent = definePlugin({ name: 'agent', version: '1.0.0', depends: { [CORE_TOOLS_SERVICE]: '*', commandNames: '*' } })

    const snapshot: Snapshot = {
      revision: 1,
      plugins: { alpha: { enabled: true, groups: { mode: 'deny', ids: ['G_DENY'] } } },
      admins: ['U_ADMIN'],
    }
    const plugins = [alpha, mod, helperPlugin, delegator, agent]

    const captureTicket = async (sessionInit: Parameters<typeof createMockSession>[0]) => {
      const { registry, factory } = makeFactory({ plugins, snapshot })
      factory.bindSession(createMockSession(sessionInit))
      return factory.for(registry.get('agent')!).service<PluginToolRegistry>(CORE_TOOLS_SERVICE).capture()
    }
    const guildMember = await captureTicket({ scene: 'guild', targetId: 'CH1', userId: 'U1', memberRole: 'member', isBotAdmin: false })
    const deniedGroupMember = await captureTicket({ scene: 'group', targetId: 'G_DENY', userId: 'U2', memberRole: 'member', isBotAdmin: false })
    const groupAdmin = await captureTicket({ scene: 'group', targetId: 'G1', userId: 'U_ADMIN', memberRole: 'member', isBotAdmin: true })

    // 在未 bindSession 的新工厂上预热无 actor 缓存后，并发以不同票据调用
    const { registry, factory: resumed } = makeFactory({ plugins, snapshot })
    const warmCtx = await resumed.prepare(registry.get('agent')!)
    expect(warmCtx.service<{ list(): string[] }>('commandNames').list()).toEqual(['ping', 'sign', 'mute', 'reboot'])

    const tools = warmCtx.service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const svcTool = (await tools.describe('catalog-helper.viaService'))!
    const depTool = (await tools.describe('catalog-delegator.viaDep'))!

    const [rGuild, rDenied, rAdmin, rDepGuild] = await Promise.all([
      tools.invoke(svcTool.id, {}, { invocation: guildMember, callId: 'c1', expectedRevision: svcTool.revision }),
      tools.invoke(svcTool.id, {}, { invocation: deniedGroupMember, callId: 'c2', expectedRevision: svcTool.revision }),
      tools.invoke(svcTool.id, {}, { invocation: groupAdmin, callId: 'c3', expectedRevision: svcTool.revision }),
      tools.invoke(depTool.id, {}, { invocation: guildMember, callId: 'c4', expectedRevision: depTool.revision }),
    ])

    expect(rGuild).toEqual({ status: 'success', output: { names: ['ping'] } })
    expect(rDenied).toEqual({ status: 'success', output: { names: [] } })
    expect(rAdmin).toEqual({ status: 'success', output: { names: ['ping', 'sign', 'mute', 'reboot'] } })
    expect(rDepGuild).toEqual({ status: 'success', output: { names: ['ping'] } })
    // 共享工厂本身未绑定 actor，不被工具调用污染
    expect(warmCtx.service<{ list(): string[] }>('commandNames').list()).toEqual(['ping', 'sign', 'mute', 'reboot'])
  })

  it('快照刷新撤销 Bot 管理员权限后，同一请求内工具调用 core.commands.list 立即隐藏超管与群管指令', async () => {
    const provider = definePlugin({
      name: 'catalog-tool',
      version: '1.0.0',
      apiVersion: 7,
      depends: { [CORE_COMMANDS_SERVICE]: '*' },
      tools: {
        names: {
          description: '列出当前可见命令',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => ({
            status: 'success',
            output: { names: ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list().commands.map((c) => c.name) },
          }),
        },
      },
    })
    const agent = definePlugin({ name: 'agent', version: '1.0.0', depends: { [CORE_TOOLS_SERVICE]: '*' } })
    let currentSnapshot: Snapshot = { revision: 1, plugins: {}, admins: ['U_ADMIN'] }
    const registry = new PluginRegistry([alpha, mod, provider, agent])
    const factory = new ContextFactory({
      env: createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' }),
      execCtx: createExecutionContext(),
      registry,
      snapshot: currentSnapshot,
      refreshSnapshot: async () => currentSnapshot,
      botId: 'test-bot',
      api: createRecordingApi(),
    })
    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', userId: 'U_ADMIN', memberRole: 'member', isBotAdmin: true }))
    const tools = factory.for(registry.get('agent')!).service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const invocation = await tools.capture()
    const [desc] = await tools.list(invocation)

    expect(await tools.invoke(desc!.id, {}, { invocation, callId: 'before', expectedRevision: desc!.revision })).toEqual({
      status: 'success',
      output: { names: ['ping', 'sign', 'mute', 'reboot'] },
    })

    currentSnapshot = { revision: 2, plugins: {}, admins: [] }
    expect(await tools.invoke(desc!.id, {}, { invocation, callId: 'after', expectedRevision: desc!.revision })).toEqual({
      status: 'success',
      output: { names: ['ping', 'sign'] },
    })
  })
})
