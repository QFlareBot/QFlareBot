// 两套用例在目标提交的运行时上重置缓存，保留该版本自己的建表逻辑。
import { vi } from 'vitest'
import * as dryRun from '../../packages/runtime/src/dryRunHarness.ts'
import { resetDedupeSchema } from '../../packages/runtime/src/dedupe.ts'
import { resetLifecycle } from '../../packages/runtime/src/lifecycle.ts'
import { listManifestPlugins, resetManifestSchema } from '../../packages/runtime/src/manifestStore.ts'
import { resetSnapshotCache } from '../../packages/runtime/src/store.ts'
import { createExecutionContext } from '../../packages/runtime/src/testing/executionContext.ts'

export function resetRuntime() {
  resetLifecycle()
  resetSnapshotCache()
  resetDedupeSchema()
}

export async function prepareCron(db, takeUsage) {
  // 模拟已部署实例的冷启动，首次迁移不算进每个插件的定时任务。
  await listManifestPlugins(db)
  resetManifestSchema()
  takeUsage()
}

// 在干跑层捕获拒绝之前观察原任务。返回的日志有条数和等待上限，不能用它判断后台是否成功。
export async function replayRequest(app, request, env) {
  const ctx = createExecutionContext()
  const failures = []
  const create = dryRun.createDryRunHarness
  const spy = vi.spyOn(dryRun, 'createDryRunHarness').mockImplementation((scope) => {
    const harness = create(scope)
    // 干跑超出等待上限后会把剩余任务交给外层。仅在离线回放中等它们结束，再让路由序列化响应。
    const flush = harness.flush
    harness.flush = async () => {
      await flush()
      await ctx.flush()
    }
    const wait = harness.execCtx.waitUntil.bind(harness.execCtx)
    harness.execCtx.waitUntil = (task) => {
      const promise = Promise.resolve(task)
      promise.catch((err) => failures.push({ stage: 'waitUntil', message: String(err?.message ?? err) }))
      wait(promise)
    }
    return harness
  })
  try {
    const res = await app.fetch(request, env, ctx)
    await ctx.flush()
    const text = await res.text()
    let body
    try {
      body = JSON.parse(text)
    } catch {
      body = { text }
    }
    if (failures.length) body.errors = [...(body.errors ?? []), ...failures]
    return [res.status, body]
  } finally {
    spy.mockRestore()
  }
}
