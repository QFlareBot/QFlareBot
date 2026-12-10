/**
 * 生命周期钩子在并发与顺序请求下的约束：
 * 不跨请求共享未决 I/O Promise（避免 workerd IoContext 违规），冷启动并发请求各自在自己的
 * IoContext 内等 onInstall/onBoot 跑完再进处理器；任一请求完成后标记 ready，后续请求直接跳过。
 */
import type { Logger, PluginDefinition } from '@qqbot/sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContextFactory } from './context.js'
import { ensureReady, isLifecycleReady, lifecycleFailure, resetLifecycle } from './lifecycle.js'
import type { RegisteredPlugin } from './registry.js'
import { createKV } from './testing/mocks.js'
import type { RuntimeEnv } from './types.js'

const logger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
const contexts = { prepare: async () => ({}) } as unknown as ContextFactory

function registered(name: string, version = '1.0.0'): RegisteredPlugin {
  return { manifest: { name, version } } as unknown as RegisteredPlugin
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  return { promise, resolve }
}

/** 让已排队的微任务跑完 */
const tick = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => resetLifecycle())

describe('ensureReady', () => {
  it('onBoot 跑完之前请求不会提前进处理器；并发请求各自在独立上下文执行，完成后后续请求不再重跑', async () => {
    const env = { KV: createKV() } as unknown as RuntimeEnv
    const gates = [deferred(), deferred()]
    let boots = 0
    const def = {
      name: 'p',
      hooks: {
        onBoot: async () => {
          const i = boots++
          await gates[i]?.promise
        },
      },
    } as unknown as PluginDefinition<unknown>

    const done: number[] = []
    const first = ensureReady(registered('p'), def, env, contexts, logger).then(() => done.push(1))
    const second = ensureReady(registered('p'), def, env, contexts, logger).then(() => done.push(2))
    await tick()
    expect(done).toEqual([])
    // 不跨请求共享未决 Promise：两个并发冷启动请求各自跑自己的 onBoot
    expect(boots).toBe(2)

    // 先放行第一个请求：第一个完成并标记 ready，第二个仍须等自己的 onBoot 完成
    gates[0]!.resolve()
    await first
    expect(done).toEqual([1])

    // 已标记 ready 后，新进来的请求直接跳过 onBoot
    await ensureReady(registered('p'), def, env, contexts, logger)
    expect(boots).toBe(2)

    gates[1]!.resolve()
    await second
    expect(done).toEqual([1, 2])
    expect(boots).toBe(2)
  })

  it('onInstall 并发请求不共享未决 I/O Promise，完成后标记写入 KV 且后续请求跳过', async () => {
    const kv = createKV()
    const env = { KV: kv } as unknown as RuntimeEnv
    const gate = deferred()
    let installs = 0
    const def = {
      name: 'p',
      hooks: {
        onInstall: async () => {
          installs++
          await gate.promise
        },
      },
    } as unknown as PluginDefinition<unknown>

    const all = Promise.all([1, 2].map(() => ensureReady(registered('p'), def, env, contexts, logger)))
    await tick()
    expect(installs).toBe(2)
    gate.resolve()
    await all
    expect(kv.store.get('rt:installed:p')).toBe('1.0.0')

    // 完成后后续请求直接命中 ready，不再跑 onInstall 也不再读 KV
    await ensureReady(registered('p'), def, env, contexts, logger)
    expect(installs).toBe(2)
  })

  it('onInstall 失败本 isolate 不重试，onBoot 照跑；strict 模式在首次与后续调用均抛错；KV 标记跨部署只跑一次', async () => {
    const kv = createKV()
    const env = { KV: kv } as unknown as RuntimeEnv
    const calls: string[] = []
    const def = {
      name: 'p',
      hooks: {
        onInstall: async () => {
          calls.push('install')
          throw new Error('建表失败')
        },
        onBoot: async () => void calls.push('boot'),
      },
    } as unknown as PluginDefinition<unknown>

    await ensureReady(registered('p'), def, env, contexts, logger)
    await ensureReady(registered('p'), def, env, contexts, logger)
    expect(calls).toEqual(['install', 'boot'])
    expect(kv.store.has('rt:installed:p')).toBe(false)
    // strict 模式仍能看到记录下来的失败原因
    await expect(ensureReady(registered('p'), def, env, contexts, logger, true)).rejects.toThrow('建表失败')

    // 新 isolate（resetLifecycle）：标记已在的插件不再跑 onInstall，onBoot 每个 isolate 一次
    kv.store.set('rt:installed:p', '1.0.0')
    resetLifecycle()
    await ensureReady(registered('p'), def, env, contexts, logger, true)
    expect(calls).toEqual(['install', 'boot', 'boot'])
  })

  it('读 KV 标记失败：这次就绪失败，下个请求重来', async () => {
    const kv = createKV()
    let broken = true
    const env = {
      KV: { ...kv, get: async (key: string) => (broken ? Promise.reject(new Error('KV 挂了')) : kv.get(key)) },
    } as unknown as RuntimeEnv
    let installs = 0
    const def = { name: 'p', hooks: { onInstall: async () => void installs++ } } as unknown as PluginDefinition<unknown>

    await expect(ensureReady(registered('p'), def, env, contexts, logger)).rejects.toThrow('KV 挂了')
    broken = false
    await ensureReady(registered('p'), def, env, contexts, logger)
    expect(installs).toBe(1)
  })

  it('不同插件互不等待', async () => {
    const env = { KV: createKV() } as unknown as RuntimeEnv
    const gate = deferred()
    const slow = { name: 'slow', hooks: { onBoot: () => gate.promise } } as unknown as PluginDefinition<unknown>
    const fast = { name: 'fast', hooks: { onBoot: async () => {} } } as unknown as PluginDefinition<unknown>

    const pending = ensureReady(registered('slow'), slow, env, contexts, logger)
    await ensureReady(registered('fast'), fast, env, contexts, logger)
    gate.resolve()
    await pending
  })

  it('onInstall / onBoot 在 strict 模式失败时不标记 ready，只有成功完成后才标记 ready', async () => {
    const kv = createKV()
    const env = { KV: kv } as unknown as RuntimeEnv
    let shouldFail = true
    const def = {
      name: 'flaky',
      hooks: {
        onBoot: async () => {
          if (shouldFail) throw new Error('启动依赖未就绪')
        },
      },
    } as unknown as PluginDefinition<unknown>

    await expect(ensureReady(registered('flaky'), def, env, contexts, logger, true)).rejects.toThrow(
      '启动依赖未就绪',
    )
    expect(isLifecycleReady('flaky')).toBe(false)
    expect(lifecycleFailure('flaky')).toContain('启动依赖未就绪')

    // 同一 isolate 后续 strict 调用仍拒绝，且依然不标记 ready
    await expect(ensureReady(registered('flaky'), def, env, contexts, logger, true)).rejects.toThrow(
      '启动依赖未就绪',
    )
    expect(isLifecycleReady('flaky')).toBe(false)

    // 新 isolate 成功后才标记 ready 并清空失败状态
    shouldFail = false
    resetLifecycle()
    await ensureReady(registered('flaky'), def, env, contexts, logger, true)
    expect(isLifecycleReady('flaky')).toBe(true)
    expect(lifecycleFailure('flaky')).toBeUndefined()
  })

  it('并发冷启动竞态下不会同时置位 ready 与 failed：先成功后失败不污染失败态，先失败后成功清除失败态', async () => {
    // 场景 1：请求 1 的 onBoot 先成功标记 ready，请求 2 的 onBoot 后抛错，不能再写入 failed
    {
      const env = { KV: createKV() } as unknown as RuntimeEnv
      const gates = [deferred(), deferred()]
      let attempt = 0
      const def = {
        name: 'race-boot',
        hooks: {
          onBoot: async () => {
            const idx = attempt++
            await gates[idx]!.promise
            if (idx === 1) throw new Error('并发瞬时失败')
          },
        },
      } as unknown as PluginDefinition<unknown>

      const r1 = ensureReady(registered('race-boot'), def, env, contexts, logger, true)
      const r2 = ensureReady(registered('race-boot'), def, env, contexts, logger, true)
      await tick()
      expect(attempt).toBe(2)

      gates[0]!.resolve()
      await r1
      expect(isLifecycleReady('race-boot')).toBe(true)
      expect(lifecycleFailure('race-boot')).toBeUndefined()

      gates[1]!.resolve()
      await r2
      // ready 与 failed 绝不同时置位，后续 strict 调用正常通过
      expect(isLifecycleReady('race-boot')).toBe(true)
      expect(lifecycleFailure('race-boot')).toBeUndefined()
      await expect(ensureReady(registered('race-boot'), def, env, contexts, logger, true)).resolves.toBeUndefined()
    }

    // 场景 2：请求 1 的 onInstall 先成功标记 ready，请求 2 的 onInstall 后抛错，同样不污染 failed
    {
      const kv = createKV()
      const env = { KV: kv } as unknown as RuntimeEnv
      const gates = [deferred(), deferred()]
      let attempt = 0
      const def = {
        name: 'race-install',
        hooks: {
          onInstall: async () => {
            const idx = attempt++
            await gates[idx]!.promise
            if (idx === 1) throw new Error('并发建表瞬时失败')
          },
        },
      } as unknown as PluginDefinition<unknown>

      const r1 = ensureReady(registered('race-install'), def, env, contexts, logger, true)
      const r2 = ensureReady(registered('race-install'), def, env, contexts, logger, true)
      await tick()
      expect(attempt).toBe(2)

      gates[0]!.resolve()
      await r1
      gates[1]!.resolve()
      await r2
      expect(isLifecycleReady('race-install')).toBe(true)
      expect(lifecycleFailure('race-install')).toBeUndefined()
      await expect(ensureReady(registered('race-install'), def, env, contexts, logger, true)).resolves.toBeUndefined()
    }

    // 场景 3：请求 1 先失败写入 failed，请求 2 后成功时应清除 failed 并置位 ready
    {
      const env = { KV: createKV() } as unknown as RuntimeEnv
      const gates = [deferred(), deferred()]
      let attempt = 0
      const def = {
        name: 'race-recover',
        hooks: {
          onBoot: async () => {
            const idx = attempt++
            await gates[idx]!.promise
            if (idx === 0) throw new Error('首发瞬时失败')
          },
        },
      } as unknown as PluginDefinition<unknown>

      const r1 = ensureReady(registered('race-recover'), def, env, contexts, logger)
      const r2 = ensureReady(registered('race-recover'), def, env, contexts, logger)
      await tick()
      expect(attempt).toBe(2)

      gates[0]!.resolve()
      await r1
      expect(isLifecycleReady('race-recover')).toBe(false)
      expect(lifecycleFailure('race-recover')).toContain('首发瞬时失败')

      gates[1]!.resolve()
      await r2
      expect(isLifecycleReady('race-recover')).toBe(true)
      expect(lifecycleFailure('race-recover')).toBeUndefined()
      await expect(ensureReady(registered('race-recover'), def, env, contexts, logger, true)).resolves.toBeUndefined()
    }
  })

  it('瞬时初始化失败在退避期内不重复轰炸，过退避期后可在同一 isolate 自动恢复', async () => {
    const kv = createKV()
    const env = { KV: kv } as unknown as RuntimeEnv
    let now = 1_700_000_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      let broken = true
      let installs = 0
      const def = {
        name: 'transient',
        hooks: {
          onInstall: async () => {
            installs++
            if (broken) throw new Error('D1 瞬时超时')
          },
        },
      } as unknown as PluginDefinition<unknown>

      // 首次失败进入退避期
      await expect(ensureReady(registered('transient'), def, env, contexts, logger, true)).rejects.toThrow('D1 瞬时超时')
      expect(installs).toBe(1)
      expect(isLifecycleReady('transient')).toBe(false)
      expect(lifecycleFailure('transient')).toContain('D1 瞬时超时')

      // 退避期内（10 秒后）即使上游已恢复，仍命中退避缓存不重复跑钩子
      broken = false
      now += 10_000
      await expect(ensureReady(registered('transient'), def, env, contexts, logger, true)).rejects.toThrow('D1 瞬时超时')
      expect(installs).toBe(1)

      // 过 30 秒退避期后自动重试并恢复就绪，写入 KV 版本标记
      now += 20_000
      expect(lifecycleFailure('transient')).toBeUndefined()
      await expect(ensureReady(registered('transient'), def, env, contexts, logger, true)).resolves.toBeUndefined()
      expect(installs).toBe(2)
      expect(isLifecycleReady('transient')).toBe(true)
      expect(lifecycleFailure('transient')).toBeUndefined()
      expect(kv.store.get('rt:installed:transient')).toBe('1.0.0')
    } finally {
      nowSpy.mockRestore()
    }
  })
})

