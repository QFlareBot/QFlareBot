import { beforeEach, describe, expect, it, vi } from 'vitest'
import { definePlugin, type Manifest } from '@qqbot/sdk'
import { BUILD_COMMAND, BUILD_PATH_EXCLUDES, DEPLOY_COMMAND } from '@qqbot/projector/runtime'
import { issueSession } from './auth.js'
import { createRuntime } from './runtime.js'
import {
  addPendingCleanup,
  attachBuildError,
  BUILD_STALE,
  insertInstall,
  listInstalls,
  listRetiredDoClasses,
  markPendingBuilding,
  resetManifestSchema,
  updateInstallByBuildUuid,
  upsertManifestPlugin,
} from './manifestStore.js'
import { resetSnapshotCache } from './store.js'
import { resetLifecycle } from './lifecycle.js'
import { resetEventsSchema } from './events.js'
import { CLEANUP_BACKOFF_MS, resetCleanupBackoff } from './uninstall.js'
import { createEnv, createExecutionContext, createManifestD1 } from './testing/mocks.js'
import type { ScheduledController } from '@cloudflare/workers-types'

const BASE = 'https://bot.test'
const ADMIN = 'admin-token'
const BUILD_TOKEN = 'build-token'

function declaredManifest(overrides: Record<string, unknown> = {}) {
  return {
    name: 'hello',
    version: '1.0.0',
    apiVersion: 1,
    permissions: [],
    depends: {},
    conflicts: [],
    commands: [],
    regex: [],
    events: [],
    buttons: [],
    cron: [],
    routes: [],
    hasMiddleware: false,
    services: [],
    durableObjects: [],
    ...overrides,
  }
}

/** 本次 fetch mock 记录到的 trigger 配置写入（构建命令 / 构建环境变量） */
interface TriggerWrite {
  url: string
  body: unknown
}

