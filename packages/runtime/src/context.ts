import { CORE_COMMANDS_SERVICE, CORE_TOOLS_SERVICE } from '@qqbot/sdk'
import type {
  BotApi,
  CoreCommandsService,
  Logger,
  PluginContext,
  PluginDefinition,
  ScopedDB,
  ScopedKV,
  ScopedR2,
  StoredObject,
  Session,
  ToolActor,
} from '@qqbot/sdk'
import { botAdminsOf } from './botAdmins.js'
import { createCommandCatalog } from './commandCatalog.js'
import { withConfigDefaults } from './configSchema.js'
import { createLogger } from './logger.js'
import { createScopedDurable } from './durable.js'
import { createScopedDB, createScopedKV, createScopedR2 } from './scoped.js'
import type { PluginRegistry, RegisteredPlugin } from './registry.js'
import { isOptionalDependency, providerFor } from './services.js'
import { scopeSql, tablePrefix } from './sqlScope.js'
import type { RuntimeEnv, Snapshot } from './types.js'
import { ToolRegistryHost } from './toolRegistry.js'
import { ensureReady as runEnsureReady, lifecycleFailure } from './lifecycle.js'

export interface ContextFactoryOptions {
  env: RuntimeEnv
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
}

function isCoreService(name: string): boolean {
  return name === CORE_TOOLS_SERVICE || name === CORE_COMMANDS_SERVICE
}

export interface PrepareOptions {
  skipActorScoped?: boolean
  snapshot?: Snapshot
  failedProviders?: ReadonlyMap<string, string>
  strict?: boolean
  /** 内部使用：当前调用链上已进入 prepare / ensureReady 的插件名集合，避免并发兄弟分支误判成环 */
  ancestors?: ReadonlySet<string>
}

function withAncestor(options: PrepareOptions | undefined, name: string): PrepareOptions {
  const ancestors = new Set<string>(options?.ancestors)
  ancestors.add(name)
  return options ? { ...options, ancestors } : { ancestors }
}

interface RevisionCache {
  services: Map<string, unknown>
  owners: Map<string, string>
  /** 解析失败的服务及原因：可选依赖吞掉了错误，插件调用 ctx.service() 时再如实报出来 */
  unavailable: Map<string, string>
}

interface InvocationScope {
  snapshot: Snapshot
  failedProviders: ReadonlyMap<string, string>
  services: Map<string, unknown>
  unavailable: Map<string, string>
  /** 本次工具调用内的 (provider, service) 实例缓存，防止依赖成环时重复实例化 */
  providerServices: Map<string, Promise<unknown>>
}

/**
 * 一次请求内为各插件构造上下文。
 * `ctx.service()` 是同步的，所以调用处理器前需先 `await prepare(plugin)` 解析其 depends 中的服务。
 */
export class ContextFactory {
  private readonly contexts = new Map<string, PluginContext<unknown>>()
  private readonly contextSnapshots = new Map<string, Snapshot>()
  private readonly revisions = new Map<number, RevisionCache>()
  private readonly providerServices = new Map<string, Promise<unknown>>()
  private readonly pending = new Map<string, Promise<{ resolved: boolean; value?: unknown }>>()
  /** 正在解析的服务引用计数（单次请求内用于配合环检测打破 A ↔ B 自/互等死锁，并避免并发 strict/non-strict 提前清除） */
  private readonly inResolve = new Map<string, number>()
  /** 正在执行 ensureReady() 的服务提供者（配合调用链 ancestors 与依赖图检测，只打破真正成环的递归） */
  private readonly inEnsureReady = new Set<string>()
  /** 本次请求内进行中的生命周期任务，避免同一提供者在单次请求内被并发重复跑 onInstall / onBoot */
  private readonly readyTasks = new Map<string, Promise<void>>()
  /** 每个 per-invocation 工具上下文关联的服务作用域（不可被插件直接访问） */
  private readonly invocationScopes = new WeakMap<PluginContext<unknown>, InvocationScope>()
  private actor?: ToolActor
  readonly tools: ToolRegistryHost
  readonly commands: CoreCommandsService

