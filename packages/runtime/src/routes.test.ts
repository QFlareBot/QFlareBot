/**
 * 插件 HTTP 路由（/p/<插件>/…）的三条约束：
 *  - 和事件分发一样先跑生命周期钩子：新装插件第一次被访问的可能是页面，onInstall 没跑过表就不存在
 *  - 安全模式下一律 503
 *  - admin 路由返回的 HTML 带 CSP sandbox：面板「新窗口打开」时插件页与面板同源，不能让它读到会话令牌
 */
import { definePlugin } from '@qqbot/sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { issueBridge, issueSession } from './auth.js'
import { resetLifecycle } from './lifecycle.js'
import { createRuntime } from './runtime.js'
import { resetSnapshotCache } from './store.js'
import { createEnv, createExecutionContext } from './testing/mocks.js'

const BASE = 'https://bot.test'
const SECRET = 'admin-token'
const SANDBOX = 'sandbox allow-scripts allow-forms allow-popups allow-downloads'

beforeEach(() => {
  resetSnapshotCache()
  resetLifecycle()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

const html = (body: string, headers: Record<string, string> = {}) =>
  new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', ...headers } })

describe('插件路由', () => {
  it('第一次访问就先跑 onInstall，处理器看得到它建的东西', async () => {
    const calls: string[] = []
    const plugin = definePlugin({
      name: 'fresh',
      version: '1.0.0',
      hooks: {
        onInstall: async () => void calls.push('install'),
        onBoot: async () => void calls.push('boot'),
      },
      routes: [
        {
          method: 'GET',
          path: '/stats',
          handler: async () => {
            calls.push('handler')
            return Response.json({ ok: true })
          },
        },
      ],
    })
    const runtime = createRuntime({ plugins: [plugin] })
    const env = createEnv()

    const res = await runtime.fetch!(new Request(`${BASE}/p/fresh/stats`), env, createExecutionContext())
    expect(res.status).toBe(200)
    await runtime.fetch!(new Request(`${BASE}/p/fresh/stats`), env, createExecutionContext())
    expect(calls).toEqual(['install', 'boot', 'handler', 'handler'])
    expect(env.KV.store.get('rt:installed:fresh')).toBe('1.0.0')
  })

  it('admin 路由鉴权不过时不跑钩子', async () => {
    const calls: string[] = []
    const plugin = definePlugin({
      name: 'guarded',
      version: '1.0.0',
      hooks: { onInstall: async () => void calls.push('install') },
      routes: [{ method: 'GET', path: '/ui/*', auth: 'admin', handler: async () => html('<p>hi</p>') }],
    })
    const runtime = createRuntime({ plugins: [plugin] })
    const res = await runtime.fetch!(new Request(`${BASE}/p/guarded/ui/`), createEnv(), createExecutionContext())
    expect(res.status).toBe(401)
    expect(calls).toEqual([])
  })

  it('安全模式下返回 503（带 CORS），插件代码一行不跑', async () => {
    const calls: string[] = []
    const plugin = definePlugin({
      name: 'paused',
      version: '1.0.0',
      routes: [
        {
          method: 'GET',
          path: '/public',
          handler: async () => {
            calls.push('handler')
            return new Response('hi')
          },
        },
      ],
    })
    const runtime = createRuntime({ plugins: [plugin] })
    const env = createEnv()
    env.KV.store.set('rt:snapshot', JSON.stringify({ revision: 1, plugins: {}, safeMode: true }))

    const res = await runtime.fetch!(new Request(`${BASE}/p/paused/public`), env, createExecutionContext())
    expect(res.status).toBe(503)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(calls).toEqual([])
  })

  it('冷启动 HTTP 路由调 ctx.service() 会先跑服务提供者的 onInstall / onBoot；循环依赖不死锁', async () => {
    const order: string[] = []
    const provider = definePlugin({
      name: 'db-provider',
      version: '1.0.0',
      hooks: {
        onInstall: async () => void order.push('provider:install'),
        onBoot: async () => void order.push('provider:boot'),
      },
      services: {
        store: () => {
          order.push('provider:factory')
          return { read: () => order.join(',') }
        },
      },
    })
    const consumer = definePlugin({
      name: 'web-consumer',
      version: '1.0.0',
      depends: { store: '*' },
      routes: [
        {
          method: 'GET',
          path: '/data',
          handler: async ({ ctx }) => Response.json({ order: ctx.service<{ read(): string }>('store').read() }),
        },
      ],
    })
    const runtime = createRuntime({ plugins: [provider, consumer] })
    const res = await runtime.fetch!(new Request(`${BASE}/p/web-consumer/data`), createEnv(), createExecutionContext())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ order: 'provider:install,provider:boot,provider:factory' })

    // 环依赖 A ↔ B 且双方均带生命周期钩子，不应死锁或无限递归
    resetLifecycle()
    const cycleOrder: string[] = []
    const ping = definePlugin({
      name: 'ping',
      version: '1.0.0',
      depends: { pong: '*' },
      hooks: { onBoot: async () => void cycleOrder.push('ping:boot') },
      services: { ping: (ctx) => ({ call: () => `ping→${ctx.service<{ name: string }>('pong').name}` }) },
      routes: [{ method: 'GET', path: '/go', handler: async ({ ctx }) => new Response(ctx.service<{ name: string }>('pong').name) }],
    })
    const pong = definePlugin({
      name: 'pong',
      version: '1.0.0',
      depends: { ping: '*' },
      hooks: { onBoot: async () => void cycleOrder.push('pong:boot') },
      services: { pong: () => ({ name: 'pong' }) },
    })
    const cyclicRuntime = createRuntime({ plugins: [ping, pong] })
    const cyclicRes = await cyclicRuntime.fetch!(new Request(`${BASE}/p/ping/go`), createEnv(), createExecutionContext())
    expect(cyclicRes.status).toBe(200)
    expect(await cyclicRes.text()).toBe('pong')
    expect(cycleOrder.sort()).toEqual(['ping:boot', 'pong:boot'])
  })

  it('路由参数含畸形百分号编码返回 404 而非 500', async () => {
    const plugin = definePlugin({
      name: 'items',
      version: '1.0.0',
      routes: [{ method: 'GET', path: '/items/:id', handler: async ({ params }) => Response.json(params) }],
    })
    const runtime = createRuntime({ plugins: [plugin] })
    const res = await runtime.fetch!(new Request(`${BASE}/p/items/items/%ZZ`), createEnv(), createExecutionContext())
    expect(res.status).toBe(404)
  })

  it('admin 路由限流：有效会话/桥接令牌不消耗额度，原始/错误密钥触发 429', async () => {
    const plugin = definePlugin({
      name: 'guarded',
      version: '1.0.0',
      routes: [{ method: 'GET', path: '/ui/*', auth: 'admin', handler: async () => html('<p>ok</p>') }],
    })
    const runtime = createRuntime({ plugins: [plugin] })
    const limit = vi.fn<RateLimit['limit']>().mockResolvedValue({ success: false })
    const env = createEnv({ ADMIN_LOGIN_RATE_LIMIT: { limit }, ADMIN_LOGIN_RATE_LIMIT_PERIOD: '60' })

    const sessionRes = await runtime.fetch!(
      new Request(`${BASE}/p/guarded/ui/`, { headers: { authorization: `Bearer ${await issueSession(SECRET)}` } }),
      env,
      createExecutionContext(),
    )
    expect(sessionRes.status).toBe(200)

    const bridge = await issueBridge(SECRET, 'guarded')
    const bridgeRes = await runtime.fetch!(
      new Request(`${BASE}/p/guarded/ui/?token=${bridge}`),
      env,
      createExecutionContext(),
    )
    expect(bridgeRes.status).toBe(200)
    expect(limit).not.toHaveBeenCalled()

    // 其他插件的桥接令牌必须被拒绝（不跨插件越权）
    const otherBridge = await issueBridge(SECRET, 'other')
    const crossRes = await runtime.fetch!(
      new Request(`${BASE}/p/guarded/ui/`, { headers: { authorization: `Bearer ${otherBridge}` } }),
      createEnv(),
      createExecutionContext(),
    )
    expect(crossRes.status).toBe(401)

    const guessed = await runtime.fetch!(
      new Request(`${BASE}/p/guarded/ui/?token=wrong-guess`),
      env,
      createExecutionContext(),
    )
    expect(guessed.status).toBe(429)
    expect(guessed.headers.get('retry-after')).toBe('60')
    expect(guessed.headers.get('access-control-allow-origin')).toBe('*')
    expect(guessed.headers.get('x-content-type-options')).toBe('nosniff')
    expect(guessed.headers.get('referrer-policy')).toBe('no-referrer')
    expect(limit).toHaveBeenCalledTimes(1)
  })

  it('公开路由带第三方 Bearer 或 ?token= 时不触发 429、不消耗管理登录限流桶，且仍识别有效 HMAC 与限流内的原始密钥', async () => {
    const plugin = definePlugin({
      name: 'hook',
      version: '1.0.0',
      routes: [
        {
          method: 'POST',
          path: '/webhook',
          handler: async ({ authenticated }) => Response.json({ ok: true, authenticated }),
        },
        {
          method: 'GET',
          path: '/admin-only',
          auth: 'admin',
          handler: async () => Response.json({ ok: true }),
        },
      ],
    })
    const runtime = createRuntime({ plugins: [plugin] })
    const seenKeys: string[] = []
    let allowPublicAuth = false
    const limit = vi.fn<RateLimit['limit']>(async ({ key }) => {
      seenKeys.push(key)
      if (key.startsWith('qflarebot:public-auth:')) return { success: allowPublicAuth }
      return { success: true }
    })
    const env = createEnv({ ADMIN_LOGIN_RATE_LIMIT: { limit }, ADMIN_LOGIN_RATE_LIMIT_PERIOD: '60' })

    // 1. 第三方 Bearer 与 ?token=：即使 public-auth 限流桶已满也不回 429，不碰 login 桶，authenticated 为 false
    const thirdPartyBearer = await runtime.fetch!(
      new Request(`${BASE}/p/hook/webhook`, {
        method: 'POST',
        headers: { authorization: 'Bearer third-party-secret' },
      }),
      env,
      createExecutionContext(),
    )
    expect(thirdPartyBearer.status).toBe(200)
    expect(await thirdPartyBearer.json()).toEqual({ ok: true, authenticated: false })

    const thirdPartyQuery = await runtime.fetch!(
      new Request(`${BASE}/p/hook/webhook?token=ext-token`, { method: 'POST' }),
      env,
      createExecutionContext(),
    )
    expect(thirdPartyQuery.status).toBe(200)
    expect(await thirdPartyQuery.json()).toEqual({ ok: true, authenticated: false })
    expect(seenKeys.every((k) => k.startsWith('qflarebot:public-auth:'))).toBe(true)
    expect(seenKeys.some((k) => k.startsWith('qflarebot:login:'))).toBe(false)

    // 2. 公开路由超限时原始 ADMIN_TOKEN 也不给暴力试出（按未登录放行而非 429）
    const rawBlocked = await runtime.fetch!(
      new Request(`${BASE}/p/hook/webhook`, {
        method: 'POST',
        headers: { authorization: `Bearer ${SECRET}` },
      }),
      env,
      createExecutionContext(),
    )
    expect(rawBlocked.status).toBe(200)
    expect(await rawBlocked.json()).toEqual({ ok: true, authenticated: false })

    // 3. 公开路由独立桶未满时，原始 ADMIN_TOKEN 保持向后兼容（authenticated: true）
    allowPublicAuth = true
    const rawAllowed = await runtime.fetch!(
      new Request(`${BASE}/p/hook/webhook`, {
        method: 'POST',
        headers: { authorization: `Bearer ${SECRET}` },
      }),
      env,
      createExecutionContext(),
    )
    expect(rawAllowed.status).toBe(200)
    expect(await rawAllowed.json()).toEqual({ ok: true, authenticated: true })

    // 4. 有效 HMAC 会话/桥接令牌直接识别为 authenticated: true，完全不消耗任何限流额度
    limit.mockClear()
    const sessionRes = await runtime.fetch!(
      new Request(`${BASE}/p/hook/webhook`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await issueSession(SECRET)}` },
      }),
      env,
      createExecutionContext(),
    )
    expect(sessionRes.status).toBe(200)
    expect(await sessionRes.json()).toEqual({ ok: true, authenticated: true })

    const bridgeRes = await runtime.fetch!(
      new Request(`${BASE}/p/hook/webhook?token=${await issueBridge(SECRET, 'hook')}`, { method: 'POST' }),
      env,
      createExecutionContext(),
    )
    expect(bridgeRes.status).toBe(200)
    expect(await bridgeRes.json()).toEqual({ ok: true, authenticated: true })
    expect(limit).not.toHaveBeenCalled()
  })

  describe('/p/* 的 CSP sandbox、nosniff 与 Referrer-Policy', () => {
    const plugin = definePlugin({
      name: 'paged',
      version: '1.0.0',
      routes: [
        { method: 'GET', path: '/ui/*', auth: 'admin', handler: async () => html('<p>page</p>') },
        { method: 'GET', path: '/own-csp', auth: 'admin', handler: async () => html('<p>own</p>', { 'content-security-policy': "img-src 'self'" }) },
        { method: 'GET', path: '/api/data', auth: 'admin', handler: async () => Response.json({ ok: true }) },
        { method: 'GET', path: '/public', handler: async () => html('<p>public</p>') },
        { method: 'GET', path: '/svg', handler: async () => new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } }) },
        { method: 'GET', path: '/xhtml', handler: async () => new Response('<html/>', { headers: { 'content-type': 'application/xhtml+xml; charset=utf-8' } }) },
        { method: 'GET', path: '/xml', handler: async () => new Response('<root/>', { headers: { 'content-type': 'text/xml' } }) },
        { method: 'GET', path: '/app-xml', handler: async () => new Response('<root/>', { headers: { 'content-type': 'application/xml' } }) },
        { method: 'GET', path: '/no-ct', handler: async () => new Response(new TextEncoder().encode('<script>1</script>')) },
        { method: 'GET', path: '/plain', handler: async () => new Response('plain', { headers: { 'content-type': 'text/plain; charset=utf-8' } }) },
      ],
    })

    async function get(path: string, useQueryToken = false) {
      const runtime = createRuntime({ plugins: [plugin] })
      const session = await issueSession(SECRET)
      const request = useQueryToken
        ? new Request(`${BASE}/p/paged${path}${path.includes('?') ? '&' : '?'}token=${session}`)
        : new Request(`${BASE}/p/paged${path}`, { headers: { authorization: `Bearer ${session}` } })
      return runtime.fetch!(request, createEnv(), createExecutionContext())
    }

    it('与面板 iframe 的 sandbox 属性一致，正文不变，一律带 nosniff', async () => {
      const res = await get('/ui/')
      expect(res.headers.get('content-security-policy')).toBe(SANDBOX)
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res.headers.get('referrer-policy')).toBeNull()
      expect(await res.text()).toBe('<p>page</p>')
    })

    it('插件自己带的 CSP 保留，两条同时生效', async () => {
      const res = await get('/own-csp')
      expect(res.headers.get('content-security-policy')).toBe(`img-src 'self', ${SANDBOX}`)
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    })

    it('公开 HTML、SVG、XHTML、XML 与缺失 Content-Type 一律加 CSP sandbox', async () => {
      for (const path of ['/public', '/svg', '/xhtml', '/xml', '/app-xml', '/no-ct']) {
        const res = await get(path)
        expect(res.headers.get('content-security-policy'), path).toBe(SANDBOX)
        expect(res.headers.get('x-content-type-options'), path).toBe('nosniff')
      }
    })

    it('JSON 与纯文本 API 不加 sandbox，但保留 nosniff', async () => {
      for (const path of ['/api/data', '/plain']) {
        const res = await get(path)
        expect(res.headers.get('content-security-policy'), path).toBeNull()
        expect(res.headers.get('x-content-type-options'), path).toBe('nosniff')
      }
    })

    it('请求带 ?token= 时设置 Referrer-Policy: no-referrer', async () => {
      const res = await get('/ui/', true)
      expect(res.status).toBe(200)
      expect(res.headers.get('referrer-policy')).toBe('no-referrer')
      expect(res.headers.get('content-security-policy')).toBe(SANDBOX)
    })
  })
})
