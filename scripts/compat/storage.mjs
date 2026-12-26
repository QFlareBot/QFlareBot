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

function bindValue(value) {
  if (typeof value === 'boolean') return Number(value)
  if (value === null || typeof value === 'number' || typeof value === 'string') return value
  if (Array.isArray(value)) {
    for (const n of value) {
      if (typeof n !== 'number' || !(n >= 0 && n < 256)) throw new TypeError('D1 BLOB 参数必须是字节数组')
    }
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return new Uint8Array(value)
  throw new TypeError('D1 不支持该参数类型')
}

// 未绑定时 SQLite 会把占位符展开为 NULL，引号、注释里的问号原样保留。
function bindings(stmt, values, namedNumbers) {
  const { sourceSQL, expandedSQL } = stmt
  let slots = 0
  let shift = 0
  const named = new Map()
  for (const m of sourceSQL.matchAll(/\?(\d*)/g)) {
    if (expandedSQL[m.index + shift] === '?') continue
    shift += 'NULL'.length - m[0].length
    const slot = Number(m[1]) || slots + 1
    slots = Math.max(slots, slot)
    if (namedNumbers && m[1] && !named.has(slot)) named.set(slot, m[0])
  }
  if (slots > 100 || values.length > 100) throw new RangeError('D1 每条 SQL 最多绑定 100 个参数')
  if (slots !== values.length) throw new RangeError('D1 参数数量不匹配')
  if (!named.size) return values
  const args = Object.fromEntries([...named].map(([slot, key]) => [key, values[slot - 1]]))
  return [args, ...values.filter((_, i) => !named.has(i + 1))]
}

function memoryDB(sqlite, count, total) {
  // 共用一条 SQLite 连接，事务中不能 await，否则并发的独立写入会跟着一起回滚。
  const allSync = Symbol('allSync')
  // Node 22.13 的 ?1 要按名称绑定，较新版按位置绑定。
  const namedNumbers = sqlite.prepare('SELECT ?1, ? AS v').get({ '?1': 1 }, 2).v === 2
  const lastId = sqlite.prepare('SELECT CAST(last_insert_rowid() AS REAL) AS id')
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
      function query(raw = false) {
        count()
        const stmt = sqlite.prepare(sql)
        // Node 只编译第一条，别把尾部未执行的 SQL 当成成功。
        const tail = sql.slice(stmt.sourceSQL.length)
        if (tail.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '').trim()) {
          throw new Error('离线 D1 的 prepare 仅支持单条 SQL，多条请用 exec 或 batch')
        }
        const args = bindings(stmt, values, namedNumbers)
        // D1 返回 JS 数字。先读 bigint 再转换，避免 Node 遇到超出安全范围的整数时抛错。
        stmt.setReadBigInts(true)
        if (raw) stmt.setReturnArrays?.(true)
        const before = total()
        const results = stmt.all(...args)
        for (const row of results) {
          for (const key of Object.keys(row)) {
            if (typeof row[key] === 'bigint') row[key] = Number(row[key])
            else if (row[key] instanceof Uint8Array) row[key] = Array.from(row[key])
          }
        }
        return { success: true, results, meta: { changes: total() - before } }
      }
      return {
        bind(...args) {
          return prepare(sql, args.map(bindValue))
        },
        async run() {
          const result = transaction(query)
          result.meta.last_row_id = lastId.get().id
          return result
        },
        async first(col) {
          const row = transaction(query).results[0]
          return (col ? row?.[col] : row) ?? null
        },
        [allSync]: query,
        async all() {
          return transaction(query)
        },
        async raw() {
          return transaction(() => query(true)).results.map(Object.values)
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