  constructor(private readonly options: ContextFactoryOptions) {
    this.tools = new ToolRegistryHost({
      ...options,
      waitUntil: p => options.execCtx.waitUntil(p),
      ...(options.refreshSnapshot
        ? {
            refreshSnapshot: async () => {
              options.snapshot = await options.refreshSnapshot!()
              return options.snapshot
            },
          }
        : {}),
      actor: () => this.actor,
      prepare: (plugin, actor) => this.prepareToolProvider(plugin, actor),
      service: (plugin, name, actor, ctx) => this.resolveProviderService(plugin, name, actor, ctx),
    })
    this.commands = createCommandCatalog({
      registry: options.registry,
      snapshot: () => this.options.snapshot,
      commandPrefixes: () => this.options.commandPrefixes ?? ['/'],
      actor: () => this.actor,
    })
  }

  /** 仅由事件分发器调用；插件拿到的 ctx 不暴露身份设置入口。 */
  bindSession(session: Session): void {
    this.actor = {
      userId: session.userId,
      scene: session.scene,
      targetId: session.targetId,
      memberRole: session.memberRole,
      isBotAdmin: session.isBotAdmin,
    }
  }

  private createCommands(lockedSnapshot?: Snapshot, actorOverride?: ToolActor): CoreCommandsService {
    const frozenActor = actorOverride ? Object.freeze({ ...actorOverride }) : undefined
    return createCommandCatalog({
      registry: this.options.registry,
      snapshot: () => lockedSnapshot ?? this.options.snapshot,
      commandPrefixes: () => this.options.commandPrefixes ?? ['/'],
      actor: () => (frozenActor ?? this.actor),
    })
  }

  private resolvePluginConfig(plugin: RegisteredPlugin, snapshot: Snapshot): unknown {
    const { name, defaultConfig, configSchema } = plugin.manifest
    return (
      withConfigDefaults(snapshot.plugins[name]?.config, defaultConfig, configSchema) ??
      defaultConfig ??
      {}
    )
  }

  /** 判断插件是否直接或经由所依赖的服务间接依赖 `core.commands`（用于按工具调用身份隔离服务实例）。 */
  private dependsOnCoreCommands(
    plugin: RegisteredPlugin,
    snapshot: Snapshot = this.options.snapshot,
    visited = new Set<string>(),
  ): boolean {
    const name = plugin.manifest.name
    if (visited.has(name)) return false
    visited.add(name)
    const depends = plugin.manifest.depends ?? {}
    if (Object.hasOwn(depends, CORE_COMMANDS_SERVICE)) return true
    for (const serviceName of Object.keys(depends)) {
      if (isCoreService(serviceName)) continue
      const providerName = providerFor(this.options.registry, snapshot, serviceName)
      const provider = providerName ? this.options.registry.get(providerName) : undefined
      if (provider && this.dependsOnCoreCommands(provider, snapshot, visited)) return true
    }
    return false
  }

  private cacheFor(revision: number): RevisionCache {
    let cache = this.revisions.get(revision)
    if (!cache) {
      cache = { services: new Map(), owners: new Map(), unavailable: new Map() }
      this.revisions.set(revision, cache)
    }
    return cache
  }

  private lookupRevisionService(
    pluginName: string,
    serviceName: string,
    snapshot: Snapshot,
    failedProviders?: ReadonlyMap<string, string>,
  ): unknown {
    const rev = this.cacheFor(snapshot.revision)
    const owner = providerFor(this.options.registry, snapshot, serviceName)
    if (owner && failedProviders?.has(owner)) {
      throw new Error(`服务 ${serviceName} 不可用：${failedProviders.get(owner)}`)
    }
    if (rev.services.has(serviceName) && (!owner || rev.owners.get(serviceName) === owner)) {
      return rev.services.get(serviceName)
    }
    const reason = rev.unavailable.get(serviceName)
    throw new Error(
      reason
        ? `服务 ${serviceName} 不可用：${reason}`
        : `服务 ${serviceName} 没有提供者（插件 ${pluginName}）`,
    )
  }

