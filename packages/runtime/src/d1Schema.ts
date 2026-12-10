/**
 * 按 D1 实例缓存建表/迁移状态（WeakSet），每个 isolate 对同一 D1 只初始化一次。
 * 初始化抛错不写入缓存，下次调用自动重试；reset() 仅供测试重置状态。
 */
export interface SchemaEnsurer {
  ensure(db: D1Database): Promise<void>
  /** 外部已确认表存在（例如查询/写入直接命中）时跳过后续建表 */
  markReady(db: D1Database): void
  reset(): void
}

export function createSchemaEnsurer(init: (db: D1Database) => Promise<void>): SchemaEnsurer {
  let ready = new WeakSet<D1Database>()
  return {
    async ensure(db: D1Database): Promise<void> {
      const set = ready
      if (set.has(db)) return
      await init(db)
      set.add(db)
    },
    markReady(db: D1Database): void {
      ready.add(db)
    },
    reset(): void {
      ready = new WeakSet()
    },
  }
}
