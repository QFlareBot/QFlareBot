/**
 * 表名占位展开、越界表名拦截与 exec 压行。
 */
import { describe, expect, it } from 'vitest'
import { flattenForExec, ReadOnlySqlError, scopeSql, tablePrefix } from './sqlScope.js'

const P = tablePrefix('hello')
const scope = (sql: string) => scopeSql(sql, P)
const squash = (sql: string) => sql.replace(/\s+/g, ' ').trim()

describe('只读 SQL', () => {
  it('保留查询、注释和字符串里的写入关键字', () => {
    const sql = "/* DELETE */ WITH items AS (SELECT value FROM {notes}) SELECT replace(value, ';UPDATE', '') FROM items"
    expect(scopeSql(sql, P, true)).toBe(scope(sql))
  })

  it.each([
    'UPDATE {notes} SET value = 1 RETURNING id',
    'SELECT 1; -- 下一条语句\n DROP TABLE {notes}',
    'WITH ids AS (SELECT id FROM {notes}) DELETE FROM {notes} WHERE id IN (SELECT id FROM ids)',
    'WITH ids AS (SELECT 1) REPLACE INTO {notes} SELECT * FROM ids',
  ])('拒绝 %s', (sql) => {
    expect(() => scopeSql(sql, P, true)).toThrow(ReadOnlySqlError)
    expect(scope(sql)).toContain('p_hello_notes')
  })
})

describe('tablePrefix 与占位符展开', () => {
  it('将插件名规范化为裸标识符前缀并展开常见 DDL/DML/索引/UPSERT 占位符', () => {
    expect(tablePrefix('hello')).toBe('p_hello_')
    expect(tablePrefix('@scope/my-plugin')).toBe('p__scope_my_plugin_')

    expect(scope('SELECT * FROM {notes} WHERE id = ?')).toBe('SELECT * FROM p_hello_notes WHERE id = ?')
    expect(scope('INSERT INTO {notes} (id) VALUES (?)')).toBe('INSERT INTO p_hello_notes (id) VALUES (?)')
    expect(scope('UPDATE {notes} SET x = ?')).toBe('UPDATE p_hello_notes SET x = ?')
    expect(scope('DELETE FROM {notes}')).toBe('DELETE FROM p_hello_notes')
    expect(scope('DROP TABLE {notes}')).toBe('DROP TABLE p_hello_notes')
    expect(scope('CREATE TABLE IF NOT EXISTS {notes} (id TEXT PRIMARY KEY)')).toBe(
      'CREATE TABLE IF NOT EXISTS p_hello_notes (id TEXT PRIMARY KEY)',
    )
    expect(scope('CREATE UNIQUE INDEX IF NOT EXISTS {notes_by_user} ON {notes}(user_id)')).toBe(
      'CREATE UNIQUE INDEX IF NOT EXISTS p_hello_notes_by_user ON p_hello_notes(user_id)',
    )
    expect(scope('SELECT * FROM {a} JOIN {b} ON a.id = b.id')).toBe('SELECT * FROM p_hello_a JOIN p_hello_b ON a.id = b.id')
    expect(scope('CREATE TABLE {a} (x); CREATE TABLE {b} (y);')).toBe('CREATE TABLE p_hello_a (x); CREATE TABLE p_hello_b (y);')
    expect(
      scope('INSERT INTO {notes} (id, val) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET val = excluded.val, ts = excluded.ts;'),
    ).toBe(
      'INSERT INTO p_hello_notes (id, val) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET val = excluded.val, ts = excluded.ts;',
    )
    // 已带前缀的旧写法同样合法
    expect(scope(`SELECT * FROM ${P}notes`)).toBe('SELECT * FROM p_hello_notes')
  })

  it('非法占位符给出可读错误', () => {
    expect(() => scope('SELECT * FROM {notes')).toThrow(/没有配对/)
    expect(() => scope('SELECT * FROM {no-tes}')).toThrow(/不合法/)
  })
})

