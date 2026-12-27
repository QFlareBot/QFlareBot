import type { Logger, PluginDefinition } from '@qqbot/sdk'
import { ReadOnlySqlError } from '@qqbot/sdk/sqlScope'
import type { ContextFactory, PrepareOptions } from './context.js'
import { errorInfo } from './logger.js'
import type { RegisteredPlugin } from './registry.js'
import { Keys } from './store.js'
import type { RuntimeEnv } from './types.js'

/**
 * isolate 内已完成生命周期钩子的插件名集合。
 * 只在 runHooks 完成后写入，不跨请求共享未决 I/O Promise（workerd 禁止跨 IoContext await 别的请求的 KV/D1 Promise）；
 * 冷启动瞬间的并发请求各自在自己的 IoContext 里跑完幂等的 onInstall 与 onBoot 再进处理器，之后都直接命中 ready。
 */
const ready = new Set<string>()
/** 生命周期失败退避时间：防止单次瞬时 D1/KV 故障或未完成配置永久毒化整个 isolate，同时避免连续请求反复轰炸失败钩子 */
const FAILURE_COOLDOWN_MS = 30_000
const failed = new Map<string, { message: string; retryAt: number }>()

function activeFailure(name: string, now = Date.now()): string | undefined {
  const entry = failed.get(name)
  if (!entry) return undefined
  if (now >= entry.retryAt) {
    failed.delete(name)
    return undefined
  }
  return entry.message
}

function recordFailure(name: string, message: string): void {
  if (!ready.has(name)) {
    failed.set(name, { message, retryAt: Date.now() + FAILURE_COOLDOWN_MS })
  }
}

/**
 * 首次触及插件时执行生命周期钩子：
 * onInstall 按 KV 里的版本标记判断是否需要迁移，onBoot 初始化当前 isolate，二者都可能并发执行。
 * 钩子失败时记录日志并退避，严格模式会抛出错误。读取 KV 标记失败时直接抛出，下个请求可重试。
 *
 * ## 为什么标记要存版本
 *
 * 以前只在「装过没有」这一个维度上判断，于是插件升级后 `onInstall` **不会**再跑。
 * 而框架没有 migration runner，建表全在 `onInstall` 里——升级新增一张表，就只会在
 * 第一次用到时炸 `no such table`。这个坑是真实踩到的（agent 插件升到带 `{conversations}`
 * 的版本后，`/agent persona` 直接报 D1_ERROR）。
 *
 * 现在标记里存「最后跑 onInstall 的版本」，版本变了就重跑一次。
 * 增量迁移的正确性由插件保证：所有 DDL 都应写成 `IF NOT EXISTS` / `ADD COLUMN` 当判空，
 * 所以重跑是安全的（本意就是「幂等」这两个字）。老部署的标记值是旧格式（可能是空串或
 * 任意字符串），与版本号对不上，因此会在下次冷启动时补跑一次——这正是我们想要的。
 */
export async function ensureReady(
  plugin: RegisteredPlugin,
  def: PluginDefinition<unknown>,
  env: RuntimeEnv,
  contexts: ContextFactory,
  logger: Logger,
  strictOrOptions: boolean | PrepareOptions = false,
): Promise<string | undefined> {
  const strict =
    typeof strictOrOptions === 'boolean' ? strictOrOptions : (strictOrOptions.strict ?? false)
  const prepareOptions: PrepareOptions | undefined =
    typeof strictOrOptions === 'boolean'
      ? strict
        ? { strict: true }
        : undefined
      : strictOrOptions
  const { name } = plugin.manifest
  let error = activeFailure(name)
  if (!ready.has(name) && !error) {
    error = await runHooks(plugin, def, env, contexts, logger, prepareOptions)
    if (!error) {
      failed.delete(name)
      ready.add(name)
    } else {
      recordFailure(name, error)
    }
  }
  if (strict && error && !ready.has(name)) throw new Error(error)
  // 另一请求可先标记 ready。本次钩子的失败只返回给本次请求，不覆盖已成功的全局状态。
  return error
}

async function runHooks(
  plugin: RegisteredPlugin,
  def: PluginDefinition<unknown>,
  env: RuntimeEnv,
  contexts: ContextFactory,
  logger: Logger,
  prepareOptions?: PrepareOptions,
): Promise<string | undefined> {
  const { name, version } = plugin.manifest
  let error: string | undefined

  if (def.hooks?.onInstall) {
    const marker = Keys.installed(name)
    const seen = await env.KV.get(marker)
    // 没装过，或装过的是别的版本：都要跑一次。DDL 由插件写成幂等的
    if (!seen || seen !== version) {
      try {
        await def.hooks.onInstall(
          await (prepareOptions ? contexts.prepare(plugin, prepareOptions) : contexts.prepare(plugin)),
        )
      } catch (err) {
        // 调试限制只影响本次请求，不能让真实调度进入初始化失败退避。
        if (err instanceof ReadOnlySqlError) throw err
        error = `插件 ${name} 初始化失败：${err instanceof Error ? err.message : String(err)}`
        recordFailure(name, error)
        logger.error('插件 onInstall 失败', { plugin: name, ...errorInfo(err) })
      }
      if (!error) {
        try {
          await env.KV.put(marker, version)
          logger.info('插件初始化完成', { plugin: name, version, upgrade: Boolean(seen) })
        } catch (err) {
          logger.warn('插件已初始化，版本标记写入失败，下次冷启动重试', { plugin: name, version, ...errorInfo(err) })
        }
      }
    }
  }

  if (def.hooks?.onBoot) {
    try {
      await def.hooks.onBoot(
        await (prepareOptions ? contexts.prepare(plugin, prepareOptions) : contexts.prepare(plugin)),
      )
    } catch (err) {
      if (err instanceof ReadOnlySqlError) throw err
      error ??= `插件 ${name} 启动失败：${err instanceof Error ? err.message : String(err)}`
      recordFailure(name, error)
      logger.error('插件 onBoot 失败', { plugin: name, ...errorInfo(err) })
    }
  }

  return error
}

/** 返回该插件在本 isolate 内仍处于退避期的生命周期失败原因（未失败、尚未执行或已过退避期为 undefined） */
export function lifecycleFailure(name: string): string | undefined {
  return activeFailure(name)
}

/** 测试与诊断用：仅在 onInstall / onBoot 均成功完成后才为 true */
export function isLifecycleReady(name: string): boolean {
  return ready.has(name)
}

/** 测试用 */
export function resetLifecycle(): void {
  ready.clear()
  failed.clear()
}