  private deriveContext(
    plugin: RegisteredPlugin,
    snapshot: Snapshot,
    commands: CoreCommandsService,
    lookup: (serviceName: string) => unknown,
  ): PluginContext<unknown> {
    const base = this.for(plugin)
    const { name, depends = {} } = plugin.manifest
    return {
      ...base,
      botAdmins: botAdminsOf(snapshot),
      config: this.resolvePluginConfig(plugin, snapshot),
      service: <T>(serviceName: string): T => {
        if (!Object.hasOwn(depends, serviceName)) {
          throw new Error(`插件 ${name} 没有在 depends 中声明服务 ${serviceName}`)
        }
        if (serviceName === CORE_TOOLS_SERVICE) return base.service<T>(serviceName)
        if (serviceName === CORE_COMMANDS_SERVICE) return commands as T
        return lookup(serviceName) as T
      },
    }
  }

  /** 为工具调用构造轻量 per-invocation 上下文：透传已核验的 ticket.actor，并按最新快照重算 botAdmins 与 config。 */
  private forWithActor(
    plugin: RegisteredPlugin,
    actor: ToolActor,
    scope?: InvocationScope,
  ): PluginContext<unknown> {
    const base = this.for(plugin)
    const activeSnapshot = scope?.snapshot ?? this.options.snapshot
    const ctx = this.deriveContext(
      plugin,
      activeSnapshot,
      this.createCommands(scope?.snapshot, actor),
      (serviceName) => {
        if (!scope) return base.service(serviceName)
        if (scope.services.has(serviceName)) return scope.services.get(serviceName)
        if (scope.unavailable.has(serviceName)) {
          throw new Error(`服务 ${serviceName} 不可用：${scope.unavailable.get(serviceName)}`)
        }
        throw new Error(`服务 ${serviceName} 没有提供者（插件 ${plugin.manifest.name}）`)
      },
    )
    if (scope) this.invocationScopes.set(ctx, scope)
    return ctx
  }

  /** 按指定快照构造非 actor 作用域上下文；未锁定且快照与当前 base 一致、无失败提供者覆盖时直接复用 base。 */
  private forSnapshot(
    plugin: RegisteredPlugin,
    snapshot: Snapshot,
    failedProviders?: ReadonlyMap<string, string>,
    locked = false,
  ): PluginContext<unknown> {
    const base = this.for(plugin)
    const name = plugin.manifest.name
    if (
      !locked &&
      this.contextSnapshots.get(name) === snapshot &&
      this.options.snapshot === snapshot &&
      !failedProviders?.size
    ) {
      return base
    }
    return this.deriveContext(plugin, snapshot, this.createCommands(snapshot), (serviceName) =>
      this.lookupRevisionService(name, serviceName, snapshot, failedProviders),
    )
  }

  private instantiateScopedService(
    provider: RegisteredPlugin,
    serviceName: string,
    actor: ToolActor,
    scope: InvocationScope,
    actorCtx?: PluginContext<unknown>,
  ): Promise<unknown> {
    const key = JSON.stringify([provider.manifest.name, serviceName])
    let task = scope.providerServices.get(key)
    if (!task) {
      task = (async () => {
        const def = await provider.load()
        const factory = def?.services?.[serviceName]
        if (typeof factory !== 'function') {
          throw new Error(`插件 ${provider.manifest.name} 未提供服务 ${serviceName}`)
        }
        await this.ensureProviderReady(provider, def!, {
          strict: true,
          snapshot: scope.snapshot,
          failedProviders: scope.failedProviders,
          skipActorScoped: true,
        })
        return factory(actorCtx ?? this.forWithActor(provider, actor, scope))
      })()
      task.catch(() => {
        if (scope.providerServices.get(key) === task) scope.providerServices.delete(key)
      })
      scope.providerServices.set(key, task)
    }
    return task
  }