describe('越界表名、引号表名、库名限定与危险语句拦截', () => {
  it('拒绝外部裸表名、sqlite_master、引号表名、RENAME TO 逃逸、视图/索引/触发器与逗号连接', () => {
    for (const sql of [
      'SELECT * FROM rt_manifest_plugins',
      'DROP TABLE p_other_data',
      'DELETE FROM rt_installs WHERE 1=1',
      'SELECT name FROM sqlite_master',
      'SELECT * FROM "rt_installs"',
      'SELECT * FROM `rt_installs`',
      'SELECT * FROM [rt_installs]',
      'ALTER TABLE {notes} RENAME TO escaped',
      'CREATE TABLE {ok} (x); DROP TABLE rt_installs;',
      'CREATE VIEW x AS SELECT * FROM {notes}',
      'CREATE TEMP VIEW IF NOT EXISTS x AS SELECT 1',
      'DROP VIEW x',
      'DROP INDEX IF EXISTS x',
      'CREATE UNIQUE INDEX x ON {notes}(a)',
      'CREATE TEMPORARY TRIGGER x AFTER INSERT ON {notes} BEGIN SELECT 1; END',
      'DROP TRIGGER x',
      'CREATE TRIGGER {tr} AFTER INSERT ON rt_installs BEGIN SELECT 1; END',
      'CREATE TRIGGER {tr} AFTER UPDATE OF view ON rt_installs BEGIN SELECT 1; END',
      'CREATE TRIGGER {tr} AFTER INSERT ON {t} BEGIN UPDATE rt_installs SET x = 1; END',
      'SELECT view FROM rt_installs',
      'SELECT trigger FROM {a} JOIN rt_installs ON 1',
      'SELECT a IS DISTINCT FROM b FROM rt_installs',
      'SELECT a IS NOT DISTINCT FROM b FROM rt_installs',
      'SELECT DISTINCT a FROM rt_installs',
      'WITH c(rt_installs) AS (SELECT 1) SELECT * FROM rt_installs',
      'SELECT * FROM {a}, rt_installs',
      'SELECT * FROM {a} AS a, rt_installs AS r',
      'SELECT * FROM (SELECT 1), sqlite_master',
      'SELECT * FROM (SELECT a, b FROM {x}) AS sub, sqlite_master',
      'SELECT * FROM (SELECT * FROM {a}, rt_installs) AS sub',
      'SELECT * FROM {a} JOIN {b} ON fn(a.id, b.id) = 1, rt_installs',
      'SELECT * FROM {a}, "rt_installs"',
      'SELECT * FROM (rt_installs)',
      'SELECT * FROM ({a}, rt_installs)',
      'UPDATE OR IGNORE rt_installs SET x = 1',
      'UPDATE OR rt_installs SET x = 1',
      'UPDATE OR ABORT abort SET x = 1',
      'SELECT * FROM or',
      'SELECT * FROM ignore',
    ]) {
      expect(() => scope(sql), sql).toThrow(/不属于本插件的表名|不允许用引号包住表名/)
    }
  })

  it('CTE 名与 main / temp 同名或带本插件前缀/占位符时，schema.table 仍必须拒绝', () => {
    for (const sql of [
      'SELECT * FROM main.rt_installs',
      `SELECT * FROM ${P}main.rt_installs`,
      'SELECT * FROM {main}.rt_installs',
      'SELECT * FROM {main} /* c */ .rt_installs',
      'UPDATE OR.rt_installs SET x = 1',
      'WITH main AS (SELECT 1) SELECT * FROM main.rt_installs',
      'WITH temp AS (SELECT 1) SELECT * FROM temp.sqlite_master',
      'WITH main AS (SELECT 1) SELECT * FROM main . rt_installs',
      'WITH main AS (SELECT 1) SELECT * FROM main /* comment */ . rt_installs',
      'WITH main AS (SELECT 1) SELECT * FROM main -- comment\n.rt_installs',
      'WITH main AS (SELECT 1) SELECT * FROM {a} JOIN main.rt_installs ON 1',
      'WITH main AS (SELECT 1) SELECT * FROM {a}, main.rt_installs',
      'WITH main AS (SELECT 1) SELECT * FROM (main.rt_installs)',
      'WITH main AS (SELECT 1) UPDATE {a} SET x = 1 FROM main.rt_installs',
    ]) {
      expect(() => scope(sql), sql).toThrow(/不允许带库名限定|不属于本插件的表名/)
    }
  })

  it('CTE 写目标绝不豁免，且 CTE 放行不跨语句泄漏', () => {
    for (const sql of [
      'WITH rt_installs AS (SELECT 1) DELETE FROM rt_installs',
      'WITH rt_installs AS (SELECT 1) UPDATE rt_installs SET x = 1',
      'WITH rt_installs AS (SELECT 1) UPDATE OR IGNORE rt_installs SET x = 1',
      'WITH rt_installs AS (SELECT 1) INSERT INTO rt_installs (a) VALUES (1)',
      'WITH rt_installs AS (SELECT 1) INSERT OR REPLACE INTO rt_installs (a) VALUES (1)',
      'WITH rt_installs AS (SELECT 1) REPLACE INTO rt_installs (a) VALUES (1)',
      'WITH rt_installs AS (SELECT 1) ALTER TABLE rt_installs ADD COLUMN x INT',
      'WITH rt_installs AS (SELECT 1) ALTER TABLE {notes} RENAME TO rt_installs',
      'WITH rt_installs AS (SELECT 1) DROP TABLE rt_installs',
      'WITH rt_installs AS (SELECT 1) CREATE TRIGGER {tr} AFTER INSERT ON rt_installs BEGIN SELECT 1; END',
      'WITH c AS (SELECT 1 AS v) UPDATE c SET v = 1 FROM {b}',
      'WITH c AS (SELECT 1 AS v) UPDATE OR REPLACE c SET v = 1 FROM {b}',
      'UPDATE {b} SET v = 1 FROM rt_installs',
      'UPDATE {b} SET v = 1 FROM {a}, rt_installs',
      'UPDATE {b} SET v = 1 FROM {a} JOIN rt_installs ON 1',
      'UPDATE {b} SET v = 1 FROM (SELECT 1 FROM rt_installs) AS s',
      'WITH rt_installs AS (SELECT 1) SELECT 1; SELECT * FROM rt_installs;',
      'WITH c AS (SELECT 1 AS v) UPDATE {b} SET v = 1 FROM c; SELECT * FROM c',
    ]) {
      expect(() => scope(sql), sql).toThrow(/不属于本插件的表名/)
    }
  })

  it('拦截指向外部表、引号表名、库名限定或 CTE/TVF 的外键 REFERENCES', () => {
    for (const sql of [
      'CREATE TABLE {orders} (id INT, uid INT REFERENCES rt_installs(id))',
      'CREATE TABLE {orders} (id INT, uid INT REFERENCES rt_installs)',
      'CREATE TABLE {orders} (id INT, uid INT, FOREIGN KEY (uid) REFERENCES rt_installs(id) ON DELETE CASCADE)',
      'CREATE TABLE {orders} (id INT, uid INT REFERENCES "rt_installs"(id))',
      'CREATE TABLE {orders} (id INT, uid INT REFERENCES p_other_users(id))',
      'CREATE TABLE {orders} (id INT, uid INT REFERENCES main.rt_installs(id))',
      `CREATE TABLE {orders} (id INT, uid INT REFERENCES ${P}main.rt_installs(id))`,
      'CREATE TABLE {orders} (id INT, uid INT REFERENCES {users}.rt_installs(id))',
      'ALTER TABLE {orders} ADD COLUMN uid INT REFERENCES rt_installs(id)',
      'WITH rt_installs AS (SELECT 1) CREATE TABLE {orders} (uid INT REFERENCES rt_installs(id))',
      'CREATE TABLE {orders} (uid INT REFERENCES json_each(id))',
    ]) {
      expect(() => scope(sql), sql).toThrow(/不属于本插件的表名|不允许用引号包住表名|不允许带库名限定/)
    }
  })

  it('ATTACH / DETACH / PRAGMA 封禁与点号/函数内子查询越界检查', () => {
    expect(() => scope("ATTACH DATABASE 'x.db' AS other")).toThrow(/不允许使用 ATTACH/)
    expect(() => scope('DETACH DATABASE other')).toThrow(/不允许使用 DETACH/)
    for (const sql of ['PRAGMA table_list', 'EXPLAIN PRAGMA table_list', 'SELECT * FROM {t}; PRAGMA table_list', 'SELECT "." PRAGMA table_list']) {
      expect(() => scope(sql), sql).toThrow(/不允许使用 PRAGMA/)
    }
    for (const sql of [
      'SELECT t.update FROM rt_installs t',
      'SELECT * FROM {a} JOIN {b} ON a.where = b.id, rt_installs',
      'SELECT "." FROM rt_installs',
      'SELECT * FROM .rt_installs',
      "SELECT TRIM(' ' FROM name) FROM rt_installs",
      "SELECT TRIM(' ' FROM (SELECT name FROM rt_installs)) FROM {users}",
      'SELECT SUBSTRING((SELECT x FROM rt_installs) FROM 1 FOR 3) FROM {users}',
      'SELECT * FROM (SELECT * FROM rt_installs)',
      "SELECT * FROM (SELECT TRIM(' ' FROM x) FROM rt_installs)",
      'SELECT * FROM {users} WHERE EXISTS (SELECT 1 FROM rt_installs)',
      'SELECT * FROM {users} WHERE id IN (SELECT id FROM rt_installs)',
      "SELECT * FROM {a} JOIN {b} ON TRIM(' ' FROM a.name) = b.name, rt_installs",
    ]) {
      expect(() => scope(sql), sql).toThrow(/不属于本插件的表名 rt_installs/)
    }
  })
})

