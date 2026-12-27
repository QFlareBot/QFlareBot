/**
 * 插件 SQL 的表名归一化：把 `{notes}` 换成 `p_<插件名>_notes`，并拒绝任何指向别处的表名。
 *
 * 这**不是安全边界**——插件和运行时编译进同一个 Worker、同一个 JS realm，真要使坏绕得过去。
 * 它保证的是另外两件事：插件之间不会撞表或误删，以及框架能凭前缀枚举出一个插件建过的所有表。
 * 卸载时数据清得干净，全靠后面这一点。
 *
 * 放在 SDK 里，是为了让 `@qqbot/sdk/testing` 的 mock `ctx.db` 和线上走同一套规则：写错的 SQL
 * 在本地测试里就抛一样的错，不用等装上机器人才发现。运行时从这里重新导出（runtime 的 sqlScope.ts）。
 * 插件代码用不着直接 import 它，`ctx.db` 已经替你做了。
 */

/** 这些关键字之后的标识符是表名 */
const TABLE_KEYWORDS = new Set(['FROM', 'JOIN', 'INTO', 'UPDATE', 'TABLE', 'REFERENCES'])
/** SQLite 内置只读 JSON 表值函数：在只读 FROM/JOIN 表位带 `(` 调用时不访问其他表（`pragma_*` 一律不放行） */
const JSON_TABLE_FUNCTIONS = new Set(['JSON_EACH', 'JSON_TREE'])
/**
 * 这些关键字之后是同一命名空间下的索引 / 视图 / 触发器名——但只在 DDL 里算：VIEW、TRIGGER 在 SQLite 里
 * 还能当列名用（`SELECT view FROM {t}`），所以只认紧跟在 SCHEMA_LEADS 后面的
 */
const SCHEMA_KEYWORDS = new Set(['INDEX', 'VIEW', 'TRIGGER'])
/** `CREATE [UNIQUE] INDEX`、`CREATE [TEMP|TEMPORARY] VIEW/TRIGGER`、`DROP INDEX/VIEW/TRIGGER` */
const SCHEMA_LEADS = new Set(['CREATE', 'DROP', 'TEMP', 'TEMPORARY', 'UNIQUE'])
/**
 * 紧跟在这些词后面的 UPDATE 不是 UPDATE 语句，后面也不是表名：UPSERT 的 `ON CONFLICT ... DO UPDATE SET`，
 * 触发器的 `AFTER UPDATE [OF 列] ON {t}` / `INSTEAD OF UPDATE ON`（挂的表由后面的 ON 管），
 * 以及外键约束的 `REFERENCES {p}(id) ON UPDATE CASCADE / SET NULL / RESTRICT / NO ACTION`
 */
const UPDATE_NOT_STATEMENT = new Set(['DO', 'BEFORE', 'AFTER', 'OF', 'ON'])
/** `UPDATE OR ABORT|FAIL|IGNORE|REPLACE|ROLLBACK {t}` 里紧跟 `UPDATE OR` 的冲突策略词 */
const UPDATE_CONFLICT_ACTIONS = new Set(['ABORT', 'FAIL', 'IGNORE', 'REPLACE', 'ROLLBACK'])
/** `CREATE TABLE IF NOT EXISTS x`：表名前允许夹这几个词 */
const NOISE = new Set(['IF', 'NOT', 'EXISTS'])
/** 能绕开表前缀或窥探整库结构，整条语句拒绝 */
const BANNED = new Set(['ATTACH', 'DETACH', 'PRAGMA'])
/** 结束当前层 `FROM` 表清单的子句关键字 */
const FROM_END_KEYWORDS = new Set([
  'WHERE',
  'GROUP',
  'HAVING',
  'ORDER',
  'LIMIT',
  'UNION',
  'EXCEPT',
  'INTERSECT',
  'WINDOW',
  'RETURNING',
  'SET',
])
/** 出现在 `FROM (` / `JOIN (` 开头、表示子查询而非括号表连接的关键字 */
const SUBQUERY_STARTS = new Set(['SELECT', 'WITH', 'VALUES'])
/** 非 SELECT 语句关键字：出现后当前层不再处于 SELECT 只读上下文（注意不放 REPLACE，避免误伤 replace() 函数） */
const NON_SELECT_STARTS = new Set(['DELETE', 'UPDATE', 'INSERT', 'ALTER', 'DROP', 'CREATE'])
const PLACEHOLDER_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** 插件名到表前缀；非法字符换成下划线，保证生成的名字是合法裸标识符 */
export function tablePrefix(plugin: string): string {
  return `p_${plugin.replace(/[^a-zA-Z0-9_]/g, '_')}_`
}

