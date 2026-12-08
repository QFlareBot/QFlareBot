import { definePlugin } from '@qqbot/sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { authenticate, constantTimeEqual, issueBridge, issueSession, signToken, verifyToken } from './auth.js'
import { resetEventsSchema } from './events.js'
import { matchPath } from './http.js'
import { resetLifecycle } from './lifecycle.js'
import { resetLogsCache } from './logs.js'
import { createRuntime } from './runtime.js'
import { resetSnapshotCache } from './store.js'
import { dispatchMessage } from './webhook.js'
import { createEnv, createExecutionContext, groupMessagePayload, signedRequest } from './testing/mocks.js'

const BASE = 'https://bot.test'
const SECRET = 'admin-token'

beforeEach(() => {
  resetSnapshotCache()
  resetLifecycle()
  resetEventsSchema()
  resetLogsCache()
})

describe('auth 令牌', () => {
  it('签发/验证/过期/篡改', async () => {
    const t = await signToken({ kind: 'session', exp: Math.floor(Date.now() / 1000) + 60 }, SECRET)
    expect(await verifyToken(t, SECRET)).toMatchObject({ kind: 'session' })
    expect(await verifyToken(t, 'other')).toBeNull()
    expect(await verifyToken(t.slice(0, -2) + 'xx', SECRET)).toBeNull()
    const expired = await signToken({ kind: 'session', exp: Math.floor(Date.now() / 1000) - 60 }, SECRET)
    expect(await verifyToken(expired, SECRET)).toBeNull()
  })

  it('authenticate 区分管理密钥、会话与桥接', async () => {
    const req = (bearer: string) => new Request(BASE, { headers: { authorization: `Bearer ${bearer}` } })
    expect(await authenticate(req(SECRET), SECRET)).toEqual({ admin: true, bridgePlugin: undefined })
    expect(await authenticate(req(await issueSession(SECRET)), SECRET)).toEqual({ admin: true, bridgePlugin: undefined })
    expect(await authenticate(req(await issueBridge(SECRET, 'foo')), SECRET)).toEqual({ admin: false, bridgePlugin: 'foo' })
    expect(await authenticate(req('nope'), SECRET)).toEqual({ admin: false, bridgePlugin: undefined })
    expect(await authenticate(req(SECRET), undefined)).toEqual({ admin: false, bridgePlugin: undefined })
    const viaQuery = new Request(`${BASE}/?token=${await issueBridge(SECRET, 'foo')}`)
    expect((await authenticate(viaQuery, SECRET)).bridgePlugin).toBe('foo')
  })

  it('恒定时间比较：结果与 === 一致，长度不同、空串也对', async () => {
    expect(await constantTimeEqual(SECRET, SECRET)).toBe(true)
    expect(await constantTimeEqual(SECRET, `${SECRET}x`)).toBe(false)
    expect(await constantTimeEqual(SECRET, 'admin-tokeN')).toBe(false)
    expect(await constantTimeEqual('', '')).toBe(true)
    expect(await constantTimeEqual('', SECRET)).toBe(false)
  })

  it('queryToken: false 时不认地址里的令牌；默认照旧认（插件页首个请求要用）', async () => {
    const viaQuery = new Request(`${BASE}/?token=${SECRET}`)
    expect(await authenticate(viaQuery, SECRET)).toEqual({ admin: true, bridgePlugin: undefined })
    expect(await authenticate(viaQuery, SECRET, { queryToken: false })).toEqual({ admin: false, bridgePlugin: undefined })
    const viaHeader = new Request(`${BASE}/?token=nope`, { headers: { authorization: `Bearer ${SECRET}` } })
    expect((await authenticate(viaHeader, SECRET, { queryToken: false })).admin).toBe(true)
  })

  it('/admin/* 不认 ?token=：管理密钥与会话令牌都得放请求头', async () => {
    const runtime = createRuntime({ plugins: [] })
    const env = createEnv()
    const get = (path: string, init: RequestInit = {}) => runtime.fetch!(new Request(`${BASE}${path}`, init), env, createExecutionContext())
    expect((await get(`/admin/status?token=${SECRET}`)).status).toBe(401)
    expect((await get(`/admin/status?token=${await issueSession(SECRET)}`)).status).toBe(401)
    expect((await get('/admin/status', { headers: { authorization: `Bearer ${SECRET}` } })).status).toBe(200)
  })

  it('/admin/login 的 token 不是字符串时照常 401，不再抛成 500；超大请求体回 413', async () => {
    const runtime = createRuntime({ plugins: [] })
    const env = createEnv()
    const login = (body: unknown) =>
      runtime.fetch!(new Request(`${BASE}/admin/login`, { method: 'POST', body: JSON.stringify(body) }), env, createExecutionContext())
    expect((await login({ token: 12345 })).status).toBe(401)
    expect((await login({})).status).toBe(401)
    expect((await login({ token: `  ${SECRET}  ` })).status).toBe(200)
    expect((await login({ token: 'x'.repeat(20_000) })).status).toBe(413)
  })

  it('hmacKey 派生瞬时失败时从 keyCache 驱逐，后续调用可恢复', async () => {
    const spy = vi.spyOn(crypto.subtle, 'importKey').mockRejectedValueOnce(new Error('transient'))
    const secret = `ephemeral-${Date.now()}`
    await expect(signToken({ kind: 'session', exp: Math.floor(Date.now() / 1000) + 60 }, secret)).rejects.toThrow('transient')
    spy.mockRestore()
    const token = await signToken({ kind: 'session', exp: Math.floor(Date.now() / 1000) + 60 }, secret)
    expect(await verifyToken(token, secret)).toMatchObject({ kind: 'session' })
  })
})

