import {
  CORE_COMMANDS_SERVICE,
  CORE_TOOLS_SERVICE,
  type BotApi,
  type CoreCommandsService,
  type Logger,
  type PluginContext,
  type PluginDefinition,
  type PluginToolRegistry,
  type Session,
  type ToolActor,
} from '@qqbot/sdk'
import { botAdminsOf } from './botAdmins.js'
import { createCommandCatalog } from './commandCatalog.js'
import { withConfigDefaults } from './configSchema.js'
import { createScopedDurable } from './durable.js'
import { ensureReady as runEnsureReady, lifecycleFailure } from './lifecycle.js'
import { createLogger } from './logger.js'
import type { PluginRegistry, RegisteredPlugin } from './registry.js'
import { createScopedDB, createScopedKV, createScopedR2 } from './scoped.js'
import { isOptionalDependency, providerFor } from './services.js'
import { ToolRegistryHost } from './toolRegistry.js'
import type { RuntimeEnv, Snapshot } from './types.js'

export interface ContextFactoryOptions {
  env: RuntimeEnv
  /** 模拟 Cron 时，任务和它调用的插件服务共用只读 D1。 */
  readOnlyDb?: boolean
  execCtx: ExecutionContext
  registry: PluginRegistry
  snapshot: Snapshot
  api: BotApi
  botId: string
  /** 见 publicUrl.ts；拿不到时是 undefined */
  publicUrl?: string | undefined
  /** 默认命令前缀（快照未覆盖时生效），默认 ['/'] */
  commandPrefixes?: string[]
  refreshSnapshot?: () => Promise<Snapshot>
  /** 自定义日志构造器（干跑调试时用于捕获插件日志）；默认使用 createLogger */
  loggerFactory?: (scope: string) => Logger
  /** 覆盖 Bot 管理员名单（干跑调试时模拟 bot_admin 而不改动真实快照） */
  botAdminsOverride?: readonly string[]
}

export interface PrepareOptions {
  skipActorScoped?: boolean
  snapshot?: Snapshot
  failedProviders?: ReadonlyMap<string, string>
  strict?: boolean
  /** 内部使用：当前调用链上已进入 prepare / ensureReady 的插件名集合，避免并发兄弟分支误判成环 */
  ancestors?: ReadonlySet<string>
}

interface CachedContext {
  ctx: PluginContext<unknown>
  snapshot: Snapshot
  coreTools: PluginToolRegistry
}

interface RevisionCache {
  services: Map<string, { owner: string; value: unknown }>
  /** 解析失败的服务及原因：可选依赖吞掉了错误，插件调用 ctx.service() 时再如实报出来 */
  unavailable: Map<string, string>
}

interface InvocationScope {
  actor: ToolActor
  snapshot: Snapshot
  failedProviders: ReadonlyMap<string, string>
  services: Map<string, unknown>
  unavailable: Map<string, string>
  /** 本次工具调用内的 (provider, service) 实例缓存，防止依赖成环时重复实例化 */
  providerServices: Map<string, Promise<unknown>>
}

const isCoreService = (name: string) => name === CORE_TOOLS_SERVICE || name === CORE_COMMANDS_SERVICE
const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))
const isRequiredDirectDep = (depends: Record<string, unknown>, service: string) =>
  Object.hasOwn(depends, service) && !isOptionalDependency(depends[service])

const toolPrepareOptions = (snapshot: Snapshot, failedProviders: ReadonlyMap<string, string>): PrepareOptions => ({
  strict: true,
  skipActorScoped: true,
  snapshot,
  failedProviders,
})

const withAncestor = (options: PrepareOptions, name: string): PrepareOptions => ({
  ...options,
  ancestors: new Set([...(options.ancestors ?? []), name]),
})

const serviceLookupError = (pluginName: string, serviceName: string, reason?: string) =>
  new Error(
    reason !== undefined
      ? `服务 ${serviceName} 不可用：${reason}`
      : `服务 ${serviceName} 没有提供者（插件 ${pluginName}）`,
  )