/** 扫过的一个记号。词、字面量、标点都记，回看时才分得清「紧挨着」和「中间隔了个逗号」 */
interface Token {
  raw: string
  /** 比较关键字用的大写形式；带引号的标识符和字面量是空串，标点是它自己 */
  up: string
  /** 能当名字用：标识符（含关键字，扫描器分不出来）、带引号的标识符、占位符 */
  name: boolean
  /** 只有 `)` 有：与它配对的 `(` 前面紧挨着的名字。认 `cnt(x) AS (` 这种带列清单的 CTE 要用 */
  owner?: string
}

/** 括号层级的上下文（栈底为语句顶层深度 0） */
interface ScopeFrame {
  /** 与该层 `(` 前面紧挨着的名字（不是名字就是空串） */
  owner: string
  /** 当前层是否正处于 FROM 后的表清单，遇到 WHERE/GROUP/.../)/; 结束 */
  inFrom: boolean
  /** 当前层的 FROM 表清单是否允许 CTE 与内置 JSON 表值函数（仅 SELECT 与 UPDATE ... FROM 的只读 FROM 为 true） */
  fromAllowCte: boolean
  /** 刚进入表位置的 `(`（如 `FROM (`），用来区分 `(SELECT ...)` 与 `({a}, {b})` */
  afterFromParen: boolean
  /** 当前层是否处于 SELECT 只读子句 */
  inSelect: boolean
  /** 当前层是否处于 UPDATE 语句（用于放行 `UPDATE {t} SET ... FROM cte` 的只读 FROM/JOIN） */
  inUpdate: boolean
}

interface Stmt {
  /** 上一个有意义的词是表关键字，下一个标识符应当是表名 */
  expectTable: boolean
  /** 当前期待的表位是否允许 CTE 与内置 JSON 表值函数（仅只读 FROM / JOIN / 逗号连接为 true，DML/DDL 写目标一律为 false） */
  allowCte: boolean
  /** CREATE INDEX/TRIGGER 里 `ON` 后面跟的是表名；普通 `JOIN ... ON` 后面是连接条件 */
  onMeansTable: boolean
  sawColumn: boolean
  /** 本语句内定义的 CTE 名（小写）。只在只读 FROM/JOIN 表位放行，写目标绝不豁免 */
  cte: Set<string>
  /** 最近几个记号，用来回看上下文 */
  recent: Token[]
  /** 括号上下文栈，始终至少含一个深度 0 的根帧 */
  frames: ScopeFrame[]
}

const newFrame = (owner = ''): ScopeFrame => ({
  owner,
  inFrom: false,
  fromAllowCte: false,
  afterFromParen: false,
  inSelect: false,
  inUpdate: false,
})

const newStmt = (): Stmt => ({
  expectTable: false,
  allowCte: false,
  onMeansTable: false,
  sawColumn: false,
  cte: new Set(),
  recent: [],
  frames: [newFrame()],
})

function fail(reason: string): never {
  throw new Error(`${reason}——插件只能操作自己的表，请用 {表名} 占位（框架会补上插件前缀）`)
}

/** `a IS [NOT] DISTINCT FROM b` 里的 FROM 是比较运算符的一部分，后面跟的是表达式，不是表 */
function isDistinctFrom(recent: Token[]): boolean {
  const n = recent.length
  if (recent[n - 1]?.up !== 'DISTINCT') return false
  return recent[n - 2]?.up === 'IS' || (recent[n - 2]?.up === 'NOT' && recent[n - 3]?.up === 'IS')
}

/** 跳过空白与注释，返回从 pos 起的下一个有效字符（到末尾返回 ''） */
function nextSignificantChar(sql: string, pos: number): string {
  let k = pos
  while (k < sql.length) {
    const ch = sql[k]!
    if (/\s/.test(ch)) {
      k++
    } else if (ch === '-' && sql[k + 1] === '-') {
      const nl = sql.indexOf('\n', k + 2)
      k = nl < 0 ? sql.length : nl + 1
    } else if (ch === '/' && sql[k + 1] === '*') {
      const close = sql.indexOf('*/', k + 2)
      k = close < 0 ? sql.length : close + 2
    } else {
      return ch
    }
  }
  return ''
}

export class ReadOnlySqlError extends Error {}

/**
 * @param sql 插件写的 SQL，可含多条语句（`exec` 会用到）
 * @param prefix `tablePrefix()` 的结果
 * @param readOnly 仅允许查询，每条语句单独检查
 * @returns 占位符已展开的 SQL
 */