describe('matchPath 通配', () => {
  it('末尾 /* 捕获剩余路径，可为空；畸形百分号编码返回 null 而不抛错', () => {
    expect(matchPath('/ui/*', '/ui/')).toEqual({ '*': '' })
    expect(matchPath('/ui/*', '/ui/assets/app.js')).toEqual({ '*': 'assets/app.js' })
    expect(matchPath('/ui/*', '/other')).toBeNull()
    expect(matchPath('/items/:id/*', '/items/7/a/b')).toEqual({ id: '7', '*': 'a/b' })
    expect(matchPath('/items/:id', '/items/%ZZ')).toBeNull()
    expect(matchPath('/ui/*', '/ui/%E0%A4%A')).toBeNull()
  })
})

describe('登录与面板资源', () => {
  const ui = {
    version: 'v1',
    index: 'index.html',
    files: {
      'index.html': { body: '<!doctype html><div id=app></div>', type: 'text/html; charset=utf-8' },
      'assets/app-abc12345.js': { body: 'console.log(1)', type: 'text/javascript' },
    },
  }

  it('/admin/login 用管理密钥换会话令牌，令牌可访问其他接口', async () => {
    const runtime = createRuntime({ plugins: [] })
    const env = createEnv()
    const bad = await runtime.fetch!(new Request(`${BASE}/admin/login`, { method: 'POST', body: JSON.stringify({ token: 'x' }) }), env, createExecutionContext())
    expect(bad.status).toBe(401)
    const ok = await runtime.fetch!(new Request(`${BASE}/admin/login`, { method: 'POST', body: JSON.stringify({ token: SECRET }) }), env, createExecutionContext())
    const { session } = (await ok.json()) as { session: string }
    const status = await runtime.fetch!(new Request(`${BASE}/admin/status`, { headers: { authorization: `Bearer ${session}` } }), env, createExecutionContext())
    expect(status.status).toBe(200)
    // 没配构建 token：查不了 Workers Logs，统计为 null
    expect(await status.json()).toMatchObject({ ok: true, webhookPath: '/webhook', stats: null })
  })

  it.each([
    { label: '标准部署', workerName: 'qqbot', ip: '192.0.2.1' },
    { label: '自建部署未配置 Worker 名', workerName: undefined, ip: '192.0.2.1' },
    { label: '自建部署缺少来源 IP', workerName: undefined, ip: undefined },
  ])('$label：同一 Worker 的不同域名共用登录额度', async ({ workerName, ip }) => {
    const runtime = createRuntime({ plugins: [] })
    const seen = new Set<string>()
    const limit = vi.fn<RateLimit['limit']>(async ({ key }) => {
      if (seen.has(key)) return { success: false }
      seen.add(key)
      return { success: true }
    })
    const env = createEnv({ ADMIN_LOGIN_RATE_LIMIT: { limit }, WORKER_NAME: workerName })
    const get = vi.spyOn(env.KV, 'get')
    const login = (origin: string, clientIp: string | undefined, body: string) =>
      new Request(`${origin}/admin/login`, { method: 'POST', headers: clientIp ? { 'cf-connecting-ip': clientIp } : {}, body })
    const call = (request: Request) => runtime.fetch!(request, env, createExecutionContext())

    expect((await call(login(BASE, ip, '{'))).status).toBe(401)
    const request = login('https://bot-alias.test', ip, JSON.stringify({ token: SECRET }))
    const blocked = await call(request)
    expect(blocked.status).toBe(429)
    expect(await blocked.json()).toMatchObject({ ok: false, error: '登录尝试过多，请稍后再试' })
    expect(request.bodyUsed).toBe(false)
    expect(get).not.toHaveBeenCalled()

    const allowed = await call(login(BASE, '192.0.2.2', JSON.stringify({ token: SECRET })))
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toMatchObject({ ok: true, session: expect.any(String) })
  })

  it('共用限流命名空间的不同 Worker 名使用独立额度', async () => {
    const runtime = createRuntime({ plugins: [] })
    const limit = vi.fn<RateLimit['limit']>().mockResolvedValue({ success: true })
    const login = (workerName: string) => runtime.fetch!(
      new Request(`${BASE}/admin/login`, { method: 'POST', headers: { 'cf-connecting-ip': '192.0.2.1' } }),
      createEnv({ ADMIN_LOGIN_RATE_LIMIT: { limit }, WORKER_NAME: 'qqbot', CF_WORKER_NAME: workerName }),
      createExecutionContext(),
    )

    await login('first')
    await login('second')
    expect(limit).toHaveBeenCalledTimes(2)
    expect(limit.mock.calls[0]?.[0].key).not.toBe(limit.mock.calls[1]?.[0].key)
  })

  it.each([
    { period: '10', retryAfter: '10' },
    { period: '60', retryAfter: '60' },
    { period: 10, retryAfter: '10' },
    { period: undefined, retryAfter: null },
    { period: 'unknown', retryAfter: null },
  ])('登录超限时只根据有效窗口 $period 返回 Retry-After', async ({ period, retryAfter }) => {
    const runtime = createRuntime({ plugins: [] })
    const limit = vi.fn<RateLimit['limit']>().mockResolvedValue({ success: false })
    const env = createEnv({ ADMIN_LOGIN_RATE_LIMIT: { limit }, ADMIN_LOGIN_RATE_LIMIT_PERIOD: period })
    const request = new Request(`${BASE}/admin/login`, { method: 'POST' })
    const blocked = await runtime.fetch!(request, env, createExecutionContext())

    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('retry-after')).toBe(retryAfter)
    expect(await blocked.json()).toMatchObject({ ok: false, error: '登录尝试过多，请稍后再试' })
  })

  it('有效 HMAC 会话令牌不消耗限流；登录 POST 与原始/错误密钥访问管理 API 均受限流', async () => {
    const runtime = createRuntime({ plugins: [], adminPath: '/manage' })
    const limit = vi.fn<RateLimit['limit']>().mockResolvedValue({ success: false })
    const env = createEnv({ ADMIN_LOGIN_RATE_LIMIT: { limit }, ADMIN_LOGIN_RATE_LIMIT_PERIOD: '60' })
    const call = (path: string, init?: RequestInit) => runtime.fetch!(new Request(`${BASE}${path}`, init), env, createExecutionContext())
    const sessionHeaders = { authorization: `Bearer ${await issueSession(SECRET)}` }

    // 有效 HMAC 会话令牌完全不碰限流
    expect((await call('/manage/status', { headers: sessionHeaders })).status).toBe(200)
    expect((await call('/manage/login', { headers: sessionHeaders })).status).toBe(404)
    expect((await call('/admin/login', { method: 'POST' })).status).toBe(404)
    expect(limit).not.toHaveBeenCalled()

    // 登录 POST、以及用原始密钥或猜测直接访问管理 API 均受限流保护
    expect((await call('/manage/login', { method: 'POST' })).status).toBe(429)
    const rawBlocked = await call('/manage/status', { headers: { authorization: `Bearer ${SECRET}` } })
    expect(rawBlocked.status).toBe(429)
    expect(rawBlocked.headers.get('retry-after')).toBe('60')
    expect((await call('/manage/status', { headers: { authorization: 'Bearer wrong' } })).status).toBe(429)
    expect(limit).toHaveBeenCalledTimes(3)
  })

  it('传入 ui 时根路径返回 index，带指纹的资源不可变缓存，SPA 回退，保留路径不受影响', async () => {
    const runtime = createRuntime({ plugins: [], ui })
    const env = createEnv()
    const index = await runtime.fetch!(new Request(`${BASE}/`), env, createExecutionContext())
    expect(index.status).toBe(200)
    expect(index.headers.get('content-type')).toContain('text/html')
    expect(index.headers.get('cache-control')).toBe('no-cache')

    const asset = await runtime.fetch!(new Request(`${BASE}/assets/app-abc12345.js`), env, createExecutionContext())
    expect(asset.headers.get('cache-control')).toContain('immutable')
    const etag = asset.headers.get('etag')!
    const cached = await runtime.fetch!(new Request(`${BASE}/assets/app-abc12345.js`, { headers: { 'if-none-match': etag } }), env, createExecutionContext())
    expect(cached.status).toBe(304)

    const fallback = await runtime.fetch!(new Request(`${BASE}/plugins`), env, createExecutionContext())
    expect(await fallback.text()).toContain('id=app')
    const missing = await runtime.fetch!(new Request(`${BASE}/nope.png`), env, createExecutionContext())
    expect(missing.status).toBe(404)
    const health = await runtime.fetch!(new Request(`${BASE}/healthz`), env, createExecutionContext())
    expect(await health.json()).toMatchObject({ ok: true })
  })

  it('不传 ui 时根路径 404', async () => {
    const runtime = createRuntime({ plugins: [] })
    const res = await runtime.fetch!(new Request(`${BASE}/`), createEnv(), createExecutionContext())
    expect(res.status).toBe(404)
  })

  it('ui 传入懒加载器时：webhook、healthz、admin、非 GET/HEAD 与 scheduled 不触发加载，首次页面请求后缓存结果', async () => {
    const loader = vi.fn(async () => ({ default: ui }))
    const runtime = createRuntime({ plugins: [], ui: loader })
    const env = createEnv()

    expect((await runtime.fetch!(new Request(`${BASE}/healthz`), env, createExecutionContext())).status).toBe(200)
    const verify = { op: 13, d: { plain_token: 'tok', event_ts: '1725442341' } }
    expect((await runtime.fetch!(await signedRequest(`${BASE}/webhook`, verify), env, createExecutionContext())).status).toBe(200)
    expect((await runtime.fetch!(await signedRequest(`${BASE}/`, verify), env, createExecutionContext())).status).toBe(200)
    expect((await runtime.fetch!(new Request(`${BASE}/admin/status`, { headers: { authorization: `Bearer ${SECRET}` } }), env, createExecutionContext())).status).toBe(200)
    expect((await runtime.fetch!(new Request(`${BASE}/unknown`, { method: 'POST' }), env, createExecutionContext())).status).toBe(404)
    const schedCtx = createExecutionContext()
    await runtime.scheduled!({ cron: '* * * * *', scheduledTime: Date.now(), noRetry() {} }, env, schedCtx)
    await schedCtx.flush()
    expect(loader).not.toHaveBeenCalled()

    const page = await runtime.fetch!(new Request(`${BASE}/`), env, createExecutionContext())
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('id=app')
    expect(loader).toHaveBeenCalledTimes(1)

    const asset = await runtime.fetch!(new Request(`${BASE}/assets/app-abc12345.js`), env, createExecutionContext())
    expect(asset.status).toBe(200)
    expect(loader).toHaveBeenCalledTimes(1)
  })

  it('ui 懒加载器可直接返回 AssetBundle，且瞬时失败不会跨请求缓存', async () => {
    const loader = vi
      .fn<() => Promise<typeof ui>>()
      .mockRejectedValueOnce(new Error('transient load failure'))
      .mockResolvedValueOnce(ui)
    const runtime = createRuntime({ plugins: [], ui: loader })
    const env = createEnv()

    expect((await runtime.fetch!(new Request(`${BASE}/`), env, createExecutionContext())).status).toBe(500)
    const ok = await runtime.fetch!(new Request(`${BASE}/`), env, createExecutionContext())
    expect(ok.status).toBe(200)
    expect(await ok.text()).toContain('id=app')
    expect(loader).toHaveBeenCalledTimes(2)
    // 成功后已缓存，不再重复调用
    expect((await runtime.fetch!(new Request(`${BASE}/`), env, createExecutionContext())).status).toBe(200)
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('静态资源：弱 ETag/多 ETag 304 与响应头、apple-touch-icon 不误判 immutable、Object.prototype 防护与 base64 缓存', async () => {
    const bin = { body: btoa('PNGDATA'), type: 'image/png', encoding: 'base64' as const }
    const bundle = {
      version: 'v2',
      index: 'index.html',
      files: {
        'index.html': { body: '<!doctype html><div id=app></div>', type: 'text/html; charset=utf-8' },
        'assets/main-Ab12Cd34.js': { body: 'export default 1', type: 'text/javascript; charset=utf-8' },
        'apple-touch-icon.png': bin,
      },
    }
    const runtime = createRuntime({ plugins: [], ui: bundle })
    const env = createEnv()
    const call = (path: string, init?: RequestInit) => runtime.fetch!(new Request(`${BASE}${path}`, init), env, createExecutionContext())

    // 指纹判断：assets/ 下带哈希为 immutable，根路径 apple-touch-icon.png 必须 no-cache
    const js = await call('/assets/main-Ab12Cd34.js')
    expect(js.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    const etag = js.headers.get('etag')!
    expect(etag).toBe('"v2:assets/main-Ab12Cd34.js"')

    // 弱 ETag（Cloudflare 边缘压缩转换后的 W/"..."）、逗号列表与 * 均返回 304 并带 etag + cache-control
    for (const inm of [`W/${etag}`, `"other", W/${etag}, "third"`, '*']) {
      const res = await call('/assets/main-Ab12Cd34.js', { headers: { 'if-none-match': inm } })
      expect(res.status).toBe(304)
      expect(res.headers.get('etag')).toBe(etag)
      expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
    }
    // RFC 9110：小写 w/ 不是合法弱前缀
    expect((await call('/assets/main-Ab12Cd34.js', { headers: { 'if-none-match': `w/${etag}` } })).status).toBe(200)

    // base64 解码缓存 + HEAD 不解码且空响应体 + apple-touch-icon.png 为 no-cache
    const atobSpy = vi.spyOn(globalThis, 'atob')
    try {
      const head = await call('/apple-touch-icon.png', { method: 'HEAD' })
      expect(head.status).toBe(200)
      expect(head.headers.get('cache-control')).toBe('no-cache')
      expect(await head.text()).toBe('')
      expect(atobSpy).not.toHaveBeenCalled()

      const first = await call('/apple-touch-icon.png')
      const second = await call('/apple-touch-icon.png')
      expect(first.headers.get('cache-control')).toBe('no-cache')
      expect(new TextDecoder().decode(await first.arrayBuffer())).toBe('PNGDATA')
      expect(new TextDecoder().decode(await second.arrayBuffer())).toBe('PNGDATA')
      expect(atobSpy).toHaveBeenCalledTimes(1)

      const icon304 = await call('/apple-touch-icon.png', { headers: { 'if-none-match': `W/${first.headers.get('etag')!}` } })
      expect(icon304.status).toBe(304)
      expect(icon304.headers.get('cache-control')).toBe('no-cache')
      expect(icon304.headers.get('etag')).toBe(first.headers.get('etag'))
    } finally {
      atobSpy.mockRestore()
    }

    // Object.prototype 键不能命中原生方法：有 index 时 SPA 回退，无 index 时 404
    for (const protoPath of ['/toString', '/constructor', '/valueOf']) {
      const res = await call(protoPath)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(await res.text()).toContain('id=app')
    }
    const noIndexRuntime = createRuntime({ plugins: [], ui: { version: 'v2', files: { 'assets/main-Ab12Cd34.js': bundle.files['assets/main-Ab12Cd34.js']! } } })
    for (const protoPath of ['/toString', '/constructor', '/valueOf']) {
      const res = await noIndexRuntime.fetch!(new Request(`${BASE}${protoPath}`), env, createExecutionContext())
      expect(res.status).toBe(404)
    }
  })
})

describe('PATCH /admin/snapshot 只改设置字段', () => {
  const setup = async () => {
    const runtime = createRuntime({ plugins: [] })
    const env = createEnv()
    await env.KV.put(
      'rt:snapshot',
      JSON.stringify({ revision: 3, plugins: { foo: { enabled: false, config: { a: 1 } } }, admins: ['u1'], permissionDeniedReply: '没权限' }),
    )
    const patch = (body: unknown) =>
      runtime.fetch!(
        new Request(`${BASE}/admin/snapshot`, { method: 'PATCH', headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify(body) }),
        env,
        createExecutionContext(),
      )
    const stored = async () => JSON.parse((await env.KV.get('rt:snapshot')) ?? '{}') as Record<string, unknown>
    return { env, patch, stored }
  }

  it('在最新快照上合并：别处保存的插件配置不会被盖掉，null 清掉字段', async () => {
    const { patch, stored } = await setup()
    const res = await patch({ safeMode: true, permissionDeniedReply: null })
    expect(res.status).toBe(200)
    const snap = await stored()
    expect(snap).toMatchObject({ revision: 4, safeMode: true, admins: ['u1'], plugins: { foo: { enabled: false, config: { a: 1 } } } })
    expect(snap).not.toHaveProperty('permissionDeniedReply')
  })

  it('不认识的字段、形状不对的值一律 400，什么都不写', async () => {
    const { patch, stored } = await setup()
    expect((await patch({ plugins: {} })).status).toBe(400)
    expect((await patch({ bot: { name: 'x' } })).status).toBe(400)
    expect((await patch({ admins: 'u2' })).status).toBe(400)
    expect((await patch({ safeMode: 'yes', admins: ['u2'] })).status).toBe(400)
    expect(await stored()).toMatchObject({ revision: 3, admins: ['u1'] })
  })

  it('同一实例重叠保存会返回冲突；重试时保留先保存的字段', async () => {
    const { env, patch, stored } = await setup()
    const put = env.KV.put.bind(env.KV)
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    const pending = new Promise<void>((resolve) => { release = resolve })
    vi.spyOn(env.KV, 'put').mockImplementationOnce(async (...args) => {
      entered()
      await pending
      await put(...args)
    })

    const first = patch({ expectedRevision: 3, safeMode: true })
    await started
    try {
      expect((await patch({ expectedRevision: 3, logContent: true })).status).toBe(409)
    } finally {
      release()
    }
    expect((await first).status).toBe(200)
    expect((await patch({ logContent: true })).status).toBe(200)
    expect(await stored()).toMatchObject({ revision: 5, safeMode: true, logContent: true })
  })

  it('KV 写失败后可以重新保存', async () => {
    const { env, patch, stored } = await setup()
    vi.spyOn(env.KV, 'put').mockRejectedValueOnce(new Error('KV unavailable'))
    expect((await patch({ logContent: true })).status).toBe(500)
    expect((await patch({ expectedRevision: 3, safeMode: true })).status).toBe(200)
    expect(await stored()).toMatchObject({ revision: 4, safeMode: true })
  })

  it('带了 expectedRevision 且对不上：409，不写', async () => {
    const { patch, stored } = await setup()
    const res = await patch({ expectedRevision: 2, logContent: true })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ ok: false, revision: 3 })
    expect(await stored()).not.toHaveProperty('logContent')
    expect((await patch({ expectedRevision: 3, logContent: true })).status).toBe(200)
  })
})