function assertLifecycleHealthy(name: string, strict: boolean): void {
  const failure = strict ? lifecycleFailure(name) : undefined
  if (failure) throw new Error(failure)
}

/** 缓存进行中及已成功的异步任务；失败时自动驱逐，避免单次异常永久毒化缓存。 */
function cachedTask<T>(cache: Map<string, Promise<T>>, key: string, create: () => Promise<T>): Promise<T> {
  let task = cache.get(key)
  if (!task) {
    task = create()
    task.catch(() => {
      if (cache.get(key) === task) cache.delete(key)
    })
    cache.set(key, task)
  }
  return task
}

/**
 * 一次请求内为各插件构造上下文。
 * `ctx.service()` 是同步的，所以调用处理器前需先 `await prepare(plugin)` 解析其 depends 中的服务。
 */
export class ContextFactory {
  private readonly contexts = new Map<string, CachedContext>()
  private readonly revisions = new Map<number, RevisionCache>()
  private readonly providerServices = new Map<string, Promise<unknown>>()
  /** 正在解析的服务引用计数（配合环检测打破 A ↔ B 互等死锁，并避免并发 strict/non-strict 提前清除） */
  private readonly inResolve = new Map<string, number>()
  /** 本次请求内进行中的生命周期任务，避免同一提供者在单次请求内被并发重复跑 onInstall / onBoot */
  private readonly readyTasks = new Map<string, Promise<string | undefined>>()
  /** 每个 per-invocation 工具上下文关联的服务作用域（不可被插件直接访问） */
  private readonly invocationScopes = new WeakMap<PluginContext<unknown>, InvocationScope>()
  private actor?: ToolActor
  readonly tools: ToolRegistryHost
  readonly commands: CoreCommandsService

  constructor(private readonly options: ContextFactoryOptions) {
    const refreshSnapshot = options.refreshSnapshot
      ? async () => (options.snapshot = await options.refreshSnapshot!())
      : undefined
    const makeLogger = options.loggerFactory ?? createLogger
    this.tools = new ToolRegistryHost({
      ...options,
      logger: makeLogger('tools'),
      waitUntil: (p) => options.execCtx.waitUntil(p),
      ...(refreshSnapshot ? { refreshSnapshot } : {}),
      actor: () => this.actor,
      prepare: (plugin, actor) => this.prepareToolProvider(plugin, actor),
      service: (plugin, name, actor, ctx) => this.resolveToolService(plugin, name, actor, ctx),
    })
    this.commands = this.createCommands()
  }

  private makeLogger(scope: string): Logger {
    return (this.options.loggerFactory ?? createLogger)(scope)
  }

  private effectiveBotAdmins(snapshot: Snapshot): readonly string[] {
    return this.options.botAdminsOverride ?? botAdminsOf(snapshot)
  }

  /** 仅由事件分发器调用；插件拿到的 ctx 不暴露身份设置入口。 */
  bindSession(session: Session): void {
    const { userId, scene, targetId, memberRole, isBotAdmin } = session
    this.actor = { userId, scene, targetId, memberRole, isBotAdmin }
  }

  // --- 依赖图查询 ---

  private resolveProvider(serviceName: string, snapshot: Snapshot): RegisteredPlugin | undefined {
    const owner = providerFor(this.options.registry, snapshot, serviceName)
    return owner ? this.options.registry.get(owner) : undefined
  }

  /** 从 start 沿非核心 depends 边遍历可达插件（含 start 自身），检测是否命中 match。 */
  private anyReachablePlugin(
    start: RegisteredPlugin,
    snapshot: Snapshot,
    match: (plugin: RegisteredPlugin) => boolean,
  ): boolean {
    const visited = new Set<string>([start.manifest.name])
    const stack: RegisteredPlugin[] = [start]
    while (stack.length > 0) {
      const current = stack.pop()!
      if (match(current)) return true
      for (const dep of Object.keys(current.manifest.depends ?? {})) {
        if (isCoreService(dep)) continue
        const provider = this.resolveProvider(dep, snapshot)
        if (!provider || visited.has(provider.manifest.name)) continue
        visited.add(provider.manifest.name)
        stack.push(provider)
      }
    }
    return false
  }