describe('内置只读 JSON 表值函数（json_each / json_tree）', () => {
  it('在只读 FROM / JOIN / 逗号连接位置带 ( 调用时放行', () => {
    expect(scope('SELECT j.value FROM {items}, json_each({items}.tags) AS j')).toBe(
      'SELECT j.value FROM p_hello_items, json_each(p_hello_items.tags) AS j',
    )
    expect(scope('SELECT * FROM {items} JOIN json_tree(payload)')).toBe('SELECT * FROM p_hello_items JOIN json_tree(payload)')
    expect(scope("SELECT * FROM json_each('[1,2,3]')")).toBe("SELECT * FROM json_each('[1,2,3]')")
    expect(scope("SELECT * FROM {items} LEFT JOIN JSON_EACH({items}.tags, '$.list') AS j ON j.value = 'a'")).toBe(
      "SELECT * FROM p_hello_items LEFT JOIN JSON_EACH(p_hello_items.tags, '$.list') AS j ON j.value = 'a'",
    )
    expect(scope('SELECT * FROM json_tree /* c */ ( ? )')).toBe('SELECT * FROM json_tree /* c */ ( ? )')
    expect(scope('WITH d AS (SELECT tags FROM {items}) SELECT j.value FROM d, json_each(d.tags) AS j')).toBe(
      'WITH d AS (SELECT tags FROM p_hello_items) SELECT j.value FROM d, json_each(d.tags) AS j',
    )
    expect(scope("WITH j AS (SELECT value FROM json_each('[1,2]')) SELECT * FROM j")).toBe(
      "WITH j AS (SELECT value FROM json_each('[1,2]')) SELECT * FROM j",
    )
    expect(scope('UPDATE {items} SET total = j.value FROM json_each({items}.tags) AS j WHERE {items}.id = 1')).toBe(
      'UPDATE p_hello_items SET total = j.value FROM json_each(p_hello_items.tags) AS j WHERE p_hello_items.id = 1',
    )
    expect(scope("SELECT * FROM (json_each('[1,2]'))")).toBe("SELECT * FROM (json_each('[1,2]'))")
  })

  it('pragma_*、不带括号、写目标、库名限定、参数子查询及后续逗号连接越界表一律拦截', () => {
    for (const sql of [
      'SELECT * FROM pragma_table_list()',
      "SELECT * FROM pragma_table_info('rt_installs')",
      'SELECT * FROM pragma_database_list()',
      'SELECT * FROM pragma_table_list',
      "SELECT * FROM main.json_each('[1,2]')",
      "WITH main AS (SELECT 1) SELECT * FROM main.json_each('[1,2]')",
      'SELECT * FROM json_each',
      'SELECT * FROM json_tree WHERE 1=1',
      'SELECT * FROM json_each.rt_installs',
      'CREATE TABLE json_each(id INT)',
      'INSERT INTO json_each(a) VALUES (1)',
      "DELETE FROM json_each('[]')",
      'UPDATE json_each(a) SET x = 1',
      "SELECT * FROM json_each('[1,2]'), rt_installs",
      'SELECT * FROM {items}, json_each((SELECT payload FROM rt_installs))',
      "SELECT * FROM (json_each('[1,2]'), rt_installs)",
    ]) {
      expect(() => scope(sql), sql).toThrow(/不属于本插件的表名|不允许带库名限定/)
    }
  })
})

