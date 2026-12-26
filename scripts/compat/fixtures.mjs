// 两套用例在目标提交的运行时上重置缓存，保留该版本自己的建表逻辑。
import { resetDedupeSchema } from '../../packages/runtime/src/dedupe.ts'
import { resetLifecycle } from '../../packages/runtime/src/lifecycle.ts'
import { listManifestPlugins, resetManifestSchema } from '../../packages/runtime/src/manifestStore.ts'
import { resetSnapshotCache } from '../../packages/runtime/src/store.ts'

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