  /** 判断插件是否直接或间接依赖 `core.commands`（用于按工具调用身份隔离服务实例）。 */
  private dependsOnCoreCommands(plugin: RegisteredPlugin, snapshot: Snapshot): boolean {
    return this.anyReachablePlugin(plugin, snapshot, (p) =>
      Object.hasOwn(p.manifest.depends ?? {}, CORE_COMMANDS_SERVICE),
    )
  }

  /** 返回 services 及其提供者递归依赖的服务列表（依赖在前；有环时每项只访一次；无提供者省略）。 */
  private serviceClosure(services: string[], snapshot: Snapshot): Array<{ service: string; provider: RegisteredPlugin }> {
    const order: Array<{ service: string; provider: RegisteredPlugin }> = []
    const seen = new Set<string>()
    const visit = (service: string) => {
      if (seen.has(service) || isCoreService(service)) return
      seen.add(service)
      const provider = this.resolveProvider(service, snapshot)
      if (!provider) return
      for (const dep of Object.keys(provider.manifest.depends ?? {})) visit(dep)
      order.push({ service, provider })
    }
    for (const service of services) visit(service)
    return order
  }

  // --- 上下文构造与服务查找 ---

  private createCommands(lockedSnapshot?: Snapshot, actorOverride?: ToolActor): CoreCommandsService {
    const frozenActor = actorOverride ? Object.freeze({ ...actorOverride }) : undefined
    return createCommandCatalog({
      registry: this.options.registry,
      snapshot: () => lockedSnapshot ?? this.options.snapshot,
      commandPrefixes: () => this.options.commandPrefixes ?? ['/'],
      actor: () => frozenActor ?? this.actor,
    })
  }

  private pluginConfig(plugin: RegisteredPlugin, snapshot: Snapshot): unknown {
    const { name, defaultConfig, configSchema } = plugin.manifest
    return withConfigDefaults(snapshot.plugins[name]?.config, defaultConfig, configSchema) ?? defaultConfig ?? {}
  }

  private cacheFor(revision: number): RevisionCache {
    let cache = this.revisions.get(revision)
    if (!cache) this.revisions.set(revision, (cache = { services: new Map(), unavailable: new Map() }))
    return cache
  }

  private serviceGetter(
    plugin: RegisteredPlugin,
    commands: CoreCommandsService,
    coreTools: PluginToolRegistry,
    resolve: (serviceName: string) => unknown,
  ): PluginContext<unknown>['service'] {
    const { name, depends = {} } = plugin.manifest
    return <T>(serviceName: string): T => {
      // 只认自己声明过的：服务表是整个请求共用的，不查的话别的插件先解析过，没声明的也能拿到
      if (!Object.hasOwn(depends, serviceName)) throw new Error(`插件 ${name} 没有在 depends 中声明服务 ${serviceName}`)
      if (serviceName === CORE_TOOLS_SERVICE) return coreTools as T
      if (serviceName === CORE_COMMANDS_SERVICE) return commands as T
      return resolve(serviceName) as T
    }
  }

  private lookupRevision(
    pluginName: string,
    serviceName: string,
    snapshot: Snapshot,
    failedProviders?: ReadonlyMap<string, string>,
    strict = false,
  ): unknown {
    const rev = this.cacheFor(snapshot.revision)
    const owner = providerFor(this.options.registry, snapshot, serviceName)
    if (owner) {
      const failure = failedProviders?.get(owner) ?? (strict ? lifecycleFailure(owner) : undefined)
      if (failure) throw serviceLookupError(pluginName, serviceName, failure)
    }
    const cached = rev.services.get(serviceName)
    if (cached && (!owner || cached.owner === owner)) return cached.value
    throw serviceLookupError(pluginName, serviceName, rev.unavailable.get(serviceName))
  }