function createFetchMock(
  manifests: Record<string, unknown>,
  builds: Array<Record<string, unknown>> = [],
  atomSha = 'f6a7b8c9d0000000000000000000000000000000',
  triggerWrites: TriggerWrite[] = [],
) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('commits.atom')) {
      const xml = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:github.com,2008:Repository/1/commit/${atomSha}</id></entry></feed>`
      return new Response(xml, { status: 200 })
    }
    for (const [fragment, manifest] of Object.entries(manifests)) {
      if (url.includes(fragment)) return new Response(JSON.stringify(manifest), { status: 200 })
    }
    // 与真 raw.githubusercontent.com 一样：没有的文件是 404（5xx 另有含义：上游故障，安装报 502）
    if (url.includes('raw.githubusercontent.com')) return new Response('404: Not Found', { status: 404 })
    if (url.includes('/builds/triggers/trig-1/builds')) {
      return new Response(JSON.stringify({ success: true, result: { build_uuid: 'build-9' } }), { status: 200 })
    }
    if (url.includes('/builds/workers/tag/builds')) {
      return new Response(JSON.stringify({ success: true, result: { items: builds } }), { status: 200 })
    }
    if (url.endsWith('/builds/workers/tag/triggers')) {
      // notes/* 是「用户自己在后台加的排除路径」：补写排除路径时不能把它弄丢
      const trigger = { trigger_uuid: 'trig-1', branch_includes: ['main'], path_excludes: ['notes/*'] }
      return new Response(JSON.stringify({ success: true, result: [trigger] }), { status: 200 })
    }
    // trigger 配置写入（PATCH）：记下来供断言，注意别和上面的 /builds 触发端点混淆
    if (/\/builds\/triggers\/[^/]+(\/environment_variables)?$/.test(url)) {
      triggerWrites.push({ url, body: JSON.parse(String(init?.body ?? '{}')) })
      return new Response(JSON.stringify({ success: true, result: {} }), { status: 200 })
    }
    return new Response(`unexpected ${url}`, { status: 500 })
  }) as typeof fetch
}

function setup(overrides: Record<string, unknown> = {}, plugins: Parameters<typeof createRuntime>[0]['plugins'] = []) {
  const triggerWrites: TriggerWrite[] = []
  const fetchImpl = createFetchMock(
    {
      'raw.githubusercontent.com/me/qqbot-plugin-hello/a1b2c3d4e5/manifest.json': declaredManifest(),
      'raw.githubusercontent.com/me/qqbot-plugin-clash/b2c3d4e5f6/manifest.json': declaredManifest({ name: 'clash', conflicts: ['echo'] }),
      'raw.githubusercontent.com/me/qqbot-plugin-needy/c3d4e5f6a7/manifest.json': declaredManifest({ name: 'needy', depends: { greet: '*' } }),
      'raw.githubusercontent.com/me/qqbot-plugin-agent/c3d4e5f6aa/manifest.json': declaredManifest({
        name: 'agent',
        depends: { llm: '*', 'core.tools': '*', search: 'optional' },
        durableObjects: ['Agent'],
      }),
      'raw.githubusercontent.com/me/qqbot-plugin-models/c3d4e5f6ab/manifest.json': declaredManifest({ name: 'models', services: ['llm'] }),
      'raw.githubusercontent.com/me/qqbot-plugin-hello/f6a7b8c9d0/manifest.json': declaredManifest({ version: '2.0.0' }),
      'raw.githubusercontent.com/me/qqbot-plugin-game/e5f6a7b8c9/manifest.json': declaredManifest({ name: 'game', durableObjects: ['Room', 'Lobby'] }),
      // 一对表前缀相同的插件名：- 与 _ 都会被 tablePrefix 归一成 _（见 sqlScope.ts）
      'raw.githubusercontent.com/me/qqbot-plugin-dashed/d1e2f3a4b5/manifest.json': declaredManifest({ name: 'my-plugin' }),
      'raw.githubusercontent.com/me/qqbot-plugin-scored/d1e2f3a4b6/manifest.json': declaredManifest({ name: 'my_plugin' }),
      // 提供 greet 服务：needy 依赖它
      'raw.githubusercontent.com/me/qqbot-plugin-greeter/a0b1c2d3e4/manifest.json': declaredManifest({ name: 'greeter', services: ['greet'] }),
      // 另一个提供 greet 的；可选依赖 greet 的
      'raw.githubusercontent.com/me/qqbot-plugin-greeter2/a0b1c2d3e5/manifest.json': declaredManifest({ name: 'greeter2', services: ['greet'] }),
      'raw.githubusercontent.com/me/qqbot-plugin-curious/c3d4e5f6a8/manifest.json': declaredManifest({ name: 'curious', depends: { greet: 'optional' } }),
      'raw.githubusercontent.com/me/qqbot-plugin-tools/c3d4e5f6a9/manifest.json': declaredManifest({ name: 'tools-client', depends: { 'core.tools': '*' } }),
      'raw.githubusercontent.com/me/qqbot-plugin-help/c3d4e5f6ac/manifest.json': declaredManifest({
        name: 'help-client',
        apiVersion: 7,
        depends: { 'core.commands': '*' },
      }),
      'raw.githubusercontent.com/me/qqbot-plugin-help-opt/c3d4e5f6ad/manifest.json': declaredManifest({
        name: 'help-opt',
        apiVersion: 7,
        depends: { 'core.commands': 'optional' },
      }),
      // 同名、别家仓库
      'raw.githubusercontent.com/other/qqbot-plugin-hello/a1b2c3d4e5/manifest.json': declaredManifest(),
      'raw.githubusercontent.com/me/qqbot-plugin-chatty/c0d1e2f3a4/manifest.json': declaredManifest({
        name: 'chatty',
        commands: [{ name: 'ping', aliases: ['p'] }],
        permissions: ['kv'],
      }),
      // game 的两个新版本：DO 类不变 / 新增了一个
      'raw.githubusercontent.com/me/qqbot-plugin-game/e5f6a7b8d0/manifest.json': declaredManifest({
        name: 'game',
        version: '1.1.0',
        durableObjects: ['Room', 'Lobby'],
      }),
      'raw.githubusercontent.com/me/qqbot-plugin-game/e5f6a7b8d1/manifest.json': declaredManifest({
        name: 'game',
        version: '1.2.0',
        durableObjects: ['Room', 'Lobby', 'Arena'],
      }),
      // 表前缀嵌套的一对：p_foo_ 是 p_foo_bar_ 的前缀
      'raw.githubusercontent.com/me/qqbot-plugin-foo/f0f0f0f0f0/manifest.json': declaredManifest({ name: 'foo' }),
      'raw.githubusercontent.com/me/qqbot-plugin-foo-bar/f1f1f1f1f1/manifest.json': declaredManifest({ name: 'foo_bar' }),
    },
    [{ build_uuid: 'build-9', status: 'stopped', build_outcome: 'success', build_trigger_metadata: { commit_hash: 'c'.repeat(40) } }],
    undefined,
    triggerWrites,
  )
  const runtime = createRuntime({ plugins, fetchImpl })
  const db = createManifestD1()
  const env = createEnv({
    DB: db,
    BUILD_TOKEN,
    CF_ACCOUNT_ID: 'acc',
    CF_BUILDS_TOKEN: 'tok',
    CF_WORKER_TAG: 'tag',
    CF_TRIGGER_UUID: 'trig-1',
    ...overrides,
  })
  const call = (path: string, init: RequestInit = {}) =>
    runtime.fetch!(new Request(`${BASE}${path}`, init), env, createExecutionContext())
  const admin = { authorization: `Bearer ${ADMIN}` }
  return { call, env, admin, triggerWrites, runtime, db }
}

beforeEach(() => {
  resetSnapshotCache()
  resetLifecycle()
  resetEventsSchema()
  resetManifestSchema()
  resetCleanupBackoff()
})

describe('GET /admin/build-manifest', () => {
  it('匿名拒绝；BUILD_TOKEN 与管理密钥都能访问；返回清单与哈希', async () => {
    const { call } = setup()
    expect((await call('/admin/build-manifest')).status).toBe(401)

    const viaBuild = await call('/admin/build-manifest', { headers: { authorization: `Bearer ${BUILD_TOKEN}` } })
    expect(viaBuild.status).toBe(200)
    const data = (await viaBuild.json()) as { ok: boolean; hash: string; plugins: unknown[] }
    expect(data).toMatchObject({ ok: true, plugins: [] })
    expect(data.hash).toMatch(/^[0-9a-f]{64}$/)

    const viaAdmin = await call('/admin/build-manifest', { headers: { authorization: `Bearer ${ADMIN}` } })
    expect(viaAdmin.status).toBe(200)
  })

  it('未绑定 D1 返回 503，构建机据此回退内置清单', async () => {
    const { call } = setup({ DB: undefined })
    const res = await call('/admin/build-manifest', { headers: { authorization: `Bearer ${ADMIN}` } })
    expect(res.status).toBe(503)
  })

  it('带上 pendingBuild，构建机据此对照「触发时」与「实际构建」的清单哈希', async () => {
    const { call } = setup()
    const jsonHeaders = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
    const manifest = async () =>
      (await (await call('/admin/build-manifest', { headers: { authorization: `Bearer ${ADMIN}` } })).json()) as {
        hash: string
        pendingBuild: { buildUuid: string | null; hash: string } | null
      }

    expect((await manifest()).pendingBuild).toBeNull()

    await call('/admin/manifest/plugins', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' }),
    })
    // 安装就地触发了构建，所以这条记录当场就带上 buildUuid，哈希与当前清单一致
    const installed = await manifest()
    expect(installed.pendingBuild).toMatchObject({ buildUuid: 'build-9', hash: installed.hash })
  })
})

describe('GET /admin/build-config', () => {
  it('匿名拒绝；BUILD_TOKEN 与管理密钥都能访问；返回 Worker 绑定的资源配置', async () => {
    const { call } = setup({
      CF_KV_ID: 'kv-12345',
      CF_D1_ID: 'd1-67890',
      CF_R2_NAME: 'r2-bucket',
    })
    expect((await call('/admin/build-config')).status).toBe(401)

    const viaBuild = await call('/admin/build-config', { headers: { authorization: `Bearer ${BUILD_TOKEN}` } })
    expect(viaBuild.status).toBe(200)
    const data = (await viaBuild.json()) as {
      ok: boolean
      bindings: {
        workerName: string | null
        kvId: string | null
        d1Id: string | null
        r2Name: string | null
        defaultDomain: string | null
        hasD1: boolean
        hasR2: boolean
      }
    }
    expect(data.ok).toBe(true)
    expect(data.bindings).toEqual({
      workerName: null,
      kvId: 'kv-12345',
      d1Id: 'd1-67890',
      r2Name: 'r2-bucket',
      defaultDomain: null,
      hasD1: true,
      hasR2: true,
    })

    const viaAdmin = await call('/admin/build-config', { headers: { authorization: `Bearer ${ADMIN}` } })
    expect(viaAdmin.status).toBe(200)
  })

  it('CF_* 未配置时 id 字段为 null，但 hasD1/hasR2 如实反映绑定', async () => {
    // 这正是最危险的那种形态：secret 一个没写，资源却实实在在绑着。
    // 构建机拿 d1Id === null 当「这次部署没有 D1」会误判，于是清单拉不到时静默放行，
    // D1 里装的插件全部从 Worker 上消失——hasD1 存在就是为了不让它猜。
    const { call } = setup()
    const res = await call('/admin/build-config', { headers: { authorization: `Bearer ${ADMIN}` } })
    expect(res.status).toBe(200)
    const data = (await res.json()) as {
      ok: boolean
      bindings: {
        workerName: string | null
        kvId: string | null
        d1Id: string | null
        r2Name: string | null
        defaultDomain: string | null
        hasD1: boolean
        hasR2: boolean
      }
    }
    expect(data.bindings).toEqual({
      workerName: null,
      kvId: null,
      d1Id: null,
      r2Name: null,
      defaultDomain: null,
      hasD1: true,
      hasR2: true,
    })
  })
})

describe('POST /admin/manifest/plugins', () => {
  it('安装：拉声明清单校验后写入 D1，账本 pending', async () => {
    const { call } = setup()
    const res = await call('/admin/manifest/plugins', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' }),
    })
    expect(res.status).toBe(200)
    const data = (await res.json()) as { plugin: { name: string; source: string }; install: { status: string } }
    expect(data.plugin).toEqual({ name: 'hello', version: '1.0.0', source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' })
    expect(data.install.status).toBe('pending')

    const manifest = await call('/admin/build-manifest', { headers: { authorization: `Bearer ${BUILD_TOKEN}` } })
    const { plugins } = (await manifest.json()) as { plugins: Array<{ name: string }> }
    expect(plugins.map((p) => p.name)).toEqual(['hello'])
  })

  it('升级：同名插件再次安装记为 upgrade', async () => {
    const { call } = setup()
    const post = (sha: string) =>
      call('/admin/manifest/plugins', {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ source: `git:me/qqbot-plugin-hello@${sha}` }),
      })
    await post('a1b2c3d4e5')
    const res = await post('f6a7b8c9d0')
    const data = (await res.json()) as { install: { action: string }; previous?: { version: string } }
    expect(data.install.action).toBe('upgrade')
    expect(data.previous).toMatchObject({ version: '1.0.0' })
  })

  it('拒绝与已装插件 D1 表前缀相同的插件（my-plugin 与 my_plugin 同前缀，卸载会误删邻居）', async () => {
    const { call } = setup()
    const install = (repo: string, sha: string) =>
      call('/admin/manifest/plugins', {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ source: `git:me/${repo}@${sha}` }),
      })

    expect((await install('qqbot-plugin-dashed', 'd1e2f3a4b5')).status).toBe(200)
    const clash = await install('qqbot-plugin-scored', 'd1e2f3a4b6')
    expect(clash.status).toBe(409)
    expect(((await clash.json()) as { error: string }).error).toContain('表前缀相同')
  })

  it('非法 source 与缺声明清单返回 400', async () => {
    const { call } = setup()
    const bad = await call('/admin/manifest/plugins', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'npm:qqbot-plugin-hello' }),
    })
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as { error: string }).error).toContain('git:')

    const missing = await call('/admin/manifest/plugins', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'git:me/unknown@d4e5f6a7b8' }),
    })
    expect(missing.status).toBe(400)
    expect(((await missing.json()) as { error: string }).error).toContain('声明清单')
  })

  it('conflicts 撞已装插件 409，依赖缺失 400', async () => {
    const { call } = setup({}, [{ name: 'echo', version: '1.0.0' }])
    const clash = await call('/admin/manifest/plugins', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'git:me/qqbot-plugin-clash@b2c3d4e5f6' }),
    })
    expect(clash.status).toBe(409)
    expect(((await clash.json()) as { error: string }).error).toContain('conflicts echo')

    const needy = await call('/admin/manifest/plugins', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'git:me/qqbot-plugin-needy@c3d4e5f6a7' }),
    })
    expect(needy.status).toBe(400)
    expect(((await needy.json()) as { error: string }).error).toContain('依赖未满足：greet')
  })
})

describe('DELETE /admin/manifest/plugins/:name', () => {
  it('卸载后从清单移除；内置插件给出专门提示', async () => {
    const { call } = setup({}, [{ name: 'echo', version: '1.0.0' }])
    const install = await call('/admin/manifest/plugins', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' }),
    })
    expect(install.status).toBe(200)

    const remove = await call('/admin/manifest/plugins/hello', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(remove.status).toBe(200)
    const manifest = await call('/admin/build-manifest', { headers: { authorization: `Bearer ${BUILD_TOKEN}` } })
    expect(((await manifest.json()) as { plugins: unknown[] }).plugins).toEqual([])

    const again = await call('/admin/manifest/plugins/echo', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(again.status).toBe(404)
    expect(((await again.json()) as { error: string }).error).toContain('仓库清单内置')
  })

  it('status 里标记哪些插件来自 D1 清单（面板据此决定是否显示卸载入口）', async () => {
    // 同一个名字：先以「仓库内置」出现在注册表里，再往 D1 里装一份同名的
    const { call } = setup({}, [definePlugin({ name: 'hello' })])
    const statusOf = async () => {
      const res = await call('/admin/status', { headers: { authorization: `Bearer ${ADMIN}` } })
      return ((await res.json()) as { plugins: Array<{ name: string; installed: boolean }> }).plugins
    }

    expect(await statusOf()).toEqual([expect.objectContaining({ name: 'hello', installed: false })])

    await call('/admin/manifest/plugins', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' }),
    })
    expect(await statusOf()).toEqual([expect.objectContaining({ name: 'hello', installed: true })])
  })

  it('卸载后就地触发重建并把 buildUuid 回给面板——只改 D1 清单的话插件还在跑', async () => {
    const { call } = setup()
    await call('/admin/manifest/plugins', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' }),
    })

    const remove = await call('/admin/manifest/plugins/hello', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(remove.status).toBe(200)
    const body = (await remove.json()) as { build: { buildUuid?: string; error?: string } }
    expect(body.build).toEqual({ buildUuid: 'build-9' })
  })

  it('触发构建失败不回滚卸载：清单已改，如实报错让用户手动重试', async () => {
    // 入口里没有出处信息的老部署：判断不了「清单是否已与线上一致」，照旧每次都触发构建
    const { call } = setup({ CF_ACCOUNT_ID: undefined, CF_BUILDS_TOKEN: undefined }, [{ name: 'echo', version: '1.0.0' }])
    await call('/admin/manifest/plugins', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' }),
    })

    const remove = await call('/admin/manifest/plugins/hello', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(remove.status).toBe(200)
    const body = (await remove.json()) as { build: { buildUuid?: string; error?: string } }
    expect(body.build.error).toContain('CF_ACCOUNT_ID')

    // 卸载本身仍然生效
    const manifest = await call('/admin/build-manifest', { headers: { authorization: `Bearer ${BUILD_TOKEN}` } })
    expect(((await manifest.json()) as { plugins: unknown[] }).plugins).toEqual([])
  })
})

describe('自部署触发与状态同步', () => {
  it('未配置 CF_* 返回 503 并列出缺失变量', async () => {
    const { call } = setup({ CF_ACCOUNT_ID: undefined, CF_BUILDS_TOKEN: undefined, CF_WORKER_TAG: undefined, CF_TRIGGER_UUID: undefined })
    const res = await call('/admin/builds', { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(res.status).toBe(503)
    expect(((await res.json()) as { error: string }).error).toContain('CF_ACCOUNT_ID')
  })

  it('账本里没有进行中的记录时，Cron 不发任何请求', async () => {
    const { env, runtime, triggerWrites } = setup({ CF_DEFAULT_DOMAIN: 'qqbot.workers.dev' })
    const ctx = createExecutionContext()
    await runtime.scheduled!(
      { scheduledTime: syncMinute(), cron: '* * * * *', noRetry() {} } as ScheduledController,
      env,
      ctx,
    )
    await ctx.flush()
    // 在途查询返回空时，连 trigger 自配置都不该被触发。
    expect(triggerWrites).toEqual([])
  })

  /**
   * 回归：装 DO 插件**不再**要求用户改仓库。
   *
   * 以前这里是 409 + 「请去 apps/seed/wrangler.jsonc 补一条 migrations 并 push」，
   * 与「面板点两下装插件」的设计前提冲突。现在投影器在模板没有 migrations 历史时
   * 自动产出声明式 exports，所以安装直接放行，DO 的风险说明降级成 warnings。
   */
  it('声明了 Durable Object 的插件直接放行，DO 的代价只作为提醒', async () => {
    const { call } = setup()
    const res = await call('/admin/manifest/plugins', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'git:me/qqbot-plugin-game@e5f6a7b8c9' }),
    })
    expect(res.status).toBe(200)

    const body = (await res.json()) as { warnings?: string[]; build?: { buildUuid: string } }
    // 提醒里要包含投影后的导出名，让人对得上构建日志
    expect(body.warnings?.join('\n')).toContain('P_game_Room')
    // 不该再出现「去改仓库 / 补 migrations」这种要求
    expect(body.warnings?.join('\n')).not.toContain('migrations 末尾追加')
    expect(body.warnings?.join('\n')).not.toContain('提交推送')
    // 放行就该真的触发构建
    expect(body.build?.buildUuid).toBe('build-9')

    // 并且真的写进了清单
    const manifest = await (await call('/admin/build-manifest', { headers: { authorization: `Bearer ${ADMIN}` } })).json()
    expect((manifest as { plugins: Array<{ name: string }> }).plugins.map((p) => p.name)).toEqual(['game'])
  })

  it('安装就地触发构建——不依赖面板前端补发，curl 装也一样生效', async () => {
    const { call } = setup()
    const res = await call('/admin/manifest/plugins', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' }),
    })
    expect(res.status).toBe(200)
    expect((await res.json()) as { build: unknown }).toMatchObject({ build: { buildUuid: 'build-9' } })

    const { builds } = (await (await call('/admin/builds', { headers: { authorization: `Bearer ${ADMIN}` } })).json()) as {
      builds: Array<{ action: string; buildUuid: string | null }>
    }
    // 安装那条并进了这次构建，不会留一条永远 pending 的孤儿
    expect(builds.map((b) => b.action).sort()).toEqual(['build', 'install'])
    expect(builds.every((b) => b.buildUuid === 'build-9')).toBe(true)
  })

  it('触发构建时顺手把构建命令、清单环境变量、排除路径与构建缓存写进 trigger，且只写一次', async () => {
    const { call, triggerWrites } = setup({ CF_DEFAULT_DOMAIN: 'qqbot.workers.dev' })
    await call('/admin/builds', { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` } })

    const commands = triggerWrites.find((w) => w.url.endsWith('/builds/triggers/trig-1'))
    expect(commands?.body).toEqual({
      build_command: BUILD_COMMAND,
      deploy_command: DEPLOY_COMMAND,
      path_excludes: ['notes/*', ...BUILD_PATH_EXCLUDES],
      build_caching_enabled: true,
    })
    const envVars = triggerWrites.find((w) => w.url.endsWith('/environment_variables'))
    expect(envVars?.body).toEqual({
      MANIFEST_URL: { value: 'https://qqbot.workers.dev/admin/build-manifest', is_secret: false },
      MANIFEST_TOKEN: { value: BUILD_TOKEN, is_secret: true },
    })

    // 第二次不再写：用户后来在后台的手动调整不该被覆盖回去
    const before = triggerWrites.length
    await call('/admin/builds', { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(triggerWrites.length).toBe(before)
  })

  it.each([
    { label: 'v1 时间串', raw: '2026-09-20T08:00:00.000Z', expectedBody: { path_excludes: ['notes/*', ...BUILD_PATH_EXCLUDES], build_caching_enabled: true } },
    { label: 'v2 标记', raw: JSON.stringify({ version: 2, at: '2026-09-26T08:00:00.000Z' }), expectedBody: { build_caching_enabled: true } },
    { label: 'v3 标记', raw: JSON.stringify({ version: 3, at: '2026-09-28T08:00:00.000Z' }), expectedBody: null },
  ])('trigger 标记迁移（$label）：只补缺省字段并升到 v3', async ({ raw, expectedBody }) => {
    const { call, env, triggerWrites } = setup({ CF_DEFAULT_DOMAIN: 'qqbot.workers.dev' })
    await env.KV.put('rt:cf_trigger_configured', raw)
    await call('/admin/builds', { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(triggerWrites).toEqual(expectedBody ? [{ url: expect.stringMatching(/\/builds\/triggers\/trig-1$/), body: expectedBody }] : [])
    expect(JSON.parse((await env.KV.get('rt:cf_trigger_configured'))!)).toMatchObject({ version: 3 })
  })

  it('拿不到自己的对外地址时不写 trigger——写错的 MANIFEST_URL 比不写更难查', async () => {
    const { call, triggerWrites } = setup()
    await call('/admin/builds', { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(triggerWrites).toEqual([])
  })

  it('触发失败记入账本并返回 502', async () => {
    const failing = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/builds/triggers/trig-1/builds')) {
        return new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: 'Invalid token' }], result: null }), { status: 400 })
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch
    const runtime = createRuntime({ plugins: [], fetchImpl: failing })
    const env = createEnv({ DB: createManifestD1(), CF_ACCOUNT_ID: 'acc', CF_BUILDS_TOKEN: 'tok', CF_WORKER_TAG: 'tag', CF_TRIGGER_UUID: 'trig-1' })
    const res = await runtime.fetch!(new Request(`${BASE}/admin/builds`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` } }), env, createExecutionContext())
    expect(res.status).toBe(502)
    const data = (await res.json()) as { error: string }
    expect(data.error).toContain('Invalid token')
  })
})

describe('构建目标自发现（省略 CF_WORKER_TAG / CF_TRIGGER_UUID）', () => {
  const ok = (result: unknown) => new Response(JSON.stringify({ success: true, errors: [], result }), { status: 200 })

  /** 带 discovery 端点的 mock：可数调用次数、可定制 triggers 列表 */
  function discoveryMock(opts: { triggers?: Array<Record<string, unknown>>; scripts?: Array<Record<string, unknown>> } = {}) {
    const calls: string[] = []
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input)
      calls.push(url)
      if (url.endsWith('/workers/scripts')) return ok(opts.scripts ?? [{ id: 'qqbot', tag: 'tag' }])
      if (url.endsWith('/builds/workers/tag/triggers')) return ok(opts.triggers ?? [{ trigger_uuid: 'trig-1' }])
      if (url.endsWith('/builds/triggers/trig-1/builds') || url.endsWith('/builds/triggers/trig-2/builds')) {
        return ok({ build_uuid: 'build-9' })
      }
      return new Response(`unexpected ${url}`, { status: 500 })
    }) as typeof fetch
    return { fetchImpl, calls }
  }

  function discoverySetup(fetchImpl: typeof fetch, envOverrides: Record<string, unknown> = {}) {
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({
      DB: createManifestD1(),
      CF_ACCOUNT_ID: 'acc',
      CF_BUILDS_TOKEN: 'tok',
      ...envOverrides,
    })
    const call = (path: string, init: RequestInit = {}) =>
      runtime.fetch!(new Request(`${BASE}${path}`, init), env, createExecutionContext())
    return { call, env }
  }

  it('按 WORKER_NAME 自发现 tag 与 trigger 并缓存 KV，第二次触发不再查询', async () => {
    const { fetchImpl, calls } = discoveryMock()
    const { call, env } = discoverySetup(fetchImpl, { WORKER_NAME: 'qqbot' })

    const first = await call('/admin/builds', { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(first.status).toBe(200)
    expect(((await first.json()) as { buildUuid: string }).buildUuid).toBe('build-9')
    expect(calls.some((u) => u.endsWith('/workers/scripts'))).toBe(true)
    expect(await env.KV.get('rt:cf_build_targets', 'json')).toEqual({ workerTag: 'tag', triggerUuid: 'trig-1' })

    const scriptsCallsBefore = calls.filter((u) => u.endsWith('/workers/scripts')).length
    const second = await call('/admin/builds', { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(second.status).toBe(200)
    expect(calls.filter((u) => u.endsWith('/workers/scripts')).length).toBe(scriptsCallsBefore)
  })

  it('仓库未连接（triggers 为空）：返回 502 并提示连接仓库', async () => {
    const { fetchImpl } = discoveryMock({ triggers: [] })
    const { call } = discoverySetup(fetchImpl, { WORKER_NAME: 'qqbot' })
    const res = await call('/admin/builds', { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(res.status).toBe(502)
    expect(((await res.json()) as { error: string }).error).toContain('连接')
  })

  it('WORKER_NAME 对不上脚本名：报错并提示同步 vars', async () => {
    const { fetchImpl } = discoveryMock({ scripts: [{ id: 'other-bot', tag: 'tag2' }] })
    const { call } = discoverySetup(fetchImpl, { WORKER_NAME: 'qqbot' })
    const res = await call('/admin/builds', { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(res.status).toBe(502)
    expect(((await res.json()) as { error: string }).error).toContain('WORKER_NAME')
  })

  it('缓存的 trigger 失效：清缓存重新自发现，重试一次成功', async () => {
    // KV 里预埋一个过期 trigger（模拟重连过仓库），对它的触发一律 400
    let seenStale = false
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/builds/triggers/trig-stale/builds')) {
        seenStale = true
        return new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: 'no such trigger' }], result: null }), { status: 400 })
      }
      if (url.endsWith('/workers/scripts')) return ok([{ id: 'qqbot', tag: 'tag' }])
      if (url.endsWith('/builds/workers/tag/triggers')) return ok([{ trigger_uuid: 'trig-2' }])
      if (url.endsWith('/builds/triggers/trig-2/builds')) return ok({ build_uuid: 'build-10' })
      return new Response(`unexpected ${url}`, { status: 500 })
    }) as typeof fetch
    const { call, env } = discoverySetup(fetchImpl, { WORKER_NAME: 'qqbot' })
    await env.KV.put('rt:cf_build_targets', JSON.stringify({ workerTag: 'tag', triggerUuid: 'trig-stale' }))

    const res = await call('/admin/builds', { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(res.status).toBe(200)
    expect(seenStale).toBe(true)
    expect(((await res.json()) as { buildUuid: string }).buildUuid).toBe('build-10')
    expect(await env.KV.get('rt:cf_build_targets', 'json')).toEqual({ workerTag: 'tag', triggerUuid: 'trig-2' })
  })

  it('env 显式配置仍优先于自发现', async () => {
    const { fetchImpl, calls } = discoveryMock()
    const { call } = discoverySetup(fetchImpl, { CF_WORKER_TAG: 'tag', CF_TRIGGER_UUID: 'trig-1', WORKER_NAME: 'qqbot' })
    const res = await call('/admin/builds', { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(res.status).toBe(200)
    expect(calls.some((u) => u.endsWith('/workers/scripts'))).toBe(false)
  })
})

describe('触发构建的分支', () => {
  const ok = (result: unknown) => new Response(JSON.stringify({ success: true, errors: [], result }), { status: 200 })

  /** triggers 可在两次触发之间改（模拟在 Cloudflare 后台改生产分支）；记下每次触发带的分支 */
  function branchMock(initial: Array<Record<string, unknown>> | null) {
    const state = { triggers: initial, branches: [] as string[] }
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/workers/scripts')) return ok([{ id: 'qqbot', tag: 'tag' }])
      if (url.endsWith('/builds/workers/tag/triggers')) {
        return state.triggers ? ok(state.triggers) : new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: 'boom' }] }), { status: 500 })
      }
      if (/\/builds\/triggers\/[^/]+\/builds$/.test(url)) {
        state.branches.push(JSON.parse(String(init?.body)).branch)
        return ok({ build_uuid: `build-${state.branches.length}` })
      }
      return new Response(`unexpected ${url}`, { status: 500 })
    }) as typeof fetch
    return { fetchImpl, state }
  }

  function branchSetup(fetchImpl: typeof fetch, envOverrides: Record<string, unknown> = {}) {
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({ DB: createManifestD1(), CF_ACCOUNT_ID: 'acc', CF_BUILDS_TOKEN: 'tok', WORKER_NAME: 'qqbot', ...envOverrides })
    const build = async (body?: unknown) => {
      const res = await runtime.fetch!(
        new Request(`${BASE}/admin/builds`, {
          method: 'POST',
          headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        env,
        createExecutionContext(),
      )
      return { status: res.status, body: (await res.json()) as { branch?: string; error?: string } }
    }
    return { build, env }
  }

  it('没配 CF_BUILD_BRANCH：用连接仓库时选的生产分支，不再写死 main', async () => {
    const { fetchImpl, state } = branchMock([{ trigger_uuid: 'trig-1', branch_includes: ['master'] }])
    const { build } = branchSetup(fetchImpl)
    expect((await build()).body.branch).toBe('master')
    expect(state.branches).toEqual(['master'])
  })

  it('生产分支现查不缓存：后台改了分支，下一次触发就跟着变（trigger_uuid 不变）', async () => {
    const { fetchImpl, state } = branchMock([{ trigger_uuid: 'trig-1', branch_includes: ['master'] }])
    const { build } = branchSetup(fetchImpl)
    await build()
    state.triggers = [{ trigger_uuid: 'trig-1', branch_includes: ['release'] }]
    await build()
    expect(state.branches).toEqual(['master', 'release'])
  })

  it('env 写死 trigger 时按这个 trigger 找分支，不被排在前面的预览 trigger 带偏', async () => {
    const { fetchImpl, state } = branchMock([
      { trigger_uuid: 'preview', branch_includes: ['*'] },
      { trigger_uuid: 'trig-1', branch_includes: ['dev'] },
    ])
    const { build } = branchSetup(fetchImpl, { CF_WORKER_TAG: 'tag', CF_TRIGGER_UUID: 'trig-1' })
    await build()
    expect(state.branches).toEqual(['dev'])
  })

  it('优先级：请求里指定的 > CF_BUILD_BRANCH > 生产分支', async () => {
    const { fetchImpl, state } = branchMock([{ trigger_uuid: 'trig-1', branch_includes: ['master'] }])
    const { build } = branchSetup(fetchImpl, { CF_BUILD_BRANCH: 'pinned' })
    await build()
    await build({ branch: 'hotfix' })
    expect(state.branches).toEqual(['pinned', 'hotfix'])
  })

  it('查不到分支（接口失败 / 没有具体分支名）：回退 main，构建照常触发', async () => {
    const failing = branchMock(null)
    const { build: buildFailing } = branchSetup(failing.fetchImpl, { CF_WORKER_TAG: 'tag', CF_TRIGGER_UUID: 'trig-1' })
    expect((await buildFailing()).status).toBe(200)
    expect(failing.state.branches).toEqual(['main'])

    const bare = branchMock([{ trigger_uuid: 'trig-1' }])
    const { build: buildBare } = branchSetup(bare.fetchImpl)
    await buildBare()
    expect(bare.state.branches).toEqual(['main'])
  })
})

describe('构建状态同步的真实形状', () => {
  it('outcome 映射：success→ok、fail→failed、无 outcome（进行中）→building', async () => {
    const buildsFixture = [
      { build_uuid: 'b-ok', status: 'stopped', build_outcome: 'success', build_trigger_metadata: { commit_hash: 'a'.repeat(40) } },
      { build_uuid: 'b-fail', status: 'stopped', build_outcome: 'fail' },
      { build_uuid: 'b-run', status: 'running' },
    ]
    const fetchImpl = createFetchMock({}, buildsFixture)
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({
      DB: createManifestD1(),
      CF_ACCOUNT_ID: 'acc',
      CF_BUILDS_TOKEN: 'tok',
      CF_WORKER_TAG: 'tag',
      CF_TRIGGER_UUID: 'trig-1',
    })
    const { insertInstall, listInstalls } = await import('./manifestStore.js')
    const db = env.DB!
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h1', status: 'building', buildUuid: 'b-ok' }, Date.now() - 60_000)
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h2', status: 'building', buildUuid: 'b-fail' }, Date.now() - 60_000)
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h3', status: 'building', buildUuid: 'b-run' }, Date.now() - 60_000)

    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/builds`, { headers: { authorization: `Bearer ${ADMIN}` } }),
      env,
      createExecutionContext(),
    )
    const { builds } = (await res.json()) as { builds: Array<{ status: string; cfStatus: string | null; commitHash: string | null }> }
    void builds
    const rows = await import('./manifestStore.js').then((m) => m.listInstalls(db))
    const map = new Map(rows.map((r) => [r.buildUuid, r]))
    expect(map.get('b-ok')).toMatchObject({ status: 'ok', commitHash: 'a'.repeat(40), cfStatus: 'success' })
    expect(map.get('b-fail')).toMatchObject({ status: 'failed', cfStatus: 'fail' })
    expect(map.get('b-run')).toMatchObject({ status: 'building' })
  })

  it('构建列表中找不到且超过 30 分钟：收敛为失败并提示检查 CF_WORKER_TAG', async () => {
    const fetchImpl = createFetchMock({}, [])
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({
      DB: createManifestD1(),
      CF_ACCOUNT_ID: 'acc',
      CF_BUILDS_TOKEN: 'tok',
      CF_WORKER_TAG: 'tag',
      CF_TRIGGER_UUID: 'trig-1',
    })
    const { insertInstall } = await import('./manifestStore.js')
    const db = env.DB!
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h', status: 'building', buildUuid: 'ghost' }, Date.now() - 31 * 60 * 1000)

    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/builds`, { headers: { authorization: `Bearer ${ADMIN}` } }),
      env,
      createExecutionContext(),
    )
    const { builds } = (await res.json()) as { builds: Array<{ status: string; error: string | null }> }
    expect(builds[0]).toMatchObject({ status: 'failed' })
    expect(builds[0]!.error).toContain('CF_WORKER_TAG')
  })

  it('列表中找不到但未满 30 分钟：保持构建中', async () => {
    const fetchImpl = createFetchMock({}, [])
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({
      DB: createManifestD1(),
      CF_ACCOUNT_ID: 'acc',
      CF_BUILDS_TOKEN: 'tok',
      CF_WORKER_TAG: 'tag',
      CF_TRIGGER_UUID: 'trig-1',
    })
    const { insertInstall } = await import('./manifestStore.js')
    const db = env.DB!
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h', status: 'building', buildUuid: 'ghost' }, Date.now() - 5 * 60 * 1000)

    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/builds`, { headers: { authorization: `Bearer ${ADMIN}` } }),
      env,
      createExecutionContext(),
    )
    const { builds } = (await res.json()) as { builds: Array<{ status: string }> }
    expect(builds[0]).toMatchObject({ status: 'building' })
  })

  it.each([
    { minutes: 31, running: false },
    { minutes: 24 * 60 + 1, running: true },
  ])('暂存 $minutes 分钟后触发构建：超时从触发时算，后续仍能同步成功', async ({ minutes, running }) => {
    const builds: Array<Record<string, unknown>> = running ? [{ build_uuid: 'build-9', status: 'running' }] : []
    const fetchImpl = createFetchMock({}, builds)
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({
      DB: createManifestD1(),
      CF_ACCOUNT_ID: 'acc',
      CF_BUILDS_TOKEN: 'tok',
      CF_WORKER_TAG: 'tag',
      CF_TRIGGER_UUID: 'trig-1',
    })
    const db = env.DB!
    await insertInstall(db, { action: 'install', name: 'hello', source: HELLO, manifestHash: 'h', status: 'pending' }, Date.now() - minutes * 60_000)
    const call = (path: string, init?: RequestInit) => runtime.fetch!(new Request(BASE + path, init), env, createExecutionContext())
    expect((await call('/admin/builds', { method: 'POST', headers: jsonHeaders })).status).toBe(200)
    expect((await ledger(call)).map((r) => r.status)).toEqual(['building', 'building'])
    builds[0] = { build_uuid: 'build-9', status: 'stopped', build_outcome: 'success' }
    expect((await ledger(call)).map((r) => r.status)).toEqual(['ok', 'ok'])
  })
})

