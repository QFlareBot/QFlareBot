import { CORE_COMMANDS_SERVICE, CORE_TOOLS_SERVICE } from '@qqbot/sdk'
import type {
  BotApi,
  CoreCommandsService,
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
import { ensureReady, lifecycleFailure } from './lifecycle.js'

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
  private readonly services = new Map<string, unknown>()
  private readonly serviceOwners = new Map<string, string>()
  private readonly providerServices = new Map<string, Promise<unknown>>()
  private readonly pending = new Map<string, Promise<{ resolved: boolean; value?: unknown }>>()
  /** 正在解析的服务（单次请求内用于配合环检测打破 A ↔ B 自/互等死锁） */
  private readonly inResolve = new Set<string>()
  /** 正在执行 prepare() 的插件（防止生命周期钩子重入自己的 ensureReady） */
  private readonly preparing = new Set<string>()
  /** 正在执行 ensureReady() 的服务提供者（防止同请求递归重入） */
  private readonly inEnsureReady = new Set<string>()
  /** 本次请求内已启动的提供者生命周期任务，避免同一提供者提供多个服务时重复跑 */
  private readonly readyTasks = new Map<string, Promise<void>>()
  /** 解析失败的服务及原因：可选依赖吞掉了错误，插件调用 ctx.service() 时再如实报出来 */
  private readonly unavailable = new Map<string, string>()
  /** 每个 per-invocation 工具上下文关联的服务作用域（不可被插件直接访问） */
  private readonly invocationScopes = new WeakMap<PluginContext<unknown>, InvocationScope>()
  private actor?: ToolActor
  readonly tools: ToolRegistryHost
  readonly commands: CoreCommandsService

  constructor(private readonly options: ContextFactoryOptions) {
    this.tools = new ToolRegistryHost({
      ...options,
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

  private createCommandsForActor(actor: ToolActor, lockedSnapshot?: Snapshot): CoreCommandsService {
    const frozenActor = Object.freeze({ ...actor })
    return createCommandCatalog({
      registry: this.options.registry,
      snapshot: () => lockedSnapshot ?? this.options.snapshot,
      commandPrefixes: () => this.options.commandPrefixes ?? ['/'],
      actor: () => frozenActor,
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

  /** 为工具调用构造轻量 per-invocation 上下文：透传已核验的 ticket.actor，并按最新快照重算 botAdmins 与 config。 */
  private forWithActor(
    plugin: RegisteredPlugin,
    actor: ToolActor,
    scope?: InvocationScope,
  ): PluginContext<unknown> {
    const base = this.for(plugin)
    const activeSnapshot = scope?.snapshot ?? this.options.snapshot
    const commands = this.createCommandsForActor(actor, scope?.snapshot)
    const ctx: PluginContext<unknown> = {
      ...base,
      botAdmins: botAdminsOf(activeSnapshot),
      config: this.resolvePluginConfig(plugin, activeSnapshot),
      service: <T>(serviceName: string): T => {
        if (!Object.hasOwn(plugin.manifest.depends ?? {}, serviceName)) {
          throw new Error(`插件 ${plugin.manifest.name} 没有在 depends 中声明服务 ${serviceName}`)
        }
        if (serviceName === CORE_COMMANDS_SERVICE) return commands as T
        if (scope?.services.has(serviceName)) return scope.services.get(serviceName) as T
        if (scope?.unavailable.has(serviceName)) {
          throw new Error(`服务 ${serviceName} 不可用：${scope.unavailable.get(serviceName)}`)
        }
        return base.service<T>(serviceName)
      },
    }
    if (scope) this.invocationScopes.set(ctx, scope)
    return ctx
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
        await ensureReady(current, def, this.options.env, this, createLogger('tools'), prepareOptions)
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
        if (!this.services.has(serviceName)) {
          const reason = this.unavailable.get(serviceName)
          throw new Error(
            reason
              ? `服务 ${serviceName} 不可用：${reason}`
              : `服务 ${serviceName} 没有提供者（插件 ${name}）`,
          )
        }
        return this.services.get(serviceName) as T
      },
      waitUntil: p => execCtx.waitUntil(p),
    }
    this.contexts.set(name, ctx)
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
    const scopedServices = options?.snapshot ? new Map<string, unknown>() : undefined
    const scopedUnavailable = options?.snapshot ? new Map<string, string>() : undefined
    const entered = !this.preparing.has(self)
    if (entered) this.preparing.add(self)
    try {
      for (const service of this.closure(Object.keys(depends), snapshot)) {
        const owner = providerFor(this.options.registry, snapshot, service)
        const depProvider = owner ? this.options.registry.get(owner) : undefined
        if (options?.skipActorScoped && depProvider && this.dependsOnCoreCommands(depProvider, snapshot)) {
          continue
        }
        if (owner && options?.failedProviders?.has(owner)) {
          const reason = options.failedProviders.get(owner)!
          this.unavailable.set(service, reason)
          scopedUnavailable?.set(service, reason)
          if (Object.hasOwn(depends, service) && !isOptionalDependency(depends[service])) {
            throw new Error(reason)
          }
          continue
        }
        // 只有当 service 正在解析且沿依赖图能回到当前插件时才跳过，打破环依赖死锁；
        // 无环的并发请求仍正常 await this.pending 里的任务，保证拿到完整初始化后的服务。
        if (this.inResolve.has(service) && this.reachesPlugin(service, self, snapshot)) continue
        try {
          const resolved = await this.resolveService(service, snapshot, strict, options)
          if (resolved.resolved) {
            scopedServices?.set(service, resolved.value)
          }
        } catch (err) {
          scopedUnavailable?.set(service, err instanceof Error ? err.message : String(err))
          if (Object.hasOwn(depends, service) && !isOptionalDependency(depends[service])) throw err
        }
      }
      const base = this.for(plugin)
      if (!options?.snapshot) return base
      const commands = createCommandCatalog({
        registry: this.options.registry,
        snapshot: () => snapshot,
        commandPrefixes: () => this.options.commandPrefixes ?? ['/'],
        actor: () => this.actor,
      })
      return {
        ...base,
        botAdmins: botAdminsOf(snapshot),
        config: this.resolvePluginConfig(plugin, snapshot),
        service: <T>(serviceName: string): T => {
          if (!Object.hasOwn(depends, serviceName)) {
            throw new Error(`插件 ${self} 没有在 depends 中声明服务 ${serviceName}`)
          }
          if (serviceName === CORE_COMMANDS_SERVICE) return commands as T
          if (scopedServices?.has(serviceName)) return scopedServices.get(serviceName) as T
          if (scopedUnavailable?.has(serviceName)) {
            throw new Error(`服务 ${serviceName} 不可用：${scopedUnavailable.get(serviceName)}`)
          }
          return base.service<T>(serviceName)
        },
      }
    } finally {
      if (entered) this.preparing.delete(self)
    }
  }

  /** 判断从 serviceName 沿提供者及其 depends 出发是否能到达 targetPlugin（即存在依赖环） */
  private reachesPlugin(
    serviceName: string,
    targetPlugin: string,
    snapshot: Snapshot = this.options.snapshot,
  ): boolean {
    const { registry } = this.options
    const visited = new Set<string>()
    const walk = (service: string): boolean => {
      if (visited.has(service)) return false
      visited.add(service)
      const providerName = providerFor(registry, snapshot, service)
      if (!providerName) return false
      if (providerName === targetPlugin) return true
      for (const dep of Object.keys(registry.get(providerName)?.manifest.depends ?? {})) {
        if (walk(dep)) return true
      }
      return false
    }
    return walk(serviceName)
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

    const enabled = snapshot.plugins[providerName]?.enabled ?? true
    if (
      enabled &&
      this.services.has(serviceName) &&
      this.serviceOwners.get(serviceName) === providerName &&
      (!strict || !lifecycleFailure(providerName))
    ) {
      return Promise.resolve({ resolved: true, value: this.services.get(serviceName) })
    }
    const pendingKey = JSON.stringify([providerName, serviceName, strict])
    let task = this.pending.get(pendingKey)
    if (task) return task

    this.inResolve.add(serviceName)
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
      this.services.set(serviceName, instance)
      this.serviceOwners.set(serviceName, providerName)
      this.unavailable.delete(serviceName)
      return { resolved: true, value: instance }
    })()
      .catch((err: unknown) => {
        this.unavailable.set(serviceName, err instanceof Error ? err.message : String(err))
        throw err
      })
      .finally(() => {
        this.inResolve.delete(serviceName)
        if (this.pending.get(pendingKey) === task) this.pending.delete(pendingKey)
      })
    this.pending.set(pendingKey, task)
    return task
  }

  private async ensureProviderReady(
    provider: RegisteredPlugin,
    def: PluginDefinition<unknown>,
    strictOrOptions: boolean | PrepareOptions = false,
  ): Promise<void> {
    const strict =
      typeof strictOrOptions === 'boolean' ? strictOrOptions : (strictOrOptions.strict ?? false)
    const name = provider.manifest.name
    if (this.inEnsureReady.has(name) || this.preparing.has(name)) {
      if (strict) {
        const failure = lifecycleFailure(name)
        if (failure) throw new Error(failure)
      }
      return
    }
    let task = this.readyTasks.get(name)
    if (!task) {
      this.inEnsureReady.add(name)
      task = ensureReady(
        provider,
        def,
        this.options.env,
        this,
        createLogger('runtime'),
        strictOrOptions,
      )
        .catch((err: unknown) => {
          this.readyTasks.delete(name)
          throw err
        })
        .finally(() => {
          this.inEnsureReady.delete(name)
        })
      this.readyTasks.set(name, task)
    }
    await task
    if (strict) {
      const failure = lifecycleFailure(name)
      if (failure) throw new Error(failure)
    }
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
    const key = JSON.stringify([provider.manifest.name, serviceName])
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
        return factory(this.for(provider))
      })()
      task.catch(() => {
        if (this.providerServices.get(key) === task) this.providerServices.delete(key)
      })
      this.providerServices.set(key, task)
    }
    return task
  }
}