describe('不该误伤的合法语法', () => {
  it('字符串字面量、转义引号、注释与带转义双引号/反引号的标识符不误伤', () => {
    expect(scope(`INSERT INTO {notes} (j) VALUES ('{"a":1}')`)).toBe(`INSERT INTO p_hello_notes (j) VALUES ('{"a":1}')`)
    expect(scope(`INSERT INTO {notes} (t) VALUES ('FROM rt_installs')`)).toBe(`INSERT INTO p_hello_notes (t) VALUES ('FROM rt_installs')`)
    expect(scope(`INSERT INTO {notes} (t) VALUES ('it''s fine')`)).toBe(`INSERT INTO p_hello_notes (t) VALUES ('it''s fine')`)
    expect(scope('-- DROP TABLE rt_installs\nSELECT * FROM {notes}')).toBe('-- DROP TABLE rt_installs\nSELECT * FROM p_hello_notes')
    expect(scope('/* FROM rt_installs */ SELECT * FROM {notes}')).toBe('/* FROM rt_installs */ SELECT * FROM p_hello_notes')
    expect(scope('SELECT "a"" FROM rt_installs", `a``b` FROM {notes}')).toBe('SELECT "a"" FROM rt_installs", `a``b` FROM p_hello_notes')
  })

  it('CTE（含递归、列清单、DML 只读引用、UPDATE ... FROM）与子查询/列限定正常放行', () => {
    expect(scope('WITH recent AS (SELECT * FROM {notes}) SELECT * FROM recent')).toBe(
      'WITH recent AS (SELECT * FROM p_hello_notes) SELECT * FROM recent',
    )
    const rec = 'WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x<5) SELECT x FROM cnt'
    expect(scope(rec)).toBe(rec)
    expect(
      scope('WITH a (x) AS (SELECT 1), b(y, z) AS NOT MATERIALIZED (SELECT x, x FROM a) SELECT * FROM b JOIN {notes} ON 1'),
    ).toBe('WITH a (x) AS (SELECT 1), b(y, z) AS NOT MATERIALIZED (SELECT x, x FROM a) SELECT * FROM b JOIN p_hello_notes ON 1')
    expect(scope('WITH main AS (SELECT 1 AS x) SELECT main.x FROM main')).toBe('WITH main AS (SELECT 1 AS x) SELECT main.x FROM main')
    expect(scope('SELECT {notes}.id FROM {notes}')).toBe('SELECT p_hello_notes.id FROM p_hello_notes')
    expect(scope('WITH ids AS (SELECT id FROM {old}) DELETE FROM {notes} WHERE id IN (SELECT id FROM ids)')).toBe(
      'WITH ids AS (SELECT id FROM p_hello_old) DELETE FROM p_hello_notes WHERE id IN (SELECT id FROM ids)',
    )
    expect(scope('WITH src AS (SELECT id, text FROM {old}) INSERT INTO {notes} SELECT id, text FROM src')).toBe(
      'WITH src AS (SELECT id, text FROM p_hello_old) INSERT INTO p_hello_notes SELECT id, text FROM src',
    )
    expect(scope('WITH c AS (SELECT 1 AS v) UPDATE {b} SET v = c.v FROM c RETURNING id, v')).toBe(
      'WITH c AS (SELECT 1 AS v) UPDATE p_hello_b SET v = c.v FROM c RETURNING id, v',
    )
    expect(scope('WITH c AS (SELECT 1 AS v) UPDATE OR IGNORE {b} SET v = c.v FROM {a}, c WHERE {a}.id = {b}.id')).toBe(
      'WITH c AS (SELECT 1 AS v) UPDATE OR IGNORE p_hello_b SET v = c.v FROM p_hello_a, c WHERE p_hello_a.id = p_hello_b.id',
    )
    expect(scope('WITH c AS (SELECT 1 AS v) UPDATE {b} SET v = c.v FROM ({a} JOIN c ON 1)')).toBe(
      'WITH c AS (SELECT 1 AS v) UPDATE p_hello_b SET v = c.v FROM (p_hello_a JOIN c ON 1)',
    )
  })

  it('关键字解歧：view/trigger 列名、触发器、IS DISTINCT FROM、RENAME COLUMN、外键、UPDATE OR、点号成员与函数内 FROM', () => {
    expect(scope('CREATE TABLE {t} (a TEXT UNIQUE, view INTEGER, trigger TEXT)')).toBe(
      'CREATE TABLE p_hello_t (a TEXT UNIQUE, view INTEGER, trigger TEXT)',
    )
    expect(scope('SELECT trigger, view FROM {a} AS a JOIN {b} AS b ON a.id = b.id')).toBe(
      'SELECT trigger, view FROM p_hello_a AS a JOIN p_hello_b AS b ON a.id = b.id',
    )
    expect(
      scope(
        'CREATE TRIGGER {tr} AFTER UPDATE OF view ON {t} BEGIN INSERT INTO {log} (id) VALUES (NEW.id) ON CONFLICT(id) DO UPDATE SET n = n + 1; END',
      ),
    ).toBe(
      'CREATE TRIGGER p_hello_tr AFTER UPDATE OF view ON p_hello_t BEGIN INSERT INTO p_hello_log (id) VALUES (NEW.id) ON CONFLICT(id) DO UPDATE SET n = n + 1; END',
    )
    expect(scope('SELECT a IS DISTINCT FROM b FROM {t} WHERE a IS NOT DISTINCT FROM ?')).toBe(
      'SELECT a IS DISTINCT FROM b FROM p_hello_t WHERE a IS NOT DISTINCT FROM ?',
    )
    expect(scope('ALTER TABLE {notes} RENAME COLUMN rename TO b')).toBe('ALTER TABLE p_hello_notes RENAME COLUMN rename TO b')
    expect(scope('ALTER TABLE {notes} RENAME a TO b')).toBe('ALTER TABLE p_hello_notes RENAME a TO b')
    expect(scope('ALTER TABLE {notes} RENAME TO {notes2}')).toBe('ALTER TABLE p_hello_notes RENAME TO p_hello_notes2')
    for (const action of ['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION']) {
      expect(scope(`CREATE TABLE {child} (id INT, pid INT REFERENCES {parent}(id) ON DELETE CASCADE ON UPDATE ${action})`)).toBe(
        `CREATE TABLE p_hello_child (id INT, pid INT REFERENCES p_hello_parent(id) ON DELETE CASCADE ON UPDATE ${action})`,
      )
    }
    expect(scope(`CREATE TABLE {orders} (id INT, uid INT REFERENCES ${P}users(id))`)).toBe(
      'CREATE TABLE p_hello_orders (id INT, uid INT REFERENCES p_hello_users(id))',
    )
    for (const action of ['ABORT', 'FAIL', 'IGNORE', 'REPLACE', 'ROLLBACK']) {
      expect(scope(`UPDATE OR ${action} {notes} SET x = 1`)).toBe(`UPDATE OR ${action} p_hello_notes SET x = 1`)
    }
    expect(scope('SELECT t.from, t.into, t.join, t.table, t.references, t.select, t.delete, t.where, t.attach, t.pragma FROM {t} t')).toBe(
      'SELECT t.from, t.into, t.join, t.table, t.references, t.select, t.delete, t.where, t.attach, t.pragma FROM p_hello_t t',
    )
    expect(scope("SELECT TRIM(' ' FROM name), SUBSTRING(name FROM 1 FOR 3), EXTRACT(YEAR FROM created_at) FROM {users}")).toBe(
      "SELECT TRIM(' ' FROM name), SUBSTRING(name FROM 1 FOR 3), EXTRACT(YEAR FROM created_at) FROM p_hello_users",
    )
    expect(scope("SELECT * FROM {t} t WHERE TRIM(t.from FROM t.update) = ''")).toBe(
      "SELECT * FROM p_hello_t t WHERE TRIM(t.from FROM t.update) = ''",
    )
    expect(scope('SELECT * FROM {a}, {b} ORDER BY a.x, b.y LIMIT 10, 20')).toBe(
      'SELECT * FROM p_hello_a, p_hello_b ORDER BY a.x, b.y LIMIT 10, 20',
    )
    expect(scope('SELECT * FROM {notes} WINDOW w1 AS (ORDER BY a), w2 AS (ORDER BY b)')).toBe(
      'SELECT * FROM p_hello_notes WINDOW w1 AS (ORDER BY a), w2 AS (ORDER BY b)',
    )
  })
})