describe('插件检查更新与一键更新', () => {
  const NEW_SHA = 'f6a7b8c9d0000000000000000000000000000000'
  const post = (call: (path: string, init?: RequestInit) => Promise<Response>, path: string, body?: unknown) =>
    call(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })

  function setupWithNewVersion(name = 'hello') {
    const fetchImpl = createFetchMock({
      'raw.githubusercontent.com/me/qqbot-plugin-hello/a1b2c3d4e5/manifest.json': declaredManifest(),
      'raw.githubusercontent.com/me/qqbot-plugin-hello/f6a7b8c9d0/manifest.json': declaredManifest({ version: '2.0.0' }),
      [`raw.githubusercontent.com/me/qqbot-plugin-hello/${NEW_SHA}/manifest.json`]: declaredManifest({ name, version: '2.0.0' }),
    })
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({
      DB: createManifestD1(),
      CF_ACCOUNT_ID: 'acc',
      CF_BUILDS_TOKEN: 'tok',
      CF_WORKER_TAG: 'tag',
      CF_TRIGGER_UUID: 'trig-1',
    })
    const call = (path: string, init: RequestInit = {}) =>
      runtime.fetch!(new Request(`${BASE}${path}`, init), env, createExecutionContext())
    return { call, env }
  }

  it('check-update：按名读一次 D1 即可返回上游版本和差异', async () => {
    const { call, env } = setupWithNewVersion()
    await post(call, '/admin/manifest/plugins', { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' })

    const queries = vi.spyOn(env.DB, 'prepare')
    const res = await post(call, '/admin/manifest/plugins/hello/check-update')
    expect(res.status).toBe(200)
    expect(queries.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('FROM rt_manifest_plugins')))
      .toEqual([expect.stringMatching(/SELECT .*\bmanifest\b.* FROM rt_manifest_plugins WHERE name = \?/)])
    const data = (await res.json()) as { upToDate: boolean; latestSha: string; latestVersion: string | null; latestSource: string }
    expect(data.upToDate).toBe(false)
    expect(data.latestSha).toBe(NEW_SHA)
    expect(data.latestVersion).toBe('2.0.0')
    expect(data.latestSource).toBe(`git:me/qqbot-plugin-hello@${NEW_SHA}`)
    expect(data).toMatchObject({ diff: { addedCommands: [], removedCommands: [], addedRequiredConfig: [], invalidatedAliases: [] } })
  })

  it('check-update：旧 D1 条目回退线上清单，比较指令、嵌套必填项及本次才失效的跨插件别名', async () => {
    const db = createManifestD1()
    await upsertManifestPlugin(db, { name: 'hello', version: '1.0.0', source: HELLO })
    const env = createEnv({ DB: db })
    const snapshot = JSON.stringify({
      revision: 1,
      plugins: {
        hello: { enabled: true, config: { auth: 'saved-value' }, commandAliases: [
          { alias: '原来的', command: 'old', args: 'private-args' },
          { alias: '已失效', command: 'unknown' },
          { alias: '保留', command: 'ping' },
        ] },
        other: { enabled: true, commandAliases: [{ alias: 'Hey 一下', command: 'echo' }] },
      },
    })
    await env.KV.put('rt:snapshot', snapshot)
    const latest = declaredManifest({
      version: '2.0.0',
      permissions: ['kv'],
      durableObjects: ['Room'],
      commands: [{ name: 'ping' }, { name: 'next', aliases: ['hey'] }, { name: 'two words' }],
      defaultConfig: { token: 'private-default' },
      configSchema: {
        required: ['auth', 'token'],
        properties: {
          token: { type: 'string', writeOnly: true },
          providers: { items: { required: ['name', 'model'] } },
          account: { required: ['region'] },
        },
      },
    })
    const fetchImpl = vi.fn(createFetchMock({ [`/${NEW_SHA}/manifest.json`]: latest }))
    const runtime = createRuntime({
      plugins: [
        deployed('hello', { manifest: {
          commands: [{ name: 'old' }, { name: 'ping' }, { name: 'Two   Words' }],
          configSchema: { required: ['auth'], properties: { providers: { items: { required: ['name'] } } } },
        } }),
        deployed('other', { manifest: { commands: [{ name: 'echo' }] } }),
      ],
      fetchImpl,
    })
    const call = (path: string, init?: RequestInit) => runtime.fetch!(new Request(BASE + path, init), env, createExecutionContext())
    const data = await (await post(call, '/admin/manifest/plugins/hello/check-update')).json()
    expect(data).toMatchObject({
      newPermissions: ['kv'], newDurableObjects: ['Room'],
      diff: {
        addedCommands: ['next'], removedCommands: ['old'],
        addedRequiredConfig: expect.arrayContaining(['token', 'providers[].model', 'account.region']),
        invalidatedAliases: [
          { plugin: 'hello', alias: '原来的', command: 'old' },
          { plugin: 'other', alias: 'Hey 一下', command: 'echo' },
        ],
      },
    })
    expect(data).toHaveProperty('diff.addedRequiredConfig.length', 3)
    expect(JSON.stringify(data)).not.toMatch(/private-|saved-value/)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(env.KV.store.get('rt:snapshot')).toEqual(snapshot)
    expect(db.installs.size).toBe(0)
  })

  it('check-update：仅暂存在 D1 的插件也能预览新原生别名对线上插件的影响', async () => {
    const db = createManifestD1()
    await upsertManifestPlugin(db, { name: 'hello', version: '1.0.0', source: HELLO, manifest: deployed('hello').manifest })
    const env = createEnv({ DB: db })
    await env.KV.put('rt:snapshot', JSON.stringify({
      revision: 1,
      plugins: {
        other: { enabled: true, commandAliases: [
          { alias: 'Hey 一下', command: 'echo' },
          { alias: 'HEY   一下', command: 'echo' },
          { alias: 'Heyday', command: 'echo' },
          { alias: 'Hey 旧', command: 'removed' },
          { alias: 'Hey 重名', command: 'echo' },
        ] },
        third: { enabled: true, commandAliases: [{ alias: 'hey 重名', command: 'ping' }] },
      },
    }))
    const latest = declaredManifest({ commands: [{ name: 'greet', aliases: ['hey'] }] })
    const runtime = createRuntime({
      plugins: [
        deployed('other', { manifest: { commands: [{ name: 'echo' }] } }),
        deployed('third', { manifest: { commands: [{ name: 'ping' }] } }),
      ],
      fetchImpl: createFetchMock({ [`/${NEW_SHA}/manifest.json`]: latest }),
    })
    const call = (path: string, init?: RequestInit) => runtime.fetch!(new Request(BASE + path, init), env, createExecutionContext())
    const data = await (await post(call, '/admin/manifest/plugins/hello/check-update')).json()
    expect(data).toMatchObject({ diff: {
      addedCommands: ['greet'],
      invalidatedAliases: [{ plugin: 'other', alias: 'Hey 一下', command: 'echo' }],
    } })
  })

  it('check-update：必填字段名里的点、方括号和星号与嵌套、数组和动态键的路径分开比较', async () => {
    const db = createManifestD1()
    const previous = deployed('hello', { manifest: { configSchema: {
      required: ['auth.key'],
      properties: { providers: { items: { required: ['name'] } }, groups: { additionalProperties: { required: ['id'] } } },
    } } }).manifest
    await upsertManifestPlugin(db, { name: 'hello', version: '1.0.0', source: HELLO, manifest: previous })
    const env = createEnv({ DB: db })
    const latest = declaredManifest({ configSchema: {
      required: ['auth.key', 'providers[].name', 'providers[].name'],
      properties: {
        auth: { required: ['key'] },
        groups: { properties: { '*': { required: ['id'] } } },
        'providers[]': { required: ['name'] },
      },
    } })
    const runtime = createRuntime({ plugins: [], fetchImpl: createFetchMock({ [`/${NEW_SHA}/manifest.json`]: latest }) })
    const call = (path: string, init?: RequestInit) => runtime.fetch!(new Request(BASE + path, init), env, createExecutionContext())
    const data = await (await post(call, '/admin/manifest/plugins/hello/check-update')).json()
    expect(data).toHaveProperty('diff.addedRequiredConfig.length', 4)
    expect(data).toMatchObject({ diff: {
      addedRequiredConfig: expect.arrayContaining(['auth.key', '["providers[].name"]', 'groups["*"].id', '["providers[]"].name']),
    } })
  })

  it('check-update：拿不到清单时报错，旧仓库仍从 dist 读出新增 DO', async () => {
    const db = createManifestD1()
    await upsertManifestPlugin(db, { name: 'hello', version: '1.0.0', source: HELLO })
    const upstream = createFetchMock({ '/dist/manifest.json': declaredManifest({ durableObjects: ['Arena'] }) })
    let unavailable = 0
    const runtime = createRuntime({
      plugins: [],
      fetchImpl: async (url, init) => {
        if (unavailable && String(url).endsWith('/manifest.json')) return new Response(null, { status: unavailable })
        return upstream(url, init)
      },
    })
    const env = createEnv({ DB: db })
    const call = (path: string, init?: RequestInit) => runtime.fetch!(new Request(BASE + path, init), env, createExecutionContext())
    const check = () => post(call, '/admin/manifest/plugins/hello/check-update')
    for (const [status, expected] of [[403, 502], [429, 502], [503, 502], [408, 400], [404, 400]] as const) {
      unavailable = status
      expect((await check()).status).toBe(expected)
    }
    unavailable = 0
    const data = await (await check()).json()
    expect(data).toMatchObject({ newDurableObjects: ['Arena'] })
    expect(data).not.toHaveProperty('diff')
  })

  it('check-update：本地已是最新时 upToDate=true 且不拉清单', async () => {
    const { call } = setupWithNewVersion()
    await post(call, '/admin/manifest/plugins', { source: `git:me/qqbot-plugin-hello@${NEW_SHA}` })
    const res = await post(call, '/admin/manifest/plugins/hello/check-update')
    const data = (await res.json()) as { upToDate: boolean; latestVersion: string | null }
    expect(data.upToDate).toBe(true)
    expect(data.latestVersion).toBeNull()
    expect(data).not.toHaveProperty('diff')
  })

  it('指定更新前的来源时不重装已卸载的插件，也不覆盖其他页面暂存的版本', async () => {
    const { call } = setupWithNewVersion()
    const source = `git:me/qqbot-plugin-hello@${NEW_SHA}`
    const update = () => install(call, { source, expectedName: 'hello', expectedSource: HELLO, build: false })
    expect(await update()).toMatchObject({ res: { status: 409 }, data: { code: 'plugin_source_changed' } })
    expect((await managed(call)).plugins).toEqual([])
    await install(call, { source: HELLO, build: false })
    expect((await update()).res.status).toBe(200)
    expect(await update()).toMatchObject({ res: { status: 409 }, data: { code: 'plugin_source_changed' } })
    expect((await managed(call)).plugins).toMatchObject([{ name: 'hello', version: '2.0.0' }])
    expect(await ledger(call)).toHaveLength(2)
  })

  it('上游改名时拒绝检查更新、一键更新和指定原名的安装，保留旧清单且不触发构建', async () => {
    const { call } = setupWithNewVersion('renamed')
    await install(call, { source: HELLO, build: false })
    const source = `git:me/qqbot-plugin-hello@${NEW_SHA}`
    for (const res of [
      await post(call, '/admin/manifest/plugins/hello/check-update'),
      await post(call, '/admin/manifest/plugins/hello/update'),
      await post(call, '/admin/manifest/plugins', { source, expectedName: 'hello', dryRun: true }),
      await post(call, '/admin/manifest/plugins', { source, expectedName: 'hello', build: false }),
    ]) {
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ code: 'plugin_name_mismatch' })
    }
    expect((await managed(call)).plugins).toMatchObject([{ name: 'hello', version: '1.0.0' }])
    expect(await ledger(call)).toMatchObject([{ action: 'install', status: 'pending' }])
    // 老脚本和普通安装仍然可以按新名字安装。
    expect((await install(call, { source, build: false })).data.plugin.name).toBe('renamed')
  })

  it('update：换钉子到最新 commit、写 upgrade 账本并自动触发构建', async () => {
    const { call } = setupWithNewVersion()
    await post(call, '/admin/manifest/plugins', { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' })

    const res = await post(call, '/admin/manifest/plugins/hello/update')
    expect(res.status).toBe(200)
    const data = (await res.json()) as {
      previous?: { version: string }
      latestSource: string
      plugin: { version: string }
      build: { buildUuid?: string; error?: string }
    }
    expect(data.previous).toMatchObject({ version: '1.0.0' })
    expect(data.plugin.version).toBe('2.0.0')
    expect(data.build.buildUuid).toBe('build-9')

    // 清单里的源码确实换到了新 commit
    const manifest = await call('/admin/build-manifest', { headers: { authorization: `Bearer ${ADMIN}` } })
    const { plugins } = (await manifest.json()) as { plugins: Array<{ source: string }> }
    expect(plugins[0]!.source).toBe(`git:me/qqbot-plugin-hello@${NEW_SHA}`)
  })

  it('update：已是最新时直接返回，不触发构建', async () => {
    const { call } = setupWithNewVersion()
    await post(call, '/admin/manifest/plugins', { source: `git:me/qqbot-plugin-hello@${NEW_SHA}` })
    const res = await post(call, '/admin/manifest/plugins/hello/update')
    const data = (await res.json()) as { upToDate: boolean; build?: unknown }
    expect(data.upToDate).toBe(true)
    expect(data.build).toBeUndefined()
  })

  it('短 SHA 与上游 40 位 SHA 指向同一提交（含大小写差异）：check-update 与 update 均判为最新、不误触发构建', async () => {
    let manifestFetches = 0
    const fetchImpl = createFetchMock(
      {
        'raw.githubusercontent.com/me/qqbot-plugin-hello/f6a7b8c9d0/manifest.json': declaredManifest({ version: '2.0.0' }),
        [`raw.githubusercontent.com/me/qqbot-plugin-hello/${NEW_SHA.toUpperCase()}/manifest.json`]: declaredManifest({ version: '2.0.0' }),
      },
      undefined,
      NEW_SHA.toUpperCase(),
    )
    const countingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes('manifest.json')) manifestFetches += 1
      return fetchImpl(input, init)
    }) as typeof fetch
    const runtime = createRuntime({ plugins: [], fetchImpl: countingFetch })
    const env = createEnv({
      DB: createManifestD1(),
      CF_ACCOUNT_ID: 'acc',
      CF_BUILDS_TOKEN: 'tok',
      CF_WORKER_TAG: 'tag',
      CF_TRIGGER_UUID: 'trig-1',
    })
    const call = (path: string, init: RequestInit = {}) =>
      runtime.fetch!(new Request(`${BASE}${path}`, init), env, createExecutionContext())

    await post(call, '/admin/manifest/plugins', { source: 'git:me/qqbot-plugin-hello@f6a7b8c9d0', build: false })
    manifestFetches = 0

    const checked = (await (await post(call, '/admin/manifest/plugins/hello/check-update')).json()) as {
      upToDate: boolean
      latestVersion: string | null
    }
    expect(checked.upToDate).toBe(true)
    expect(checked.latestVersion).toBeNull()
    expect(manifestFetches).toBe(0)

    const updated = (await (await post(call, '/admin/manifest/plugins/hello/update')).json()) as {
      upToDate: boolean
      build?: unknown
    }
    expect(updated.upToDate).toBe(true)
    expect(updated.build).toBeUndefined()
    expect(manifestFetches).toBe(0)
  })

  it('内置插件返回 404 与专门提示', async () => {
    const { call } = setup({}, [{ name: 'echo', version: '1.0.0' }])
    const res = await post(call, '/admin/manifest/plugins/echo/check-update')
    expect(res.status).toBe(404)
    expect(((await res.json()) as { error: string }).error).toContain('内置插件')
  })
})

// ---------- 以下覆盖「批量更新 / 未上线插件可卸载 / 构建回报」这一轮改动 ----------

/** 投影出来的懒加载条目：带出处，像构建机产出的入口那样 */
function deployed(
  name: string,
  opts: { version?: string; source?: string; from?: 'd1' | 'repo'; manifest?: Record<string, unknown> } = {},
) {
  const version = opts.version ?? '1.0.0'
  const manifest = declaredManifest({ name, version, ...opts.manifest }) as unknown as Manifest
  return {
    manifest,
    origin: { from: opts.from ?? 'd1', source: opts.source ?? `git:me/qqbot-plugin-${name}@a1b2c3d4e5` },
    load: async () => ({ default: definePlugin({ name, version }) }),
  }
}

const jsonHeaders = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }

async function install(call: ReturnType<typeof setup>['call'], body: Record<string, unknown>) {
  const res = await call('/admin/manifest/plugins', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) })
  return { res, data: (await res.json()) as Record<string, any> }
}

async function managed(call: ReturnType<typeof setup>['call']) {
  const res = await call('/admin/manifest/plugins', { headers: { authorization: `Bearer ${ADMIN}` } })
  expect(res.status).toBe(200)
  return (await res.json()) as {
    hash: string
    liveHash: string | null
    inSync: boolean | null
    building: boolean
    plugins: Array<{ name: string; state: string; live: { version: string; source: string | null } | null; buildError: string | null; lastRecord: { action: string; status: string } | null; manifest: { services: string[] } | null }>
    removing: Array<{ name: string; source: string }>
  }
}

async function ledger(call: ReturnType<typeof setup>['call']) {
  const res = await call('/admin/builds', { headers: { authorization: `Bearer ${ADMIN}` } })
  return ((await res.json()) as { builds: Array<{ action: string; name: string | null; status: string; buildUuid: string | null; error: string | null }> }).builds
}