  /**
   * 基于本次工具调用锁定的 snapshot 解析全部上游服务：
   * - 依赖 `core.commands` 的服务按调用身份独立构造并缓存在本调用 scope 内（成环时不重复构造）；
   * - 非 actor 依赖的普通服务复用 `(provider, service)` 共享实例并写入本调用 scope，避免 Pass 1 / Pass 2 快照切换竞争；
   * - 生命周期失败的可选依赖记为不可用，绝不再实例化。
   */
  private async resolveInvocationScope(
    plugin: RegisteredPlugin,
    actor: ToolActor,
    snapshot: Snapshot,
    failedProviders: ReadonlyMap<string, string>,
  ): Promise<InvocationScope> {
    const scope: InvocationScope = {
      snapshot,
      failedProviders,
      services: new Map(),
      unavailable: new Map(),
      providerServices: new Map(),
    }
    const depends = plugin.manifest.depends ?? {}
    for (const serviceName of this.closure(Object.keys(depends), snapshot)) {
      const providerName = providerFor(this.options.registry, snapshot, serviceName)
      const depProvider = providerName ? this.options.registry.get(providerName) : undefined
      if (!depProvider) continue
      try {
        const failedReason = failedProviders.get(providerName!) ?? lifecycleFailure(providerName!)
        if (failedReason) {
          throw new Error(failedReason)
        }
        if (!(snapshot.plugins[providerName!]?.enabled ?? true)) {
          throw new Error(`服务 ${serviceName} 的提供者 ${providerName} 未启用`)
        }
        if (this.dependsOnCoreCommands(depProvider, snapshot)) {
          const instance = await this.instantiateScopedService(depProvider, serviceName, actor, scope)
          scope.services.set(serviceName, instance)
        } else {
          const instance = await this.resolveProviderService(
            depProvider,
            serviceName,
            undefined,
            undefined,
            { strict: true, snapshot, failedProviders, skipActorScoped: true },
          )
          scope.services.set(serviceName, instance)
        }
      } catch (err) {
        scope.unavailable.set(serviceName, err instanceof Error ? err.message : String(err))
        if (Object.hasOwn(depends, serviceName) && !isOptionalDependency(depends[serviceName])) {
          throw err
        }
      }
    }
    return scope
  }

  private async prepareToolProvider(plugin: RegisteredPlugin, actor: ToolActor) {
    // 锁定本次调用的 snapshot，避免并发 refreshSnapshot() 导致 Pass 1 与 Pass 2 选出不同服务提供者
    const snapshot = this.options.snapshot
    const seen = new Set<string>()
    const failedProviders = new Map<string, string>()
    const prepareOptions: PrepareOptions = {
      skipActorScoped: true,
      snapshot,
      failedProviders,
      strict: true,
    }

    const visit = async (current: RegisteredPlugin): Promise<void> => {
      const name = current.manifest.name
      if (seen.has(name)) {
        const failure = failedProviders.get(name)
        if (failure) throw new Error(failure)
        return
      }
      seen.add(name)
      try {
        if (snapshot.plugins[name]?.enabled === false) {
          throw new Error(`插件 ${name} 未启用`)
        }
        for (const [depService, range] of Object.entries(current.manifest.depends ?? {})) {
          if (isCoreService(depService)) continue
          try {
            const owner = providerFor(this.options.registry, snapshot, depService)
            const dependency = owner ? this.options.registry.get(owner) : undefined
            if (!dependency) throw new Error(`服务 ${depService} 没有提供者`)
            await visit(dependency)
          } catch (error) {
            if (!isOptionalDependency(range)) throw error
          }
        }
        const def = await current.load()
        if (!def) throw new Error(`插件 ${name} 加载失败`)
        await this.ensureReady(current, def, createLogger('tools'), prepareOptions)
        await this.prepare(current, prepareOptions)
      } catch (error) {
        failedProviders.set(name, error instanceof Error ? error.message : String(error))
        throw error
      }
    }

    await visit(plugin)
    const def = await plugin.load()
    if (!def) throw new Error(`插件 ${plugin.manifest.name} 加载失败`)
    const scope = await this.resolveInvocationScope(plugin, actor, snapshot, failedProviders)
    return { def, ctx: this.forWithActor(plugin, actor, scope) }
  }

