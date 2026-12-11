import { CORE_COMMANDS_SERVICE, CORE_TOOLS_SERVICE, definePlugin, extractManifest, type CoreCommandsService, type Manifest, type PluginToolRegistry } from '@qqbot/sdk'
import { createMockSession, createRecordingApi } from '@qqbot/sdk/testing'
import { beforeEach, describe, expect, it } from 'vitest'
import { ContextFactory } from './context.js'
import { resetLifecycle } from './lifecycle.js'
import { PluginRegistry } from './registry.js'
import { resetSnapshotCache } from './store.js'
import { createEnv, createExecutionContext } from './testing/mocks.js'
import type { Snapshot } from './types.js'

beforeEach(() => {
  resetSnapshotCache()
  resetLifecycle()
})

function makeFactory(
  plugins: Parameters<typeof PluginRegistry>[0],
  opts: { snapshot?: Snapshot; refreshSnapshot?: () => Promise<Snapshot>; env?: ReturnType<typeof createEnv> } = {},
) {
  const registry = new PluginRegistry(plugins)
  const factory = new ContextFactory({
    env: opts.env ?? createEnv({ BOT_APPID: 'test-bot', BOT_SECRET: 'secret-1' }),
    execCtx: createExecutionContext(),
    registry,
    snapshot: opts.snapshot ?? { revision: 1, plugins: {} },
    ...(opts.refreshSnapshot ? { refreshSnapshot: opts.refreshSnapshot } : {}),
    botId: 'test-bot',
    api: createRecordingApi(),
  })
  return { registry, factory }
}