describe('账本第 50 条以前的在途构建', () => {
  async function fillRecentHistory(db: ReturnType<typeof createManifestD1>) {
    for (let i = 0; i < 50; i++) {
      await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'recent', status: 'ok' }, Date.now() + i)
    }
  }

  it.each(['Cron', '面板'])('%s 同步全部在途构建，面板仍只返回最近 50 条', async (caller) => {
    const { call, runtime, env, db, admin } = setup()
    const record = await insertInstall(db, {
      action: 'build', name: null, source: null, manifestHash: 'old', status: 'building', buildUuid: 'build-9',
    }, Date.now() - 60_000)
    await fillRecentHistory(db)
    const manifest = async (headers: Record<string, string>) =>
      (await (await call('/admin/build-manifest', { headers })).json()) as { pendingBuild: { hash: string } | null }

    expect((await manifest(admin)).pendingBuild?.hash).toBe('old')
    if (caller === 'Cron') await cronTick(runtime, env)
    else expect(await ledger(call)).toHaveLength(50)
    expect(db.installs.get(record.id)).toMatchObject({ status: 'ok', cf_status: 'success' })
    // 老构建脚本没带 UUID 的时候只看在途；带了 UUID 就精确找到，构建已结束也能对照原来的哈希。
    expect((await manifest(admin)).pendingBuild).toBeNull()
    expect((await manifest({ ...admin, 'x-build-uuid': 'build-9' })).pendingBuild?.hash).toBe('old')
  })

  it('清单恢复到线上版本时，仍为尚未结束的早期构建触发后续构建', async () => {
    const { call, db, admin } = setup()
    await install(call, { source: HELLO })
    await fillRecentHistory(db)
    const res = await call('/admin/manifest/plugins/hello', { method: 'DELETE', headers: admin })
    expect(await res.json()).toMatchObject({ build: { buildUuid: 'build-9' } })
  })
})