  private baseEntry(plugin: RegisteredPlugin): CachedContext {
    const { name, version } = plugin.manifest
    const existing = this.contexts.get(name)
    if (existing) return existing

    const { env, execCtx, snapshot } = this.options
    const coreTools = this.tools.for(name)
    const ctx: PluginContext<unknown> = {
      plugin: { name, version },
      botId: this.options.botId,
      ...(this.options.publicUrl ? { publicUrl: this.options.publicUrl } : {}),
      botAdmins: this.effectiveBotAdmins(snapshot),
      config: this.pluginConfig(plugin, snapshot),
      logger: this.makeLogger(`plugin:${name}`),
      kv: createScopedKV(env.KV, name),
      db: createScopedDB(env.DB, name, this.options.readOnlyDb),
      r2: createScopedR2(env.R2, name),
      ...(env.IMAGES ? { images: env.IMAGES } : {}),
      ...(env.BROWSER ? { browser: env.BROWSER } : {}),
      ...(env.EMAIL ? { email: env.EMAIL } : {}),
      ...(env.AI ? { ai: env.AI } : {}),
      api: this.options.api,
      durable: createScopedDurable(env, name, plugin.manifest.durableObjects),
      service: this.serviceGetter(plugin, this.createCommands(snapshot), coreTools, (svc) =>
        this.lookupRevision(name, svc, snapshot),
      ),
      waitUntil: (p) => execCtx.waitUntil(p),
    }
    const entry: CachedContext = { ctx, snapshot, coreTools }
    this.contexts.set(name, entry)
    return entry
  }

  for(plugin: RegisteredPlugin): PluginContext<unknown> {
    return this.baseEntry(plugin).ctx
  }

  private deriveContext(
    plugin: RegisteredPlugin,
    snapshot: Snapshot,
    opts: {
      actor?: ToolActor | undefined
      services?: ReadonlyMap<string, unknown> | undefined
      unavailable?: ReadonlyMap<string, string> | undefined
      failedProviders?: ReadonlyMap<string, string> | undefined
      fallbackToRevision?: boolean
      strict?: boolean | undefined
    } = {},
  ): PluginContext<unknown> {
    const { ctx: base, coreTools } = this.baseEntry(plugin)
    const name = plugin.manifest.name
    return {
      ...base,
      botAdmins: this.effectiveBotAdmins(snapshot),
      config: this.pluginConfig(plugin, snapshot),
      service: this.serviceGetter(plugin, this.createCommands(snapshot, opts.actor), coreTools, (svc) => {
        if (opts.services?.has(svc)) return opts.services.get(svc)
        const reason = opts.unavailable?.get(svc)
        if (reason !== undefined) throw serviceLookupError(name, svc, reason)
        if (opts.fallbackToRevision) return this.lookupRevision(name, svc, snapshot, opts.failedProviders, opts.strict)
        throw serviceLookupError(name, svc)
      }),
    }
  }

  /** 按指定快照构造非 actor 作用域上下文；未锁定且快照与 base 一致、无失败覆盖时直接复用 base。 */
  private forSnapshot(plugin: RegisteredPlugin, snapshot: Snapshot, options: PrepareOptions): PluginContext<unknown> {
    const base = this.baseEntry(plugin)
    if (!options.snapshot && !options.strict && base.snapshot === snapshot && !options.failedProviders?.size) {
      return base.ctx
    }
    return this.deriveContext(plugin, snapshot, {
      failedProviders: options.failedProviders,
      fallbackToRevision: true,
      strict: options.strict,
    })
  }

  /** 为工具调用构造轻量 per-invocation 上下文：透传已核验的 ticket.actor，并按锁定快照重算 botAdmins 与 config。 */
  private forWithActor(plugin: RegisteredPlugin, scope: InvocationScope): PluginContext<unknown> {
    const ctx = this.deriveContext(plugin, scope.snapshot, {
      actor: scope.actor,
      services: scope.services,
      unavailable: scope.unavailable,
    })
    this.invocationScopes.set(ctx, scope)
    return ctx
  }

