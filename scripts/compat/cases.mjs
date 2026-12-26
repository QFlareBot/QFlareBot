// run.mjs 把这个用例复制到对应提交的 packages/runtime/src，沿用它自己的 Worker 桩和 Vitest 配置。
import { it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRuntime } from './runtime.js'
import { lifecycleFailure, resetLifecycle } from './lifecycle.js'
import { resetSnapshotCache } from './store.js'
import { createEnv, createQQFetch, createExecutionContext } from './testing/mocks.js'

// 每份插件、每种清单分别使用空数据库和新 KV。D1 子集在内存 SQLite 执行原始 SQL。
function memoryDB(sqlite) {
  return {
    prepare(sql) {
      const stmt = sqlite.prepare(sql)
      let values = []
      return {
        bind(...args) {
          values = args
          return this
        },
        async run() {
          const { changes, lastInsertRowid } = stmt.run(...values)
          return { success: true, results: [], meta: { changes, last_row_id: lastInsertRowid } }
        },
        async first(col) {
          const result = stmt.get(...values)
          return (col ? result?.[col] : result) ?? null
        },
        async all() {
          return { success: true, results: stmt.all(...values), meta: { changes: 0 } }
        },
        async raw() {
          return stmt.all(...values).map((r) => Object.values(r))
        },
        async batchOp() {
          return stmt.columns().length ? this.all() : this.run()
        },
      }
    },
    async exec(sql) {
      sqlite.exec(sql)
      return { count: 1, duration: 0 }
    },
    async batch(stmts) {
      sqlite.exec('BEGIN')
      try {
        const results = []
        for (const stmt of stmts) results.push(await stmt.batchOp())
        sqlite.exec('COMMIT')
        return results
      } catch (err) {
        sqlite.exec('ROLLBACK')
        throw err
      }
    },
  }
}
const metas = Object.values(import.meta.glob('./market/*/info.json', { eager: true, import: 'default' }))
const impls = import.meta.glob('./market/*/plugin.js')
const compact = (x) =>
  JSON.stringify(x).replaceAll(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')

// 运行时只加载已成功打包的样本。两种清单各跑一个独立的 Vitest 进程。
const data = {}
const llm = metas.find((m) => m.tip && m.name === 'llm')
// 固定会话与任务时钟，选择能命中声明任务的 UTC 分钟。
const base = Date.UTC(2026, 11, 20, 3, 0)
const timeFor = {
  agent: [3, 1],
  broadcast: [3, 1],
  'link-card': [4, 0],
  meme: [19, 23],
  qqadmin: [20, 17],
  slavemarket: [20, 23],
}
// 输入以仓库声明为准，框架抽取少了命令也不能少跑用例。
function inputs(m) {
  const has = (n) => m.declared.commands.some((c) => c.name === n)
  return {
    agent: [
      has('help') ? '/help' : '/agent',
      has('ask') ? '/ask' : '/agent status',
      ...['schedule', 'status'].filter(has).map((n) => '/' + n),
    ],
    broadcast: [
      '/列表',
      '/列表 dry DEMO123',
      '/列表 dry',
      '/群发 text dry',
      '/定时 12:20:11:01 scheduled dry',
      '/查定时',
    ],
    draw: ['/画图', '/改图', '/画图 demo'],
    email: ['/邮件测试', '/邮件测试 one two', '/邮件测试 demo@example.invalid'],
    jrys: ['/jrys_last', '/jrys', '/jrys_last'],
    'link-card': ['/link help', '/link'],
    llm: has('llm') ? ['/llm'] : [],
    meme: ['/表情列表', '/表情搜索', '/水平翻转'],
    pixiv: ['/pixiv', '/pixiv illust abc', '/pixiv illust 123456'],
    qqadmin: ['/群管帮助', '/群管配置'],
    slavemarket: ['/银行信息', '/存款', '/取款', '/打工', '/银行信息'],
    wifepicker: ['/抽老婆帮助', '/我的老婆', '/今日老婆'],
    'workers-ai': ['/wai', '/wai test'],
  }[m.name]
}

async function exercise(m, mode, level) {
  const n = m.name
  resetLifecycle()
  resetSnapshotCache()
  vi.setSystemTime(base)
  const sqlite = new DatabaseSync(':memory:')
  const email = []
  const env = createEnv({
    DB: memoryDB(sqlite),
    EMAIL: {
      async send(msg) {
        email.push(msg)
        return { messageId: 'local-fixture' }
      },
    },
  })
  if (n === 'email')
    env.KV.store.set(
      'rt:snapshot',
      JSON.stringify({
        revision: 1,
        plugins: { email: { enabled: true, config: { fromAddress: 'bot@example.invalid', fromName: 'offline' } } },
      }),
    )
  let readImage = false
  vi.stubGlobal('fetch', async (url) => {
    if (n !== 'pixiv') throw new Error('offline fixture')
    if (String(url).includes('/image/')) return new Response(new Uint8Array([1, 2, 3]))
    readImage = true
    const remote = 'https://pixiv.yuki.sh/image/img-master/demo.jpg'
    return Response.json({
      success: true,
      data: {
        id: '123456',
        title: 'demo',
        description: '',
        user: { id: 1, name: 'test', account: 'test' },
        tags: ['demo'],
        urls: { mini: remote, regular: remote, original: remote },
      },
    })
  })
  const { fetchImpl, sent } = createQQFetch()
  const entry = (info) => ({ manifest: info[mode], load: impls['./market/' + info.key + '/plugin.js'] })
  const plugins = []
  if (m.declared.depends?.llm === '*' && llm) plugins.push(entry(llm))
  if (m.declared.depends?.t2i === '*')
    plugins.push({
      manifest: (await import('./t2i-fixture/manifest.json')).default,
      load: () => import('./t2i-fixture/plugin.js'),
    })
  plugins.push(entry(m))
  let app
  const checks = []
  data[m.key] = checks
  const check = (kind, label, ok, payload) => {
    const text = compact(payload)
    const hash = createHash('sha256').update(text).digest('hex')
    checks.push({ mode, kind, label, ok, hash, sample: text.slice(0, 210) })
  }
  async function req(path, body) {
    const ctx = createExecutionContext()
    const res = await app.fetch(
      new Request('https://local.test' + path, {
        headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      }),
      env,
      ctx,
    )
    await ctx.flush()
    const text = await res.text()
    try {
      return [res.status, JSON.parse(text)]
    } catch {
      return [res.status, { text }]
    }
  }
  async function event(input, deny = false) {
    const label = input.buttonId || input.content
    const [code, b] = await req('/admin/test-event', {
      scene: n === 'broadcast' ? 'c2c' : 'group',
      asBotAdmin: !deny,
      ...input,
    })
    const good = code === 200 && !b.errors?.length && !lifecycleFailure(n)
    const button = !!input.buttonId
    const hit = (deny ? b.denied : b.matched)?.some(
      (r) => r.plugin === n && r.kind === (button ? 'button' : 'command'),
    )
    const response = deny || (button ? b.acks?.length === 1 : b.outbox?.length > 0)
    const result = {
      message: b.outbox?.map((o) => [o.target, o.message, o.options?.msgSeq]),
      matches: b.matched,
      denied: b.denied,
      acks: b.acks?.map((a) => a.code),
      streams: b.streams,
      api: b.apiCalls?.map((a) => [a.method, a.args]),
      errors: b.errors,
    }
    check(
      deny ? 'deny' : button ? 'button' : 'command',
      label,
      !!(good && hit && response),
      !good
        ? [
            code,
            b.errors,
            b.error,
            lifecycleFailure(n),
            b.logs?.filter((l) => l.level === 'error').map((l) => [l.scope, l.message, l.data?.message]),
          ]
        : result,
    )
  }
  try {
    app = createRuntime({ plugins, fetchImpl })
    const [code, h] = await req('/healthz?plugins=1')
    // 版本号本身不算行为变化。
    const { runtime, ...health } = h
    check('load', n, code === 200 && h.ok === true, health)
    if (code !== 200) return
    const commands = inputs(m)
    for (const text of commands) await event({ content: text })
    if (n === 'llm') {
      const [status, meta] = await req('/p/llm/api/meta')
      check('route', 'api/meta', status === 200 && Object.keys(meta).length > 0 && !meta.error, [status, meta])
    }
    if (n === 'broadcast' || n === 'email') await event({ content: commands[0] }, true)
    for (const button of m.declared.buttons)
      await event({ buttonId: button.id, buttonData: button.id === 'lc_sum' ? '0123456789ab' : 'expired-demo' })
    if (n === 'email')
      check('effect', 'mock email', email.length === 1 && email[0].to === 'demo@example.invalid', email)
    if (n === 'broadcast') {
      const direct = checks.find((c) => c.label === '/群发 text dry')
      check('effect', 'immediate', direct?.sample.includes('"DEMO123"},"text"') === true, direct?.sample)
    }
    if (n === 'jrys') {
      const isD1 = m.declared.permissions.includes('db')
      const stored = isD1
        ? sqlite.prepare('SELECT count(*) cnt FROM p_jrys_last').get().cnt === 1
        : Array.from(env.KV.store.keys()).some((k) => k.includes('last:'))
      const history = checks.filter((c) => c.label === '/jrys_last')
      check(
        'effect',
        isD1 ? 'D1' : 'KV',
        stored && history[0].sample.includes('还没有') && history[1].sample.includes('上次运势'),
        [stored, history[1].sample],
      )
    }
    if (n === 'pixiv')
      check(
        'effect',
        'metadata',
        readImage && checks.at(-1).sample.includes('123456') && checks.at(-1).sample.includes('demo'),
        checks.at(-1).sample,
      )
    if (m.declared.cron.length) {
      const [hour, min] = timeFor[n]
      const now = Date.UTC(2026, 11, 20, hour, min)
      vi.setSystemTime(now)
      resetLifecycle()
      const start = level.length
      const ctx = createExecutionContext()
      await app.scheduled({ scheduledTime: now }, env, ctx)
      await ctx.flush()
      const log = level.slice(start)
      const jobs = log.filter((e) => e.message === '定时任务完成' && e.data?.plugin === n).map((e) => e.data.job)
      for (const j of m.declared.cron)
        check(
          'scheduled',
          j.name,
          jobs.includes(j.name),
          jobs.includes(j.name) ? jobs : log.map((l) => [l.message, l.data?.message]),
        )
      if (n === 'broadcast') {
        check(
          'delivery',
          'scheduled',
          sent.length === 1 && sent[0].url.includes('DEMO123') && sent[0].body.content === 'scheduled',
          sent,
        )
        await event({ content: '/查定时' })
        const jobsCount = sqlite.prepare('SELECT count(*) cnt FROM p_broadcast_jobs').get().cnt
        check('effect', 'removed', jobsCount === 0, jobsCount)
      }
      const [status, debug] = await req('/admin/debug/cron', { plugin: n, all: true, scheduledAt: now })
      check(
        'debug',
        n,
        status === 200 &&
          debug.ok &&
          debug.jobs?.length === m.declared.cron.length &&
          debug.jobs.every((j) => j.ok),
        [status, debug.jobs?.map((j) => [j.name, j.ok]), debug.errors, debug.error],
      )
    }
  } catch (e) {
    check('exception', n, false, String(e))
  } finally {
    sqlite.close()
  }
}

it('按固定输入重放插件', async () => {
  const logs = []
  for (const key of ['log', 'warn', 'error'])
    vi.spyOn(console, key).mockImplementation((s) => {
      try {
        logs.push(JSON.parse(s))
      } catch {}
    })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.spyOn(Math, 'random').mockReturnValue(0.322)

  try {
    for (const m of metas.sort((a, b) => a.key.localeCompare(b.key))) {
      await exercise(m, process.env.MARKET_MODE, logs)
    }
  } finally {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    writeFileSync(process.env.MARKET_RESULTS, JSON.stringify(data, null, 2))
  }
}, 120000)