  for(plugin: RegisteredPlugin): PluginContext<unknown> {
    const { name, version } = plugin.manifest
    const existing = this.contexts.get(name)
    if (existing) return existing

    const { env, execCtx, snapshot } = this.options
    const coreTools = this.tools.for(name)
    const ctx: PluginContext<unknown> = {
      plugin: { name, version },
      botId: this.options.botId,
      ...(this.options.publicUrl ? { publicUrl: this.options.publicUrl } : {}),
      botAdmins: botAdminsOf(snapshot),
      config: this.resolvePluginConfig(plugin, snapshot),
      logger: createLogger(`plugin:${name}`),
      kv: createScopedKV(env.KV, name),
      db: createScopedDB(env.DB, name),
      r2: createScopedR2(env.R2, name),
      ...(env.IMAGES ? { images: env.IMAGES } : {}),
      ...(env.BROWSER ? { browser: env.BROWSER } : {}),
      ...(env.EMAIL ? { email: env.EMAIL } : {}),
      ...(env.AI ? { ai: env.AI } : {}),
      api: this.options.api,
      durable: createScopedDurable(env, name, plugin.manifest.durableObjects),
      service: <T>(serviceName: string): T => {
        // 只认自己声明过的：服务表是整个请求共用的，不查的话别的插件先解析过，没声明的也能拿到——
        // 能不能用取决于谁先跑，依赖关系也不在清单里
        if (!Object.hasOwn(plugin.manifest.depends ?? {}, serviceName)) {
          throw new Error(`插件 ${name} 没有在 depends 中声明服务 ${serviceName}`)
        }
        if (serviceName === CORE_TOOLS_SERVICE) return coreTools as T
        if (serviceName === CORE_COMMANDS_SERVICE) return this.commands as T
        const rev = this.cacheFor(this.options.snapshot.revision)
        if (!rev.services.has(serviceName)) {
          const reason = rev.unavailable.get(serviceName)
          throw new Error(
            reason
              ? `服务 ${serviceName} 不可用：${reason}`
              : `服务 ${serviceName} 没有提供者（插件 ${name}）`,
          )
        }
        return rev.services.get(serviceName) as T
      },
      waitUntil: p => execCtx.waitUntil(p),
    }
    this.contexts.set(name, ctx)
    this.contextSnapshots.set(name, snapshot)
    return ctx
  }

  /**
   * 解析插件声明依赖的服务，连同提供者自己依赖的（服务对象里调 ctx.service() 取它的依赖时，得已经在服务表里；
   * 以前只有提供者带 onBoot / onInstall 钩子时才顺带解析了，链式依赖能不能用全看运气）。
   *
   * 自己的必需依赖停用或加载失败时抛出可读错误；可选依赖、提供者的依赖不抛，调用时 ctx.service() 再如实报。
   * 没有提供者的不在这里报：安装时拦过了，真走到这一步（提供者被卸载）由 ctx.service() 报
   */
  async prepare(
    plugin: RegisteredPlugin,
    options?: PrepareOptions,
  ): Promise<PluginContext<unknown>> {
    const snapshot = options?.snapshot ?? this.options.snapshot
    const strict = options?.strict ?? false
    const depends = plugin.manifest.depends ?? {}
    const self = plugin.manifest.name
    const branchOptions = withAncestor(options, self)
    const scopedServices = options?.snapshot ? new Map<string, unknown>() : undefined
    const scopedUnavailable = options?.snapshot ? new Map<string, string>() : undefined
    const skippedActorScoped = options?.snapshot ? new Set<string>() : undefined
    const rev = this.cacheFor(snapshot.revision)

    for (const service of this.closure(Object.keys(depends), snapshot)) {
      const owner = providerFor(this.options.registry, snapshot, service)
      const depProvider = owner ? this.options.registry.get(owner) : undefined
      if (options?.skipActorScoped && depProvider && this.dependsOnCoreCommands(depProvider, snapshot)) {
        skippedActorScoped?.add(service)
        continue
      }
      if (owner && options?.failedProviders?.has(owner)) {
        const reason = options.failedProviders.get(owner)!
        rev.unavailable.set(service, reason)
        scopedUnavailable?.set(service, reason)
        if (Object.hasOwn(depends, service) && !isOptionalDependency(depends[service])) {
          throw new Error(reason)
        }
        continue
      }
      // 只有当 service 正在解析且沿依赖图能回到当前插件时才跳过，打破环依赖死锁；
      // 无环的并发请求仍正常 await this.pending 里的任务，保证拿到完整初始化后的服务。
      if ((this.inResolve.get(service) ?? 0) > 0 && this.reachesPlugin(service, self, snapshot)) continue
      try {
        const resolved = await this.resolveService(service, snapshot, strict, branchOptions)
        if (resolved.resolved) {
          scopedServices?.set(service, resolved.value)
        }
      } catch (err) {
        scopedUnavailable?.set(service, err instanceof Error ? err.message : String(err))
        if (Object.hasOwn(depends, service) && !isOptionalDependency(depends[service])) throw err
      }
    }
    if (!options?.snapshot) return this.for(plugin)
    return this.deriveContext(plugin, snapshot, this.createCommands(snapshot), (serviceName) => {
      if (scopedServices?.has(serviceName)) return scopedServices.get(serviceName)
      if (scopedUnavailable?.has(serviceName)) {
        throw new Error(`服务 ${serviceName} 不可用：${scopedUnavailable.get(serviceName)}`)
      }
      if (skippedActorScoped?.has(serviceName)) {
        throw new Error(`服务 ${serviceName} 不可用：需在工具调用身份上下文中解析`)
      }
      return this.lookupRevisionService(self, serviceName, snapshot)
    })
  }

