export function openDatabase() {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  // 和本地 D1 一样，允许老插件在 SQL 里用双引号写字符串。
  return new DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: true })
}

// 只计通过绑定执行的语句。prepare/bind 不算，batch 按子语句计，桩自己的事务和探针不计。
export function meterStorage(env, sqlite) {
  let calls = {}
  const count = (key) => { calls[key] = (calls[key] ?? 0) + 1 }
  for (const op of ['get', 'getWithMetadata', 'put', 'delete', 'list']) {
    const fn = env.KV[op]
    if (!fn) continue
    env.KV[op] = async function (...args) {
      // 框架的 KV 桩只支持单键。批量读取也按键计，包括未命中。
      if (op === 'get' && Array.isArray(args[0])) {
        const [keys, type] = args
        if (!keys.length || keys.length > 100) throw new RangeError('KV 批量读取只支持 1 至 100 个键')
        return new Map(await Promise.all(keys.map(async (key) => [key, await this.get(key, type)])))
      }
      if (op === 'get') args[1] = args[1]?.type ?? args[1]
      count('kv.' + op)
      return fn.apply(this, args)
    }
  }
  // total_changes 包括 exec 和带 RETURNING 的写入。它是 SQLite 的改动数，不能折算成 D1 账单。
  const changes = sqlite.prepare('SELECT total_changes() AS n')
  const total = () => changes.get().n
  env.DB = memoryDB(sqlite, () => count('d1'), total)
  let last = total()
  return function takeUsage() {
    const n = total()
    if (n !== last) calls.changes = n - last
    last = n
    const result = calls
    calls = {}
    return result
  }
}

function memoryDB(sqlite, count, total) {
  // 共用一条 SQLite 连接，事务中不能 await，否则并发的独立写入会跟着一起回滚。
  const allSync = Symbol('allSync')
  function transaction(fn) {
    sqlite.exec('BEGIN')
    try {
      const result = fn()
      sqlite.exec('COMMIT')
      return result
    } catch (err) {
      if (sqlite.isTransaction !== false) sqlite.exec('ROLLBACK')
      throw err
    }
  }

  return {
    prepare: function prepare(sql, values = []) {
      // 延迟到执行时才编译，缺表等失败的尝试也计一次。
      function execute() {
        count()
        if (values.length > 100) throw new RangeError('D1 每条 SQL 最多绑定 100 个参数')
        const stmt = sqlite.prepare(sql)
        // Node 只编译第一条，别把尾部未执行的 SQL 当成成功。
        const tail = sql.slice(stmt.sourceSQL.length)
        if (tail.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '').trim()) {
          throw new Error('离线 D1 的 prepare 仅支持单条 SQL，多条请用 exec 或 batch')
        }
        return stmt
      }
      function queryAll() {
        const before = total()
        const results = execute().all(...values)
        return { success: true, results, meta: { changes: total() - before } }
      }
      return {
        bind(...args) {
          return prepare(sql, args.map((v) => typeof v === 'boolean' ? Number(v) : v))
        },
        async run() {
          const before = total()
          const { lastInsertRowid } = execute().run(...values)
          return { success: true, results: [], meta: { changes: total() - before, last_row_id: lastInsertRowid } }
        },
        async first(col) {
          const result = execute().get(...values)
          return (col ? result?.[col] : result) ?? null
        },
        [allSync]: queryAll,
        async all() {
          return queryAll()
        },
        async raw() {
          return execute().all(...values).map((r) => Object.values(r))
        },
      }
    },
    async exec(sql) {
      const statements = sql.split('\n').filter((s) => s.trim())
      transaction(() => {
        for (const statement of statements) {
          count()
          sqlite.exec(statement)
        }
      })
      return { count: statements.length, duration: 0 }
    },
    async batch(stmts) {
      return transaction(() => stmts.map((stmt) => stmt[allSync]()))
    },
  }
}