  // --- 生命周期与统一服务解析引擎 ---

  /** 请求内去重执行生命周期钩子。定时任务用 self 检查自身，依赖保持旧版的宽松解析和上下文复用。 */
  async ensureReady(
    plugin: RegisteredPlugin,
    def: PluginDefinition<unknown>,
    logger: Logger,
    strictOrOptions: boolean | 'self' | PrepareOptions = false,
  ): Promise<void> {
    const baseOptions: PrepareOptions =
      typeof strictOrOptions === 'object' ? strictOrOptions : { strict: strictOrOptions === true }
    const strict = strictOrOptions === 'self' || !!baseOptions.strict
    const snapshot = baseOptions.snapshot ?? this.options.snapshot
    const ancestors = baseOptions.ancestors
    const name = plugin.manifest.name

    // 真正成环（调用链已有 name，或正在就绪的 name 沿依赖图能回到任一祖先）时跳过等待以打破死锁；
    // 无环的并发兄弟分支则一律复用并等待同一个 readyTasks 任务，绝不绕过尚未完成的 onInstall / onBoot。
    const inCycle =
      ancestors?.has(name) ||
      (this.readyTasks.has(name) &&
        Boolean(ancestors?.size) &&
        this.anyReachablePlugin(plugin, snapshot, (p) => ancestors!.has(p.manifest.name)))
    if (inCycle) return assertLifecycleHealthy(name, strict)

    let task = this.readyTasks.get(name)
    if (!task) {
      task = runEnsureReady(plugin, def, this.options.env, this, logger, withAncestor(baseOptions, name)).finally(() => {
        if (this.readyTasks.get(name) === task) this.readyTasks.delete(name)
      })
      this.readyTasks.set(name, task)
    }
    try {
      const failure = await task
      if (strictOrOptions === 'self' && failure) throw new Error(failure)
    } catch (err) {
      // 并发 strict 分支抛出的已记录钩子失败对非 strict 调用方不抛；KV 读失败等未记录异常照常上抛
      if (strict || !lifecycleFailure(name)) throw err
    }
    assertLifecycleHealthy(name, strict)
  }

  /**
   * 统一服务实例化与缓存入口：
   * - `scoped` 存在（工具调用 actor 隔离）：缓存在 `scope.providerServices`，按调用身份隔离且成环不重造；
   * - 否则（普通服务）：按 `(provider, service, snapshot.revision)` 缓存在 `this.providerServices`。
   */
  private async getOrCreateService(
    provider: RegisteredPlugin,
    serviceName: string,
    snapshot: Snapshot,
    options: PrepareOptions,
    scoped?: { scope: InvocationScope; actorCtx?: PluginContext<unknown> | undefined },
  ): Promise<unknown> {
    const providerName = provider.manifest.name
    const strict = !scoped && (options.strict ?? false)
    assertLifecycleHealthy(providerName, strict)

    const readyOptions = scoped ? toolPrepareOptions(scoped.scope.snapshot, scoped.scope.failedProviders) : options
    const def = await provider.load()
    const factory = def?.services?.[serviceName]
    if (!def || typeof factory !== 'function') throw new Error(`插件 ${providerName} 未提供服务 ${serviceName}`)
    // 冷启动时 HTTP 路由与 Cron 直接调 ctx.service()，先跑提供者的 onInstall / onBoot 避免撞 no such table
    await this.ensureReady(provider, def, this.makeLogger('runtime'), readyOptions)

    const cache = scoped ? scoped.scope.providerServices : this.providerServices
    const key = JSON.stringify(scoped ? [providerName, serviceName] : [providerName, serviceName, snapshot.revision])
    const instance = await cachedTask(cache, key, async () => {
      const ctx = scoped
        ? (scoped.actorCtx ?? this.forWithActor(provider, scoped.scope))
        : this.forSnapshot(provider, snapshot, options)
      return factory(ctx)
    })
    assertLifecycleHealthy(providerName, strict)
    return instance
  }