describe('flattenForExec：交给 D1 exec 之前压成一行', () => {
  it('压行、去注释、保留引号内字符、拒绝引号内换行、放行未闭合引号', () => {
    const flat = flattenForExec(`
      CREATE TABLE IF NOT EXISTS t (
        a TEXT NOT NULL -- 备注
      );\r
      /* 块\n注释 */ CREATE INDEX IF NOT EXISTS t_a ON t(a);
    `)
    expect(flat).not.toMatch(/[\r\n]/)
    expect(squash(flat)).toBe('CREATE TABLE IF NOT EXISTS t ( a TEXT NOT NULL ); CREATE INDEX IF NOT EXISTS t_a ON t(a);')

    const quoted = `INSERT INTO t (v, w) VALUES ('a -- b; c', 'it''s /* x */') ; SELECT "col--x", [odd;name], \`q\`\`q\` FROM t`
    expect(flattenForExec(quoted)).toBe(quoted)

    expect(() => flattenForExec("INSERT INTO t (v) VALUES ('第一行\n第二行')")).toThrow(/引号内不能换行/)
    expect(() => flattenForExec('CREATE TABLE "a\nb" (x)')).toThrow(/引号内不能换行/)
    expect(flattenForExec("SELECT 'oops\nFROM t")).toBe("SELECT 'oops\nFROM t")
  })
})