describe('插件路由鉴权与通配', () => {
  const plugin = definePlugin({
    name: 'panelish',
    version: '1.0.0',
    ui: { path: '/ui/', title: '面板' },
    routes: [
      { method: 'GET', path: '/ui/*', auth: 'admin', handler: async ({ params, authenticated }) => new Response(`ui:${params['*']}:${authenticated}`) },
      { method: 'GET', path: '/public', handler: async ({ authenticated }) => new Response(`public:${authenticated}`) },
    ],
  })

  it('admin 路由拒绝匿名，接受会话与本插件桥接令牌，拒绝他人的桥接令牌', async () => {
    const runtime = createRuntime({ plugins: [plugin] })
    const env = createEnv()
    const get = (path: string, bearer?: string) =>
      runtime.fetch!(new Request(`${BASE}${path}`, bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}), env, createExecutionContext())

    expect((await get('/p/panelish/ui/')).status).toBe(401)
    expect(await (await get('/p/panelish/ui/a/b.js', await issueSession(SECRET))).text()).toBe('ui:a/b.js:true')
    expect(await (await get('/p/panelish/ui/', await issueBridge(SECRET, 'panelish'))).text()).toBe('ui::true')
    expect((await get('/p/panelish/ui/', await issueBridge(SECRET, 'other'))).status).toBe(401)
    expect(await (await get('/p/panelish/public')).text()).toBe('public:false')
    expect(await (await get('/p/panelish/public', SECRET)).text()).toBe('public:true')
  })

  it('插件页首个请求照旧能用 ?token=：iframe 与新窗口带不了 Authorization 头', async () => {
    const runtime = createRuntime({ plugins: [plugin] })
    const env = createEnv()
    const bridge = await issueBridge(SECRET, 'panelish')
    const res = await runtime.fetch!(new Request(`${BASE}/p/panelish/ui/?token=${bridge}`), env, createExecutionContext())
    expect(await res.text()).toBe('ui::true')
  })

  it('/admin/plugins/:name/bridge 签发限定插件的令牌；status 暴露 ui 声明', async () => {
    const runtime = createRuntime({ plugins: [plugin] })
    const env = createEnv()
    const res = await runtime.fetch!(new Request(`${BASE}/admin/plugins/panelish/bridge`, { method: 'POST', headers: { authorization: `Bearer ${SECRET}` } }), env, createExecutionContext())
    const { token } = (await res.json()) as { token: string }
    expect((await authenticate(new Request(BASE, { headers: { authorization: `Bearer ${token}` } }), SECRET)).bridgePlugin).toBe('panelish')

    const status = await runtime.fetch!(new Request(`${BASE}/admin/status`, { headers: { authorization: `Bearer ${SECRET}` } }), env, createExecutionContext())
    const data = (await status.json()) as { plugins: Array<{ name: string; ui: unknown; routes: unknown[] }> }
    expect(data.plugins[0]).toMatchObject({ name: 'panelish', ui: { path: '/ui/', title: '面板' } })
    expect(data.plugins[0]!.routes).toHaveLength(2)
  })
})