  /**
   * 统一依赖解析循环：同时服务普通 `prepare()` 与工具调用 `InvocationScope`。
   * - 传入 `scope` 时：依赖 `core.commands` 的服务按调用身份独立构造，其余复用按版本共享的实例；
   * - 普通路径下：按 `skipActorScoped` 跳过需调用身份的服务，并用 `inResolve` + 依赖图打破真实环。
   */
  private async resolveDependencies(
    plugin: RegisteredPlugin,
    snapshot: Snapshot,
    options: PrepareOptions,
    scope?: InvocationScope,
  ): Promise<{ services: Map<string, unknown>; unavailable: Map<string, string> }> {
    const depends = plugin.manifest.depends ?? {}
    const self = plugin.manifest.name
    const strict = options.strict ?? false
    const branchOptions = scope ? options : withAncestor(options, self)
    const services = scope ? scope.services : new Map<string, unknown>()
    const unavailable = scope ? scope.unavailable : new Map<string, string>()
    const rev = this.cacheFor(snapshot.revision)

    for (const { service, provider } of this.serviceClosure(Object.keys(depends), snapshot)) {
      const providerName = provider.manifest.name
      const actorScoped = this.dependsOnCoreCommands(provider, snapshot)

      if (!scope && options.skipActorScoped && actorScoped) {
        unavailable.set(service, '需在工具调用身份上下文中解析')
        continue
      }

      try {
        const failedReason =
          options.failedProviders?.get(providerName) ?? (strict ? lifecycleFailure(providerName) : undefined)
        if (failedReason !== undefined) throw new Error(failedReason)

        // 仅当 service 正在解析且沿依赖图能回到当前插件时跳过，打破环依赖死锁；无环并发请求照常等待共享任务
        if (
          !scope &&
          (this.inResolve.get(service) ?? 0) > 0 &&
          this.anyReachablePlugin(provider, snapshot, (p) => p.manifest.name === self)
        ) {
          continue
        }

        if (!(snapshot.plugins[providerName]?.enabled ?? true)) {
          throw new Error(`服务 ${service} 的提供者 ${providerName} 未启用`)
        }
        if (scope && actorScoped) {
          services.set(service, await this.getOrCreateService(provider, service, snapshot, branchOptions, { scope }))
          continue
        }
        const cached = rev.services.get(service)
        if (cached && cached.owner === providerName && (!strict || !lifecycleFailure(providerName))) {
          services.set(service, cached.value)
          continue
        }
        this.inResolve.set(service, (this.inResolve.get(service) ?? 0) + 1)
        try {
          const instance = await this.getOrCreateService(provider, service, snapshot, branchOptions)
          rev.services.set(service, { owner: providerName, value: instance })
          rev.unavailable.delete(service)
          services.set(service, instance)
        } finally {
          const remaining = (this.inResolve.get(service) ?? 1) - 1
          if (remaining > 0) this.inResolve.set(service, remaining)
          else this.inResolve.delete(service)
        }
      } catch (err) {
        const reason = errorMessage(err)
        if (!scope) rev.unavailable.set(service, reason)
        unavailable.set(service, reason)
        if (isRequiredDirectDep(depends, service)) throw err
      }
    }
    return { services, unavailable }
  }

  /**
   * 解析插件声明依赖的服务（含提供者递归依赖）。
   * 自己的必需依赖停用或加载失败时抛错；可选依赖与提供者的依赖不抛，调用 ctx.service() 时再如实报。
   */
  async prepare(plugin: RegisteredPlugin, options: PrepareOptions = {}): Promise<PluginContext<unknown>> {
    const snapshot = options.snapshot ?? this.options.snapshot
    const { services, unavailable } = await this.resolveDependencies(plugin, snapshot, options)
    if (!options.snapshot && !options.strict && !options.skipActorScoped && !options.failedProviders?.size) {
      const base = this.baseEntry(plugin)
      if (base.snapshot === snapshot) return base.ctx
    }
    return this.deriveContext(plugin, snapshot, {
      services,
      unavailable,
      failedProviders: options.failedProviders,
      fallbackToRevision: true,
      strict: options.strict,
    })
  }