describe('ContextFactory', () => {
  it('可选平台绑定（IMAGES / BROWSER / EMAIL / AI）仅在 env 存在时透传', () => {
    const p = definePlugin({ name: 'probe', version: '1.0.0' })
    const images = {} as ImagesBinding
    const browser = {} as BrowserRun
    const email = {} as SendEmail
    const ai = {} as Ai

    const withAll = makeFactory([p], { env: createEnv({ IMAGES: images, BROWSER: browser, EMAIL: email, AI: ai }) })
    const ctx = withAll.factory.for(withAll.registry.get('probe')!)
    expect([ctx.images, ctx.browser, ctx.email, ctx.ai]).toEqual([images, browser, email, ai])

    const bare = makeFactory([p])
    const bareCtx = bare.factory.for(bare.registry.get('probe')!)
    expect([bareCtx.images, bareCtx.browser, bareCtx.email, bareCtx.ai]).toEqual([undefined, undefined, undefined, undefined])
  })

  it('无环并发 prepare 共享提供者时不误判成环，且严格等待 onInstall 完成；并发 strict/loose 成环不死锁', async () => {
    const installEntered = Promise.withResolvers<void>()
    const releaseInstall = Promise.withResolvers<void>()
    let installCount = 0
    let installed = false
    const sawInstalled: boolean[] = []

    const shared = definePlugin({
      name: 'shared-db',
      version: '1.0.0',
      hooks: {
        onInstall: async () => {
          installCount += 1
          installEntered.resolve()
          await releaseInstall.promise
          installed = true
        },
      },
      services: {
        svcA: () => (sawInstalled.push(installed), { ok: installed }),
        svcB: () => (sawInstalled.push(installed), { ok: installed }),
      },
    })
    const cA = definePlugin({ name: 'c-a', version: '1.0.0', depends: { svcA: '*' } })
    const cB = definePlugin({ name: 'c-b', version: '1.0.0', depends: { svcB: '*' } })

    const { registry, factory } = makeFactory([shared, cA, cB])
    const pSelf = factory.prepare(registry.get('shared-db')!)
    const pA = factory.prepare(registry.get('c-a')!)
    const pB = factory.prepare(registry.get('c-b')!)
    await installEntered.promise
    expect(sawInstalled).toEqual([])
    releaseInstall.resolve()

    const [, ctxA, ctxB] = await Promise.all([pSelf, pA, pB])
    expect(installCount).toBe(1)
    expect(sawInstalled).toEqual([true, true])
    expect([ctxA.service('svcA'), ctxB.service('svcB')]).toEqual([{ ok: true }, { ok: true }])

    // 真实环依赖下并发 strict=false 与 strict=true 不死锁
    const bootStarted = Promise.withResolvers<void>()
    const releaseBoot = Promise.withResolvers<void>()
    const ping = definePlugin({
      name: 'cyc-ping',
      version: '1.0.0',
      depends: { cycPong: '*' },
      hooks: { onBoot: async () => { bootStarted.resolve(); await releaseBoot.promise } },
      services: { cycPing: (ctx) => ({ call: () => `ping->${ctx.service<{ tag: string }>('cycPong').tag}` }) },
    })
    const pong = definePlugin({ name: 'cyc-pong', version: '1.0.0', depends: { cycPing: '*' }, services: { cycPong: () => ({ tag: 'pong' }) } })
    const user = definePlugin({ name: 'cyc-user', version: '1.0.0', depends: { cycPing: '*' } })

    const cyc = makeFactory([ping, pong, user])
    const loose = cyc.factory.prepare(cyc.registry.get('cyc-user')!, { strict: false })
    const strict = cyc.factory.prepare(cyc.registry.get('cyc-user')!, { strict: true })
    await bootStarted.promise
    releaseBoot.resolve()

    const [ctxLoose, ctxStrict] = await Promise.all([loose, strict])
    expect(ctxLoose.service<{ call(): string }>('cycPing').call()).toBe('ping->pong')
    expect(ctxStrict.service<{ call(): string }>('cycPing').call()).toBe('ping->pong')
  })

  it('快照刷新后工具按新版本重建配置与服务、尊重停用的可选依赖，且已 prepare 的旧上下文仍锁定原版本', async () => {
    const llmProv = definePlugin({
      name: 'llm-prov',
      version: '1.0.0',
      defaultConfig: { model: 'default' },
      services: { llm: (ctx) => ({ model: (ctx.config as { model: string }).model }) },
    })
    const optProv = definePlugin({ name: 'opt-prov', version: '1.0.0', services: { optSvc: () => ({ tag: 'on' }) } })
    const toolHost = definePlugin({
      name: 'inspector',
      version: '1.0.0',
      defaultConfig: { label: 'init' },
      depends: { llm: '*', optSvc: 'optional' },
      tools: {
        read: {
          description: '读取快照视图',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => {
            let opt: unknown = 'disabled'
            try { opt = ctx.service('optSvc') } catch { /* disabled */ }
            return {
              status: 'success',
              output: { label: (ctx.config as { label: string }).label, model: ctx.service<{ model: string }>('llm').model, opt },
            }
          },
        },
      },
    })
    const agent = definePlugin({ name: 'agent', version: '1.0.0', depends: { [CORE_TOOLS_SERVICE]: '*', llm: '*', optSvc: 'optional' } })

    // 顺带覆盖清单缺少 depends 字段的工具提供者不抛 TypeError
    const legacyTool = definePlugin({
      name: 'legacy-tool',
      version: '1.0.0',
      tools: { ping: { description: 'ping', permission: 'member', sideEffect: 'none', inputSchema: { type: 'object', additionalProperties: false, properties: {} }, handler: () => ({ status: 'success', output: { ok: true } }) } },
    })
    const legacyManifest = { ...extractManifest(legacyTool), depends: undefined } as unknown as Manifest

    let currentSnapshot: Snapshot = {
      revision: 1,
      plugins: {
        'llm-prov': { enabled: true, config: { model: 'v1' } },
        'opt-prov': { enabled: true },
        inspector: { enabled: true, config: { label: 'v1' } },
      },
    }
    const { registry, factory } = makeFactory(
      [llmProv, optProv, toolHost, agent, { manifest: legacyManifest, load: async () => ({ default: legacyTool }) }],
      { snapshot: currentSnapshot, refreshSnapshot: async () => currentSnapshot },
    )
    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', userId: 'U1' }))

    const ctxV1 = await factory.prepare(registry.get('agent')!)
    expect(ctxV1.service<{ model: string }>('llm')).toEqual({ model: 'v1' })
    expect(ctxV1.service('optSvc')).toEqual({ tag: 'on' })

    const tools = ctxV1.service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const invocation = await tools.capture()
    const readDesc = (await tools.describe('inspector.read'))!
    const legacyDesc = (await tools.describe('legacy-tool.ping'))!

    expect(await tools.invoke(legacyDesc.id, {}, { invocation, callId: 'leg-1', expectedRevision: legacyDesc.revision })).toEqual({
      status: 'success',
      output: { ok: true },
    })

    // 推进到 revision 2：改模型与配置、停用 opt-prov
    currentSnapshot = {
      revision: 2,
      plugins: {
        'llm-prov': { enabled: true, config: { model: 'v2' } },
        'opt-prov': { enabled: false },
        inspector: { enabled: true, config: { label: 'v2' } },
      },
    }
    expect(await tools.invoke(readDesc.id, {}, { invocation, callId: 'rev-2', expectedRevision: readDesc.revision })).toEqual({
      status: 'success',
      output: { label: 'v2', model: 'v2', opt: 'disabled' },
    })

    // 已 prepare 的 ctxV1 锁定在 v1，新 prepare 拿到 v2
    expect(ctxV1.service<{ model: string }>('llm')).toEqual({ model: 'v1' })
    const ctxV2 = await factory.prepare(registry.get('agent')!)
    expect(ctxV2.service<{ model: string }>('llm')).toEqual({ model: 'v2' })
  })

  it('并发 refreshSnapshot 切换 serviceProviders 或推进快照时，工具准备与执行期间锁定单次快照视图不竞态', async () => {
    const provGate = Promise.withResolvers<void>()
    const provEntered = Promise.withResolvers<void>()

    const provA = definePlugin({
      name: 'prov-a',
      version: '1.0.0',
      hooks: {
        onBoot: async () => {
          provEntered.resolve()
          await provGate.promise
        },
      },
      services: { storage: () => ({ id: 'A' }) },
    })
    const provB = definePlugin({ name: 'prov-b', version: '1.0.0', services: { storage: () => ({ id: 'B' }) } })
    const cmdPlugin = definePlugin({ name: 'cmd-p', version: '1.0.0', commands: { ping: () => 'pong' } })
    const toolHost = definePlugin({
      name: 'locked-tool',
      version: '1.0.0',
      apiVersion: 7,
      depends: { storage: '*', [CORE_COMMANDS_SERVICE]: '*' },
      tools: {
        check: {
          description: '校验快照锁定',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => ({
            status: 'success',
            output: {
              storage: ctx.service<{ id: string }>('storage').id,
              cmds: ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list().commands.map((c) => c.name),
            },
          }),
        },
      },
    })
    const agent = definePlugin({ name: 'agent', version: '1.0.0', depends: { [CORE_TOOLS_SERVICE]: '*' } })

    let refreshes = 0
    let currentSnapshot: Snapshot = { revision: 1, plugins: {}, serviceProviders: { storage: 'prov-a' } }
    const { registry, factory } = makeFactory([provA, provB, cmdPlugin, toolHost, agent], {
      snapshot: currentSnapshot,
      refreshSnapshot: async () => {
        refreshes += 1
        return currentSnapshot
      },
    })
    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', userId: 'U1' }))

    const tools = factory.for(registry.get('agent')!).service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const invocation = await tools.capture()
    const desc = (await tools.describe('locked-tool.check'))!

    // 1) 调用 #1 停在 prov-a onBoot 期间，把快照切到 rev 2（prov-b 且停用 cmd-p）并发起调用 #2 推进 options.snapshot
    const pendingV1 = tools.invoke(desc.id, {}, { invocation, callId: 'snap-lock-1', expectedRevision: desc.revision })
    await provEntered.promise
    currentSnapshot = { revision: 2, plugins: { 'cmd-p': { enabled: false } }, serviceProviders: { storage: 'prov-b' } }
    const resV2 = await tools.invoke(desc.id, {}, { invocation, callId: 'snap-lock-2', expectedRevision: desc.revision })
    expect(refreshes).toBe(2)
    expect(resV2).toEqual({ status: 'success', output: { storage: 'B', cmds: [] } })

    // 2) 放行调用 #1：尽管 factory 快照已切到 rev 2，它仍锁定在 rev 1（prov-a 与 ping）
    provGate.resolve()
    expect(await pendingV1).toEqual({ status: 'success', output: { storage: 'A', cmds: ['ping'] } })
  })

  it('可选依赖 onBoot 失败时不实例化其服务工厂；工具提供者 onBoot 期间跳过依赖 core.commands 的服务', async () => {
    let brokenFactoryCalls = 0
    let bootSawScopedError = ''
    const brokenOpt = definePlugin({
      name: 'broken-opt',
      version: '1.0.0',
      hooks: { onBoot: async () => { throw new Error('boot boom') } },
      services: {
        optSvc: () => {
          brokenFactoryCalls += 1
          return { ok: true }
        },
      },
    })
    const scopedProv = definePlugin({
      name: 'scoped-prov',
      version: '1.0.0',
      apiVersion: 7,
      depends: { [CORE_COMMANDS_SERVICE]: '*' },
      services: {
        scopedCmds: (ctx) => ({ count: ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list().commands.length }),
      },
    })
    const toolHost = definePlugin({
      name: 'guard-tool',
      version: '1.0.0',
      apiVersion: 7,
      depends: { optSvc: 'optional', scopedCmds: '*' },
      hooks: {
        onBoot: (ctx) => {
          try { ctx.service('scopedCmds') } catch (e) { bootSawScopedError = e instanceof Error ? e.message : String(e) }
        },
      },
      tools: {
        run: {
          description: '校验可选失败与 actor 作用域',
          permission: 'member',
          sideEffect: 'none',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: ({ ctx }) => {
            let optErr = ''
            try { ctx.service('optSvc') } catch (e) { optErr = e instanceof Error ? e.message : String(e) }
            const scopedCount = ctx.service<{ count: number }>('scopedCmds').count
            return { status: 'success', output: { optErr, scopedCount } }
          },
        },
      },
    })
    const agent = definePlugin({ name: 'agent', version: '1.0.0', depends: { [CORE_TOOLS_SERVICE]: '*' } })

    const { registry, factory } = makeFactory([brokenOpt, scopedProv, toolHost, agent])
    factory.bindSession(createMockSession({ scene: 'group', targetId: 'G1', userId: 'U1' }))
    const tools = factory.for(registry.get('agent')!).service<PluginToolRegistry>(CORE_TOOLS_SERVICE)
    const invocation = await tools.capture()
    const desc = (await tools.describe('guard-tool.run'))!

    const res = await tools.invoke(desc.id, {}, { invocation, callId: 'opt-fail-1', expectedRevision: desc.revision })
    expect(brokenFactoryCalls).toBe(0)
    expect(bootSawScopedError).toContain('不可用')
    expect(res).toMatchObject({ status: 'success', output: { optErr: expect.stringContaining('boot boom'), scopedCount: 0 } })
  })
})