const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
vi.spyOn(console, 'warn').mockImplementation(() => {})
vi.spyOn(console, 'error').mockImplementation(() => {})

describe('事件记录', () => {
  const echo = definePlugin({
    name: 'echo',
    version: '1.0.0',
    commands: { echo: { async handler({ session, argText }) { await session.reply(argText) } } },
    regex: [{ pattern: '^boom$', async handler() { throw new Error('boom') } }],
  })
  const admin = { authorization: `Bearer ${SECRET}` }
  const qqFetch = (async () => new Response(JSON.stringify({ access_token: 't', expires_in: 7200, id: 'm' }), { status: 200 })) as typeof fetch

  async function deliver(runtime: ReturnType<typeof createRuntime>, env: ReturnType<typeof createEnv>, content: string, id: string) {
    const ctx = createExecutionContext()
    await runtime.fetch!(await signedRequest(`${BASE}/webhook`, groupMessagePayload(content, id)), env, ctx)
    await ctx.flush()
  }

  it.each([true, false])('消息处理期间把实时调试切到 %s，按完成时的状态记录', async (on) => {
    const env = createEnv()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const slow = definePlugin({
      name: 'slow',
      version: '1.0.0',
      commands: {
        async slow() {
          entered.resolve()
          await resume.promise
        },
      },
    })
    const runtime = createRuntime({ plugins: [slow], fetchImpl: qqFetch })
    const toggle = (enabled: boolean) => runtime.fetch!(new Request(`${BASE}/admin/live`, {
      method: 'POST', headers: admin, body: JSON.stringify({ on: enabled }),
    }), env, createExecutionContext())

    expect((await toggle(!on)).status).toBe(200)
    const delivery = deliver(runtime, env, '/slow', 'in-flight')
    await entered.promise
    try {
      expect((await toggle(on)).status).toBe(200)
    } finally {
      resume.resolve()
      await delivery
    }
    expect(env.DB.rows.map((row) => row.id)).toEqual(on ? ['GROUP_AT_MESSAGE_CREATE:in-flight'] : [])
  })

  it('每个事件打一行 kind=dispatch 的摘要日志，默认不带正文；D1 不写', async () => {
    const runtime = createRuntime({ plugins: [echo], fetchImpl: qqFetch })
    const env = createEnv()
    consoleLog.mockClear()
    await deliver(runtime, env, '/echo hi', 'e1')
    await deliver(runtime, env, 'boom', 'e2')
    expect(env.DB.rows).toHaveLength(0)

    const lines = consoleLog.mock.calls.map(([line]) => JSON.parse(String(line))).filter((l) => l.data?.kind === 'dispatch')
    expect(lines.map((l) => l.data)).toEqual([
      {
        kind: 'dispatch',
        id: 'GROUP_AT_MESSAGE_CREATE:e1',
        event: 'qq.group.at_message',
        scene: 'group',
        userId: 'U1',
        targetId: 'G1',
        matched: [{ plugin: 'echo', kind: 'command', name: 'echo' }],
        outbox: 1,
        failed: 0,
        ok: true,
      },
      expect.objectContaining({ id: 'GROUP_AT_MESSAGE_CREATE:e2', ok: false, errors: [expect.objectContaining({ plugin: 'echo', message: 'boom' })] }),
    ])
    expect(JSON.stringify(lines)).not.toContain('/echo hi')
    // Cloudflare 后台日志列表的 Message 列显示的就是这行
    expect(lines[0].message).toBe('group.at_message · 群 G1 · 用户 U1 → echo/echo · 回复 1 条')
    expect(lines[1].message).toMatch(/^group\.at_message · 群 G1 · 用户 U1 → echo\/.+ · 1 个错误：echo boom$/)
  })

  it('设置里开了 logContent 才把正文（截到 200 字）放进日志的 data，message 那行仍不带', async () => {
    const runtime = createRuntime({ plugins: [echo], fetchImpl: qqFetch })
    const env = createEnv()
    const dispatchLines = () =>
      consoleLog.mock.calls.map(([line]) => JSON.parse(String(line))).filter((l) => l.data?.kind === 'dispatch')

    consoleLog.mockClear()
    await deliver(runtime, env, '/echo off', 'c0')
    expect(dispatchLines()[0].data).not.toHaveProperty('content')

    const { snapshot } = (await (await runtime.fetch!(new Request(`${BASE}/admin/snapshot`, { headers: admin }), env, createExecutionContext())).json()) as {
      snapshot: Record<string, unknown>
    }
    await runtime.fetch!(
      new Request(`${BASE}/admin/snapshot`, { method: 'PUT', headers: admin, body: JSON.stringify({ ...snapshot, logContent: true }) }),
      env,
      createExecutionContext(),
    )
    const status = await runtime.fetch!(new Request(`${BASE}/admin/status`, { headers: admin }), env, createExecutionContext())
    expect((await status.json()).snapshot.logContent).toBe(true)

    consoleLog.mockClear()
    await deliver(runtime, env, `/echo ${'长'.repeat(300)}`, 'c1')
    const [line] = dispatchLines()
    expect(line.data.content).toHaveLength(200)
    expect(line.data.content.startsWith('/echo 长')).toBe(true)
    expect(line.message).not.toContain('长')
  })

  it('摘要里的长 openid 只留开头，没命中、发送失败都写清楚', () => {
    const report = { matched: [], errors: [] }
    expect(dispatchMessage('qq.c2c.message', 'c2c', 'ABCDEF0123456789', 'ABCDEF0123456789', report, 0, 0)).toBe(
      'c2c.message · 单聊 ABCDEF01… · 用户 ABCDEF01… → 无插件命中 · 无回复',
    )
    expect(dispatchMessage('qq.group.member_added', 'group', 'G1', '', { matched: [{ plugin: 'hi', kind: 'event', name: 'qq.group.member_added' }], errors: [] }, 1, 1)).toBe(
      'group.member_added · 群 G1 → hi/qq.group.member_added · 发送失败 1 条',
    )
  })

  it('单聊流式回复计一条，发送失败记进 failed 和 ok', async () => {
    const streamer = definePlugin({
      name: 'streamer',
      version: '1.0.0',
      commands: {
        stream: {
          async handler({ session }) {
            const w = session.stream()
            await w.write('a')
            await w.end('b')
          },
        },
      },
    })
    const c2c = (id: string) => ({
      op: 0,
      id: `C2C_MESSAGE_CREATE:${id}`,
      t: 'C2C_MESSAGE_CREATE',
      d: { id: `ROBOT1.0_${id}`, content: '/stream', timestamp: new Date().toISOString(), author: { user_openid: 'U1' } },
    })
    const run = async (fetchImpl: typeof fetch, id: string) => {
      const runtime = createRuntime({ plugins: [streamer], fetchImpl })
      const ctx = createExecutionContext()
      consoleLog.mockClear()
      await runtime.fetch!(await signedRequest(`${BASE}/webhook`, c2c(id)), createEnv(), ctx)
      await ctx.flush()
      return consoleLog.mock.calls.map(([line]) => JSON.parse(String(line))).find((l) => l.data?.kind === 'dispatch')
    }

    const sent = await run(qqFetch, 's1')
    expect(sent.data).toMatchObject({ outbox: 1, failed: 0, ok: true })
    expect(sent.message).toMatch(/ · 回复 1 条$/)

    const rejecting = (async (input: RequestInfo | URL) =>
      String(input).includes('/stream_messages')
        ? new Response(JSON.stringify({ code: 40034, message: '拒绝' }), { status: 400 })
        : qqFetch(input)) as typeof fetch
    const failed = await run(rejecting, 's2')
    expect(failed.data).toMatchObject({ outbox: 0, failed: 1, ok: false })
    expect(failed.message).toMatch(/ · 发送失败 1 条$/)
  })

  it('开了实时调试才写进 D1，/admin/events 可查正文', async () => {
    const runtime = createRuntime({ plugins: [echo], fetchImpl: qqFetch })
    const env = createEnv()
    await deliver(runtime, env, '/echo before', 'e0')

    const on = await runtime.fetch!(new Request(`${BASE}/admin/live`, { method: 'POST', headers: admin, body: JSON.stringify({ on: true }) }), env, createExecutionContext())
    expect((await on.json()) as { until: number }).toMatchObject({ ok: true, until: expect.any(Number) })
    await deliver(runtime, env, '/echo hi', 'e1')
    await deliver(runtime, env, 'boom', 'e2')

    const res = await runtime.fetch!(new Request(`${BASE}/admin/events?limit=10`, { headers: admin }), env, createExecutionContext())
    const { events } = (await res.json()) as { events: Array<{ id: string; content: string; matched: string; errors: string; outbox: number }> }
    expect(events.map((e) => e.id)).toEqual(['GROUP_AT_MESSAGE_CREATE:e2', 'GROUP_AT_MESSAGE_CREATE:e1'])
    expect(events[1]).toMatchObject({ content: '/echo hi', outbox: 1 })
    expect(JSON.parse(events[1]!.matched)).toEqual([{ plugin: 'echo', kind: 'command', name: 'echo' }])
    expect(JSON.parse(events[0]!.errors)[0]).toMatchObject({ plugin: 'echo', message: 'boom' })

    await runtime.fetch!(new Request(`${BASE}/admin/live`, { method: 'POST', headers: admin, body: JSON.stringify({ on: false }) }), env, createExecutionContext())
    await deliver(runtime, env, '/echo after', 'e3')
    expect(env.DB.rows).toHaveLength(2)

    const bad = await runtime.fetch!(new Request(`${BASE}/admin/live`, { method: 'POST', headers: admin, body: '{}' }), env, createExecutionContext())
    expect(bad.status).toBe(400)
  })

  it('/admin/logs 与统计走 Workers Logs；没权限时如实说明', async () => {
    let allowed = true
    const eventWindows: Array<{ from: number; to: number }> = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).includes('/workers/observability/telemetry/query')) return qqFetch(input, init)
      if (!allowed) return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }), { status: 403 })
      const body = JSON.parse(String(init?.body)) as { view: string; timeframe: { from: number; to: number } }
      if (body.view === 'events') eventWindows.push(body.timeframe)
      const result =
        body.view === 'calculations'
          ? { calculations: [{ aggregates: [{ groups: [{ value: 'true' }], count: 5 }, { groups: [{ value: 'false' }], count: 1 }] }] }
          : { events: { events: [{ timestamp: 1, source: { data: { kind: 'dispatch', id: 'e1', event: 'qq.group.message' } } }] } }
      return new Response(JSON.stringify({ success: true, result }), { status: 200 })
    }) as typeof fetch
    const runtime = createRuntime({ plugins: [], fetchImpl })
    const env = createEnv({ CF_ACCOUNT_ID: 'acc', CF_BUILDS_TOKEN: 'tok' })

    const logs = await runtime.fetch!(new Request(`${BASE}/admin/logs?limit=1`, { headers: admin }), env, createExecutionContext())
    expect(await logs.json()).toMatchObject({ ok: true, available: true, sampled: false, events: [{ id: 'e1', content: '' }] })
    expect(eventWindows).toHaveLength(3)
    const since = Date.now() - 60_000
    const recent = await runtime.fetch!(new Request(`${BASE}/admin/logs?limit=1&since=${since}`, { headers: admin }), env, createExecutionContext())
    const recentBody = await recent.json()
    expect(recentBody).toMatchObject({ queriedSince: since, events: [{ id: 'e1' }] })
    expect(eventWindows.slice(3)).toEqual([{ from: since, to: recentBody.queriedUntil }])
    // status 不等日志查询：第一次先给 null，后台查回来后下一次就有了
    const first = createExecutionContext()
    const pending = await runtime.fetch!(new Request(`${BASE}/admin/status`, { headers: admin }), env, first)
    expect((await pending.json()).stats).toBeNull()
    await first.flush()
    const status = await runtime.fetch!(new Request(`${BASE}/admin/status`, { headers: admin }), env, createExecutionContext())
    expect((await status.json()).stats).toEqual({ total: 6, last24h: 6, errors24h: 1 })

    allowed = false
    const denied = await runtime.fetch!(new Request(`${BASE}/admin/logs`, { headers: admin }), env, createExecutionContext())
    expect(await denied.json()).toMatchObject({ ok: true, available: false, reason: 'no-permission', events: [] })
    const noToken = await runtime.fetch!(new Request(`${BASE}/admin/logs`, { headers: admin }), createEnv(), createExecutionContext())
    expect(await noToken.json()).toMatchObject({ available: false, reason: 'no-token' })
  })
})