export function scopeSql(sql: string, prefix: string, readOnly = false): string {
  const lowerPrefix = prefix.toLowerCase()
  let out = ''
  let stmt = newStmt()
  let i = 0

  const frame = (): ScopeFrame => stmt.frames[stmt.frames.length - 1]!
  const push = (token: Token): void => {
    stmt.recent.push(token)
    if (stmt.recent.length > 6) stmt.recent.shift()
  }

  while (i < sql.length) {
    const c = sql[i]!

    // ---- 注释：原样抄过去，里面的内容一概不看 ----
    if (c === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i)
      const end = nl < 0 ? sql.length : nl + 1
      out += sql.slice(i, end)
      i = end
      continue
    }
    if (c === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2)
      const end = close < 0 ? sql.length : close + 2
      out += sql.slice(i, end)
      i = end
      continue
    }

    // ---- 字符串字面量：里面的 {} 不是占位符（插件常往库里塞 JSON） ----
    if (c === "'") {
      const end = quotedEnd(sql, i)
      const sliceEnd = end < 0 ? sql.length : end
      const lit = sql.slice(i, sliceEnd)
      frame().afterFromParen = false
      out += lit
      push({ raw: lit, up: '', name: false })
      i = sliceEnd
      continue
    }

    // ---- 带引号的标识符：表位置上一律拒绝，否则 "rt_installs" 就绕过去了 ----
    if (c === '"' || c === '`' || c === '[') {
      const end = quotedEnd(sql, i)
      const sliceEnd = end < 0 ? sql.length : end
      const quoted = sql.slice(i, sliceEnd)
      frame().afterFromParen = false
      if (stmt.expectTable) fail(`不允许用引号包住表名 ${quoted}`)
      out += quoted
      i = sliceEnd
      push({ raw: end < 0 ? quoted.slice(1) : quoted.slice(1, -1), up: '', name: true })
      continue
    }

    // ---- 占位符 {notes} ----
    if (c === '{') {
      const close = sql.indexOf('}', i + 1)
      if (close < 0) fail('SQL 里的 { 没有配对的 }')
      const inner = sql.slice(i + 1, close)
      if (!PLACEHOLDER_NAME.test(inner)) fail(`表名占位 {${inner}} 不合法，只能是字母、数字和下划线`)
      if (stmt.expectTable && nextSignificantChar(sql, close + 1) === '.') {
        fail(`不允许带库名限定 {${inner}}.…`)
      }
      out += prefix + inner
      i = close + 1
      frame().afterFromParen = false
      stmt.expectTable = false
      stmt.allowCte = false
      push({ raw: inner, up: inner.toUpperCase(), name: true })
      continue
    }

    // ---- 标识符 / 关键字 ----
    if (/[A-Za-z_]/.test(c)) {
      let j = i
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j]!)) j++
      const raw = sql.slice(i, j)
      const up = raw.toUpperCase()
      const prev = stmt.recent[stmt.recent.length - 1]
      const cur = frame()

      // 非表位置里紧跟在 `.` 后面的标识符是列名/成员名（如 `t.update`、`t.from`、`t.attach`），不是 SQL 关键字
      if (prev?.up === '.' && !stmt.expectTable) {
        out += raw
        i = j
        push({ raw, up: '', name: true })
        continue
      }

      if (BANNED.has(up)) throw new Error(`插件 SQL 不允许使用 ${up}`)

      // WITH 后也可以接写操作。检查 INTO 能拦住 REPLACE INTO，同时保留 replace() 函数。
      if (readOnly && ((!prev && !SUBQUERY_STARTS.has(up)) || NON_SELECT_STARTS.has(up) || up === 'INTO')) {
        throw new ReadOnlySqlError('本次调试中 ctx.db 只读，已阻止 D1 写入')
      }

      if (cur.afterFromParen) {
        cur.afterFromParen = false
        if (SUBQUERY_STARTS.has(up)) {
          // `FROM (SELECT ...)` / `FROM (WITH ...)` / `FROM (VALUES ...)` 是子查询，不是表名
          cur.inFrom = false
          cur.fromAllowCte = false
          cur.inSelect = up === 'SELECT'
          cur.inUpdate = false
          stmt.expectTable = false
          stmt.allowCte = false
          out += raw
          i = j
          push({ raw, up, name: true })
          continue
        }
      }

      if (stmt.expectTable && !NOISE.has(up)) {
        const nextChar = nextSignificantChar(sql, j)
        const isSchemaQualified = nextChar === '.'
        // `UPDATE OR ABORT|FAIL|IGNORE|REPLACE|ROLLBACK {t}`：仅在紧跟 UPDATE 之后放行冲突策略词
        if (
          !isSchemaQualified &&
          ((up === 'OR' && prev?.up === 'UPDATE') ||
            (UPDATE_CONFLICT_ACTIONS.has(up) &&
              prev?.up === 'OR' &&
              stmt.recent[stmt.recent.length - 2]?.up === 'UPDATE'))
        ) {
          // 保持 expectTable = true（allowCte = false），继续等待真实表名
        } else {
          // 表位置上的裸标识符：要么是插件自己前缀下的（`ctx.db.table()` 旧写法），
          // 要么是只读 FROM/JOIN 里的 CTE，要么是带 `(` 调用的内置 JSON 表值函数；
          // 无论哪一种，后面紧跟 `.` 都是 `schema.table` 库名限定，必须拒绝
          const isOwnTable = raw.toLowerCase().startsWith(lowerPrefix)
          const isReadCte = stmt.allowCte && stmt.cte.has(raw.toLowerCase())
          const isJsonTableFn = stmt.allowCte && JSON_TABLE_FUNCTIONS.has(up) && nextChar === '('
          if (!isOwnTable && !isReadCte && !isJsonTableFn) {
            fail(`SQL 里出现了不属于本插件的表名 ${raw}`)
          }
          if (isSchemaQualified) {
            fail(`不允许带库名限定 ${raw}.…`)
          }
          stmt.expectTable = false
          stmt.allowCte = false
        }
      } else if (TABLE_KEYWORDS.has(up) || (SCHEMA_KEYWORDS.has(up) && SCHEMA_LEADS.has(prev?.up ?? ''))) {
        if (up === 'UPDATE' && UPDATE_NOT_STATEMENT.has(prev?.up ?? '')) {
          stmt.expectTable = false
          stmt.allowCte = false
        } else if (
          up === 'FROM' &&
          (isDistinctFrom(stmt.recent) ||
            (stmt.frames.length > 1 && !cur.inSelect && cur.owner !== '' && prev?.up !== 'DELETE'))
        ) {
          stmt.expectTable = false
          stmt.allowCte = false
        } else {
          const isReadFrom = up === 'FROM' && prev?.up !== 'DELETE' && (cur.inSelect || cur.inUpdate)
          const isReadJoin = up === 'JOIN' && (cur.inSelect || cur.fromAllowCte)
          stmt.expectTable = true
          stmt.allowCte = isReadFrom || isReadJoin
          if (up === 'FROM') {
            cur.inFrom = true
            cur.fromAllowCte = isReadFrom
          }
          if (up === 'UPDATE') {
            cur.inSelect = false
            cur.inUpdate = true
            cur.inFrom = false
            cur.fromAllowCte = false
          }
          if (up === 'INDEX' || up === 'TRIGGER') stmt.onMeansTable = true
        }
      } else if (up === 'ON' && stmt.onMeansTable) {
        stmt.expectTable = true
        stmt.allowCte = false
        stmt.onMeansTable = false
      } else if (
        up === 'TO' &&
        prev?.up === 'RENAME' &&
        !stmt.sawColumn &&
        stmt.recent[stmt.recent.length - 2]?.up !== 'RENAME'
      ) {
        // ALTER TABLE {t} RENAME TO x：改名逃出命名空间也得拦；
        // RENAME [COLUMN] a TO b 里的 b 是列名，不能当表名查
        stmt.expectTable = true
        stmt.allowCte = false
      } else if (FROM_END_KEYWORDS.has(up)) {
        cur.inFrom = false
        cur.fromAllowCte = false
      } else if (!NOISE.has(up)) {
        if (up === 'SELECT') {
          cur.inSelect = true
          cur.inUpdate = false
        } else if (NON_SELECT_STARTS.has(up)) {
          cur.inSelect = false
          cur.inUpdate = false
          cur.inFrom = false
          cur.fromAllowCte = false
        }
        if (up === 'COLUMN') stmt.sawColumn = true
      }

      out += raw
      i = j
      push({ raw, up, name: true })
      continue
    }

    // ---- 左括号：回看 `name AS (` / `name(列, …) AS (` 判定 CTE 定义 ----
    if (c === '(') {
      const tail = [...stmt.recent]
      while (tail.length && (tail[tail.length - 1]!.up === 'MATERIALIZED' || tail[tail.length - 1]!.up === 'NOT')) tail.pop()
      if (tail.length >= 2 && tail[tail.length - 1]!.up === 'AS') {
        // AS 前面是 `)` 就是带列清单的写法，名字要取那对括号前面的词，不是括号里的最后一列
        const before = tail[tail.length - 2]!
        const name = before.up === ')' ? before.owner : before.name ? before.raw : undefined
        if (name) stmt.cte.add(name.toLowerCase())
      }
      const prev = stmt.recent[stmt.recent.length - 1]
      const cur = frame()
      cur.afterFromParen = false
      const next = newFrame(prev?.name ? prev.raw : '')
      if (stmt.expectTable) {
        // 可能是 `FROM (SELECT ...)` 子查询，也可能是 `FROM ({a}, {b})` 括号表连接；由括号内首个词裁定
        next.inFrom = true
        next.fromAllowCte = stmt.allowCte
        next.afterFromParen = true
        next.inSelect = cur.inSelect
      }
      stmt.frames.push(next)
      out += c
      i++
      push({ raw: c, up: c, name: false })
      continue
    }

    if (c === ')') {
      const popped = stmt.frames.length > 1 ? stmt.frames.pop() : undefined
      stmt.expectTable = false
      stmt.allowCte = false
      out += c
      i++
      push({ raw: c, up: c, name: false, owner: popped?.owner ?? '' })
      continue
    }

    if (c === ',') {
      const cur = frame()
      cur.afterFromParen = false
      if (cur.inFrom) {
        stmt.expectTable = true
        stmt.allowCte = cur.fromAllowCte
      }
      out += c
      i++
      push({ raw: c, up: c, name: false })
      continue
    }

    if (c === ';') {
      out += c
      i++
      stmt = newStmt()
      continue
    }

    // ---- 数字字面量整个算一个记号，别把回看的窗口挤满 ----
    if (/[0-9]/.test(c)) {
      let j = i + 1
      while (j < sql.length && /[0-9A-Za-z_.]/.test(sql[j]!)) j++
      const raw = sql.slice(i, j)
      frame().afterFromParen = false
      out += raw
      i = j
      push({ raw, up: '', name: false })
      continue
    }

    // 其余标点也记下来：`a INTEGER UNIQUE, view INTEGER` 里 view 前面隔着逗号，不能当成紧跟 UNIQUE
    if (!/\s/.test(c)) {
      frame().afterFromParen = false
      push({ raw: c, up: c, name: false })
    }
    out += c
    i++
  }

  return out
}