  /** 判断从 fromPlugin 沿其 depends 指向的提供者是否能到达 targets 中的任一插件（检测依赖环） */
  private pluginReachesAny(
    fromPlugin: string,
    targets: ReadonlySet<string>,
    snapshot: Snapshot,
  ): boolean {
    if (targets.size === 0) return false
    if (targets.has(fromPlugin)) return true
    const { registry } = this.options
    const visited = new Set<string>([fromPlugin])
    const stack = [fromPlugin]
    while (stack.length) {
      const current = stack.pop()!
      for (const dep of Object.keys(registry.get(current)?.manifest.depends ?? {})) {
        if (isCoreService(dep)) continue
        const owner = providerFor(registry, snapshot, dep)
        if (!owner || visited.has(owner)) continue
        if (targets.has(owner)) return true
        visited.add(owner)
        stack.push(owner)
      }
    }
    return false
  }

  /** 判断从 serviceName 沿提供者及其 depends 出发是否能到达 targetPlugin（即存在依赖环） */
  private reachesPlugin(
    serviceName: string,
    targetPlugin: string,
    snapshot: Snapshot = this.options.snapshot,
  ): boolean {
    const owner = providerFor(this.options.registry, snapshot, serviceName)
    return Boolean(owner && this.pluginReachesAny(owner, new Set([targetPlugin]), snapshot))
  }

  /**
   * 这些服务及其提供者（递归）依赖的服务，依赖在前：提供者的工厂里立即取依赖也拿得到。
   * 有环时不会卡住——每个服务只进一次，解析也不等别的服务（resolveService 只加载自己的提供者）
   */
  private closure(services: string[], snapshot: Snapshot = this.options.snapshot): string[] {
    const { registry } = this.options
    const order: string[] = []
    const seen = new Set<string>()
    const visit = (service: string) => {
      if (seen.has(service) || isCoreService(service)) return
      seen.add(service)
      const provider = providerFor(registry, snapshot, service)
      if (!provider) return
      for (const dep of Object.keys(registry.get(provider)?.manifest.depends ?? {})) visit(dep)
      order.push(service)
    }
    services.forEach(visit)
    return order
  }