/**
 * onInstall 的触发条件：**每个版本一次**，而不是「装过就再也不跑」。
 *
 * 框架没有 migration runner，建表全在 onInstall 里。只在「装过没有」上判断的话，
 * 插件升级新增一张表就只会在第一次用到时炸 `no such table`——真实踩过
 * （agent 插件升到带 {conversations} 的版本后，/agent persona 直接报 D1_ERROR）。
 */
describe('onInstall 与版本', () => {
  it('版本变了会重跑一次 onInstall（升级路径能补建表）', async () => {
    const kv = createKV()
    const env = { KV: kv } as unknown as RuntimeEnv
    let installs = 0
    const def = { name: 'p', hooks: { onInstall: async () => void installs++ } } as unknown as PluginDefinition<unknown>

    // 1.0.0 跑一次并记下版本
    await ensureReady(registered('p', '1.0.0'), def, env, contexts, logger)
    expect(installs).toBe(1)
    expect(kv.store.get('rt:installed:p')).toBe('1.0.0')

    // 同版本的新 isolate：不重跑
    resetLifecycle()
    await ensureReady(registered('p', '1.0.0'), def, env, contexts, logger)
    expect(installs).toBe(1)

    // 升到 1.1.0：重跑一次，并把标记更新成新版本
    resetLifecycle()
    await ensureReady(registered('p', '1.1.0'), def, env, contexts, logger)
    expect(installs).toBe(2)
    expect(kv.store.get('rt:installed:p')).toBe('1.1.0')
  })

  it('老部署的旧标记（不是版本号的任意值）会在下次冷启动补跑一次', async () => {
    const kv = createKV()
    kv.store.set('rt:installed:p', 'legacy-marker')
    const env = { KV: kv } as unknown as RuntimeEnv
    let installs = 0
    const def = { name: 'p', hooks: { onInstall: async () => void installs++ } } as unknown as PluginDefinition<unknown>

    await ensureReady(registered('p', '1.0.0'), def, env, contexts, logger)
    expect(installs).toBe(1)
    expect(kv.store.get('rt:installed:p')).toBe('1.0.0')
  })
})
