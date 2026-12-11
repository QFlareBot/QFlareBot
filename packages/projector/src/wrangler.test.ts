import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { makeProjection } from './__fixtures__/manifest.js'
import { parseJsonc, stripJsonComments } from './jsonc.js'
import { project } from './project.js'
import type { BaseBindings } from './types.js'
import {
  PROVISIONED_PLACEHOLDER,
  applyAdminLoginRateLimitPeriod,
  deriveBindings,
  generateWranglerConfig,
  resolveState,
  type WranglerConfig,
} from './wrangler.js'

type CfEnvKey = 'CF_KV_ID' | 'CF_D1_ID' | 'CF_R2_NAME' | 'CF_CUSTOM_DOMAIN' | 'CF_WORKER_NAME' | 'CF_WORKERS_DEV'
const savedEnv = new Map<CfEnvKey, string | undefined>()

function setEnv(vars: Partial<Record<CfEnvKey, string | undefined>>) {
  for (const [key, value] of Object.entries(vars) as Array<[CfEnvKey, string | undefined]>) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
})

const projectEmpty = (bindings: BaseBindings) =>
  project({
    manifest: { core: { version: '1.0.0' }, plugins: [] },
    fetchArtifact: async () => 'export {}',
    compatibilityDate: '2026-09-01',
    bindings,
  })

describe('jsonc', () => {
  it('去掉行注释、块注释与尾随逗号，保留字符串内容', () => {
    const text = `{
  // 行注释
  "name": "bot", /* 块注释 */
  "url": "http://x/y", // 字符串内的 // 不受影响
  "arr": [1, 2, ],
  "esc": "a\\"b // 仍在字符串内",
  "nested": { "k": "v", },
}`
    expect(parseJsonc(text)).toEqual({
      name: 'bot',
      url: 'http://x/y',
      arr: [1, 2],
      esc: 'a"b // 仍在字符串内',
      nested: { k: 'v' },
    })
  })

  it('注释替换为空白，保留行号', () => {
    const out = stripJsonComments('{\n/* a\nb */ "x": 1 // c\n}')
    expect(out.split('\n')).toHaveLength(4)
    expect(JSON.parse(out)).toEqual({ x: 1 })
  })

  // 回归：逗号与 ] / } 之间隔着注释时以前认不出是尾随逗号，JSON.parse 直接报错——
  // 照提示往 wrangler.jsonc 的 migrations 里补一项时很容易这样写
  it('尾随逗号后面跟着注释也能去掉', () => {
    expect(parseJsonc('{"a":[1, // c\n]}')).toEqual({ a: [1] })
    expect(parseJsonc('{"a":1, /* c */ }')).toEqual({ a: 1 })
    expect(parseJsonc('{"a":1, /* c */ // d\n /* e */ }')).toEqual({ a: 1 })
    expect(
      parseJsonc(`{
  "migrations": [
    { "tag": "v1", "new_sqlite_classes": ["Own"] },
    { "tag": "p-foo-game", "new_sqlite_classes": ["P_foo_Game"] }, // 装 foo 时补的
  ],
}`),
    ).toEqual({
      migrations: [
        { tag: 'v1', new_sqlite_classes: ['Own'] },
        { tag: 'p-foo-game', new_sqlite_classes: ['P_foo_Game'] },
      ],
    })
  })

  it('字符串里的逗号、注释符号与括号原样保留', () => {
    expect(parseJsonc('{"a":", ]", "b":"// , }", "c":"/* , */"}')).toEqual({ a: ', ]', b: '// , }', c: '/* , */' })
  })
})

