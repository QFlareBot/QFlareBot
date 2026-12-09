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
import { ensureReady } from './lifecycle.js'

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

/**
 * 一次请求内为各插件构造上下文。
 * `ctx.service()` 是同步的，所以调用处理器前需先 `await prepare(plugin)` 解析其 depends 中的服务。
 */
export class ContextFactory {
  private readonly contexts = new Map<string, PluginContext<unknown>>()
  private readonly services = new Map<string, unknown>()
  private readonly providerServices = new Map<string, Promise<unknown>>()
  private readonly pending = new Map<string, Promise<void>>()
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

  private createCommandsForActor(actor: ToolActor): CoreCommandsService {
    const frozenActor = Object.freeze({ ...actor })
    return createCommandCatalog({
      registry: this.options.registry,
      snapshot: () => this.options.snapshot,
      commandPrefixes: () => this.options.commandPrefixes ?? ['/'],
      actor: () => frozenActor,
    })
  }

  /** 判断插件是否直接或经由所依赖的服务间接依赖 `core.commands`（用于按工具调用身份隔离服务实例）。 */
  private dependsOnCoreCommands(plugin: RegisteredPlugin, visited = new Set<string>()): boolean {
    const name = plugin.manifest.name
    if (visited.has(name)) return false
    visited.add(name)
    const depends = plugin.manifest.depends ?? {}
    if (Object.hasOwn(depends, CORE_COMMANDS_SERVICE)) return true
    for (const serviceName of Object.keys(depends)) {
      if (isCoreService(serviceName)) continue
      const providerName = providerFor(this.options.registry, this.options.snapshot, serviceName)
      const provider = providerName ? this.options.registry.get(providerName) : undefined
      if (provider && this.dependsOnCoreCommands(provider, visited)) return true
    }
    return false
  }

  /** 为工具调用构造轻量 per-invocation 上下文：透传已核验的 ticket.actor，不修改共享的 this.actor。 */
  private forWithActor(
    plugin: RegisteredPlugin,
    actor: ToolActor,
    scopedServices?: ReadonlyMap<string, unknown>,
    scopedUnavailable?: ReadonlyMap<string, string>,
  ): PluginContext<unknown> {
    const base = this.for(plugin)
    const commands = this.createCommandsForActor(actor)
    return {
      ...base,
      botAdmins: botAdminsOf(this.options.snapshot),
      service: <T>(serviceName: string): T => {
        if (!Object.hasOwn(plugin.manifest.depends ?? {}, serviceName)) {
          throw new Error(`插件 ${plugin.manifest.name} 没有在 depends 中声明服务 ${serviceName}`)
        }
        if (serviceName === CORE_COMMANDS_SERVICE) return commands as T
        if (scopedServices?.has(serviceName)) return scopedServices.get(serviceName) as T
        if (scopedUnavailable?.has(serviceName)) {
          throw new Error(`服务 ${serviceName} 不可用：${scopedUnavailable.get(serviceName)}`)
        }
        return base.service<T>(serviceName)
      },
    }
  }

  /** 解析当前工具调用下依赖 `core.commands` 的上游服务，确保它们拿到本次 invocation 的 actor 而非共享缓存实例。 */
  private async resolveScopedServices(
    plugin: RegisteredPlugin,
    actor: ToolActor,
  ): Promise<{ services: Map<string, unknown>; unavailable: Map<string, string> }> {
    const services = new Map<string, unknown>()
    const unavailable = new Map<string, string>()
    const depends = plugin.manifest.depends ?? {}
    for (const serviceName of this.closure(Object.keys(depends))) {
      const providerName = providerFor(this.options.registry, this.options.snapshot, serviceName)
      const depProvider = providerName ? this.options.registry.get(providerName) : undefined
      if (!depProvider || !this.dependsOnCoreCommands(depProvider)) continue
      try {
        if (!(this.options.snapshot.plugins[providerName!]?.enabled ?? true)) {
          throw new Error(`服务 ${serviceName} 的提供者 ${providerName} 未启用`)
        }
        const def = await depProvider.load()
        const factory = def?.services?.[serviceName]
        if (typeof factory !== 'function') {
          throw new Error(`插件 ${depProvider.manifest.name} 未提供服务 ${serviceName}`)
        }
        await this.ensureProviderReady(depProvider, def!)
        services.set(
          serviceName,
          await factory(this.forWithActor(depProvider, actor, services, unavailable)),
        )
      } catch (err) {
        unavailable.set(serviceName, err instanceof Error ? err.message : String(err))
        if (Object.hasOwn(depends, serviceName) && !isOptionalDependency(depends[serviceName])) {
          throw err
        }
      }
    }
    return { services, unavailable }
  }

  private async prepareToolProvider(plugin: RegisteredPlugin, actor: ToolActor) {
    const seen = new Set<string>()
    const visit = async (current: RegisteredPlugin): Promise<void> => {
      if (seen.has(current.manifest.name)) return
      seen.add(current.manifest.name)
      if (this.options.snapshot.plugins[current.manifest.name]?.enabled === false)
        throw new Error(`插件 ${current.manifest.name} 未启用`)
      for (const [name, range] of Object.entries(current.manifest.depends)) {
        if (isCoreService(name)) continue
        try {
          const owner = providerFor(this.options.registry, this.options.snapshot, name)
          const dependency = owner ? this.options.registry.get(owner) : undefined
          if (!dependency) throw new Error(`服务 ${name} 没有提供者`)
          await visit(dependency)
        } catch (error) {
          if (!isOptionalDependency(range)) throw error
        }
      }
      const def = await current.load()
      if (!def) throw new Error(`插件 ${current.manifest.name} 加载失败`)
      await ensureReady(current, def, this.options.env, this, createLogger('tools'), true)
      await this.prepare(current, { skipActorScoped: true })
    }
    await visit(plugin)
    const def = await plugin.load()
    if (!def) throw new Error(`插件 ${plugin.manifest.name} 加载失败`)
    const { services, unavailable } = await this.resolveScopedServices(plugin, actor)
    return { def, ctx: this.forWithActor(plugin, actor, services, unavailable) }
  }