  private resolveService(
    serviceName: string,
    snapshot: Snapshot = this.options.snapshot,
    strict = false,
    options?: PrepareOptions,
  ): Promise<{ resolved: boolean; value?: unknown }> {
    const providerName = providerFor(this.options.registry, snapshot, serviceName)
    if (!providerName) return Promise.resolve({ resolved: false })
    const provider = this.options.registry.get(providerName)
    if (!provider) return Promise.resolve({ resolved: false })

    const rev = this.cacheFor(snapshot.revision)
    const enabled = snapshot.plugins[providerName]?.enabled ?? true
    if (
      enabled &&
      rev.services.has(serviceName) &&
      rev.owners.get(serviceName) === providerName &&
      (!strict || !lifecycleFailure(providerName))
    ) {
      return Promise.resolve({ resolved: true, value: rev.services.get(serviceName) })
    }
    const pendingKey = JSON.stringify([providerName, serviceName, strict, snapshot.revision])
    let task = this.pending.get(pendingKey)
    if (task) return task

    this.inResolve.set(serviceName, (this.inResolve.get(serviceName) ?? 0) + 1)
    const providerPrepareOptions: PrepareOptions | boolean = options
      ? { ...options, strict }
      : strict
    task = (async () => {
      if (!enabled) {
        throw new Error(`服务 ${serviceName} 的提供者 ${providerName} 未启用`)
      }
      const instance = await this.resolveProviderService(
        provider,
        serviceName,
        undefined,
        undefined,
        providerPrepareOptions,
      )
      rev.services.set(serviceName, instance)
      rev.owners.set(serviceName, providerName)
      rev.unavailable.delete(serviceName)
      return { resolved: true, value: instance }
    })()
      .catch((err: unknown) => {
        rev.unavailable.set(serviceName, err instanceof Error ? err.message : String(err))
        throw err
      })
      .finally(() => {
        const remaining = (this.inResolve.get(serviceName) ?? 1) - 1
        if (remaining > 0) this.inResolve.set(serviceName, remaining)
        else this.inResolve.delete(serviceName)
        if (this.pending.get(pendingKey) === task) this.pending.delete(pendingKey)
      })
    this.pending.set(pendingKey, task)
    return task
  }

  /** 本次请求内去重执行插件生命周期钩子，避免分发预热与按需服务解析并发重入同一提供者的 onInstall / onBoot。 */
  async ensureReady(
    plugin: RegisteredPlugin,
    def: PluginDefinition<unknown>,
    logger: Logger,
    strictOrOptions: boolean | PrepareOptions = false,
  ): Promise<void> {
    const baseOptions: PrepareOptions =
      typeof strictOrOptions === 'boolean' ? { strict: strictOrOptions } : strictOrOptions
    const strict = baseOptions.strict ?? false
    const snapshot = baseOptions.snapshot ?? this.options.snapshot
    const ancestors = baseOptions.ancestors
    const name = plugin.manifest.name

    // 真正成环（当前调用链已有 name，或正在就绪的 name 沿依赖图能回到当前调用链任一祖先）时跳过等待以打破死锁；
    // 无环的并发兄弟分支则一律复用并等待同一个 readyTasks 任务，绝不绕过尚未完成的 onInstall / onBoot。
    if (
      ancestors?.has(name) ||
      (this.inEnsureReady.has(name) && ancestors && this.pluginReachesAny(name, ancestors, snapshot))
    ) {
      if (strict) {
        const failure = lifecycleFailure(name)
        if (failure) throw new Error(failure)
      }
      return
    }

    let task = this.readyTasks.get(name)
    if (!task) {
      this.inEnsureReady.add(name)
      const nextOptions = withAncestor(baseOptions, name)
      task = runEnsureReady(
        plugin,
        def,
        this.options.env,
        this,
        logger,
        nextOptions,
      ).finally(() => {
        this.inEnsureReady.delete(name)
        if (this.readyTasks.get(name) === task) this.readyTasks.delete(name)
      })
      this.readyTasks.set(name, task)
    }
    try {
      await task
    } catch (err) {
      // 若是并发 strict 分支抛出了已记录的钩子失败，非 strict 调用方照旧只记日志不抛错；
      // 真正的 KV 读失败等未记录为 lifecycleFailure 的异常照常上抛。
      if (strict || !lifecycleFailure(name)) throw err
    }
    if (strict) {
      const failure = lifecycleFailure(name)
      if (failure) throw new Error(failure)
    }
  }