describe('deriveBindings', () => {
  it('从 wrangler 配置推导 bindings，非字符串 vars 序列化', () => {
    const { bindings, warnings } = deriveBindings({
      kv_namespaces: [{ binding: 'KV', id: 'kv1' }],
      d1_databases: [{ binding: 'DB', database_id: 'db1' }],
      r2_buckets: [{ binding: 'R2', bucket_name: 'b' }],
      vars: { A: 'x', B: { c: 1 } },
      images: { binding: 'IMAGES' },
      browser: { binding: 'BROWSER', remote: true },
      ai: { binding: 'AI', remote: true },
    })
    expect(bindings).toEqual({
      kv: { binding: 'KV', namespaceId: 'kv1' },
      d1: { binding: 'DB', databaseId: 'db1' },
      r2: { binding: 'R2', bucketName: 'b' },
      vars: { A: 'x', B: '{"c":1}' },
      images: { binding: 'IMAGES' },
      browser: { binding: 'BROWSER' },
      ai: { binding: 'AI' },
    })
    expect(warnings).toEqual([])
  })

  it('缺 id 时用占位符并给出提醒；完全缺失时使用默认 binding 名', () => {
    const { bindings, warnings } = deriveBindings({
      kv_namespaces: [{ binding: 'KV' }],
      d1_databases: [{ binding: 'DB' }],
    })
    expect(bindings.kv.namespaceId).toBe(PROVISIONED_PLACEHOLDER)
    expect(bindings.d1.databaseId).toBe(PROVISIONED_PLACEHOLDER)
    expect(bindings).not.toHaveProperty('r2')
    expect(bindings).not.toHaveProperty('vars')
    expect(bindings).not.toHaveProperty('images')
    expect(bindings).not.toHaveProperty('browser')
    expect(bindings).not.toHaveProperty('ai')
    expect(bindings).not.toHaveProperty('rateLimits')
    expect(warnings).toHaveLength(2)

    const empty = deriveBindings({})
    expect(empty.bindings.kv.binding).toBe('KV')
    expect(empty.bindings.d1.binding).toBe('DB')
    expect(empty.warnings.length).toBeGreaterThan(0)
  })

  it('配置缺失 id 时从 CF_* 环境变量自动补齐并去掉首尾空白（不传 bindings 也生效）', () => {
    setEnv({ CF_KV_ID: ' env-kv-id ', CF_D1_ID: 'env-d1-id', CF_R2_NAME: 'env-r2-name' })
    const templateBase: WranglerConfig = {
      name: 'qqbot',
      kv_namespaces: [{ binding: 'KV' }],
      d1_databases: [{ binding: 'DB', database_name: 'qqbot' }],
      r2_buckets: [{ binding: 'R2' }],
    }
    const { bindings, warnings } = deriveBindings(templateBase)
    expect(bindings.kv.namespaceId).toBe('env-kv-id')
    expect(bindings.d1.databaseId).toBe('env-d1-id')
    expect(bindings.r2?.bucketName).toBe('env-r2-name')
    expect(warnings).toEqual([])

    const out = generateWranglerConfig({ base: templateBase, projection: makeProjection(), mainPath: 'out/index.js' })
    expect(out.kv_namespaces).toEqual([{ binding: 'KV', id: 'env-kv-id' }])
    expect(out.d1_databases).toEqual([{ binding: 'DB', database_name: 'qqbot', database_id: 'env-d1-id' }])
    expect(out.r2_buckets).toEqual([{ binding: 'R2', bucket_name: 'env-r2-name' }])
  })

  // 回归：D1/R2 哨兵（含首尾空白）优先于模板硬编码值，推导、resolveState、元数据与 Wrangler 剥离保持一致
  it('CF_D1_ID / CF_R2_NAME 为 none 时显式跳过：不报缺 id，元数据与 Wrangler 均剥离', async () => {
    setEnv({ CF_D1_ID: ' none ', CF_R2_NAME: 'none\n' })
    const base: WranglerConfig = {
      name: 'qqbot',
      kv_namespaces: [{ binding: 'KV', id: 'kv1' }],
      d1_databases: [{ binding: 'DB', database_id: 'd1-tmpl', database_name: 'qqbot' }],
      r2_buckets: [{ binding: 'R2', bucket_name: 'r2-tmpl' }],
    }
    const { bindings, warnings } = deriveBindings(base)
    expect(bindings.d1.databaseId).toBe(PROVISIONED_PLACEHOLDER)
    expect(bindings.r2?.bucketName).toBe(PROVISIONED_PLACEHOLDER)
    expect(warnings).toEqual([])
    expect(resolveState(bindings)).toEqual({ kv: 'resolved', d1: 'skipped', r2: 'skipped' })

    // 模板未硬编码 id 时同样不报缺 id
    expect(
      deriveBindings({
        kv_namespaces: [{ binding: 'KV', id: 'kv1' }],
        d1_databases: [{ binding: 'DB', database_name: 'qqbot' }],
        r2_buckets: [{ binding: 'R2' }],
      }).warnings,
    ).toEqual([])

    const projection = await projectEmpty(bindings)
    expect(projection.metadata.bindings.map((b) => b.type)).toEqual(['kv_namespace'])

    for (const generated of [
      generateWranglerConfig({ base, bindings, projection, mainPath: 'dist/index.js' }),
      generateWranglerConfig({ base, projection, mainPath: 'dist/index.js' }),
    ]) {
      expect(generated.d1_databases).toBeUndefined()
      expect(generated.r2_buckets).toBeUndefined()
      expect(generated.kv_namespaces).toEqual([{ binding: 'KV', id: 'kv1' }])
    }
  })

  // 回归：KV 是必需资源，CF_KV_ID=none 不能当成跳过，也不能覆盖模板已写明的 id
  it('CF_KV_ID=none 不算跳过：缺 id 时告警且 unresolved（不剥离），模板有 id 时照用模板值', () => {
    setEnv({ CF_KV_ID: 'none' })
    const noIdBase: WranglerConfig = {
      name: 'qqbot',
      kv_namespaces: [{ binding: 'KV' }],
      d1_databases: [{ binding: 'DB', database_id: 'd1' }],
    }
    const noId = deriveBindings(noIdBase)
    expect(noId.bindings.kv.namespaceId).toBe(PROVISIONED_PLACEHOLDER)
    expect(noId.warnings).toEqual([expect.stringContaining('CF_KV_ID=none 不受支持')])
    expect(resolveState(noId.bindings).kv).toBe('unresolved')
    expect(
      generateWranglerConfig({ base: noIdBase, projection: makeProjection(), mainPath: 'out/index.js', bindings: noId.bindings }).kv_namespaces,
    ).toEqual([{ binding: 'KV' }])

    const withIdBase: WranglerConfig = { name: 'qqbot', kv_namespaces: [{ binding: 'KV', id: 'kv-tmpl' }] }
    const withId = deriveBindings(withIdBase)
    expect(resolveState(withId.bindings).kv).toBe('resolved')
    expect(
      generateWranglerConfig({ base: withIdBase, projection: makeProjection(), mainPath: 'out/index.js', bindings: withId.bindings }).kv_namespaces,
    ).toEqual([{ binding: 'KV', id: 'kv-tmpl' }])
  })
})