  for(plugin: RegisteredPlugin): PluginContext<unknown> {
    const { name, version, defaultConfig, configSchema } = plugin.manifest
    const existing = this.contexts.get(name)
    if (existing) return existing

    const { env, execCtx, snapshot } = this.options
    const coreTools = this.tools.for(name)
    const ctx: PluginContext<unknown> = {
      plugin: { name, version },
      botId: this.options.botId,
      ...(this.options.publicUrl ? { publicUrl: this.options.publicUrl } : {}),
      botAdmins: botAdminsOf(snapshot),
      config:
        withConfigDefaults(snapshot.plugins[name]?.config, defaultConfig, configSchema) ??
        defaultConfig ??
        {},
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
    options?: { skipActorScoped?: boolean },
  ): Promise<PluginContext<unknown>> {
    const depends = plugin.manifest.depends ?? {}
    const self = plugin.manifest.name
    const entered = !this.preparing.has(self)
    if (entered) this.preparing.add(self)
    try {
      for (const service of this.closure(Object.keys(depends))) {
        if (options?.skipActorScoped) {
          const owner = providerFor(this.options.registry, this.options.snapshot, service)
          const depProvider = owner ? this.options.registry.get(owner) : undefined
          if (depProvider && this.dependsOnCoreCommands(depProvider)) continue
        }
        // 只有当 service 正在解析且沿依赖图能回到当前插件时才跳过，打破环依赖死锁；
        // 无环的并发请求仍正常 await this.pending 里的任务，保证拿到完整初始化后的服务。
        if (this.inResolve.has(service) && this.reachesPlugin(service, self)) continue
        try {
          await this.resolveService(service)
        } catch (err) {
          if (Object.hasOwn(depends, service) && !isOptionalDependency(depends[service])) throw err
        }
      }
      return this.for(plugin)
    } finally {
      if (entered) this.preparing.delete(self)
    }
  }

  /** 判断从 serviceName 沿提供者及其 depends 出发是否能到达 targetPlugin（即存在依赖环） */
  private reachesPlugin(serviceName: string, targetPlugin: string): boolean {
    const { registry, snapshot } = this.options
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
  private closure(services: string[]): string[] {
    const { registry, snapshot } = this.options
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

  private resolveService(serviceName: string): Promise<void> {
    if (this.services.has(serviceName)) return Promise.resolve()
    let task = this.pending.get(serviceName)
    if (task) return task

    this.inResolve.add(serviceName)
    task = (async () => {
      const providerName = providerFor(this.options.registry, this.options.snapshot, serviceName)!
      const provider = this.options.registry.get(providerName)!
      if (!(this.options.snapshot.plugins[providerName]?.enabled ?? true)) {
        throw new Error(`服务 ${serviceName} 的提供者 ${providerName} 未启用`)
      }
      this.services.set(serviceName, await this.resolveProviderService(provider, serviceName))
    })()
      .catch((err: unknown) => {
        this.unavailable.set(serviceName, err instanceof Error ? err.message : String(err))
        throw err
      })
      .finally(() => {
        this.inResolve.delete(serviceName)
      })
    this.pending.set(serviceName, task)
    return task
  }

  private async ensureProviderReady(provider: RegisteredPlugin, def: PluginDefinition<unknown>): Promise<void> {
    const name = provider.manifest.name
    if (this.inEnsureReady.has(name) || this.preparing.has(name)) return
    let task = this.readyTasks.get(name)
    if (!task) {
      this.inEnsureReady.add(name)
      task = ensureReady(provider, def, this.options.env, this, createLogger('runtime'))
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
  }

  /** 普通服务与工具绑定共享实例；同名服务的不同提供者各自缓存。依赖 `core.commands` 的工具服务按调用身份独立构造，避免串用旧 actor。 */
  private resolveProviderService(
    provider: RegisteredPlugin,
    serviceName: string,
    actor?: ToolActor,
    actorCtx?: PluginContext<unknown>,
  ): Promise<unknown> {
    if (actor && this.dependsOnCoreCommands(provider)) {
      return (async () => {
        const def = await provider.load()
        const factory = def?.services?.[serviceName]
        if (typeof factory !== 'function') {
          throw new Error(`插件 ${provider.manifest.name} 未提供服务 ${serviceName}`)
        }
        await this.ensureProviderReady(provider, def!)
        if (actorCtx) return factory(actorCtx)
        const { services, unavailable } = await this.resolveScopedServices(provider, actor)
        return factory(this.forWithActor(provider, actor, services, unavailable))
      })()
    }
    const key = JSON.stringify([provider.manifest.name, serviceName])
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
        await this.ensureProviderReady(provider, def!)
        return factory(this.for(provider))
      })()
      this.providerServices.set(key, task)
    }
    return task
  }
}