/**
 * 交给 D1 `exec()` 之前把 SQL 压成一行。
 *
 * D1 的 exec 按 `\n` 拆语句（文档原话：queries separated by `\n`）。插件用模板字符串写的
 * 多行 CREATE TABLE，第一行就是半截语句，报 `incomplete input` 且后面的全不执行——表一张都建不出来。
 * 同一行里用 `;` 分隔的多条语句它照常执行，所以把字符串以外的换行换成空格就行。
 * 运行时自己建表一直先把换行压成空格（events.ts、dedupe.ts），插件走的 ctx.db.exec 以前漏了这一步。
 *
 * 注释一并去掉：压成一行后 `--` 会把后面所有语句吞掉。引号里的换行动不得（改了就改了值），
 * 而 D1 碰到它一样会从中间拆开，所以直接报一个看得懂的错，不留给 D1 报 incomplete input。
 */
export function flattenForExec(sql: string): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const c = sql[i]!
    if (c === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i)
      i = nl < 0 ? sql.length : nl + 1
      out += ' '
      continue
    }
    if (c === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2)
      i = close < 0 ? sql.length : close + 2
      out += ' '
      continue
    }
    if (c === "'" || c === '"' || c === '`' || c === '[') {
      const end = quotedEnd(sql, i)
      // 没配对的引号是语法错误，原样交给 D1 去报
      if (end < 0) return out + sql.slice(i)
      const quoted = sql.slice(i, end)
      if (/[\r\n]/.test(quoted)) {
        throw new Error(
          `ctx.db.exec 的 SQL 里，引号内不能换行：${quoted.slice(0, 40)}…——D1 的 exec 按行拆语句，这类值请用 ctx.db.run() 绑定参数写入`,
        )
      }
      out += quoted
      i = end
      continue
    }
    out += c === '\n' || c === '\r' ? ' ' : c
    i++
  }
  return out
}

/** start 处是开引号，返回配对引号之后的位置；没配对返回 -1。'' "" `` 是转义，[ ] 没有转义 */
function quotedEnd(sql: string, start: number): number {
  const close = sql[start] === '[' ? ']' : sql[start]!
  let j = start + 1
  while (j < sql.length) {
    if (sql[j] !== close) j++
    else if (close !== ']' && sql[j + 1] === close) j += 2
    else return j + 1
  }
  return -1
}