describe('投影邮件绑定', () => {
  const fixed = { name: 'ALERTS', destination_address: 'admin@example.com' }
  const allowlist = {
    name: 'SUPPORT',
    allowed_sender_addresses: ['support@example.com'],
    allowed_destination_addresses: ['team@example.com'],
  }
  it.each([
    { label: '旧模板未声明', config: {}, expected: [] },
    {
      label: '多个绑定与收发地址限制',
      config: { send_email: [{ name: 'EMAIL' }, { ...fixed, remote: true }, allowlist] },
      expected: [{ type: 'send_email', name: 'EMAIL' }, { type: 'send_email', ...fixed }, { type: 'send_email', ...allowlist }],
    },
  ])('$label', async ({ config, expected }) => {
    const base: WranglerConfig = { ...config, kv_namespaces: [{ binding: 'KV', id: 'kv-id' }] }
    const { bindings } = deriveBindings(base)
    const projection = await projectEmpty(bindings)
    expect(projection.metadata.bindings.filter((b) => b.type === 'send_email')).toEqual(expected)
    const generated = generateWranglerConfig({ base, bindings, projection, mainPath: 'dist/index.js' })
    expect(generated.send_email).toEqual(base.send_email)
  })
})

describe('投影 Workers AI 绑定', () => {
  it.each([
    { label: '旧模板未声明', config: {}, expected: [] },
    { label: '标准绑定（剥离本地 remote）', config: { ai: { binding: 'AI', remote: true } }, expected: [{ type: 'ai', name: 'AI' }] },
    {
      label: '保留 staging 开关',
      config: { ai: { binding: 'AI', staging: true, remote: true } },
      expected: [{ type: 'ai', name: 'AI', staging: true }],
    },
  ])('$label', async ({ config, expected }) => {
    const base: WranglerConfig = { ...config, kv_namespaces: [{ binding: 'KV', id: 'kv-id' }] }
    const { bindings } = deriveBindings(base)
    const projection = await projectEmpty(bindings)
    expect(projection.metadata.bindings.filter((b) => b.type === 'ai')).toEqual(expected)
    const generated = generateWranglerConfig({ base, bindings, projection, mainPath: 'dist/index.js' })
    expect(generated.ai).toEqual(base.ai)
  })
})

