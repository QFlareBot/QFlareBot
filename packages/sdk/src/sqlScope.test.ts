/**
 * SDK 侧 sqlScope 边界用例测试：覆盖库名限定绕过、外键 REFERENCES、
 * 内置 JSON 表值函数、函数内 FROM、点号成员名与 UPDATE ... FROM CTE。
 */
import { describe, expect, it } from 'vitest'
import { scopeSql, tablePrefix } from './sqlScope.js'

const P = tablePrefix('hello')
const scope = (sql: string) => scopeSql(sql, P)

describe('库名限定（schema.table）拦截', () => {
  it('CTE 名与 main / temp 同名时，schema.table 仍必须拒绝', () => {
    for (const sql of [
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

  it('带本插件前缀或占位符的 schema.table 同样拒绝', () => {
    expect(() => scope(`SELECT * FROM ${P}main.rt_installs`)).toThrow(/不允许带库名限定/)
    expect(() => scope('SELECT * FROM {main}.rt_installs')).toThrow(/不允许带库名限定/)
    expect(() => scope('SELECT * FROM {main} /* c */ .rt_installs')).toThrow(/不允许带库名限定/)
    expect(() => scope('SELECT * FROM main.rt_installs')).toThrow(/不属于本插件的表名/)
    expect(() => scope('UPDATE OR.rt_installs SET x = 1')).toThrow(/不属于本插件的表名/)
  })

  it('非表位置上的 CTE 列限定与占位符列限定照常放行', () => {
    expect(scope('WITH main AS (SELECT 1 AS x) SELECT main.x FROM main')).toBe(
      'WITH main AS (SELECT 1 AS x) SELECT main.x FROM main',
    )
    expect(scope('SELECT {notes}.id FROM {notes}')).toBe('SELECT p_hello_notes.id FROM p_hello_notes')
    expect(scope('SELECT * FROM {a} JOIN {b} ON {a}.id = {b}.id')).toBe(
      'SELECT * FROM p_hello_a JOIN p_hello_b ON p_hello_a.id = p_hello_b.id',
    )
  })
})

describe('外键 REFERENCES 目标表校验', () => {
  it('拦截指向外部表、引号表名、他插件前缀、库名限定或 CTE/TVF 的外键', () => {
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

  it('放行占位符与已带本插件前缀的旧写法外键', () => {
    expect(scope('CREATE TABLE {orders} (id INT, uid INT REFERENCES {users}(id))')).toBe(
      'CREATE TABLE p_hello_orders (id INT, uid INT REFERENCES p_hello_users(id))',
    )
    expect(
      scope('CREATE TABLE {orders} (id INT, uid INT REFERENCES {users} ON DELETE CASCADE ON UPDATE RESTRICT)'),
    ).toBe('CREATE TABLE p_hello_orders (id INT, uid INT REFERENCES p_hello_users ON DELETE CASCADE ON UPDATE RESTRICT)')
    expect(
      scope(
        'CREATE TABLE {orders} (id INT, uid INT, FOREIGN KEY (uid) REFERENCES {users}(id) ON DELETE SET NULL ON UPDATE NO ACTION)',
      ),
    ).toBe(
      'CREATE TABLE p_hello_orders (id INT, uid INT, FOREIGN KEY (uid) REFERENCES p_hello_users(id) ON DELETE SET NULL ON UPDATE NO ACTION)',
    )
    expect(scope(`CREATE TABLE {orders} (id INT, uid INT REFERENCES ${P}users(id))`)).toBe(
      'CREATE TABLE p_hello_orders (id INT, uid INT REFERENCES p_hello_users(id))',
    )
    expect(scope('ALTER TABLE {orders} ADD COLUMN uid INT REFERENCES {users}(id)')).toBe(
      'ALTER TABLE p_hello_orders ADD COLUMN uid INT REFERENCES p_hello_users(id)',
    )
  })
})

describe('内置只读 JSON 表值函数（json_each / json_tree）', () => {
  it('在只读 FROM / JOIN / 逗号连接位置带 ( 调用时放行', () => {
    expect(scope('SELECT j.value FROM {items}, json_each({items}.tags) AS j')).toBe(
      'SELECT j.value FROM p_hello_items, json_each(p_hello_items.tags) AS j',
    )
    expect(scope('SELECT * FROM {items} JOIN json_tree(payload)')).toBe(
      'SELECT * FROM p_hello_items JOIN json_tree(payload)',
    )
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

  it('pragma_*、不带括号、写目标、库名限定、以及参数子查询/后续逗号连接中的越界表一律拦截', () => {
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

describe('函数调用内的 FROM（TRIM / SUBSTRING / EXTRACT）', () => {
  it('不把非子查询函数参数里的 FROM 当成表位置', () => {
    expect(scope("SELECT TRIM(' ' FROM name) FROM {users}")).toBe("SELECT TRIM(' ' FROM name) FROM p_hello_users")
    expect(scope("SELECT TRIM(BOTH 'x' FROM name), TRIM(FROM other) FROM {users}")).toBe(
      "SELECT TRIM(BOTH 'x' FROM name), TRIM(FROM other) FROM p_hello_users",
    )
    expect(scope('SELECT SUBSTRING(name FROM 1 FOR 3) FROM {users}')).toBe(
      'SELECT SUBSTRING(name FROM 1 FOR 3) FROM p_hello_users',
    )
    expect(scope('SELECT EXTRACT(YEAR FROM created_at) FROM {users}')).toBe(
      'SELECT EXTRACT(YEAR FROM created_at) FROM p_hello_users',
    )
    expect(scope("SELECT COALESCE(TRIM(' ' FROM a), SUBSTRING(b FROM 2)) FROM {users}")).toBe(
      "SELECT COALESCE(TRIM(' ' FROM a), SUBSTRING(b FROM 2)) FROM p_hello_users",
    )
    expect(scope("SELECT * FROM {users} WHERE TRIM(' ' FROM name) = 'alice'")).toBe(
      "SELECT * FROM p_hello_users WHERE TRIM(' ' FROM name) = 'alice'",
    )
    expect(scope("SELECT * FROM {a} JOIN {b} ON TRIM(' ' FROM a.name) = b.name")).toBe(
      "SELECT * FROM p_hello_a JOIN p_hello_b ON TRIM(' ' FROM a.name) = b.name",
    )
    expect(scope("DELETE FROM {users} WHERE TRIM(' ' FROM name) = ''")).toBe(
      "DELETE FROM p_hello_users WHERE TRIM(' ' FROM name) = ''",
    )
    expect(scope("UPDATE {users} SET name = TRIM(' ' FROM name) WHERE id = 1")).toBe(
      "UPDATE p_hello_users SET name = TRIM(' ' FROM name) WHERE id = 1",
    )
    expect(scope("INSERT INTO {users} (name) VALUES (TRIM(' ' FROM ?))")).toBe(
      "INSERT INTO p_hello_users (name) VALUES (TRIM(' ' FROM ?))",
    )
    expect(scope("SELECT * FROM json_each(TRIM(' ' FROM '[1,2]'))")).toBe(
      "SELECT * FROM json_each(TRIM(' ' FROM '[1,2]'))",
    )
    expect(scope("CREATE TABLE {users} (name TEXT CHECK (TRIM(' ' FROM name) != ''))")).toBe(
      "CREATE TABLE p_hello_users (name TEXT CHECK (TRIM(' ' FROM name) != ''))",
    )
  })

  it('语句自身及子查询中的 FROM 仍严格拦截外部表', () => {
    for (const sql of [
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

describe('点号成员访问与关键字解歧', () => {
  it('非表位置上紧跟 `.` 的列名不当成 SQL 关键字', () => {
    expect(scope('SELECT t.update FROM {t} t')).toBe('SELECT t.update FROM p_hello_t t')
    expect(scope('SELECT t.from, t.into, t.join, t.table, t.references, t.select, t.delete, t.where FROM {t} t')).toBe(
      'SELECT t.from, t.into, t.join, t.table, t.references, t.select, t.delete, t.where FROM p_hello_t t',
    )
    expect(scope('SELECT t.attach, t.detach, t.pragma FROM {t} t')).toBe(
      'SELECT t.attach, t.detach, t.pragma FROM p_hello_t t',
    )
    expect(scope('SELECT {t}.update, {t}.from, {t}.attach FROM {t}')).toBe(
      'SELECT p_hello_t.update, p_hello_t.from, p_hello_t.attach FROM p_hello_t',
    )
    expect(scope('WITH c AS (SELECT 1 AS v) SELECT t.delete FROM c AS t')).toBe(
      'WITH c AS (SELECT 1 AS v) SELECT t.delete FROM c AS t',
    )
    expect(scope('SELECT t.unique view FROM {t} t')).toBe('SELECT t.unique view FROM p_hello_t t')
    expect(
      scope('INSERT INTO {t} (id, "update") VALUES (1, 2) ON CONFLICT(id) DO UPDATE SET "update" = excluded.update'),
    ).toBe('INSERT INTO p_hello_t (id, "update") VALUES (1, 2) ON CONFLICT(id) DO UPDATE SET "update" = excluded.update')
    expect(scope('CREATE TRIGGER {tr} AFTER UPDATE ON {t} BEGIN INSERT INTO {log} (v) VALUES (NEW.update); END')).toBe(
      'CREATE TRIGGER p_hello_tr AFTER UPDATE ON p_hello_t BEGIN INSERT INTO p_hello_log (v) VALUES (NEW.update); END',
    )
    expect(scope("SELECT * FROM {t} t WHERE TRIM(t.from FROM t.update) = ''")).toBe(
      "SELECT * FROM p_hello_t t WHERE TRIM(t.from FROM t.update) = ''",
    )
  })

  it('真实表名检查与 ATTACH / DETACH / PRAGMA 封禁不被点号规则削弱', () => {
    expect(() => scope('SELECT t.update FROM rt_installs t')).toThrow(/不属于本插件的表名 rt_installs/)
    expect(() => scope('SELECT * FROM {a} JOIN {b} ON a.where = b.id, rt_installs')).toThrow(
      /不属于本插件的表名 rt_installs/,
    )
    expect(() => scope('SELECT "." FROM rt_installs')).toThrow(/不属于本插件的表名 rt_installs/)
    expect(() => scope('SELECT * FROM .rt_installs')).toThrow(/不属于本插件的表名 rt_installs/)
    expect(() => scope("ATTACH DATABASE 'x.db' AS other")).toThrow(/不允许使用 ATTACH/)
    expect(() => scope('DETACH DATABASE other')).toThrow(/不允许使用 DETACH/)
    expect(() => scope('PRAGMA table_list')).toThrow(/不允许使用 PRAGMA/)
    expect(() => scope('EXPLAIN PRAGMA table_list')).toThrow(/不允许使用 PRAGMA/)
    expect(() => scope('SELECT * FROM {t}; PRAGMA table_list')).toThrow(/不允许使用 PRAGMA/)
    expect(() => scope('SELECT "." PRAGMA table_list')).toThrow(/不允许使用 PRAGMA/)
  })
})

describe('UPDATE ... FROM CTE 支持与写目标拦截', () => {
  it('允许 UPDATE 的只读 FROM / JOIN / 逗号连接引用 CTE', () => {
    expect(scope('WITH c AS (SELECT 1 AS v) UPDATE {b} SET v = c.v FROM c')).toBe(
      'WITH c AS (SELECT 1 AS v) UPDATE p_hello_b SET v = c.v FROM c',
    )
    expect(scope('WITH c AS (SELECT 1 AS v) UPDATE OR IGNORE {b} SET v = c.v FROM c WHERE {b}.id = 1')).toBe(
      'WITH c AS (SELECT 1 AS v) UPDATE OR IGNORE p_hello_b SET v = c.v FROM c WHERE p_hello_b.id = 1',
    )
    expect(scope('WITH c AS (SELECT 1 AS v) UPDATE {b} SET v = c.v FROM {a} JOIN c ON {a}.id = c.v')).toBe(
      'WITH c AS (SELECT 1 AS v) UPDATE p_hello_b SET v = c.v FROM p_hello_a JOIN c ON p_hello_a.id = c.v',
    )
    expect(scope('WITH c AS (SELECT 1 AS v) UPDATE {b} SET v = c.v FROM {a}, c WHERE {a}.id = {b}.id')).toBe(
      'WITH c AS (SELECT 1 AS v) UPDATE p_hello_b SET v = c.v FROM p_hello_a, c WHERE p_hello_a.id = p_hello_b.id',
    )
    expect(scope('WITH c AS (SELECT 1 AS v) UPDATE {b} SET v = (SELECT v FROM c), w = 2 FROM c')).toBe(
      'WITH c AS (SELECT 1 AS v) UPDATE p_hello_b SET v = (SELECT v FROM c), w = 2 FROM c',
    )
    expect(scope("WITH c AS (SELECT 1 AS v) UPDATE {b} SET v = TRIM(' ' FROM c.v) FROM c")).toBe(
      "WITH c AS (SELECT 1 AS v) UPDATE p_hello_b SET v = TRIM(' ' FROM c.v) FROM c",
    )
    expect(scope('WITH c AS (SELECT 1 AS v) UPDATE {b} SET v = c.v FROM (SELECT 1 AS id) AS s JOIN c ON s.id = c.v')).toBe(
      'WITH c AS (SELECT 1 AS v) UPDATE p_hello_b SET v = c.v FROM (SELECT 1 AS id) AS s JOIN c ON s.id = c.v',
    )
    expect(scope('WITH c AS (SELECT 1 AS v) UPDATE {b} SET v = c.v FROM ({a} JOIN c ON 1)')).toBe(
      'WITH c AS (SELECT 1 AS v) UPDATE p_hello_b SET v = c.v FROM (p_hello_a JOIN c ON 1)',
    )
    expect(scope('WITH c AS (SELECT 1 AS v) UPDATE {b} SET v = c.v FROM c RETURNING id, v')).toBe(
      'WITH c AS (SELECT 1 AS v) UPDATE p_hello_b SET v = c.v FROM c RETURNING id, v',
    )
  })

  it('UPDATE 写目标绝不豁免 CTE，且 FROM 中的外部表仍拦截、CTE 不跨语句泄漏', () => {
    for (const sql of [
      'WITH c AS (SELECT 1 AS v) UPDATE c SET v = 1',
      'WITH c AS (SELECT 1 AS v) UPDATE c SET v = 1 FROM {b}',
      'WITH c AS (SELECT 1 AS v) UPDATE OR REPLACE c SET v = 1 FROM {b}',
      'UPDATE {b} SET v = 1 FROM rt_installs',
      'UPDATE {b} SET v = 1 FROM {a}, rt_installs',
      'UPDATE {b} SET v = 1 FROM {a} JOIN rt_installs ON 1',
      'UPDATE {b} SET v = 1 FROM (SELECT 1 FROM rt_installs) AS s',
      'WITH c AS (SELECT 1 AS v) UPDATE {b} SET v = 1 FROM c; SELECT * FROM c',
    ]) {
      expect(() => scope(sql), sql).toThrow(/不属于本插件的表名/)
    }
  })
})