describe('GET /admin/manifest/plugins：D1 清单与线上的对照', () => {
  it('没上线的插件列出来、能卸载；清单回到与线上一致时不白跑构建', async () => {
    // 线上只有一个仓库内置插件（带出处 = 新构建机产出的入口）
    const { call, env } = setup({}, [deployed('echo', { from: 'repo', source: 'file:../../plugins/echo/dist/plugin.js' })])
    await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' })

    let list = await managed(call)
    expect(list.plugins).toEqual([expect.objectContaining({ name: 'hello', state: 'not_deployed', live: null })])
    expect(list.inSync).toBe(false)

    // 构建失败：线上保持原样，hello 还在 D1 里
    await updateInstallByBuildUuid(env.DB!, 'build-9', { status: 'failed', cfStatus: 'fail', error: '构建未成功：fail' })

    const remove = await call('/admin/manifest/plugins/hello', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(remove.status).toBe(200)
    const body = (await remove.json()) as { build: Record<string, unknown>; data: { hook: string } }
    // 从没上线过：没有 onUninstall 可跑，删掉之后清单与线上一致，不必触发构建
    expect(body.data.hook).toBe('none')
    expect(body.build).toMatchObject({ skipped: true })

    list = await managed(call)
    expect(list.plugins).toEqual([])
    expect(list.inSync).toBe(true)
    const rows = await ledger(call)
    expect(rows.find((r) => r.action === 'uninstall')).toMatchObject({ name: 'hello', status: 'ok' })
  })

  it('已上线 / 线上是另一份 / 卸载还没生效，三种状态分得清', async () => {
    const { call } = setup({}, [deployed('hello'), deployed('gone', { source: 'git:me/qqbot-plugin-gone@b2c3d4e5f6' })])
    await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', build: false })

    let list = await managed(call)
    expect(list.plugins).toEqual([expect.objectContaining({ name: 'hello', state: 'deployed' })])
    // gone 线上还在、D1 里没有：卸载还没生效
    expect(list.removing).toEqual([expect.objectContaining({ name: 'gone', source: 'git:me/qqbot-plugin-gone@b2c3d4e5f6' })])

    await install(call, { source: 'git:me/qqbot-plugin-hello@f6a7b8c9d0', build: false })
    list = await managed(call)
    expect(list.plugins).toEqual([
      expect.objectContaining({ name: 'hello', state: 'differs', live: { version: '1.0.0', source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', from: 'd1' } }),
    ])
  })

  it('老部署没有出处信息：inSync 为 null，状态按版本号判断', async () => {
    const { call } = setup({}, [definePlugin({ name: 'hello', version: '1.0.0' })])
    await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', build: false })
    const list = await managed(call)
    expect(list.inSync).toBeNull()
    expect(list.liveHash).toBeNull()
    expect(list.plugins[0]).toMatchObject({ state: 'deployed', live: { version: '1.0.0', source: null } })
  })
})

describe('批量写入：build: false 只写清单，最后只构建一次', () => {
  it('两个插件逐个写入不触发构建，一次 POST /admin/builds 把两条都并进去', async () => {
    const { call } = setup()
    const a = await install(call, { source: 'git:me/qqbot-plugin-greeter@a0b1c2d3e4', build: false })
    // needy 依赖 greet：提供者 greeter 还没构建上线，只在 D1 里——以前会被误拒
    const b = await install(call, { source: 'git:me/qqbot-plugin-needy@c3d4e5f6a7', build: false })
    expect(a.res.status).toBe(200)
    expect(b.res.status).toBe(200)
    expect(a.data.build).toMatchObject({ skipped: true })
    expect((await ledger(call)).filter((r) => r.action === 'build')).toEqual([])

    const trigger = await call('/admin/builds', { method: 'POST', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(trigger.status).toBe(200)
    const rows = await ledger(call)
    // 两条安装记录存的哈希各不相同，都得并进这次构建，不能留一条永远 pending
    expect(rows.map((r) => [r.action, r.name, r.buildUuid])).toEqual(
      expect.arrayContaining([
        ['install', 'greeter', 'build-9'],
        ['install', 'needy', 'build-9'],
        ['build', null, 'build-9'],
      ]),
    )
  })

  it('不传 build 时行为不变：安装就地触发构建', async () => {
    const { call } = setup()
    const { data } = await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' })
    expect(data.build).toEqual({ buildUuid: 'build-9' })
  })
})

describe('dryRun 预检', () => {
  it('只校验不写：不进 D1、不记账本、不构建', async () => {
    const { call, triggerWrites } = setup()
    const { res, data } = await install(call, { source: 'git:me/qqbot-plugin-chatty@c0d1e2f3a4', dryRun: true })
    expect(res.status).toBe(200)
    expect(data).toMatchObject({
      dryRun: true,
      plugin: { name: 'chatty', version: '1.0.0' },
      manifest: { permissions: ['kv'], commands: ['ping'] },
      warnings: [],
      durableObjects: null,
    })
    expect((await managed(call)).plugins).toEqual([])
    expect(await ledger(call)).toEqual([])
    expect(triggerWrites).toEqual([])
  })

  it('声明了 DO：预检放行，把 DO 的代价作为提醒摆出来', async () => {
    const { call } = setup()
    const { res, data } = await install(call, { source: 'git:me/qqbot-plugin-game@e5f6a7b8c9', dryRun: true })
    expect(res.status).toBe(200)
    // 预检不再要求用户先改仓库：这里的 message 是说明而不再是「必须先补 migrations」
    expect(data.durableObjects).toMatchObject({ required: false })
    expect(data.durableObjects.message).toContain('P_game_Room')
    expect(data.durableObjects.message).not.toContain('migrations 末尾追加')
  })

  it('硬规则照旧拒绝：依赖缺失，带上 code 供面板批量安装识别', async () => {
    const { call } = setup()
    const { res, data } = await install(call, { source: 'git:me/qqbot-plugin-needy@c3d4e5f6a7', dryRun: true })
    expect(res.status).toBe(400)
    expect(data.error).toContain('依赖未满足：greet')
    expect(data.code).toBe('dependencies_missing')
  })

  it('批量预检返回缺失的必需服务及完整 DO 提示，写入时仍须先装提供者', async () => {
    const { call, db } = setup()
    const agent = 'git:me/qqbot-plugin-agent@c3d4e5f6aa'
    const models = 'git:me/qqbot-plugin-models@c3d4e5f6ab'
    const preview = { dryRun: true, batchPreview: true }

    expect((await install(call, { source: agent, ...preview })).data).toMatchObject({
      ok: true,
      dryRun: true,
      plugin: { name: 'agent', source: agent },
      missingDependencies: ['llm'],
      durableObjects: { required: false, message: expect.stringContaining('P_agent_Agent') },
      warnings: [expect.stringContaining('可选依赖 search')],
    })
    expect((await install(call, { source: models, ...preview })).data).toMatchObject({
      manifest: { name: 'models', services: ['llm'] },
      missingDependencies: [],
    })
    expect((await install(call, { source: agent, build: false, batchPreview: true })).data).toMatchObject({
      ok: false, code: 'dependencies_missing',
    })
    expect((await managed(call)).plugins).toEqual([])
    expect(await listInstalls(db)).toEqual([])

    expect((await install(call, { source: models, build: false })).res.status).toBe(200)
    expect((await install(call, { source: agent, ...preview })).data.missingDependencies).toEqual([])
    expect((await install(call, { source: agent, build: false })).res.status).toBe(200)
    expect((await call('/admin/builds', { method: 'POST', headers: jsonHeaders })).status).toBe(200)
    expect((await listInstalls(db)).map((row) => row.action).sort()).toEqual(['build', 'install', 'install'])
  })

  it('批量预检仍拒绝冲突插件', async () => {
    const { call } = setup({}, [{ name: 'echo', version: '1.0.0' }])
    const { res, data } = await install(call, { source: 'git:me/qqbot-plugin-clash@b2c3d4e5f6', dryRun: true, batchPreview: true })
    expect(res.status).toBe(409)
    expect(data.error).toContain('conflicts echo')
  })
})

describe('只提醒、不拦的情况（以前能装的现在照样能装）', () => {
  it('同名但换了仓库：照装，给出警告', async () => {
    const { call } = setup()
    await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' })
    const { res, data } = await install(call, { source: 'git:other/qqbot-plugin-hello@a1b2c3d4e5' })
    expect(res.status).toBe(200)
    expect(data.install.action).toBe('upgrade')
    expect(data.warnings).toEqual([expect.stringContaining('这次会换成 other/qqbot-plugin-hello 的代码')])
  })

  it('命令重名、已装插件声明与它冲突、覆盖同名内置插件：都只是警告', async () => {
    const { call } = setup({}, [
      definePlugin({ name: 'pinger', commands: { ping: () => 'pong' } }),
      definePlugin({ name: 'hater', conflicts: ['chatty'] }),
      definePlugin({ name: 'chatty' }),
    ])
    const { res, data } = await install(call, { source: 'git:me/qqbot-plugin-chatty@c0d1e2f3a4' })
    expect(res.status).toBe(200)
    expect(data.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('与仓库内置插件 chatty 同名'),
        expect.stringContaining('与 pinger 的命令重名：/ping'),
        expect.stringContaining('已装的 hater 声明与 chatty 冲突'),
      ]),
    )
  })

  it('升级新增的权限列进警告', async () => {
    const { call } = setup({}, [deployed('chatty', { source: 'git:me/qqbot-plugin-chatty@c0d1e2f3a3' })])
    const { data } = await install(call, { source: 'git:me/qqbot-plugin-chatty@c0d1e2f3a4' })
    expect(data.warnings).toEqual([expect.stringContaining('新版本新增权限：kv')])
  })

  it('core.tools 是框架内置依赖，安装无需寻找提供者', async () => {
    const { call } = setup()
    const { res, data } = await install(call, { source: 'git:me/qqbot-plugin-tools@c3d4e5f6a9', dryRun: true })
    expect(res.status).toBe(200)
    expect(data.ok).toBe(true)
    expect(JSON.stringify(data.warnings ?? [])).not.toContain('core.tools')
  })

  it('core.commands 是框架内置依赖，必需与可选声明均不报错、不产生缺提供者警告', async () => {
    const { call } = setup()
    for (const source of ['git:me/qqbot-plugin-help@c3d4e5f6ac', 'git:me/qqbot-plugin-help-opt@c3d4e5f6ad']) {
      const { res, data } = await install(call, { source, dryRun: true })
      expect(res.status).toBe(200)
      expect(data.ok).toBe(true)
      expect(JSON.stringify(data.warnings ?? [])).not.toContain('core.commands')
    }
  })

  it('可选依赖没人提供：照装，提醒相关功能暂时用不了', async () => {
    const { call } = setup()
    const { res, data } = await install(call, { source: 'git:me/qqbot-plugin-curious@c3d4e5f6a8' })
    expect(res.status).toBe(200)
    expect(data.warnings).toEqual([expect.stringContaining('可选依赖 greet 目前没有插件提供')])
  })

  it('可选依赖有人提供（包括只在 D1 里、还没上线的）：不提醒', async () => {
    const { call } = setup()
    await install(call, { source: 'git:me/qqbot-plugin-greeter@a0b1c2d3e4', build: false })
    const { res, data } = await install(call, { source: 'git:me/qqbot-plugin-curious@c3d4e5f6a8', build: false })
    expect(res.status).toBe(200)
    // 没有警告时响应里不带 warnings
    expect(data.warnings).toBeUndefined()
  })

  it('服务重名：照装（以前后装的被悄悄忽略），提醒同一时间只有一个在提供', async () => {
    const { call } = setup({}, [deployed('greeter', { manifest: { services: ['greet'] } })])
    const { res, data } = await install(call, { source: 'git:me/qqbot-plugin-greeter2@a0b1c2d3e5' })
    expect(res.status).toBe(200)
    expect(data.warnings).toEqual([expect.stringContaining('greeter 也提供服务 greet')])
  })
})

describe('Durable Object：不再拦截，只做提醒', () => {
  it('首次安装与升级都直接放行；新增 DO 类时把新类名放进 warnings', async () => {
    const { call } = setup()
    expect((await install(call, { source: 'git:me/qqbot-plugin-game@e5f6a7b8c9' })).res.status).toBe(200)

    // 类不变：升级照旧放行
    const same = await install(call, { source: 'git:me/qqbot-plugin-game@e5f6a7b8d0' })
    expect(same.res.status).toBe(200)
    expect(same.data.warnings?.join('\n') ?? '').not.toContain('Arena')

    // 新增了类：仍然放行（投影器自动声明），但要把新类名说出来
    const added = await install(call, { source: 'git:me/qqbot-plugin-game@e5f6a7b8d1' })
    expect(added.res.status).toBe(200)
    expect(added.data.warnings?.join('\n')).toContain('新增了 Durable Object 类（Arena）')
    expect(added.data.warnings?.join('\n')).toContain('P_game_Arena')
    // 不再是「先去改仓库」的要求
    expect(added.data.warnings?.join('\n')).not.toContain('提交推送')
  })

  it('线上部署里已有的类同样算数', async () => {
    const { call } = setup({}, [deployed('game', { manifest: { durableObjects: ['Room', 'Lobby'] } })])
    expect((await install(call, { source: 'git:me/qqbot-plugin-game@e5f6a7b8d0' })).res.status).toBe(200)
  })

  it('check-update 报出新版本新增的权限与 DO 类', async () => {
    const LATEST = 'f6a7b8c9d0000000000000000000000000000000'
    const fetchImpl = createFetchMock({
      'raw.githubusercontent.com/me/qqbot-plugin-game/e5f6a7b8c9/manifest.json': declaredManifest({ name: 'game', durableObjects: ['Room'] }),
      [`raw.githubusercontent.com/me/qqbot-plugin-game/${LATEST}/manifest.json`]: declaredManifest({
        name: 'game',
        version: '2.0.0',
        permissions: ['r2'],
        durableObjects: ['Room', 'Arena'],
      }),
    })
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({ DB: createManifestD1(), CF_ACCOUNT_ID: 'acc', CF_BUILDS_TOKEN: 'tok', CF_WORKER_TAG: 'tag', CF_TRIGGER_UUID: 'trig-1' })
    const call = (path: string, init: RequestInit = {}) => runtime.fetch!(new Request(`${BASE}${path}`, init), env, createExecutionContext())
    await call('/admin/manifest/plugins', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ source: 'git:me/qqbot-plugin-game@e5f6a7b8c9' }) })

    const res = await call('/admin/manifest/plugins/game/check-update', { method: 'POST', headers: jsonHeaders })
    expect((await res.json()) as Record<string, unknown>).toMatchObject({
      upToDate: false,
      currentVersion: '1.0.0',
      latestVersion: '2.0.0',
      newPermissions: ['r2'],
      newDurableObjects: ['Arena'],
    })
  })
})

describe('卸载的后半段：等插件真的不在部署里了再收尾', () => {
  /** 跑一次 Cron，并等 waitUntil 里的后台任务（账本同步、卸载收尾）跑完 */
  async function tick(runtime: ReturnType<typeof createRuntime>, env: ReturnType<typeof setup>['env']) {
    const ctx = createExecutionContext()
    await runtime.scheduled!({ scheduledTime: Date.now(), cron: '* * * * *', noRetry() {} } as ScheduledController, env, ctx)
    await ctx.flush()
  }
  /** 新部署：入口里已经没有被卸载的插件；任何网络请求都算意外 */
  const nextDeployment = () =>
    createRuntime({ plugins: [], fetchImpl: (async () => new Response('unexpected', { status: 500 })) as typeof fetch })

  it('旧部署还在时不动；新部署里没它了才删标记、清数据、清快照配置', async () => {
    const { call, env, runtime, db } = setup({}, [deployed('hello')])
    await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', build: false })
    await env.KV.put('rt:snapshot', JSON.stringify({ revision: 1, plugins: { hello: { enabled: true, config: { a: 1 } } } }))
    resetSnapshotCache()

    const remove = await call('/admin/manifest/plugins/hello?purge=true&build=false', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(remove.status).toBe(200)
    expect(((await remove.json()) as { build: Record<string, unknown> }).build).toMatchObject({ skipped: true })

    // 重建完成前旧代码还在跑：冷启动的 isolate 重跑 onInstall，把表建回来、把标记写回去
    await env.KV.put('rt:installed:hello', '1.0.0')
    await env.KV.put('p:hello:note', 'x')

    await tick(runtime, env)
    expect(env.KV.store.has('rt:installed:hello')).toBe(true)
    expect(db.cleanups.has('hello')).toBe(true)

    resetSnapshotCache()
    await tick(nextDeployment(), env)
    expect(env.KV.store.has('rt:installed:hello')).toBe(false)
    expect(env.KV.store.has('p:hello:note')).toBe(false)
    expect(JSON.parse(env.KV.store.get('rt:snapshot')!).plugins).toEqual({})
    expect(db.cleanups.size).toBe(0)
  })

  it('不清数据的卸载只删标记，数据与配置都留着', async () => {
    const { call, env } = setup({}, [deployed('hello')])
    await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', build: false })
    await call('/admin/manifest/plugins/hello?build=false', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    await env.KV.put('rt:installed:hello', '1.0.0')
    await env.KV.put('p:hello:note', 'x')

    await tick(nextDeployment(), env)
    expect(env.KV.store.has('rt:installed:hello')).toBe(false)
    expect(env.KV.store.get('p:hello:note')).toBe('x')
  })

  it('收尾之前又装回来：取消待清理，别把新装的数据清掉', async () => {
    const { call, db } = setup({}, [deployed('hello')])
    await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', build: false })
    await call('/admin/manifest/plugins/hello?purge=true&build=false', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(db.cleanups.has('hello')).toBe(true)
    await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', build: false })
    expect(db.cleanups.has('hello')).toBe(false)
  })

  it('卸载服务提供者时提醒谁会断掉', async () => {
    const { call } = setup()
    await install(call, { source: 'git:me/qqbot-plugin-greeter@a0b1c2d3e4', build: false })
    await install(call, { source: 'git:me/qqbot-plugin-needy@c3d4e5f6a7', build: false })
    const res = await call('/admin/manifest/plugins/greeter?build=false', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { warnings?: string[] }).warnings).toEqual([expect.stringContaining('needy')])
  })
})

describe('POST /admin/build-report：构建机回报失败原因', () => {
  const report = (call: ReturnType<typeof setup>['call'], body: unknown, token = BUILD_TOKEN) =>
    call('/admin/build-report', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  it('匿名拒绝；错误记到 D1 条目与这次构建的账本上，之后同步成失败也不被冲掉', async () => {
    const { call } = setup()
    await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' })
    expect((await call('/admin/build-report', { method: 'POST', body: '{}' })).status).toBe(401)

    const res = await report(call, {
      buildUuid: 'build-9',
      phase: 'prepare',
      failures: [{ name: 'hello', source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', error: 'hello 的声明清单与源码不一致（字段：commands）\n详细…' }],
    })
    expect(res.status).toBe(200)
    expect((await managed(call)).plugins[0]).toMatchObject({ buildError: expect.stringContaining('声明清单与源码不一致') })
    const rows = await ledger(call)
    // 同步把 build-9 标成了成功（mock 的构建列表里它是 success）——但错误信息只补不盖，还留着
    expect(rows.every((r) => r.error?.includes('hello') && r.error?.includes('声明清单与源码不一致'))).toBe(true)
  })

  it.each(['push', undefined])('旧构建补报成功时保留无账本的较新错误（回报 UUID %s）', async (buildUuid) => {
    const { call, db } = setup()
    await upsertManifestPlugin(db, { name: 'hello', source: HELLO, version: '1.0.0' })
    await insertInstall(db, {
      action: 'build', name: null, source: null, manifestHash: 'h', status: 'failed', buildUuid: 'build-9', error: BUILD_STALE,
    }, Date.now() - 25 * 3600_000)
    await report(call, { buildUuid, failures: [{ name: 'hello', source: HELLO, error: '新构建失败' }] })

    expect((await ledger(call))[0]).toMatchObject({ status: 'ok', error: null })
    expect((await managed(call)).plugins[0]?.buildError).toBe('新构建失败')
  })

  it('部署阶段失败归不到插件：只记到账本', async () => {
    const { call } = setup()
    await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' })
    await report(call, { buildUuid: 'build-9', phase: 'deploy', error: '预览地址健康检查失败：HTTP 500' })
    const rows = await ledger(call)
    expect(rows.find((r) => r.action === 'build')?.error).toContain('HTTP 500')
  })

  it('健康检查发现插件加载不了（phase: health）：照样记到 D1 条目与账本', async () => {
    const { call } = setup()
    await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' })
    await report(call, {
      buildUuid: 'build-9',
      phase: 'health',
      failures: [{ name: 'hello', source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', error: 'ReferenceError: process is not defined' }],
    })
    expect((await managed(call)).plugins[0]).toMatchObject({ buildError: 'ReferenceError: process is not defined' })
    const rows = await ledger(call)
    expect(rows.find((r) => r.action === 'build')?.error).toContain('ReferenceError: process is not defined')
  })
})

describe('GET /admin/status 的新字段', () => {
  it('向面板提供卡片匹配条件，旧清单不增加空字段', async () => {
    const cards: Manifest['cards'] = [{ type: 'tuwen', tag: '网易云音乐', scenes: ['group'] }, { source: '哔哩哔哩' }]
    const { call } = setup({}, [
      deployed('reader', { manifest: { apiVersion: 8, cards } }),
      deployed('legacy'),
    ])
    const res = await call('/admin/status', { headers: { authorization: `Bearer ${ADMIN}` } })
    const { plugins } = (await res.json()) as { plugins: Array<Pick<Manifest, 'name' | 'cards'>> }
    expect(plugins.find((p) => p.name === 'reader')?.cards).toEqual(cards)
    expect(plugins.find((p) => p.name === 'legacy')).not.toHaveProperty('cards')
  })

  it('出处、卸载待生效、依赖关系；配置用默认值打底', async () => {
    const { call, env } = setup({}, [
      deployed('greeter', { source: 'git:me/qqbot-plugin-greeter@a0b1c2d3e4', manifest: { services: ['greet'], defaultConfig: { a: 1, b: 2 } } }),
      deployed('needy', { source: 'git:me/qqbot-plugin-needy@c3d4e5f6a7', manifest: { depends: { greet: '*' } } }),
      deployed('gone', { source: 'git:me/qqbot-plugin-gone@b2c3d4e5f6' }),
    ])
    await install(call, { source: 'git:me/qqbot-plugin-greeter@a0b1c2d3e4', build: false })
    await install(call, { source: 'git:me/qqbot-plugin-needy@c3d4e5f6a7', build: false })
    await env.KV.put('rt:snapshot', JSON.stringify({ revision: 1, plugins: { greeter: { enabled: true, config: { a: 5 } } } }))
    resetSnapshotCache()

    const res = await call('/admin/status', { headers: { authorization: `Bearer ${ADMIN}` } })
    const { plugins } = (await res.json()) as { plugins: Array<Record<string, any>> }
    const byName = Object.fromEntries(plugins.map((p) => [p.name, p]))
    expect(byName.greeter).toMatchObject({
      installed: true,
      removing: false,
      origin: { from: 'd1', source: 'git:me/qqbot-plugin-greeter@a0b1c2d3e4' },
      services: ['greet'],
      dependents: ['needy'],
      // 升级后新增的 b 回落默认值，已保存的 a 保留
      config: { a: 5, b: 2 },
    })
    expect(byName.needy).toMatchObject({ depends: ['greet'], dependents: [] })
    // 线上还在、D1 里没有：卸载还没生效——以前会被当成「仓库内置插件」
    expect(byName.gone).toMatchObject({ installed: false, removing: true })
  })
})

describe('预检列出插件的第三方依赖', () => {
  const ROOT = 'raw.githubusercontent.com/me/qqbot-plugin-deps/a1b2c3d4e5'

  /** 插件仓库里除了声明清单还有哪些文件（package.json、lockfile） */
  function preview(files: Record<string, unknown>) {
    const fetchImpl = createFetchMock({
      [`${ROOT}/manifest.json`]: declaredManifest({ name: 'deps' }),
      ...Object.fromEntries(Object.entries(files).map(([file, body]) => [`${ROOT}/${file}`, body])),
    })
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({ DB: createManifestD1() })
    return runtime
      .fetch!(
        new Request(`${BASE}/admin/manifest/plugins`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ source: 'git:me/qqbot-plugin-deps@a1b2c3d4e5', dryRun: true }),
        }),
        env,
        createExecutionContext(),
      )
      .then(async (res) => ({ status: res.status, data: (await res.json()) as { dependencies: Record<string, string>; warnings: string[] } }))
  }

  it('列出 dependencies（框架包与开发依赖不算）；有 lockfile 就不警告', async () => {
    const { status, data } = await preview({
      'package.json': {
        dependencies: { nanoid: '^5.0.0', dayjs: '1.11.13' },
        devDependencies: { '@qqbot/sdk': 'file:../qqbot-workers/packages/sdk', typescript: '^5.9.0' },
      },
      'package-lock.json': { lockfileVersion: 3 },
    })
    expect(status).toBe(200)
    expect(data.dependencies).toEqual({ nanoid: '^5.0.0', dayjs: '1.11.13' })
    expect(data.warnings).toEqual([])
  })

  it('有依赖却没提交 lockfile：提前警告构建会失败（照样能装，由人决定）', async () => {
    const { status, data } = await preview({ 'package.json': { dependencies: { nanoid: '^5.0.0' } } })
    expect(status).toBe(200)
    expect(data.warnings).toEqual([expect.stringContaining('没有 lockfile：构建会失败')])
  })

  it('把 SDK 写进了 dependencies、又有别的依赖：提示挪到 devDependencies', async () => {
    const { data } = await preview({
      'package.json': { dependencies: { nanoid: '^5.0.0', '@qqbot/sdk': '^0.1.0' } },
      'pnpm-lock.yaml': 'lockfileVersion: 9.0',
    })
    expect(data.dependencies).toEqual({ nanoid: '^5.0.0' })
    expect(data.warnings).toEqual([expect.stringContaining('@qqbot/sdk 要移到 devDependencies')])
  })

  it('零依赖（只有开发依赖）或者读不到 package.json：依赖为空，不警告', async () => {
    const zero = await preview({ 'package.json': { devDependencies: { '@qqbot/sdk': '^0.1.0' } } })
    expect(zero.data).toMatchObject({ dependencies: {}, warnings: [] })
    const missing = await preview({})
    expect(missing.status).toBe(200)
    expect(missing.data).toMatchObject({ dependencies: {}, warnings: [] })
  })
})

// ---------- 以下覆盖审查确认过的一批修复 ----------

/** 对齐到当前时刻最近的 3 分钟整点，使 syncBuildLedgerOnSchedule 命中同步窗口 */
function syncMinute(): number {
  return Math.floor(Date.now() / 180_000) * 180_000
}

/** 跑一次 Cron，并等 waitUntil 里的后台任务（账本同步、卸载收尾）跑完 */
async function cronTick(
  runtime: ReturnType<typeof createRuntime>,
  env: ReturnType<typeof setup>['env'],
  scheduledTime = syncMinute(),
) {
  const ctx = createExecutionContext()
  await runtime.scheduled!({ scheduledTime, cron: '* * * * *', noRetry() {} } as ScheduledController, env, ctx)
  await ctx.flush()
}

/** 新部署：入口里已经没有被卸载的插件；任何网络请求都算意外 */
const emptyDeployment = () =>
  createRuntime({ plugins: [], fetchImpl: (async () => new Response('unexpected', { status: 500 })) as typeof fetch })

const HELLO = 'git:me/qqbot-plugin-hello@a1b2c3d4e5'

describe('Cron 账本同步：只剩不用联网的 pending 时不写 KV', () => {
  /** 记下全部网络请求，一律 500 */
  function offline(overrides: Record<string, unknown> = {}) {
    const calls: string[] = []
    const fetchImpl = (async (input: string | URL | Request) => {
      calls.push(String(input))
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const db = createManifestD1()
    const env = createEnv({ DB: db, CF_ACCOUNT_ID: 'acc', CF_BUILDS_TOKEN: 'tok', CF_WORKER_TAG: 'tag', CF_TRIGGER_UUID: 'trig-1', ...overrides })
    return { runtime, db, env, calls }
  }

  it('没有 build_uuid 的 pending（build: false 之后没再构建）：不写节流时间戳、不联网；满 24 小时照样收敛成失败', async () => {
    const { runtime, db, env, calls } = offline()
    await insertInstall(db, { action: 'install', name: 'hello', source: HELLO, manifestHash: 'h', status: 'pending' }, Date.now() - 60_000)

    await cronTick(runtime, env)
    expect(env.KV.store.has('rt:cf_ledger_synced_at')).toBe(false)
    expect(calls).toEqual([])
    expect([...db.installs.values()][0]).toMatchObject({ status: 'pending' })

    await insertInstall(db, { action: 'install', name: 'old', source: HELLO, manifestHash: 'h', status: 'pending' }, Date.now() - 25 * 3600_000)
    await cronTick(runtime, env)
    const rows = await listInstalls(db)
    expect(rows.find((r) => r.name === 'old')).toMatchObject({
      status: 'failed',
      error: '暂存超过 24h 未触发构建，可点重新构建或撤销',
    })
    expect(rows.find((r) => r.name === 'hello')).toMatchObject({ status: 'pending' })
    expect(env.KV.store.has('rt:cf_ledger_synced_at')).toBe(false)
    expect(calls).toEqual([])
  })

  it('带 build_uuid 且超过 24h 未同步的构建记录仍使用「构建状态超过 24h 未同步」提示', async () => {
    const { runtime, db, env, calls } = offline({ CF_ACCOUNT_ID: undefined, CF_BUILDS_TOKEN: undefined })
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h', status: 'building', buildUuid: 'stale-b' }, Date.now() - 25 * 3600_000)
    await cronTick(runtime, env)
    const rows = await listInstalls(db)
    expect(rows.find((r) => r.buildUuid === 'stale-b')).toMatchObject({
      status: 'failed',
      error: '构建状态超过 24h 未同步，已按失败处理（实际结果未知）',
    })
    expect(calls).toEqual([])
  })

  it('没配 Builds 凭证时带 build_uuid 的记录也问不了：同样不写 KV', async () => {
    const { runtime, db, env, calls } = offline({ CF_ACCOUNT_ID: undefined, CF_BUILDS_TOKEN: undefined })
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h', status: 'building', buildUuid: 'b-1' })
    await cronTick(runtime, env)
    expect(env.KV.store.has('rt:cf_ledger_synced_at')).toBe(false)
    expect(calls).toEqual([])
  })

  it('本地超时不让空闲 Cron 持续联网，超过 48 小时后面板也停止复核', async () => {
    const { runtime, db, env, calls } = offline()
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h', status: 'building', buildUuid: 'old' }, Date.now() - 49 * 3600_000)
    await cronTick(runtime, env)
    expect((await listInstalls(db))[0]?.status).toBe('failed')
    calls.length = 0
    await cronTick(runtime, env)
    await ledger((path, init) => runtime.fetch!(new Request(BASE + path, init), env, createExecutionContext()))
    expect(calls).toEqual([])
  })

  it('按计划时刻每 3 分钟同步一次：非整 3 分钟跳过 D1/网络查询，同步全程零 KV 读写', async () => {
    const { call, env, runtime, db } = setup()
    await install(call, { source: HELLO })
    const kvGet = vi.spyOn(env.KV, 'get')
    const kvPut = vi.spyOn(env.KV, 'put')
    const prepare = vi.spyOn(db, 'prepare')

    const base = syncMinute()
    // 第 +1、+2 分钟跳过账本同步：不查 rt_installs、不写 KV、状态仍为 building
    await cronTick(runtime, env, base + 60_000)
    await cronTick(runtime, env, base + 120_000)
    expect(prepare.mock.calls.filter(([sql]) => sql.includes('FROM rt_installs'))).toHaveLength(0)
    expect([...db.installs.values()].every((r) => r.status === 'building')).toBe(true)
    expect(kvGet).not.toHaveBeenCalled()
    expect(kvPut).not.toHaveBeenCalled()

    // 第 0 分钟（% 3 === 0）：照常同步构建结果，且全程仍不碰 KV
    await cronTick(runtime, env, base)
    expect(env.KV.store.has('rt:cf_ledger_synced_at')).toBe(false)
    expect(kvGet).not.toHaveBeenCalled()
    expect(kvPut).not.toHaveBeenCalled()
    expect([...db.installs.values()].every((r) => r.status === 'ok')).toBe(true)
  })
})

describe('账本同步：同一个 build_uuid 只写一次', () => {
  it('批量装 10 个插件并进一次构建：状态变化只发一条 UPDATE', async () => {
    const { call, db } = setup()
    for (let i = 0; i < 10; i++) {
      await insertInstall(db, { action: 'install', name: `p${i}`, source: HELLO, manifestHash: 'h', status: 'pending' }, Date.now() - 60_000 + i)
    }
    await markPendingBuilding(db, 'build-9')
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h', status: 'building', buildUuid: 'build-9' })
    db.writes.length = 0

    const rows = await ledger(call)
    expect(rows).toHaveLength(11)
    expect(rows.every((r) => r.status === 'ok')).toBe(true)
    const updates = () => db.writes.filter((sql) => sql.startsWith('UPDATE rt_installs SET status = ?, cf_status'))
    expect(updates()).toHaveLength(1)
    expect([...db.installs.values()].every((r) => r.commit_hash === 'c'.repeat(40))).toBe(true)

    // 已经是终态：再打开面板不再写
    await ledger(call)
    expect(updates()).toHaveLength(1)
  })
})

describe('拉声明清单失败的状态码', () => {
  function withManifestFetch(fetchManifest: () => Promise<Response>) {
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input).includes('raw.githubusercontent.com')) return fetchManifest()
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({ DB: createManifestD1() })
    return (source: string) =>
      runtime.fetch!(new Request(`${BASE}/admin/manifest/plugins`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ source, dryRun: true }) }), env, createExecutionContext())
  }

  it('GitHub 5xx 或网络错误是上游故障：502；404（仓库或清单不存在）仍是 400', async () => {
    expect((await withManifestFetch(async () => new Response('bad gateway', { status: 503 }))(HELLO)).status).toBe(502)
    expect(
      (
        await withManifestFetch(async () => {
          throw new TypeError('fetch failed')
        })(HELLO)
      ).status,
    ).toBe(502)
    expect((await withManifestFetch(async () => new Response('404: Not Found', { status: 404 }))(HELLO)).status).toBe(400)
    expect((await withManifestFetch(async () => new Response('not json', { status: 200 }))(HELLO)).status).toBe(400)
  })
})

describe('构建机端点的鉴权与以前一致', () => {
  it('BUILD_TOKEN 只认请求头；管理密钥照旧也认 ?token=（MANIFEST_URL 里手写的老配置）', async () => {
    const { call } = setup()
    expect((await call(`/admin/build-manifest?token=${BUILD_TOKEN}`)).status).toBe(401)
    expect((await call(`/admin/build-manifest?token=${ADMIN}`)).status).toBe(200)
    expect((await call('/admin/build-manifest', { headers: { authorization: `Bearer ${BUILD_TOKEN}` } })).status).toBe(200)
    expect((await call('/admin/build-manifest', { headers: { authorization: `Bearer ${BUILD_TOKEN}x` } })).status).toBe(401)
  })

  it('构建机端点接入登录限流：有效 HMAC 会话令牌不耗额度，原始/错误令牌超限时返回 429', async () => {
    const limit = vi.fn<RateLimit['limit']>().mockResolvedValue({ success: false })
    const { call } = setup({ ADMIN_LOGIN_RATE_LIMIT: { limit }, ADMIN_LOGIN_RATE_LIMIT_PERIOD: '60' })
    const session = await issueSession(ADMIN)

    expect((await call('/admin/build-manifest', { headers: { authorization: `Bearer ${session}` } })).status).toBe(200)
    expect((await call('/admin/build-config', { headers: { authorization: `Bearer ${session}` } })).status).toBe(200)
    expect(limit).not.toHaveBeenCalled()

    const blockedManifest = await call('/admin/build-manifest', { headers: { authorization: `Bearer ${BUILD_TOKEN}` } })
    expect(blockedManifest.status).toBe(429)
    expect(blockedManifest.headers.get('retry-after')).toBe('60')
    expect((await call('/admin/build-config', { headers: { authorization: 'Bearer wrong' } })).status).toBe(429)
    expect((await call('/admin/build-report', { method: 'POST', headers: { authorization: 'Bearer wrong' }, body: '{}' })).status).toBe(429)
    expect(limit).toHaveBeenCalledTimes(3)
  })
})

describe('GitHub 外部拉取超时、响应体取消与大小上限', () => {
  it('拉取声明清单与 commits.atom 传入 AbortSignal，非 2xx 取消响应体，超过 2 MiB 拒绝', async () => {
    const signals: Array<AbortSignal | null | undefined> = []
    let cancelled = 0
    const makeStreamRes = (status: number) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('err'))
        },
        cancel() {
          cancelled++
        },
      })
      return new Response(stream, { status })
    }

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal)
      const url = String(input)
      if (url.includes('404-repo')) return makeStreamRes(404)
      if (url.includes('huge-manifest')) {
        return new Response('x'.repeat(2 * 1024 * 1024 + 16), { status: 200 })
      }
      if (url.includes('commits.atom')) {
        return new Response('x'.repeat(2 * 1024 * 1024 + 16), { status: 200 })
      }
      return new Response(JSON.stringify(declaredManifest()), { status: 200 })
    }) as typeof fetch

    const runtime = createRuntime({ plugins: [], fetchImpl })
    const db = createManifestD1()
    const env = createEnv({ DB: db })
    const post = (path: string, body?: unknown) =>
      runtime.fetch!(
        new Request(`${BASE}${path}`, {
          method: 'POST',
          headers: jsonHeaders,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        env,
        createExecutionContext(),
      )

    const notFound = await post('/admin/manifest/plugins', { source: 'git:me/404-repo@a1b2c3d4e5', dryRun: true })
    expect(notFound.status).toBe(400)
    expect(cancelled).toBe(2) // root manifest.json + dist/manifest.json 均取消了未读响应体

    const tooBigManifest = await post('/admin/manifest/plugins', { source: 'git:me/huge-manifest@a1b2c3d4e5', dryRun: true })
    expect(tooBigManifest.status).toBe(400)
    expect(((await tooBigManifest.json()) as { error: string }).error).toContain('上限')

    await upsertManifestPlugin(db, { name: 'hello', version: '1.0.0', source: 'git:me/huge-atom@a1b2c3d4e5' })
    const tooBigAtom = await post('/admin/manifest/plugins/hello/check-update')
    expect(tooBigAtom.status).toBe(502)

    expect(signals.length).toBeGreaterThanOrEqual(4)
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true)
  })
})