describe('登录限流与种子模板契约', () => {
  it('从登录限流绑定返回周期，移除绑定时仅删除周期变量', () => {
    const vars = { ADMIN_LOGIN_RATE_LIMIT_PERIOD: '60', ENV: 'prod' }
    const config: Pick<WranglerConfig, 'ratelimits' | 'vars'> = {
      vars,
      ratelimits: [{ name: 'ADMIN_LOGIN_RATE_LIMIT', namespace_id: '101', simple: { limit: 5, period: 10 } }],
    }

    expect(applyAdminLoginRateLimitPeriod(config)).toBe('10')
    expect(config.vars).toEqual({ ADMIN_LOGIN_RATE_LIMIT_PERIOD: '10', ENV: 'prod' })
    expect(vars.ADMIN_LOGIN_RATE_LIMIT_PERIOD).toBe('60')

    delete config.ratelimits
    expect(applyAdminLoginRateLimitPeriod(config)).toBeUndefined()
    expect(config.vars).toEqual({ ENV: 'prod' })
  })

  it.each([
    {
      action: '覆盖',
      rateLimits: [{ name: 'ADMIN_LOGIN_RATE_LIMIT', namespace_id: '202', simple: { limit: 5, period: 10 as const } }],
      period: '10',
    },
    { action: '清空', rateLimits: [] },
    { action: '省略' },
  ])('$action基础限流配置时，Wrangler 与版本元数据一致', async ({ rateLimits, period }) => {
    const base: WranglerConfig = {
      kv_namespaces: [{ binding: 'KV', id: 'kv-id' }],
      ratelimits: [{ name: 'ADMIN_LOGIN_RATE_LIMIT', namespace_id: '101', simple: { limit: 10, period: 60 } }],
      vars: { ADMIN_LOGIN_RATE_LIMIT_PERIOD: '60', ENV: 'prod' },
    }
    const { rateLimits: _baseRateLimits, ...baseBindings } = deriveBindings(base).bindings
    const bindings: BaseBindings = rateLimits ? { ...baseBindings, rateLimits } : baseBindings
    const projection = await projectEmpty(bindings)
    const options = { base, projection, mainPath: 'dist/index.js' }

    for (const generated of [generateWranglerConfig({ ...options, bindings }), generateWranglerConfig(options)]) {
      expect(generated.ratelimits ?? []).toEqual(rateLimits ?? [])
      expect(generated.vars).toEqual({ ENV: 'prod', ...(period ? { ADMIN_LOGIN_RATE_LIMIT_PERIOD: period } : {}) })
    }
    expect(projection.metadata.bindings.filter((binding) => binding.type === 'ratelimit')).toEqual(
      (rateLimits ?? []).map((binding) => ({ type: 'ratelimit', ...binding })),
    )
    expect(projection.metadata.bindings.filter(({ name }) => name === 'ADMIN_LOGIN_RATE_LIMIT_PERIOD')).toEqual(
      period ? [{ type: 'plain_text', name: 'ADMIN_LOGIN_RATE_LIMIT_PERIOD', text: period }] : [],
    )
  })

  // 跨包守门：apps/seed/wrangler.jsonc 只声明 binding 名不硬编码资源标识，且登录限流同步到两端
  it('种子模板只声明 binding 名，并将登录限流同步到 Wrangler 与版本元数据', async () => {
    const base = parseJsonc<WranglerConfig>(readFileSync(new URL('../../../apps/seed/wrangler.jsonc', import.meta.url), 'utf8'))
    expect(base.kv_namespaces?.[0]).toEqual({ binding: 'KV' })
    expect(base.r2_buckets?.[0]).toEqual({ binding: 'R2' })
    expect(base.d1_databases?.[0]).toEqual({ binding: 'DB', database_name: 'qqbot' })
    expect(base.images).toEqual({ binding: 'IMAGES' })
    expect(base.browser).toEqual({ binding: 'BROWSER' })
    expect(base.ai).toEqual({ binding: 'AI' })
    expect(base.send_email).toEqual([{ name: 'EMAIL' }])

    const { bindings } = deriveBindings(base)
    const expectedRateLimit = {
      name: 'ADMIN_LOGIN_RATE_LIMIT',
      namespace_id: expect.stringMatching(/^[1-9]\d*$/),
      simple: { limit: 10, period: 60 },
    }
    expect(bindings.rateLimits).toEqual([expectedRateLimit])

    const projection = await projectEmpty(bindings)
    const generated = generateWranglerConfig({ base, bindings, projection, mainPath: 'dist/index.js' })
    expect(generated.ratelimits).toEqual([expectedRateLimit])
    expect(generated.vars?.ADMIN_LOGIN_RATE_LIMIT_PERIOD).toBe('60')
    expect(projection.metadata.bindings.filter((b) => b.type === 'ratelimit')).toEqual([{ type: 'ratelimit', ...expectedRateLimit }])
    expect(projection.metadata.bindings.filter(({ name }) => name === 'ADMIN_LOGIN_RATE_LIMIT_PERIOD')).toEqual([
      { type: 'plain_text', name: 'ADMIN_LOGIN_RATE_LIMIT_PERIOD', text: '60' },
    ])
  })
})