  private ensureProviderReady(
    provider: RegisteredPlugin,
    def: PluginDefinition<unknown>,
    strictOrOptions: boolean | PrepareOptions = false,
  ): Promise<void> {
    return this.ensureReady(provider, def, createLogger('runtime'), strictOrOptions)
  }

  /** 普通服务与工具绑定共享实例；同名服务的不同提供者各自缓存。依赖 `core.commands` 的工具服务按调用身份独立构造，避免串用旧 actor。 */
  private resolveProviderService(
    provider: RegisteredPlugin,
    serviceName: string,
    actor?: ToolActor,
    actorCtx?: PluginContext<unknown>,
    strictOrOptions: boolean | PrepareOptions = false,
  ): Promise<unknown> {
    const scope = actorCtx ? this.invocationScopes.get(actorCtx) : undefined
    const prepareOptions: PrepareOptions | boolean =
      typeof strictOrOptions === 'boolean'
        ? scope
          ? {
              strict: strictOrOptions,
              snapshot: scope.snapshot,
              failedProviders: scope.failedProviders,
              skipActorScoped: true,
            }
          : strictOrOptions
        : {
            ...strictOrOptions,
            ...(scope && !strictOrOptions.snapshot ? { snapshot: scope.snapshot } : {}),
            ...(scope && !strictOrOptions.failedProviders
              ? { failedProviders: scope.failedProviders }
              : {}),
          }
    const strict =
      typeof prepareOptions === 'boolean' ? prepareOptions : (prepareOptions.strict ?? false)
    const snapshot =
      (typeof prepareOptions === 'boolean' ? undefined : prepareOptions.snapshot) ??
      this.options.snapshot
    if (actor && this.dependsOnCoreCommands(provider, snapshot)) {
      if (scope) {
        return this.instantiateScopedService(provider, serviceName, actor, scope, actorCtx)
      }
      return (async () => {
        const def = await provider.load()
        const factory = def?.services?.[serviceName]
        if (typeof factory !== 'function') {
          throw new Error(`插件 ${provider.manifest.name} 未提供服务 ${serviceName}`)
        }
        await this.ensureProviderReady(provider, def!, {
          ...(typeof prepareOptions === 'boolean' ? {} : prepareOptions),
          strict: true,
          snapshot,
          skipActorScoped: true,
        })
        if (actorCtx) return factory(actorCtx)
        const fallbackScope = await this.resolveInvocationScope(
          provider,
          actor,
          snapshot,
          new Map(),
        )
        return this.instantiateScopedService(provider, serviceName, actor, fallbackScope)
      })()
    }
    const key = JSON.stringify([provider.manifest.name, serviceName, snapshot.revision])
    if (strict) {
      const failure = lifecycleFailure(provider.manifest.name)
      if (failure) return Promise.reject(new Error(failure))
    }
    let task = this.providerServices.get(key)
    if (!task) {
      task = (async () => {
        const def = await provider.load()
        const factory = def?.services?.[serviceName]
        if (typeof factory !== 'function') {
          throw new Error(`插件 ${provider.manifest.name} 未提供服务 ${serviceName}`)
        }
        // 冷启动时 HTTP 路由与 Cron 直接调 ctx.service()，不会经过事件分发器的 providers 预热；
        // 在创建服务实例前先跑提供者的 onInstall / onBoot，避免首次访问撞 no such table。
        await this.ensureProviderReady(provider, def!, prepareOptions)
        const failedProviders =
          typeof prepareOptions === 'boolean' ? undefined : prepareOptions.failedProviders
        const locked = typeof prepareOptions !== 'boolean' && Boolean(prepareOptions.snapshot)
        return factory(this.forSnapshot(provider, snapshot, failedProviders, locked))
      })()
      task.catch(() => {
        if (this.providerServices.get(key) === task) this.providerServices.delete(key)
      })
      this.providerServices.set(key, task)
    }
    if (!strict) return task
    return task.then((instance) => {
      const failure = lifecycleFailure(provider.manifest.name)
      if (failure) throw new Error(failure)
      return instance
    })
  }
}