  // --- 工具调用准备与服务绑定解析 ---

  private async buildInvocationScope(
    plugin: RegisteredPlugin,
    actor: ToolActor,
    snapshot: Snapshot,
    failedProviders: ReadonlyMap<string, string> = new Map(),
  ): Promise<InvocationScope> {
    const scope: InvocationScope = {
      actor,
      snapshot,
      failedProviders,
      services: new Map(),
      unavailable: new Map(),
      providerServices: new Map(),
    }
    await this.resolveDependencies(plugin, snapshot, toolPrepareOptions(snapshot, failedProviders), scope)
    return scope
  }

  /** 供 ToolRegistryHost 解析服务绑定工具：普通服务共享实例，依赖 `core.commands` 的按调用身份独立构造。 */
  private async resolveToolService(
    provider: RegisteredPlugin,
    serviceName: string,
    actor?: ToolActor,
    actorCtx?: PluginContext<unknown>,
  ): Promise<unknown> {
    const scope = actorCtx ? this.invocationScopes.get(actorCtx) : undefined
    const snapshot = scope?.snapshot ?? this.options.snapshot
    if (actor && this.dependsOnCoreCommands(provider, snapshot)) {
      const activeScope = scope ?? (await this.buildInvocationScope(provider, actor, snapshot))
      return this.getOrCreateService(provider, serviceName, snapshot, {}, { scope: activeScope, actorCtx })
    }
    return this.getOrCreateService(
      provider,
      serviceName,
      snapshot,
      scope ? toolPrepareOptions(scope.snapshot, scope.failedProviders) : {},
    )
  }

  private async prepareToolProvider(plugin: RegisteredPlugin, actor: ToolActor) {
    // 锁定本次调用的 snapshot，避免并发 refreshSnapshot() 导致 Pass 1 与 Pass 2 选出不同服务提供者
    const snapshot = this.options.snapshot
    const seen = new Set<string>()
    const failedProviders = new Map<string, string>()
    const prepareOptions = toolPrepareOptions(snapshot, failedProviders)
    const toolLogger = this.makeLogger('tools')
    let rootDef: PluginDefinition<unknown> | undefined

    const visit = async (current: RegisteredPlugin): Promise<void> => {
      const name = current.manifest.name
      if (seen.has(name)) {
        const failure = failedProviders.get(name)
        if (failure) throw new Error(failure)
        return
      }
      seen.add(name)
      try {
        if (snapshot.plugins[name]?.enabled === false) throw new Error(`插件 ${name} 未启用`)
        for (const [depService, range] of Object.entries(current.manifest.depends ?? {})) {
          if (isCoreService(depService)) continue
          try {
            const dependency = this.resolveProvider(depService, snapshot)
            if (!dependency) throw new Error(`服务 ${depService} 没有提供者`)
            await visit(dependency)
          } catch (error) {
            if (!isOptionalDependency(range)) throw error
          }
        }
        const def = await current.load()
        if (!def) throw new Error(`插件 ${name} 加载失败`)
        if (name === plugin.manifest.name) rootDef = def
        await this.ensureReady(current, def, toolLogger, prepareOptions)
        await this.resolveDependencies(current, snapshot, prepareOptions)
      } catch (error) {
        failedProviders.set(name, errorMessage(error))
        throw error
      }
    }

    await visit(plugin)
    const scope = await this.buildInvocationScope(plugin, actor, snapshot, failedProviders)
    return { def: rootDef!, ctx: this.forWithActor(plugin, scope) }
  }
}