describe('generateWranglerConfig', () => {
  const base = {
    name: 'bot',
    main: 'src/index.ts',
    compatibility_date: '2025-01-01',
    kv_namespaces: [{ binding: 'KV', id: 'kv1' }],
    durable_objects: { bindings: [{ name: 'OWN', class_name: 'Own' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['Own'] }],
  }

  /** DO 用例需要一个已声明插件类迁移的模板——migrations 是只追加历史，构建机不再替你合成 */
  const doBase = {
    ...base,
    migrations: [
      { tag: 'v1', new_sqlite_classes: ['Own'] },
      { tag: 'v2', new_sqlite_classes: ['P_foo_Game', 'P_x_Y'] },
    ],
  }

  const plainBase = { name: 'bot', compatibility_date: '2025-01-01' }

  const withDo = (...names: string[]) =>
    makeProjection({
      metadata: {
        ...makeProjection().metadata,
        exports: Object.fromEntries(names.map((n) => [n, { type: 'durable-object' as const, storage: 'sqlite' as const }])),
      },
    })

  it('指向投影输出、关闭打包、追加插件 DO 绑定；模板已有 migrations 时沿用老模型且绝不产出 exports', () => {
    const out = generateWranglerConfig({ base: doBase, projection: withDo('P_foo_Game'), mainPath: '.projected/index.js' })
    expect(out.name).toBe('bot')
    expect(out.main).toBe('.projected/index.js')
    expect(out.no_bundle).toBe(true)
    expect(out.rules).toEqual([{ type: 'ESModule', globs: ['**/*.js'] }])
    expect(out.compatibility_date).toBe('2025-01-01')
    expect(out.durable_objects).toEqual({
      bindings: [
        { name: 'OWN', class_name: 'Own' },
        { name: 'P_foo_Game', class_name: 'P_foo_Game' },
      ],
    })
    // 原样保留模板里的迁移，与 exports 互斥
    expect(out.migrations).toEqual(doBase.migrations)
    expect(out).not.toHaveProperty('exports')
  })

  it('插件 DO 类没出现在 migrations 里就报错，并给出该追加的条目', () => {
    expect(() => generateWranglerConfig({ base, projection: withDo('P_foo_Game'), mainPath: 'o/index.js' })).toThrow(
      /P_foo_Game[\s\S]*new_sqlite_classes": \["P_foo_Game"\]/,
    )
  })

  describe('migrations 按历史重放', () => {
    it('改名进来的（renamed_classes 的 to）与从别的脚本挪进来的（transferred_classes 的 to）都算已有', () => {
      const migrationsBase = {
        name: 'bot',
        migrations: [
          { tag: 'v1', new_sqlite_classes: ['P_foo_Old'] },
          { tag: 'v2', renamed_classes: [{ from: 'P_foo_Old', to: 'P_foo_Game' }] },
          { tag: 'v3', transferred_classes: [{ from: 'Room', from_script: 'other-bot', to: 'P_bar_Room' }] },
        ],
      }
      const warnings: string[] = []
      expect(() =>
        generateWranglerConfig({ base: migrationsBase, projection: withDo('P_foo_Game', 'P_bar_Room'), mainPath: 'o/index.js', warnings }),
      ).not.toThrow()
      expect(warnings).toEqual([])
    })

    it('改名前的旧名、删掉的类从已有里减掉', () => {
      const renamed = {
        name: 'bot',
        migrations: [
          { tag: 'v1', new_sqlite_classes: ['P_foo_Old'] },
          { tag: 'v2', renamed_classes: [{ from: 'P_foo_Old', to: 'P_foo_New' }] },
        ],
      }
      expect(() => generateWranglerConfig({ base: renamed, projection: withDo('P_foo_Old'), mainPath: 'o/index.js' })).toThrow(/P_foo_Old/)

      const deleted = {
        name: 'bot',
        migrations: [
          { tag: 'v1', new_sqlite_classes: ['P_foo_Game'] },
          { tag: 'v2', deleted_classes: ['P_foo_Game'] },
        ],
      }
      expect(() => generateWranglerConfig({ base: deleted, projection: withDo('P_foo_Game'), mainPath: 'o/index.js' })).toThrow(
        /没有出现在 migrations 里：P_foo_Game/,
      )
    })

    it('删掉之后又新建回来（按顺序处理）算已有', () => {
      const recreated = {
        name: 'bot',
        migrations: [
          { tag: 'v1', new_sqlite_classes: ['P_foo_Game'] },
          { tag: 'v2', deleted_classes: ['P_foo_Game'] },
          { tag: 'v3', new_sqlite_classes: ['P_foo_Game'] },
        ],
      }
      expect(() => generateWranglerConfig({ base: recreated, projection: withDo('P_foo_Game'), mainPath: 'o/index.js' })).not.toThrow()
    })

    it('类建在 new_classes（KV 后端）而版本元数据按 sqlite 声明：只警告，不失败；改名沿用旧类的后端', () => {
      const kvMigrated = {
        name: 'bot',
        migrations: [
          { tag: 'v1', new_classes: ['P_foo_Old'] },
          { tag: 'v2', renamed_classes: [{ from: 'P_foo_Old', to: 'P_foo_Game' }] },
          { tag: 'v3', new_sqlite_classes: ['P_bar_Room'] },
        ],
      }
      const warnings: string[] = []
      generateWranglerConfig({ base: kvMigrated, projection: withDo('P_foo_Game', 'P_bar_Room'), mainPath: 'o/index.js', warnings })
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('P_foo_Game')
      expect(warnings[0]).not.toContain('P_bar_Room')
      expect(warnings[0]).toContain('new_sqlite_classes')
    })
  })

  describe('模板没有 migrations 时用声明式 exports（免人工维护历史）', () => {
    it('自动产出多个插件 DO 的 exports 与绑定，且不带 migrations', () => {
      const out = generateWranglerConfig({
        base: plainBase,
        projection: withDo('P_alpha_Room', 'P_beta_Counter'),
        mainPath: 'o/index.js',
      })
      expect(out.exports).toEqual({
        P_alpha_Room: { type: 'durable-object', storage: 'sqlite' },
        P_beta_Counter: { type: 'durable-object', storage: 'sqlite' },
      })
      expect(out).not.toHaveProperty('migrations')
      expect(out.durable_objects).toEqual({
        bindings: [
          { name: 'P_alpha_Room', class_name: 'P_alpha_Room' },
          { name: 'P_beta_Counter', class_name: 'P_beta_Counter' },
        ],
      })
    })

    it('模板自己已有的 exports 会被保留并与插件类合并，不校验 migrations', () => {
      const out = generateWranglerConfig({
        base: { ...plainBase, exports: { Own: { type: 'durable-object', storage: 'sqlite' } } },
        projection: withDo('P_foo_Game'),
        mainPath: 'o/index.js',
      })
      expect(out.exports).toEqual({
        Own: { type: 'durable-object', storage: 'sqlite' },
        P_foo_Game: { type: 'durable-object', storage: 'sqlite' },
      })
      expect(out).not.toHaveProperty('migrations')
    })

    it('无插件 DO 但模板已有 legacy migrations 时保留 migrations 且不注入 exports 墓碑', () => {
      const projection = makeProjection({
        retiredDoClasses: [{ className: 'P_old_Room', plugin: 'old' }],
      })
      const out = generateWranglerConfig({ base, projection, mainPath: 'o/index.js' })
      expect(out.migrations).toEqual(base.migrations)
      expect(out).not.toHaveProperty('exports')

      const withBaseExports = generateWranglerConfig({
        base: { ...base, exports: { Custom: { type: 'durable-object', storage: 'sqlite' } } },
        projection,
        mainPath: 'o/index.js',
      })
      expect(withBaseExports.migrations).toEqual(base.migrations)
      expect(withBaseExports.exports).toEqual({ Custom: { type: 'durable-object', storage: 'sqlite' } })
    })
  })

  it('无插件 DO 时不追加 durable_objects/exports/migrations；缺 compatibility_date 时从投影补齐', () => {
    const out = generateWranglerConfig({
      base: { name: 'bot' },
      projection: makeProjection(),
      mainPath: 'out/index.js',
    })
    expect(out).not.toHaveProperty('durable_objects')
    expect(out).not.toHaveProperty('exports')
    expect(out).not.toHaveProperty('migrations')
    expect(out.compatibility_date).toBe('2025-09-01')
  })

  it.each([
    { label: '声明式 exports', template: plainBase, cls: 'P_foo_Game' },
    { label: 'legacy migrations', template: doBase, cls: 'P_x_Y' },
  ])('重复生成幂等（$label）', ({ template, cls }) => {
    const projection = withDo(cls)
    const once = generateWranglerConfig({ base: template, projection, mainPath: 'o/index.js' })
    const twice = generateWranglerConfig({ base: once, projection, mainPath: 'o/index.js' })
    expect(twice.durable_objects).toEqual(once.durable_objects)
    expect(twice.exports).toEqual(once.exports)
    expect(twice.migrations).toEqual(once.migrations)
  })

  it('自动注入推导得到的资源 ID；不注入 routes，哪怕环境里有 CF_CUSTOM_DOMAIN', () => {
    // 声明了 routes 的配置会让 wrangler 整体替换域名，把用户在后台绑的摘掉
    setEnv({ CF_CUSTOM_DOMAIN: 'bot.test.com' })
    const templateBase = {
      name: 'bot',
      kv_namespaces: [{ binding: 'KV' }],
      d1_databases: [{ binding: 'DB', database_name: 'qqbot' }],
      r2_buckets: [{ binding: 'R2' }],
      workers_dev: true,
    }
    const out = generateWranglerConfig({
      base: templateBase,
      projection: makeProjection(),
      mainPath: 'out/index.js',
      bindings: {
        kv: { binding: 'KV', namespaceId: 'injected-kv-id' },
        d1: { binding: 'DB', databaseId: 'injected-d1-id' },
        r2: { binding: 'R2', bucketName: 'injected-r2-bucket' },
      },
    })
    expect(out.kv_namespaces?.[0]?.id).toBe('injected-kv-id')
    expect(out.d1_databases?.[0]?.database_id).toBe('injected-d1-id')
    expect(out.r2_buckets?.[0]?.bucket_name).toBe('injected-r2-bucket')
    expect(out).not.toHaveProperty('routes')
    expect(out.workers_dev).toBe(true)
  })

  it.each([
    { label: '已声明 vars', vars: { WORKER_NAME: 'qqbot', ENV: 'prod' } },
    { label: '未声明 vars' },
  ])('CF_WORKER_NAME 动态重写 Worker 脚本名与 vars.WORKER_NAME（$label）', ({ vars }) => {
    setEnv({ CF_WORKER_NAME: 'my-custom-bot' })
    const out = generateWranglerConfig({
      base: { name: 'qqbot', ...(vars ? { vars } : {}) },
      projection: makeProjection(),
      mainPath: 'out/index.js',
    })
    expect(out.name).toBe('my-custom-bot')
    expect(out.vars).toEqual({ ...vars, WORKER_NAME: 'my-custom-bot' })
  })

  // 回归：未配置 D1/R2（显式占位符或模板只声明 binding 名且无环境变量）时安全剥离，防止未激活 R2 卡在首次部署
  it('未配置 D1 与 R2 时，从配置中安全剥离对应字段', () => {
    const hardcodedBase = {
      name: 'bot',
      kv_namespaces: [{ binding: 'KV', id: 'kv-id' }],
      d1_databases: [{ binding: 'DB', database_name: 'qqbot' }],
      r2_buckets: [{ binding: 'R2', bucket_name: 'qqbot-artifacts' }],
    }
    const out1 = generateWranglerConfig({
      base: hardcodedBase,
      projection: makeProjection(),
      mainPath: 'out/index.js',
      bindings: {
        kv: { binding: 'KV', namespaceId: 'kv-id' },
        d1: { binding: 'DB', databaseId: PROVISIONED_PLACEHOLDER },
        r2: { binding: 'R2', bucketName: PROVISIONED_PLACEHOLDER },
      },
    })
    expect(out1.kv_namespaces?.[0]?.id).toBe('kv-id')
    expect(out1.d1_databases).toBeUndefined()
    expect(out1.r2_buckets).toBeUndefined()

    setEnv({ CF_KV_ID: 'kv-real', CF_D1_ID: undefined, CF_R2_NAME: undefined })
    const nameOnlyBase = {
      name: 'qqbot',
      kv_namespaces: [{ binding: 'KV' }],
      d1_databases: [{ binding: 'DB', database_name: 'qqbot' }],
      r2_buckets: [{ binding: 'R2' }],
    }
    const out2 = generateWranglerConfig({
      base: nameOnlyBase,
      projection: makeProjection(),
      mainPath: 'out/index.js',
      bindings: deriveBindings(nameOnlyBase).bindings,
    })
    expect(out2.kv_namespaces?.[0]?.id).toBe('kv-real')
    expect(out2.d1_databases).toBeUndefined()
    expect(out2.r2_buckets).toBeUndefined()
  })
})

describe('resolveState', () => {
  it('区分 resolved、unresolved 与未声明的可选 r2（skipped）', () => {
    expect(
      resolveState({
        kv: { binding: 'KV', namespaceId: 'kv-1' },
        d1: { binding: 'DB', databaseId: 'd1-1' },
        r2: { binding: 'R2', bucketName: 'bucket' },
      }),
    ).toEqual({ kv: 'resolved', d1: 'resolved', r2: 'resolved' })

    expect(
      resolveState({
        kv: { binding: 'KV', namespaceId: PROVISIONED_PLACEHOLDER },
        d1: { binding: 'DB', databaseId: PROVISIONED_PLACEHOLDER },
        r2: { binding: 'R2', bucketName: PROVISIONED_PLACEHOLDER },
      }),
    ).toEqual({ kv: 'unresolved', d1: 'unresolved', r2: 'unresolved' })

    expect(
      resolveState({
        kv: { binding: 'KV', namespaceId: 'kv-1' },
        d1: { binding: 'DB', databaseId: 'd1-1' },
      }),
    ).toEqual({ kv: 'resolved', d1: 'resolved', r2: 'skipped' })
  })
})

describe('CF_WORKERS_DEV', () => {
  it('未设置时保持模板原值；设为 0 可关闭 workers.dev', () => {
    const kept = generateWranglerConfig({
      base: { name: 'w', workers_dev: true },
      projection: makeProjection(),
      mainPath: 'dist/index.js',
    })
    expect(kept.workers_dev).toBe(true)

    setEnv({ CF_WORKERS_DEV: '0' })
    const disabled = generateWranglerConfig({
      base: { name: 'w', workers_dev: true },
      projection: makeProjection(),
      mainPath: 'dist/index.js',
    })
    expect(disabled.workers_dev).toBe(false)
  })
})