describe('撤销「覆盖内置插件」：线上那份是仓库内置的', () => {
  /** 仓库内置的插件：出处是 repo，带一个记录调用的 onUninstall */
  function builtin(name: string, seen: unknown[]) {
    return {
      manifest: declaredManifest({ name }) as unknown as Manifest,
      origin: { from: 'repo' as const, source: `file:../../plugins/${name}/dist/plugin.js` },
      load: async () => ({
        default: definePlugin({ name, version: '1.0.0', hooks: { onUninstall: (_ctx, options) => void seen.push(options) } }),
      }),
    }
  }

  it('不跑内置插件的 onUninstall、选了清数据也不清、不删标记、不记待清理，并如实说明', async () => {
    const seen: unknown[] = []
    const { call, env, db } = setup({}, [builtin('hello', seen)])
    await install(call, { source: HELLO, build: false })
    await env.KV.put('rt:installed:hello', '1.0.0')
    await env.KV.put('p:hello:note', 'x')
    db.tables.set('p_hello_notes', 3)

    const res = await call('/admin/manifest/plugins/hello?purge=true&build=false', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Record<string, unknown>; warnings?: string[] }
    expect(seen).toEqual([])
    expect(body.data).toEqual({ purged: false, hook: 'none', liveIsBuiltin: true })
    expect(body.warnings).toEqual([expect.stringMatching(/仓库内置插件 hello[\s\S]*没有清数据/)])
    expect(env.KV.store.get('rt:installed:hello')).toBe('1.0.0')
    expect(env.KV.store.get('p:hello:note')).toBe('x')
    expect(db.tables.has('p_hello_notes')).toBe(true)
    expect(db.cleanups.has('hello')).toBe(false)
    // 覆盖本身撤掉了
    expect(db.plugins.has('hello')).toBe(false)
  })

  it('没有出处信息的老部署分不出来：保持原来的行为（跑钩子、记待清理）', async () => {
    const seen: unknown[] = []
    const { call, db } = setup({}, [
      definePlugin({ name: 'hello', version: '1.0.0', hooks: { onUninstall: (_ctx, options) => void seen.push(options) } }),
    ])
    await install(call, { source: HELLO, build: false })
    await call('/admin/manifest/plugins/hello?build=false', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(seen).toEqual([{ purgeData: false }])
    expect(db.cleanups.has('hello')).toBe(true)
  })

  it('卸载收尾：覆盖撤掉、内置的回来了（D1 清单里没它）——只再删一次标记、不清数据，然后删掉这一行', async () => {
    const { env, runtime, db } = setup({}, [builtin('hello', [])])
    // 老代码留下的一行：带 purge，而且按老规则永远等不到「不在部署里」
    await addPendingCleanup(db, 'hello', true)
    await env.KV.put('rt:installed:hello', '1.0.0')
    await env.KV.put('p:hello:note', 'x')
    db.tables.set('p_hello_notes', 3)

    // D1 里还有它（又装回来了、还没来得及取消）就不动
    await upsertManifestPlugin(db, { name: 'hello', version: '1.0.0', source: HELLO })
    await cronTick(runtime, env)
    expect(db.cleanups.has('hello')).toBe(true)
    expect(env.KV.store.has('rt:installed:hello')).toBe(true)

    db.plugins.delete('hello')
    await cronTick(runtime, env)
    expect(db.cleanups.has('hello')).toBe(false)
    expect(env.KV.store.has('rt:installed:hello')).toBe(false)
    expect(env.KV.store.get('p:hello:note')).toBe('x')
    expect(db.tables.has('p_hello_notes')).toBe(true)
  })
})

describe('清数据时「已知插件名」四处同一份', () => {
  it('带清数据卸载 game：以前卸载时保留了数据的 game_stats 的表不会被 DROP', async () => {
    const { call, db } = setup()
    // game_stats 早先卸载过、数据留着：账本里有它的名字，D1 清单与注册表里都没有
    await insertInstall(db, { action: 'uninstall', name: 'game_stats', source: 'git:me/qqbot-plugin-game-stats@a1b2c3d4e5', manifestHash: 'h', status: 'ok' })
    await install(call, { source: 'git:me/qqbot-plugin-game@e5f6a7b8c9', acknowledgeDurableObjects: true, build: false })
    db.tables.set('p_game_rooms', 1)
    db.tables.set('p_game_stats_scores', 9)

    const res = await call('/admin/manifest/plugins/game?purge=true&build=false', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    const body = (await res.json()) as { data: { tables: string[]; skippedTables: string[] } }
    expect(body.data.tables).toEqual(['p_game_rooms'])
    expect(body.data.skippedTables).toEqual(['p_game_stats_scores'])
    expect(db.tables.has('p_game_stats_scores')).toBe(true)
  })

  it('卸载收尾同样认得出只在待收尾里的名字', async () => {
    const { env, db } = setup()
    // game_stats 自己也在等收尾（不清数据）；game 的收尾要清数据
    await addPendingCleanup(db, 'game_stats', false, 1)
    await addPendingCleanup(db, 'game', true, 2)
    db.tables.set('p_game_rooms', 1)
    db.tables.set('p_game_stats_scores', 9)

    await cronTick(emptyDeployment(), env)
    expect(db.tables.has('p_game_rooms')).toBe(false)
    expect(db.tables.has('p_game_stats_scores')).toBe(true)
    expect(db.cleanups.size).toBe(0)
  })

  it('安装预检：表前缀嵌套只提醒、不拦', async () => {
    const { call } = setup()
    await install(call, { source: 'git:me/qqbot-plugin-foo@f0f0f0f0f0', build: false })
    const preview = await install(call, { source: 'git:me/qqbot-plugin-foo-bar@f1f1f1f1f1', dryRun: true })
    expect(preview.res.status).toBe(200)
    expect(preview.data.warnings).toEqual([expect.stringContaining('D1 表前缀嵌套（p_foo_ 是 p_foo_bar_ 的前缀）')])
    const real = await install(call, { source: 'git:me/qqbot-plugin-foo-bar@f1f1f1f1f1', build: false })
    expect(real.res.status).toBe(200)
    expect(real.data.warnings).toEqual([expect.stringContaining('已装的 foo')])
  })

  it('安装预检：与装过、已卸载的插件表前缀相同时提醒（已装的仍然 409）', async () => {
    const { call } = setup()
    await install(call, { source: 'git:me/qqbot-plugin-scored@d1e2f3a4b6', build: false })
    await call('/admin/manifest/plugins/my_plugin?build=false', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    const { res, data } = await install(call, { source: 'git:me/qqbot-plugin-dashed@d1e2f3a4b5', build: false })
    expect(res.status).toBe(200)
    expect(data.warnings).toEqual([expect.stringContaining('装过的 my_plugin 的 D1 表前缀相同')])
  })
})

describe('卸载清数据：一次删一批，删不完或出错都不再是 500', () => {
  it('数据多到一批删不完：卸载照样成功，剩下的由新版本上线后的定时任务接着删', async () => {
    const { call, env, db } = setup({}, [deployed('hello')])
    await install(call, { source: HELLO, build: false })
    for (let i = 0; i < 1200; i++) env.KV.store.set(`p:hello:k${i}`, '1')
    await env.KV.put('rt:snapshot', JSON.stringify({ revision: 1, plugins: { hello: { enabled: true } } }))
    resetSnapshotCache()

    const res = await call('/admin/manifest/plugins/hello?purge=true&build=false', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Record<string, unknown>; warnings?: string[] }
    expect(body.data).toMatchObject({ purged: true, kvKeys: 500, kvRemaining: 700 })
    expect(body.warnings).toEqual([expect.stringContaining('还剩 700 个 KV 键')])
    expect(db.plugins.has('hello')).toBe(false)
    expect(db.cleanups.get('hello')).toMatchObject({ purge: 1 })

    // 新部署里没它了：Cron 用更小批次（150/次）分批删，删完才删掉这一行、清快照里的配置
    resetSnapshotCache()
    for (const expectedLeft of [550, 400, 250, 100]) {
      await cronTick(emptyDeployment(), env)
      expect(db.cleanups.has('hello')).toBe(true)
      expect([...env.KV.store.keys()].filter((k) => k.startsWith('p:hello:'))).toHaveLength(expectedLeft)
    }
    await cronTick(emptyDeployment(), env)
    expect(db.cleanups.has('hello')).toBe(false)
    expect([...env.KV.store.keys()].filter((k) => k.startsWith('p:hello:'))).toHaveLength(0)
    expect(JSON.parse(env.KV.store.get('rt:snapshot')!).plugins).toEqual({})
  })

  it('清数据中途抛错：接住放进 purgeError；清单、待清理、标记、账本、构建都已做完', async () => {
    const { call, env, db } = setup({}, [deployed('hello')])
    await install(call, { source: HELLO, build: false })
    await env.KV.put('rt:installed:hello', '1.0.0')
    await env.KV.put('p:hello:note', 'x')
    const del = env.KV.delete.bind(env.KV)
    env.KV.delete = (async (key: string) => {
      if (key.startsWith('p:')) throw new Error('Too many API requests by single Worker invocation.')
      return del(key)
    }) as typeof env.KV.delete

    const res = await call('/admin/manifest/plugins/hello?purge=true', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Record<string, unknown>; build: Record<string, unknown>; install: { action: string }; warnings?: string[] }
    expect(body.data).toMatchObject({ purged: true, purgeError: expect.stringContaining('Too many API requests') })
    expect(body.warnings).toEqual([expect.stringContaining('清数据中途出错')])
    expect(body.install.action).toBe('uninstall')
    expect(body.build).toEqual({ buildUuid: 'build-9' })
    expect(db.plugins.has('hello')).toBe(false)
    expect(db.cleanups.get('hello')).toMatchObject({ purge: 1 })
    expect(env.KV.store.has('rt:installed:hello')).toBe(false)
  })

  it('收尾时每项单独接住错误：一个失败不挡别的', async () => {
    const { env, db } = setup()
    await addPendingCleanup(db, 'broken', true, 1)
    await addPendingCleanup(db, 'plain', false, 2)
    await addPendingCleanup(db, 'fine', true, 3)
    await env.KV.put('p:broken:a', '1')
    await env.KV.put('p:fine:a', '1')
    await env.KV.put('rt:installed:plain', '1.0.0')
    const del = env.KV.delete.bind(env.KV)
    env.KV.delete = (async (key: string) => {
      if (key.startsWith('p:broken:')) throw new Error('boom')
      return del(key)
    }) as typeof env.KV.delete

    await cronTick(emptyDeployment(), env)
    expect([...db.cleanups.keys()]).toEqual(['broken'])
    expect(env.KV.store.has('rt:installed:plain')).toBe(false)
    expect(env.KV.store.has('p:fine:a')).toBe(false)
  })

  it('一次 Cron 最多清一个插件的数据：一批的操作数是按单次调用的上限估的', async () => {
    const { env, db } = setup()
    await addPendingCleanup(db, 'first', true, 1)
    await addPendingCleanup(db, 'second', true, 2)
    await env.KV.put('p:first:a', '1')
    await env.KV.put('p:second:a', '1')

    await cronTick(emptyDeployment(), env)
    expect([...db.cleanups.keys()]).toEqual(['second'])
    expect(env.KV.store.has('p:second:a')).toBe(true)
    await cronTick(emptyDeployment(), env)
    expect(db.cleanups.size).toBe(0)
    expect(env.KV.store.has('p:second:a')).toBe(false)
  })

  it('配额/429 报错立刻触发 30 分钟 isolate 退避：不再每分钟消耗 KV.list 且不额外写 KV，到期后恢复重试', async () => {
    const { env, db } = setup()
    await addPendingCleanup(db, 'first', true, 1)
    await addPendingCleanup(db, 'second', true, 2)
    await env.KV.put('p:first:a', '1')
    await env.KV.put('p:second:a', '1')

    let failQuota = true
    const del = env.KV.delete.bind(env.KV)
    env.KV.delete = (async (key: string) => {
      if (failQuota && key.startsWith('p:')) throw new Error('KV delete() limit exceeded for the day.')
      return del(key)
    }) as typeof env.KV.delete
    const kvList = vi.spyOn(env.KV, 'list')
    const kvPut = vi.spyOn(env.KV, 'put')
    const prepare = vi.spyOn(db, 'prepare')

    const t0 = syncMinute() + 60_000 // 非整 3 分钟，隔离账本同步的 D1 查询
    await cronTick(emptyDeployment(), env, t0)
    // 命中配额错立刻中断本轮，不继续尝试 second，也不写任何退避键到 KV
    expect(kvPut).not.toHaveBeenCalled()
    expect(db.cleanups.has('first')).toBe(true)
    expect(db.cleanups.has('second')).toBe(true)
    const listsAfterFail = kvList.mock.calls.length
    expect(listsAfterFail).toBeGreaterThan(0)

    // 退避期（30 分钟内）：0 次 KV.list，0 次 rt_pending_cleanups 查询
    prepare.mockClear()
    await cronTick(emptyDeployment(), env, t0 + 60_000)
    await cronTick(emptyDeployment(), env, t0 + CLEANUP_BACKOFF_MS - 60_000)
    expect(kvList.mock.calls.length).toBe(listsAfterFail)
    expect(prepare.mock.calls.filter(([sql]) => sql.includes('rt_pending_cleanups'))).toHaveLength(0)

    // 满 30 分钟且配额恢复：自动重试并清掉
    failQuota = false
    await cronTick(emptyDeployment(), env, t0 + CLEANUP_BACKOFF_MS)
    expect(db.cleanups.has('first')).toBe(false)
    expect(env.KV.store.has('p:first:a')).toBe(false)
  })

  it('连续 3 轮非配额失败无进展也会退避 30 分钟，resetCleanupBackoff 可重置', async () => {
    const { env, db } = setup()
    await addPendingCleanup(db, 'stuck', true, 1)
    await env.KV.put('p:stuck:a', '1')
    const del = env.KV.delete.bind(env.KV)
    env.KV.delete = (async (key: string) => {
      if (key.startsWith('p:stuck:')) throw new Error('transient failure')
      return del(key)
    }) as typeof env.KV.delete
    const kvList = vi.spyOn(env.KV, 'list')

    const t0 = syncMinute() + 60_000
    await cronTick(emptyDeployment(), env, t0)
    await cronTick(emptyDeployment(), env, t0 + 60_000)
    await cronTick(emptyDeployment(), env, t0 + 120_000)
    const listsAfterThree = kvList.mock.calls.length
    expect(listsAfterThree).toBe(3)

    // 第 4 次在退避期内被跳过
    await cronTick(emptyDeployment(), env, t0 + 180_000)
    expect(kvList.mock.calls.length).toBe(listsAfterThree)

    // 重置后可立即再试
    resetCleanupBackoff()
    await cronTick(emptyDeployment(), env, t0 + 180_000)
    expect(kvList.mock.calls.length).toBe(listsAfterThree + 1)
  })

  it('报错里只是恰好含普通单词 limit（如 SQL LIMIT / 长度限制）不当作配额限流：不中断同轮其他清理，也不单次退避', async () => {
    const { env, db } = setup()
    await addPendingCleanup(db, 'bad', true, 1)
    await addPendingCleanup(db, 'good', false, 2)
    await env.KV.put('p:bad:a', '1')
    await env.KV.put('rt:installed:good', '1.0.0')

    const del = env.KV.delete.bind(env.KV)
    env.KV.delete = (async (key: string) => {
      if (key.startsWith('p:bad:')) throw new Error('SQLITE_ERROR: near "LIMIT": syntax error')
      return del(key)
    }) as typeof env.KV.delete

    const t0 = syncMinute() + 60_000
    await cronTick(emptyDeployment(), env, t0)
    // 未命中配额错：good 在同一轮里仍被收尾，不会因为 bad 含 "LIMIT" 而被提前中断
    expect(db.cleanups.has('good')).toBe(false)
    expect(env.KV.store.has('rt:installed:good')).toBe(false)
    expect(db.cleanups.has('bad')).toBe(true)

    // 下一分钟仍会继续重试 bad（未进入 30 分钟退避）
    const kvList = vi.spyOn(env.KV, 'list')
    await cronTick(emptyDeployment(), env, t0 + 60_000)
    expect(kvList).toHaveBeenCalled()
  })
})

/**
 * 卸载带 Durable Object 的插件时，必须把它的 DO 类记下来。
 *
 * 不记的话，下一次构建生成的新版本不再导出那个类，而 Cloudflare 上它的命名空间还在，
 * 部署会被拒（错误码 10064）——报错跟「卸载」毫无关系，很难查。
 * 记录必须发生在删掉声明清单**之前**：记录一删，类名就再也拿不到了。
 */
describe('卸载带 DO 的插件：记录退役类', () => {
  it('把声明清单里的 DO 类按导出名记进退役表', async () => {
    // setup 的 fetch mock 里已经有 game 的声明清单（durableObjects: ['Room','Lobby']）
    const { call, db } = setup({}, [deployed('empty')])
    await install(call, { source: 'git:me/qqbot-plugin-game@e5f6a7b8c9', build: false })

    const remove = await call('/admin/manifest/plugins/game', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(remove.status).toBe(200)

    // 类名是投影器实际导出的形态：P_<插件名>_<类名>
    expect((await listRetiredDoClasses(db)).map((r) => r.className).sort()).toEqual(['P_game_Lobby', 'P_game_Room'])
    expect(await listRetiredDoClasses(db)).toEqual(
      expect.arrayContaining([expect.objectContaining({ plugin: 'game' })]),
    )
  })

  it('没有 DO 的插件卸载时不留下任何记录', async () => {
    const { call, db } = setup({}, [deployed('empty')])
    await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', build: false })

    const remove = await call('/admin/manifest/plugins/hello', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(remove.status).toBe(200)
    expect(await listRetiredDoClasses(db)).toEqual([])
  })

  it('老部署 D1 记录 manifest 为 null 时，从线上注册表补齐退役 DO 类，避免下次部署报 10064', async () => {
    const { call, db } = setup({}, [
      deployed('my-game', { source: 'git:me/qqbot-plugin-game@e5f6a7b8c9', manifest: { durableObjects: ['Room', 'Lobby'] } }),
    ])
    // 模拟老版本 D1 行：没有存 manifest 列（null）
    await upsertManifestPlugin(db, { name: 'my-game', version: '1.0.0', source: 'git:me/qqbot-plugin-game@e5f6a7b8c9', manifest: null })

    const remove = await call('/admin/manifest/plugins/my-game?build=false', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(remove.status).toBe(200)
    expect((await listRetiredDoClasses(db)).map((r) => r.className).sort()).toEqual(['P_my_game_Lobby', 'P_my_game_Room'])
  })

  it('未上线的 D1 升级删掉了某个 DO 类，卸载时仍合并线上注册表里的 DO 类并去重', async () => {
    const { call, db } = setup({}, [
      deployed('game', { source: 'git:me/qqbot-plugin-game@e5f6a7b8d1', manifest: { durableObjects: ['Room', 'Lobby', 'Arena'] } }),
    ])
    // D1 里的新版本只有 Room 和 Lobby（未上线），线上还有 Arena
    await install(call, { source: 'git:me/qqbot-plugin-game@e5f6a7b8d0', build: false })

    const remove = await call('/admin/manifest/plugins/game?build=false', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(remove.status).toBe(200)
    expect((await listRetiredDoClasses(db)).map((r) => r.className).sort()).toEqual(['P_game_Arena', 'P_game_Lobby', 'P_game_Room'])
  })

  it('撤掉覆盖同名仓库内置插件的 D1 条目时，不退役内置插件的 DO 类', async () => {
    const { call, db } = setup({}, [
      deployed('hello', { from: 'repo', source: 'file:../../plugins/hello/dist/plugin.js', manifest: { durableObjects: ['BuiltinRoom'] } }),
    ])
    // D1 里的覆盖版本（无 DO）从未上线
    await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', build: false })

    const remove = await call('/admin/manifest/plugins/hello?build=false', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(remove.status).toBe(200)
    expect(await listRetiredDoClasses(db)).toEqual([])
  })
})

describe('构建账本状态竞态防护', () => {
  it('Race A：触发构建 HTTP 往返期间并发写入的 build: false 暂存记录不被误绑到这次更早的构建', async () => {
    const triggerEntered = Promise.withResolvers<void>()
    const releaseTrigger = Promise.withResolvers<void>()
    const baseFetch = createFetchMock({
      'raw.githubusercontent.com/me/qqbot-plugin-hello/a1b2c3d4e5/manifest.json': declaredManifest(),
      'raw.githubusercontent.com/me/qqbot-plugin-greeter/a0b1c2d3e4/manifest.json': declaredManifest({ name: 'greeter', services: ['greet'] }),
    })
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes('/builds/triggers/trig-1/builds')) {
        triggerEntered.resolve()
        await releaseTrigger.promise
      }
      return baseFetch(input, init)
    }) as typeof fetch

    const runtime = createRuntime({ plugins: [], fetchImpl })
    const db = createManifestD1()
    const env = createEnv({
      DB: db,
      BUILD_TOKEN,
      CF_ACCOUNT_ID: 'acc',
      CF_BUILDS_TOKEN: 'tok',
      CF_WORKER_TAG: 'tag',
      CF_TRIGGER_UUID: 'trig-1',
    })
    const call = (path: string, init: RequestInit = {}) =>
      runtime.fetch!(new Request(`${BASE}${path}`, init), env, createExecutionContext())

    const batch = vi.spyOn(db, 'batch')
    const first = install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' })
    await triggerEntered.promise
    try {
      const staged = await install(call, { source: 'git:me/qqbot-plugin-greeter@a0b1c2d3e4', build: false })
      expect(staged.res.status).toBe(200)
    } finally {
      releaseTrigger.resolve()
    }
    const firstOut = await first
    expect(firstOut.res.status).toBe(200)

    // 绑定暂存记录与写入构建时间必须在同一事务中，避免并发同步只看到绑定后的旧记录。
    expect(batch).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ sql: expect.stringContaining('INSERT INTO rt_installs') }),
      expect.objectContaining({ sql: expect.stringContaining("UPDATE rt_installs SET status = 'building'") }),
    ]))
    const rows = await listInstalls(db)
    expect(rows.find((r) => r.name === 'hello')).toMatchObject({ status: 'building', buildUuid: 'build-9' })
    // 并发暂存的 greeter 不能被误绑到 build-9，必须保持 pending
    expect(rows.find((r) => r.name === 'greeter')).toMatchObject({ status: 'pending', buildUuid: null })
  })

  it('旧部署分步记账：同步时补入的 build 行优先于旧暂存时间，确实缺行的旧账本仍按原规则超时', async () => {
    const db = createManifestD1()
    const old = Date.now() - 31 * 60_000
    for (const buildUuid of ['just-started', 'legacy']) {
      await insertInstall(db, { action: 'install', name: buildUuid, source: HELLO, manifestHash: 'h', status: 'building', buildUuid }, old)
    }
    const base = createFetchMock({}, [])
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input).includes('/builds/workers/tag/builds')) {
        await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h', status: 'building', buildUuid: 'just-started' })
      }
      return base(input, init)
    }
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({ DB: db, CF_ACCOUNT_ID: 'acc', CF_BUILDS_TOKEN: 'tok', CF_WORKER_TAG: 'tag', CF_TRIGGER_UUID: 'trig-1' })
    const prepare = vi.spyOn(db, 'prepare')
    const rows = await ledger((path, init) => runtime.fetch!(new Request(BASE + path, init), env, createExecutionContext()))
    expect(rows.filter((r) => r.buildUuid === 'just-started').map((r) => r.status)).toEqual(['building', 'building'])
    expect(rows.find((r) => r.buildUuid === 'legacy')?.status).toBe('failed')
    expect(prepare.mock.calls.filter(([sql]) => sql.startsWith('SELECT') && sql.includes('FROM rt_installs'))).toHaveLength(2)
  })

  it.each([
    { age: 31, outcome: 'success' },
    { age: 31, outcome: 'fail' },
    { age: 25 * 60, outcome: 'success' },
  ])('本地超时（$age 分钟）可由平台 $outcome 纠正，不能被 running 覆盖', async ({ age, outcome }) => {
    const db = createManifestD1()
    const build = { action: 'build', name: null, source: null, manifestHash: 'h', status: 'building' } as const
    const ts = Date.now() - age * 60_000
    for (const buildUuid of ['timeout', 'details']) await insertInstall(db, { ...build, buildUuid }, ts)
    const items: Array<Record<string, unknown>> = []
    const runtime = createRuntime({ plugins: [], fetchImpl: createFetchMock({}, items) })
    const env = createEnv({ DB: db, CF_ACCOUNT_ID: 'acc', CF_BUILDS_TOKEN: 'tok', CF_WORKER_TAG: 'tag', CF_TRIGGER_UUID: 'trig-1' })
    const refresh = () => ledger((path, init) => runtime.fetch!(new Request(BASE + path, init), env, createExecutionContext()))
    const running = ['timeout', 'details'].map((build_uuid) => ({ build_uuid, status: 'running' }))
    if (age > 24 * 60) items.push(...running)
    expect((await refresh()).every((row) => row.status === 'failed')).toBe(true)
    await attachBuildError(db, 'details', '编译错误')
    items.splice(0, items.length, ...running)
    expect((await refresh()).every((row) => row.status === 'failed')).toBe(true)
    items.splice(0, items.length, ...running.map(({ build_uuid }) => ({ build_uuid, build_outcome: outcome })))
    await refresh()
    for (const row of await listInstalls(db)) {
      expect(row).toMatchObject({
        status: outcome === 'success' ? 'ok' : 'failed',
        cfStatus: outcome,
        error: row.buildUuid === 'details' ? '编译错误' : outcome === 'success' ? null : '构建未成功：fail',
      })
    }
  })

  it.each([
    { outcome: 'success', late: 'missing', expected: 'ok' },
    { outcome: 'fail', late: 'running', expected: 'failed' },
  ])('同步期间旧暂存已并入新构建，晚到的 $late 不能覆盖 $outcome', async ({ outcome, late, expected }) => {
    const db = createManifestD1()
    const old = Date.now() - 25 * 3600_000
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h', status: 'building', buildUuid: 'old' }, old)
    await insertInstall(db, { action: 'install', name: 'hello', source: HELLO, manifestHash: 'h', status: 'pending' }, old)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const stale = createFetchMock({}, late === 'missing' ? [] : [{ build_uuid: 'old', status: 'running' }])
    const fresh = createFetchMock({}, ['old', 'build-9'].map((build_uuid) => ({ build_uuid, status: 'stopped', build_outcome: outcome })))
    let first = true
    const fetchImpl: typeof fetch = async (input, init) => {
      if (first && String(input).includes('/builds/workers/tag/builds')) {
        first = false
        entered.resolve()
        await release.promise
        return stale(input, init)
      }
      return fresh(input, init)
    }
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({ DB: db, CF_ACCOUNT_ID: 'acc', CF_BUILDS_TOKEN: 'tok', CF_WORKER_TAG: 'tag', CF_TRIGGER_UUID: 'trig-1' })
    const call = (path: string, init?: RequestInit) => runtime.fetch!(new Request(BASE + path, init), env, createExecutionContext())
    const slow = ledger(call)
    await entered.promise
    try {
      expect((await call('/admin/builds', { method: 'POST', headers: jsonHeaders })).status).toBe(200)
      expect((await ledger(call)).map((row) => row.status)).toEqual([expected, expected, expected])
    } finally {
      release.resolve()
    }
    await slow
    const rows = await listInstalls(db)
    expect(rows.find((r) => r.name === 'hello')?.buildUuid).toBe('build-9')
    for (const row of rows) {
      expect(row).toMatchObject({ status: expected, cfStatus: outcome, error: outcome === 'fail' ? '构建未成功：fail' : null })
    }
  })

  it('Race B：较早构建晚于较新的失败或进行中构建完成时，不擦除新构建回报的 buildError；最新构建成功才清空', async () => {
    const buildsFixture: Array<Record<string, unknown>> = [
      { build_uuid: 'b-old', status: 'stopped', build_outcome: 'success' },
      { build_uuid: 'b-new', status: 'stopped', build_outcome: 'fail' },
    ]
    const fetchImpl = createFetchMock(
      {
        'raw.githubusercontent.com/me/qqbot-plugin-hello/a1b2c3d4e5/manifest.json': declaredManifest(),
        'raw.githubusercontent.com/me/qqbot-plugin-greeter/a0b1c2d3e4/manifest.json': declaredManifest({ name: 'greeter', services: ['greet'] }),
      },
      buildsFixture,
    )
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const db = createManifestD1()
    const env = createEnv({
      DB: db,
      BUILD_TOKEN,
      CF_ACCOUNT_ID: 'acc',
      CF_BUILDS_TOKEN: 'tok',
      CF_WORKER_TAG: 'tag',
      CF_TRIGGER_UUID: 'trig-1',
    })
    const call = (path: string, init: RequestInit = {}) =>
      runtime.fetch!(new Request(`${BASE}${path}`, init), env, createExecutionContext())

    const now = Date.now()
    await upsertManifestPlugin(db, { name: 'hello', version: '1.0.0', source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' }, now - 40_000)
    await upsertManifestPlugin(db, { name: 'greeter', version: '1.0.0', source: 'git:me/qqbot-plugin-greeter@a0b1c2d3e4' }, now - 30_000)
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h1', status: 'building', buildUuid: 'b-old' }, now - 40_000)
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h2', status: 'failed', buildUuid: 'b-new' }, now - 30_000)

    // b-new（较新构建）回报了 greeter 编译失败
    await call('/admin/build-report', {
      method: 'POST',
      headers: { authorization: `Bearer ${BUILD_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        buildUuid: 'b-new',
        phase: 'prepare',
        failures: [{ name: 'greeter', source: 'git:me/qqbot-plugin-greeter@a0b1c2d3e4', error: 'SyntaxError in greeter' }],
      }),
    })

    // 同步：较早的 b-old 此时才完成 ok，但较新的 b-new 是 failed——不能擦除 greeter 的 buildError
    await ledger(call)
    expect((await managed(call)).plugins.find((p) => p.name === 'greeter')?.buildError).toBe('SyntaxError in greeter')

    // 场景 2：较新构建仍在 running 中、更早构建刚 ok，同样不能擦除 buildError
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h1b', status: 'building', buildUuid: 'b-old-2' }, now - 20_000)
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h3', status: 'building', buildUuid: 'b-running' }, now - 10_000)
    buildsFixture.push(
      { build_uuid: 'b-old-2', status: 'stopped', build_outcome: 'success' },
      { build_uuid: 'b-running', status: 'running' },
    )
    await ledger(call)
    expect((await managed(call)).plugins.find((p) => p.name === 'greeter')?.buildError).toBe('SyntaxError in greeter')

    // 场景 3：最新的 b-running 终于成功，此时清空过时的 buildError
    buildsFixture[buildsFixture.length - 1] = { build_uuid: 'b-running', status: 'stopped', build_outcome: 'success' }
    await ledger(call)
    expect((await managed(call)).plugins.find((p) => p.name === 'greeter')?.buildError).toBeNull()
  })

  it('Race C：撤销未上线改动准备跳过构建期间若有并发安装，不再跳过构建且不把并发 pending 误标成 ok', async () => {
    const { call, db } = setup({}, [deployed('echo', { from: 'repo', source: 'file:../../plugins/echo/dist/plugin.js' })])
    await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', build: false })
    await insertInstall(db, { action: 'build', name: null, source: null, manifestHash: 'h-fail', status: 'failed', error: 'old fail' }, 500)

    let injected = false
    const realPrepare = db.prepare.bind(db)
    db.prepare = ((sql: string) => {
      const stmt = realPrepare(sql)
      if (!injected && sql.includes("FROM rt_installs WHERE status IN ('pending', 'building')")) {
        const origAll = stmt.all.bind(stmt)
        stmt.all = (async () => {
          const out = await origAll()
          if (!injected && !db.plugins.has('hello')) {
            injected = true
            await upsertManifestPlugin(db, { name: 'greeter', version: '1.0.0', source: 'git:me/qqbot-plugin-greeter@a0b1c2d3e4' })
            await insertInstall(db, { action: 'install', name: 'greeter', source: 'git:me/qqbot-plugin-greeter@a0b1c2d3e4', manifestHash: 'h-greeter', status: 'pending' })
          }
          return out
        }) as typeof stmt.all
      }
      return stmt
    }) as typeof db.prepare

    const res = await call('/admin/manifest/plugins/hello', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { build: Record<string, unknown> }).build).toEqual({ buildUuid: 'build-9' })
    expect((await listInstalls(db)).find((r) => r.manifestHash === 'h-fail')).toMatchObject({ status: 'failed', error: 'old fail' })
  })
})

describe('插件安装宽松来源解析（owner/repo、GitHub URL、@latest、@branch）', () => {
  const SHA_MAIN = '1111111111111111111111111111111111111111'
  const SHA_DEV = '2222222222222222222222222222222222222222'

  function looseSourceSetup() {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      if (url === 'https://github.com/me/qflarebot-plugin-hello/commits.atom') {
        return new Response(`<feed><entry><id>tag:github.com,2008:Repository/1/commit/${SHA_MAIN}</id></entry></feed>`, { status: 200 })
      }
      if (
        url === 'https://github.com/me/qflarebot-plugin-hello/commits/dev.atom' ||
        url === 'https://github.com/me/qflarebot-plugin-hello/commits/feat/v2.atom'
      ) {
        return new Response(`<feed><entry><id>tag:github.com,2008:Repository/1/commit/${SHA_DEV}</id></entry></feed>`, { status: 200 })
      }
      if (url === `https://raw.githubusercontent.com/me/qflarebot-plugin-hello/${SHA_MAIN}/manifest.json`) {
        return new Response(JSON.stringify(declaredManifest({ name: 'hello', version: '1.2.3' })), { status: 200 })
      }
      if (url === `https://raw.githubusercontent.com/me/qflarebot-plugin-hello/${SHA_DEV}/packages/sub/manifest.json`) {
        return new Response(JSON.stringify(declaredManifest({ name: 'subhello', version: '1.2.3' })), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }
    const db = createManifestD1()
    const env = createEnv({ ADMIN_TOKEN: ADMIN, DB: db })
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const postInstall = (body: Record<string, unknown>) =>
      runtime.fetch!(
        new Request(`${BASE}/admin/manifest/plugins`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify(body),
        }),
        env,
        createExecutionContext(),
      )
    return { postInstall }
  }

  it('owner/repo 与 git:owner/repo@latest 经 commits.atom 解析默认分支最新 SHA', async () => {
    const { postInstall } = looseSourceSetup()
    const res1 = await postInstall({ source: 'me/qflarebot-plugin-hello', dryRun: true })
    expect(res1.status).toBe(200)
    expect(await res1.json()).toMatchObject({
      ok: true,
      dryRun: true,
      plugin: { name: 'hello', source: `git:me/qflarebot-plugin-hello@${SHA_MAIN}` },
    })

    const res2 = await postInstall({ source: 'git:me/qflarebot-plugin-hello@latest', dryRun: true })
    expect(res2.status).toBe(200)
    expect(await res2.json()).toMatchObject({
      ok: true,
      plugin: { name: 'hello', source: `git:me/qflarebot-plugin-hello@${SHA_MAIN}` },
    })
  })

  it('支持 GitHub /tree/<branch>/<subdir> URL 与含斜杠分支 owner/repo@feat/v2#subdir', async () => {
    const { postInstall } = looseSourceSetup()
    const urlRes = await postInstall({
      source: 'https://github.com/me/qflarebot-plugin-hello/tree/dev/packages/sub',
      build: false,
    })
    expect(urlRes.status).toBe(200)
    expect(await urlRes.json()).toMatchObject({
      ok: true,
      plugin: { name: 'subhello', source: `git:me/qflarebot-plugin-hello@${SHA_DEV}#packages/sub` },
    })

    const slashRes = await postInstall({
      source: 'me/qflarebot-plugin-hello@feat/v2#packages/sub',
      dryRun: true,
    })
    expect(slashRes.status).toBe(200)
    expect(await slashRes.json()).toMatchObject({
      ok: true,
      plugin: { name: 'subhello', source: `git:me/qflarebot-plugin-hello@${SHA_DEV}#packages/sub` },
    })
  })

  it('拒绝非法仓库名、查询串截断与百分号编码路径穿越', async () => {
    const { postInstall } = looseSourceSetup()
    for (const bad of [
      'me/..',
      'git:me/..@1111111',
      'me/qflarebot-plugin-hello#evil.json?x=',
      'git:me/qflarebot-plugin-hello@1111111#%2e%2e/other',
    ]) {
      const res = await postInstall({ source: bad, dryRun: true })
      expect(res.status).toBe(400)
    }
  })

  it('/tree/<40 位 SHA> 直接钉住，不发任何 commits.atom 网络请求、不产生分支警告', async () => {
    const fetched: string[] = []
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      fetched.push(url)
      if (url === `https://raw.githubusercontent.com/me/qflarebot-plugin-hello/${SHA_MAIN}/packages/sub/manifest.json`) {
        return new Response(JSON.stringify(declaredManifest({ name: 'subhello', version: '1.0.0' })), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({ ADMIN_TOKEN: ADMIN, DB: createManifestD1() })
    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/manifest/plugins`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          source: `https://github.com/me/qflarebot-plugin-hello/tree/${SHA_MAIN.toUpperCase()}/packages/sub`,
          dryRun: true,
        }),
      }),
      env,
      createExecutionContext(),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      ok: true,
      dryRun: true,
      plugin: { name: 'subhello', source: `git:me/qflarebot-plugin-hello@${SHA_MAIN}#packages/sub` },
      warnings: [],
    })
    expect(fetched.some((u) => u.includes('commits'))).toBe(false)
  })

  it('/tree/<短 SHA> 解析为完整 40 位 SHA，不额外请求 commits.atom、不产生非默认分支警告', async () => {
    const FULL_SHORT = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0'
    const fetched: string[] = []
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      fetched.push(url)
      if (url === 'https://github.com/me/qflarebot-plugin-hello/commits/a1b2c3d.atom') {
        return new Response(`<feed><entry><id>tag:github.com,2008:Grit::Commit/${FULL_SHORT}</id></entry></feed>`, { status: 200 })
      }
      if (url === `https://raw.githubusercontent.com/me/qflarebot-plugin-hello/${FULL_SHORT}/packages/sub/manifest.json`) {
        return new Response(JSON.stringify(declaredManifest({ name: 'subhello', version: '1.0.0' })), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({ ADMIN_TOKEN: ADMIN, DB: createManifestD1() })
    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/manifest/plugins`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          source: 'https://github.com/me/qflarebot-plugin-hello/tree/a1b2c3d/packages/sub',
          dryRun: true,
        }),
      }),
      env,
      createExecutionContext(),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      ok: true,
      plugin: { name: 'subhello', source: `git:me/qflarebot-plugin-hello@${FULL_SHORT}#packages/sub` },
      warnings: [],
    })
    expect(fetched).not.toContain('https://github.com/me/qflarebot-plugin-hello/commits.atom')
    expect(fetched.some((u) => u.includes('api.github.com'))).toBe(false)
  })

  it('非默认分支检测：默认分支不警告，非默认分支在 dryRun 与真实安装中均带默认分支名警告', async () => {
    const fetched: string[] = []
    const makeAtom = (branch: string, sha: string, variant: 'link' | 'id' = 'link') =>
      variant === 'link'
        ? `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><link href="https://github.com/me/mono/commits/${branch}" rel="alternate" type="text/html"/><entry><id>tag:github.com,2008:Grit::Commit/${sha}</id></entry></feed>`
        : `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><id>tag:github.com,2008:/me/mono/commits/${branch}</id><entry><id>tag:github.com,2008:Grit::Commit/${sha}</id></entry></feed>`

    let atomVariant: 'link' | 'id' = 'link'
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      fetched.push(url)
      if (url === 'https://github.com/me/mono/commits.atom') {
        return new Response(makeAtom('main', SHA_MAIN, atomVariant), { status: 200 })
      }
      if (url === 'https://github.com/me/mono/commits/main.atom') {
        return new Response(makeAtom('main', SHA_MAIN, atomVariant), { status: 200 })
      }
      if (url === 'https://github.com/me/mono/commits/dev.atom') {
        return new Response(makeAtom('dev', SHA_DEV, atomVariant), { status: 200 })
      }
      if (url === `https://raw.githubusercontent.com/me/mono/${SHA_MAIN}/plugins/foo/manifest.json`) {
        return new Response(JSON.stringify(declaredManifest({ name: 'foo', version: '1.0.0' })), { status: 200 })
      }
      if (url === `https://raw.githubusercontent.com/me/mono/${SHA_DEV}/plugins/foo/manifest.json`) {
        return new Response(JSON.stringify(declaredManifest({ name: 'foo', version: '1.1.0' })), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }
    const db = createManifestD1()
    const env = createEnv({ ADMIN_TOKEN: ADMIN, DB: db })
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const post = (body: Record<string, unknown>) =>
      runtime.fetch!(
        new Request(`${BASE}/admin/manifest/plugins`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) }),
        env,
        createExecutionContext(),
      )

    // /tree/main/plugins/foo 与默认分支 main 一致：无分支警告
    const mainPreview = await post({ source: 'https://github.com/me/mono/tree/main/plugins/foo', dryRun: true })
    expect(mainPreview.status).toBe(200)
    expect(await mainPreview.json()).toMatchObject({ ok: true, warnings: [] })

    // 只有 <id> 头部时同样能识别默认分支
    atomVariant = 'id'
    const mainReal = await post({ source: 'https://github.com/me/mono/tree/main/plugins/foo', build: false })
    expect(mainReal.status).toBe(200)
    expect(((await mainReal.json()) as { warnings?: string[] }).warnings).toBeUndefined()

    // /tree/dev/plugins/foo：dryRun 与真实安装都附带明确指名默认分支 main 的提醒
    atomVariant = 'link'
    const expectedWarning = '链接指定了分支 dev：这次装的是它的最新提交，但以后检查更新、一键更新都会跟默认分支 main 走，不会跟 dev'
    const devPreview = await post({ source: 'https://github.com/me/mono/tree/dev/plugins/foo', dryRun: true })
    expect(devPreview.status).toBe(200)
    expect(((await devPreview.json()) as { warnings: string[] }).warnings).toContain(expectedWarning)

    const devReal = await post({ source: 'https://github.com/me/mono/tree/dev/plugins/foo', build: false })
    expect(devReal.status).toBe(200)
    expect(((await devReal.json()) as { warnings?: string[] }).warnings).toContain(expectedWarning)

    expect(fetched.some((u) => u.includes('api.github.com'))).toBe(false)
  })

  it('commits.atom 探测失败不阻断安装，取消未读错误响应体并回退到柔性提示', async () => {
    let cancelled = 0
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      if (url === 'https://github.com/me/qflarebot-plugin-hello/commits.atom') {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('upstream error'))
          },
          cancel() {
            cancelled++
          },
        })
        return new Response(stream, { status: 503 })
      }
      if (url === 'https://github.com/me/qflarebot-plugin-hello/commits/dev.atom') {
        return new Response(`<feed><entry><id>tag:github.com,2008:Grit::Commit/${SHA_DEV}</id></entry></feed>`, { status: 200 })
      }
      if (url === `https://raw.githubusercontent.com/me/qflarebot-plugin-hello/${SHA_DEV}/packages/sub/manifest.json`) {
        return new Response(JSON.stringify(declaredManifest({ name: 'subhello', version: '1.2.3' })), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }
    const db = createManifestD1()
    const env = createEnv({ ADMIN_TOKEN: ADMIN, DB: db })
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const post = (body: Record<string, unknown>) =>
      runtime.fetch!(
        new Request(`${BASE}/admin/manifest/plugins`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) }),
        env,
        createExecutionContext(),
      )

    const expectedFallback =
      '链接指定了分支 dev：这次装的是它的最新提交，但以后检查更新、一键更新都会跟仓库的默认分支（dev 就是默认分支的话可以忽略）走，不会跟 dev'

    const previewRes = await post({
      source: 'https://github.com/me/qflarebot-plugin-hello/tree/dev/packages/sub',
      dryRun: true,
    })
    expect(previewRes.status).toBe(200)
    expect(((await previewRes.json()) as { warnings: string[] }).warnings).toContain(expectedFallback)

    const realRes = await post({
      source: 'https://github.com/me/qflarebot-plugin-hello/tree/dev/packages/sub',
      build: false,
    })
    expect(realRes.status).toBe(200)
    expect(((await realRes.json()) as { warnings?: string[] }).warnings).toContain(expectedFallback)
    expect(cancelled).toBe(2)
  })

  it('极简 commits.atom 无头部默认分支时按首条提交区分，且 7 位 hex 分支名也能正确探测', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      if (url === 'https://github.com/me/minimal/commits.atom') {
        return new Response(`<feed><entry><id>tag:github.com,2008:Grit::Commit/${SHA_MAIN}</id></entry></feed>`, { status: 200 })
      }
      if (url === 'https://github.com/me/minimal/commits/same.atom') {
        return new Response(`<feed><entry><id>tag:github.com,2008:Grit::Commit/${SHA_MAIN}</id></entry></feed>`, { status: 200 })
      }
      if (url === 'https://github.com/me/minimal/commits/deadbee.atom') {
        return new Response(`<feed><entry><id>tag:github.com,2008:Grit::Commit/${SHA_DEV}</id></entry></feed>`, { status: 200 })
      }
      if (url === `https://raw.githubusercontent.com/me/minimal/${SHA_MAIN}/manifest.json`) {
        return new Response(JSON.stringify(declaredManifest({ name: 'min', version: '1.0.0' })), { status: 200 })
      }
      if (url === `https://raw.githubusercontent.com/me/minimal/${SHA_DEV}/manifest.json`) {
        return new Response(JSON.stringify(declaredManifest({ name: 'min', version: '1.1.0' })), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({ ADMIN_TOKEN: ADMIN, DB: createManifestD1() })
    const post = (body: Record<string, unknown>) =>
      runtime.fetch!(
        new Request(`${BASE}/admin/manifest/plugins`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) }),
        env,
        createExecutionContext(),
      )

    // defaultSha === sha 且无默认分支名：不产生噪音警告
    const sameRes = await post({ source: 'https://github.com/me/minimal/tree/same', dryRun: true })
    expect(sameRes.status).toBe(200)
    expect(((await sameRes.json()) as { warnings: string[] }).warnings).toEqual([])

    // 7 位 hex 分支名 deadbee 指向 SHA_DEV（不以 deadbee 开头且 != SHA_MAIN）：走默认分支兜底提示
    const hexBranchRes = await post({ source: 'https://github.com/me/minimal/tree/deadbee', dryRun: true })
    expect(hexBranchRes.status).toBe(200)
    expect(((await hexBranchRes.json()) as { warnings: string[] }).warnings).toEqual([
      '链接指定了分支 deadbee：这次装的是它的最新提交，但以后检查更新、一键更新都会跟仓库的默认分支走，不会跟 deadbee',
    ])
  })

  it.each([
    {
      label: '含斜杠默认分支 release/v1.0',
      atomXml: `<feed><link type="text/html" rel="alternate" href="https://github.com/me/special/commits/release/v1.0"/><entry><id>tag:github.com,2008:Grit::Commit/${SHA_MAIN}</id></entry></feed>`,
      matchingSource: 'me/special@release/v1.0',
      matchingAtomUrl: 'https://github.com/me/special/commits/release/v1.0.atom',
      expectedDefault: 'release/v1.0',
    },
    {
      label: '百分号编码的非 ASCII 默认分支 %E5%BC%80%E5%8F%91 → 开发',
      atomXml: `<feed><link type="text/html" rel="alternate" href="https://github.com/me/special/commits/%E5%BC%80%E5%8F%91"/><entry><id>tag:github.com,2008:Grit::Commit/${SHA_MAIN}</id></entry></feed>`,
      matchingSource: 'https://github.com/me/special/tree/%E5%BC%80%E5%8F%91',
      matchingAtomUrl: 'https://github.com/me/special/commits/%E5%BC%80%E5%8F%91.atom',
      expectedDefault: '开发',
    },
    {
      label: 'XML 实体转义的默认分支 a&amp;b → a&b',
      atomXml: `<feed><id>tag:github.com,2008:/me/special/commits/a&amp;b</id><entry><id>tag:github.com,2008:Grit::Commit/${SHA_MAIN}</id></entry></feed>`,
      matchingSource: 'me/special@a&b',
      matchingAtomUrl: 'https://github.com/me/special/commits/a%26b.atom',
      expectedDefault: 'a&b',
    },
  ])('默认分支名解析（$label）：同名静默、异名准确展示解码后的默认分支名', async ({ atomXml, matchingSource, matchingAtomUrl, expectedDefault }) => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      if (url === 'https://github.com/me/special/commits.atom') return new Response(atomXml, { status: 200 })
      if (url === matchingAtomUrl) {
        return new Response(`<feed><entry><id>tag:github.com,2008:Grit::Commit/${SHA_MAIN}</id></entry></feed>`, { status: 200 })
      }
      if (url === 'https://github.com/me/special/commits/dev.atom') {
        return new Response(`<feed><entry><id>tag:github.com,2008:Grit::Commit/${SHA_DEV}</id></entry></feed>`, { status: 200 })
      }
      if (url === `https://raw.githubusercontent.com/me/special/${SHA_MAIN}/manifest.json`) {
        return new Response(JSON.stringify(declaredManifest({ name: 'special', version: '1.0.0' })), { status: 200 })
      }
      if (url === `https://raw.githubusercontent.com/me/special/${SHA_DEV}/manifest.json`) {
        return new Response(JSON.stringify(declaredManifest({ name: 'special', version: '1.1.0' })), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({ ADMIN_TOKEN: ADMIN, DB: createManifestD1() })
    const post = (body: Record<string, unknown>) =>
      runtime.fetch!(
        new Request(`${BASE}/admin/manifest/plugins`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) }),
        env,
        createExecutionContext(),
      )

    const sameRes = await post({ source: matchingSource, dryRun: true })
    expect(sameRes.status).toBe(200)
    expect(((await sameRes.json()) as { warnings: string[] }).warnings).toEqual([])

    const otherRes = await post({ source: 'me/special@dev', dryRun: true })
    expect(otherRes.status).toBe(200)
    expect(((await otherRes.json()) as { warnings: string[] }).warnings).toEqual([
      `链接指定了分支 dev：这次装的是它的最新提交，但以后检查更新、一键更新都会跟默认分支 ${expectedDefault} 走，不会跟 dev`,
    ])
  })

  it('commits/<ref>.atom 快速失败时立即中止并行探测的 commits.atom，不挂起等待超时', async () => {
    let atomSignal: AbortSignal | null | undefined
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url === 'https://github.com/me/qflarebot-plugin-hello/commits/missing.atom') {
        return new Response('Not Found', { status: 404 })
      }
      if (url === 'https://github.com/me/qflarebot-plugin-hello/commits.atom') {
        atomSignal = init?.signal
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(init?.signal?.reason ?? new Error('aborted'))
          if (init?.signal?.aborted) {
            onAbort()
            return
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      return new Response('Not Found', { status: 404 })
    }
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({ ADMIN_TOKEN: ADMIN, DB: createManifestD1() })
    const res = await runtime.fetch!(
      new Request(`${BASE}/admin/manifest/plugins`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ source: 'https://github.com/me/qflarebot-plugin-hello/tree/missing', dryRun: true }),
      }),
      env,
      createExecutionContext(),
    )
    expect(res.status).toBe(400)
    expect(atomSignal).toBeInstanceOf(AbortSignal)
    expect(atomSignal?.aborted).toBe(true)
  })
})