describe('未绑定 D1', () => {
  it('事件不记录、status.bindings.d1=false、events 返回空、插件 ctx.db 报可读错误', async () => {
    const plugin = definePlugin({
      name: 'dbuser',
      version: '1.0.0',
      commands: { q: { async handler({ ctx, session }) { try { await ctx.db.all('select 1') } catch (e) { await session.reply((e as Error).message) } } } },
    })
    const runtime = createRuntime({ plugins: [plugin] })
    const env = createEnv({ DB: undefined })
    const admin = { authorization: `Bearer ${SECRET}` }
    const status = await runtime.fetch!(new Request(`${BASE}/admin/status`, { headers: admin }), env, createExecutionContext())
    // 这条只关心 D1 缺失；R2 由 createEnv 默认提供
    expect((await status.json()).bindings).toEqual({ kv: true, d1: false, r2: true })
    const events = await runtime.fetch!(new Request(`${BASE}/admin/events`, { headers: admin }), env, createExecutionContext())
    expect((await events.json()).events).toEqual([])
    const dry = await runtime.fetch!(new Request(`${BASE}/admin/test-event`, { method: 'POST', headers: admin, body: JSON.stringify({ content: '/q' }) }), env, createExecutionContext())
    expect((await dry.json()).outbox[0].message).toContain('未绑定 D1')
  })
})

describe('回调地址填成根路径', () => {
  it('带签名头的 POST / 按 webhook 处理，GET / 仍是面板', async () => {
    const runtime = createRuntime({ plugins: [], ui: { version: 'v', files: { 'index.html': { body: '<div id=app>', type: 'text/html' } } } })
    const env = createEnv()
    const body = { op: 13, d: { plain_token: 'abc', event_ts: '1725442341' } }
    const res = await runtime.fetch!(await signedRequest(`${BASE}/`, body), env, createExecutionContext())
    expect(res.status).toBe(200)
    expect(((await res.json()) as { plain_token: string }).plain_token).toBe('abc')
    const page = await runtime.fetch!(new Request(`${BASE}/`), env, createExecutionContext())
    expect(await page.text()).toContain('id=app')
  })
})