describe('暂存变更（build: false）恢复到线上一致时的账本收敛', () => {
  it('暂存安装 A 后再暂存撤销 A：回到与线上一致时自动收敛 pending 账本且不触发构建', async () => {
    const { call, db } = setup({}, [deployed('echo', { from: 'repo', source: 'file:../../plugins/echo/dist/plugin.js' })])
    const staged = await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', build: false })
    expect(staged.res.status).toBe(200)
    expect(staged.data.build).toMatchObject({ skipped: true, reason: expect.stringContaining('暂不构建') })

    const cancel = await call('/admin/manifest/plugins/hello?build=false', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    expect(cancel.status).toBe(200)
    const cancelBody = (await cancel.json()) as { build: { skipped?: boolean; reason?: string; buildUuid?: string } }
    expect(cancelBody.build).toEqual({ skipped: true, reason: '插件清单已与线上部署一致，不需要构建' })

    // 账本里不再残留 pending 记录，且没有触发任何构建
    const rows = await listInstalls(db)
    expect(rows.filter((r) => r.action === 'build')).toEqual([])
    expect(rows.filter((r) => r.status === 'pending')).toEqual([])
    expect(rows.map((r) => [r.action, r.name, r.status]).sort()).toEqual([
      ['install', 'hello', 'ok'],
      ['uninstall', 'hello', 'ok'],
    ])
  })

  it('暂存安装 A + B 后仅移除 A（build: false）：保留 B 的暂存状态且不触发构建', async () => {
    const { call, db } = setup({}, [deployed('echo', { from: 'repo', source: 'file:../../plugins/echo/dist/plugin.js' })])
    expect((await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', build: false })).res.status).toBe(200)
    expect((await install(call, { source: 'git:me/qqbot-plugin-greeter@a0b1c2d3e4', build: false })).res.status).toBe(200)

    const removeA = await call('/admin/manifest/plugins/hello?build=false', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    expect(removeA.status).toBe(200)
    const body = (await removeA.json()) as { build: { skipped?: boolean; reason?: string } }
    expect(body.build).toMatchObject({ skipped: true, reason: expect.stringContaining('暂不构建') })

    // B 仍暂存在 D1 清单中，账本仍为 pending 且未触发构建
    const list = await managed(call)
    expect(list.inSync).toBe(false)
    expect(list.plugins.map((p) => p.name)).toEqual(['greeter'])
    const rows = await listInstalls(db)
    expect(rows.filter((r) => r.action === 'build')).toEqual([])
    expect(rows.every((r) => r.status === 'pending')).toBe(true)
  })

  it('有构建正在进行中时（building=true）：build: false 恢复到线上一致返回暂不构建，不收敛 pending 也不再触发构建', async () => {
    const { call, db } = setup({}, [deployed('echo', { from: 'repo', source: 'file:../../plugins/echo/dist/plugin.js' })])
    // 第一次安装触发了 build-9（目前处于 building）
    const first = await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5' })
    expect(first.res.status).toBe(200)
    expect(first.data.build).toEqual({ buildUuid: 'build-9' })

    const cancel = await call('/admin/manifest/plugins/hello?build=false', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    expect(cancel.status).toBe(200)
    expect(((await cancel.json()) as { build: Record<string, unknown> }).build).toMatchObject({
      skipped: true,
      reason: expect.stringContaining('暂不构建'),
    })

    const rows = await listInstalls(db)
    expect(rows.filter((r) => r.action === 'build')).toHaveLength(1)
    expect(rows.find((r) => r.action === 'uninstall')).toMatchObject({ name: 'hello', status: 'pending', buildUuid: null })
  })

  it('老部署无出处信息（liveManifestHash 为 null）：build: false 撤销后返回暂不构建，不收敛 pending', async () => {
    const { call, db } = setup({}, [definePlugin({ name: 'echo', version: '1.0.0' })])
    expect((await install(call, { source: 'git:me/qqbot-plugin-hello@a1b2c3d4e5', build: false })).res.status).toBe(200)

    const cancel = await call('/admin/manifest/plugins/hello?build=false', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    expect(cancel.status).toBe(200)
    expect(((await cancel.json()) as { build: Record<string, unknown> }).build).toMatchObject({
      skipped: true,
      reason: expect.stringContaining('暂不构建'),
    })

    const rows = await listInstalls(db)
    expect(rows.filter((r) => r.action === 'build')).toEqual([])
    expect(rows.map((r) => [r.action, r.status]).sort()).toEqual([
      ['install', 'pending'],
      ['uninstall', 'pending'],
    ])
  })
})
