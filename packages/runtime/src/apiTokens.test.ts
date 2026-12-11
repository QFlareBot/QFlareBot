import { definePlugin } from '@qqbot/sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAuthCooldown } from './adminLogin.js'
import { createApiToken, hashApiToken, LAST_USED_THROTTLE_MS, resetApiTokensSchema } from './apiTokens.js'
import { resetLifecycle } from './lifecycle.js'
import { resetManifestSchema } from './manifestStore.js'
import { createRuntime } from './runtime.js'
import { resetSnapshotCache } from './store.js'
import { createEnv, createExecutionContext, createManifestD1, createQQFetch } from './testing/mocks.js'

const BASE = 'https://bot.test'
const ADMIN = 'admin-master-secret'

function makeEnvWithD1(overrides: Record<string, unknown> = {}) {
  const db = createManifestD1()
  const env = createEnv({ ADMIN_TOKEN: ADMIN, DB: db, ...overrides })
  return { env, db }
}

function req(path: string, token: string, init: RequestInit = {}) {
  return new Request(`${BASE}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
  })
}

function makeTestPlugin() {
  return definePlugin({
    name: 'demo',
    version: '1.0.0',
    commands: { ping: () => 'pong' },
    cron: [{ name: 'tick', cron: '0 * * * *', handler: ({ ctx }) => ctx.logger.info('cron tick') }],
    tools: {
      echo: {
        description: 'echo',
        permission: 'member',
        sideEffect: 'none',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        handler: ({ input }) => ({ status: 'success', output: { echoed: (input as { text: string }).text } }),
      },
    },
    routes: [
      { method: 'GET', path: '/secret', auth: 'admin', handler: () => Response.json({ ok: true, secret: 'yes' }) },
      { method: 'GET', path: '/public', handler: ({ authenticated }) => Response.json({ ok: true, authenticated }) },
    ],
  })
}

beforeEach(() => {
  resetSnapshotCache()
  resetLifecycle()
  resetManifestSchema()
  resetApiTokensSchema()
  resetAuthCooldown()
})

describe('细粒度 API 令牌生命周期与存储', () => {
  it('管理员可创建、列出、查询自身并吊销令牌；D1 仅存 SHA-256 哈希', async () => {
    const { env, db } = makeEnvWithD1()
    const runtime = createRuntime({ plugins: [makeTestPlugin()] })

    const createRes = await runtime.fetch!(
      req('/admin/tokens', ADMIN, {
        method: 'POST',
        body: JSON.stringify({ name: 'Agent Dev', scopes: ['debug', 'plugins:read'], expiresInDays: 7 }),
      }),
      env,
      createExecutionContext(),
    )
    expect(createRes.status).toBe(200)
    const created = (await createRes.json()) as {
      ok: true
      token: string
      record: { id: string; name: string; prefix: string; scopes: string[]; expiresAt: number }
    }
    expect(created.token).toMatch(/^qfb_[A-Za-z0-9_-]{43}$/)
    expect(created.record.prefix).toBe(created.token.slice(0, 12))
    expect(created.record.scopes).toEqual(['debug', 'plugins:read'])

    const stored = db.apiTokens.get(created.record.id)
    expect(stored?.token_hash).toBe(await hashApiToken(created.token))
    expect(JSON.stringify(stored)).not.toContain(created.token)

    const listRes = await runtime.fetch!(req('/admin/tokens', ADMIN), env, createExecutionContext())
    expect(await listRes.json()).toMatchObject({ ok: true, available: true, tokens: [{ id: created.record.id }] })

    const selfAdmin = await runtime.fetch!(req('/admin/tokens/self', ADMIN), env, createExecutionContext())
    expect(await selfAdmin.json()).toEqual({ ok: true, kind: 'admin' })

    const execCtx = createExecutionContext()
    const selfToken = await runtime.fetch!(req('/admin/tokens/self', created.token), env, execCtx)
    await execCtx.flush()
    expect(await selfToken.json()).toMatchObject({ ok: true, kind: 'api_token', token: { id: created.record.id } })
    expect(typeof db.apiTokens.get(created.record.id)?.last_used_at).toBe('number')

    const delRes = await runtime.fetch!(req(`/admin/tokens/${created.record.id}`, ADMIN, { method: 'DELETE' }), env, createExecutionContext())
    expect(delRes.status).toBe(200)
    expect((await runtime.fetch!(req('/admin/tokens/self', created.token), env, createExecutionContext())).status).toBe(401)
  })

  it('last_used_at 在 5 分钟节流窗口内不重复写 D1，超窗口后更新', async () => {
    const { env, db } = makeEnvWithD1()
    const runtime = createRuntime({ plugins: [makeTestPlugin()] })
    const { token, record } = await createApiToken(db, { name: 'dev', scopes: ['debug'], expiresAt: null })

    db.writes.length = 0
    const ctx1 = createExecutionContext()
    await runtime.fetch!(req('/admin/tokens/self', token), env, ctx1)
    await ctx1.flush()
    expect(db.writes.filter((s) => s.startsWith('UPDATE rt_api_tokens'))).toHaveLength(1)

    const ctx2 = createExecutionContext()
    await runtime.fetch!(req('/admin/tokens/self', token), env, ctx2)
    await ctx2.flush()
    expect(db.writes.filter((s) => s.startsWith('UPDATE rt_api_tokens'))).toHaveLength(1)

    db.apiTokens.get(record.id)!.last_used_at = Date.now() - LAST_USED_THROTTLE_MS - 1000
    const ctx3 = createExecutionContext()
    await runtime.fetch!(req('/admin/tokens/self', token), env, ctx3)
    await ctx3.flush()
    expect(db.writes.filter((s) => s.startsWith('UPDATE rt_api_tokens'))).toHaveLength(2)
  })

  it('未绑定 D1 时列表返回 available: false、创建返回 503；达到 50 上限返回 409', async () => {
    const noD1Env = createEnv({ ADMIN_TOKEN: ADMIN, DB: undefined })
    const runtime = createRuntime({ plugins: [] })

    const listRes = await runtime.fetch!(req('/admin/tokens', ADMIN), noD1Env, createExecutionContext())
    expect(await listRes.json()).toMatchObject({ ok: true, available: false, tokens: [] })
    const createRes = await runtime.fetch!(
      req('/admin/tokens', ADMIN, { method: 'POST', body: JSON.stringify({ name: 'x', scopes: ['debug'] }) }),
      noD1Env,
      createExecutionContext(),
    )
    expect(createRes.status).toBe(503)

    const { env, db } = makeEnvWithD1()
    for (let i = 0; i < 50; i++) {
      await createApiToken(db, { name: `t-${i}`, scopes: ['debug'], expiresAt: null })
    }
    const overCap = await runtime.fetch!(
      req('/admin/tokens', ADMIN, { method: 'POST', body: JSON.stringify({ name: 't-51', scopes: ['debug'] }) }),
      env,
      createExecutionContext(),
    )
    expect(overCap.status).toBe(409)
  })

  it('D1 未建表时 verifyApiToken 捕获 no such table 且不触发 DDL', async () => {
    const missingTableDb = {
      execCalls: 0,
      prepare() {
        return {
          bind() {
            return {
              async first() {
                throw new Error('no such table: rt_api_tokens')
              },
            }
          },
        }
      },
      async exec() {
        this.execCalls++
        return { count: 0, duration: 0 }
      },
    }
    const env = createEnv({ ADMIN_TOKEN: ADMIN, DB: missingTableDb as unknown as D1Database })
    const runtime = createRuntime({ plugins: [] })
    const fake = `qfb_${'z'.repeat(43)}`

    const res = await runtime.fetch!(req('/admin/status', fake), env, createExecutionContext())
    expect(res.status).toBe(401)
    expect(missingTableDb.execCalls).toBe(0)
  })
})

describe('API 令牌限流、冷却与鉴权边界', () => {
  it('管理端点：有效令牌绕过登录限流，无效/过期令牌触发 429 并在冷却期内短路不查 D1', async () => {
    let limitCount = 0
    const rateLimit = {
      async limit() {
        limitCount++
        return { success: limitCount <= 2 }
      },
    }
    const { env, db } = makeEnvWithD1({ ADMIN_LOGIN_RATE_LIMIT: rateLimit })
    const runtime = createRuntime({ plugins: [makeTestPlugin()] })

    const { token: validToken } = await createApiToken(db, { name: 'fast', scopes: ['debug'], expiresAt: null })
    const { token: expiredToken } = await createApiToken(db, {
      name: 'expired',
      scopes: ['debug'],
      expiresAt: Date.now() - 1000,
    })

    for (let i = 0; i < 5; i++) {
      const res = await runtime.fetch!(
        req('/admin/test-event', validToken, { method: 'POST', body: JSON.stringify({ content: '/ping' }) }),
        env,
        createExecutionContext(),
      )
      expect(res.status).toBe(200)
    }
    expect(limitCount).toBe(0)

    const fake = `qfb_${'a'.repeat(43)}`
    expect((await runtime.fetch!(req('/admin/status', expiredToken), env, createExecutionContext())).status).toBe(401)
    expect((await runtime.fetch!(req('/admin/status', fake), env, createExecutionContext())).status).toBe(401)
    expect((await runtime.fetch!(req('/admin/status', fake), env, createExecutionContext())).status).toBe(429)
    expect(limitCount).toBe(3)

    const prepareSpy = vi.spyOn(db, 'prepare')
    expect((await runtime.fetch!(req('/admin/status', fake), env, createExecutionContext())).status).toBe(429)
    expect(prepareSpy.mock.calls.some(([sql]) => sql.includes('rt_api_tokens'))).toBe(false)
    expect(limitCount).toBe(3)
  })

  it('公开插件路由：有效 qfb_* 令牌绕过限流；伪造令牌超限后进冷却（既不查 D1 也不再扣限流）且回 200 未认证', async () => {
    let publicLimitCount = 0
    const rateLimit = {
      async limit() {
        publicLimitCount++
        return { success: publicLimitCount <= 2 }
      },
    }
    const { env, db } = makeEnvWithD1({ ADMIN_LOGIN_RATE_LIMIT: rateLimit })
    const runtime = createRuntime({ plugins: [makeTestPlugin()] })

    const { token: debugToken } = await createApiToken(db, { name: 'pub-fast', scopes: ['debug'], expiresAt: null })
    for (let i = 0; i < 12; i++) {
      const res = await runtime.fetch!(req('/p/demo/public', debugToken), env, createExecutionContext())
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true, authenticated: true })
    }
    expect(publicLimitCount).toBe(0)

    const fake = `qfb_${'b'.repeat(43)}`
    for (let i = 0; i < 3; i++) {
      const res = await runtime.fetch!(req('/p/demo/public', fake), env, createExecutionContext())
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true, authenticated: false })
    }
    expect(publicLimitCount).toBe(3)

    const prepareSpy = vi.spyOn(db, 'prepare')
    const cooled = await runtime.fetch!(req('/p/demo/public', fake), env, createExecutionContext())
    expect(cooled.status).toBe(200)
    expect(await cooled.json()).toEqual({ ok: true, authenticated: false })
    expect(prepareSpy.mock.calls.some(([sql]) => sql.includes('rt_api_tokens'))).toBe(false)
    expect(publicLimitCount).toBe(3)
  })

  it('拒绝 URL ?token=qfb_*、拒绝 /admin/login 传 qfb_*、未知路由 Fail-Closed 404 且校验非法创建载荷', async () => {
    const { env, db } = makeEnvWithD1()
    const runtime = createRuntime({ plugins: [makeTestPlugin()] })
    const { token: debugToken } = await createApiToken(db, { name: 'dbg', scopes: ['debug'], expiresAt: null })

    expect(
      (await runtime.fetch!(new Request(`${BASE}/p/demo/secret?token=${encodeURIComponent(debugToken)}`), env, createExecutionContext())).status,
    ).toBe(401)
    const pubQuery = await runtime.fetch!(
      new Request(`${BASE}/p/demo/public?token=${encodeURIComponent(debugToken)}`),
      env,
      createExecutionContext(),
    )
    expect(await pubQuery.json()).toEqual({ ok: true, authenticated: false })

    const loginRes = await runtime.fetch!(
      new Request(`${BASE}/admin/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: debugToken }),
      }),
      env,
      createExecutionContext(),
    )
    expect(loginRes.status).toBe(401)

    expect((await runtime.fetch!(req('/admin/nonexistent-route', debugToken), env, createExecutionContext())).status).toBe(404)
    expect(
      (
        await runtime.fetch!(
          req('/admin/tokens', ADMIN, { method: 'POST', body: JSON.stringify({ name: 'bad', scopes: ['debug'], expiresInDays: 0.5 }) }),
          env,
          createExecutionContext(),
        )
      ).status,
    ).toBe(400)
    expect((await runtime.fetch!(req('/admin/tokens', ADMIN, { method: 'POST', body: '[]' }), env, createExecutionContext())).status).toBe(400)
  })
})

describe('API 令牌 scope 权限矩阵与 403 副作用约束', () => {
  it('debug 令牌放行模拟/cron/tool/状态/插件路由，拒绝令牌/bot/真发消息/装卸/快照/构建机', async () => {
    const { env, db } = makeEnvWithD1()
    const runtime = createRuntime({ plugins: [makeTestPlugin()] })
    const { token: debugToken } = await createApiToken(db, { name: 'debug-only', scopes: ['debug'], expiresAt: null })

    expect((await runtime.fetch!(req('/admin/test-event', debugToken, { method: 'POST', body: JSON.stringify({ content: '/ping' }) }), env, createExecutionContext())).status).toBe(200)
    expect((await runtime.fetch!(req('/admin/debug/cron', debugToken, { method: 'POST', body: JSON.stringify({ plugin: 'demo' }) }), env, createExecutionContext())).status).toBe(200)
    expect((await runtime.fetch!(req('/admin/tools/demo.echo/call', debugToken, { method: 'POST', body: JSON.stringify({ input: { text: 'hi' } }) }), env, createExecutionContext())).status).toBe(200)
    expect((await runtime.fetch!(req('/admin/status', debugToken), env, createExecutionContext())).status).toBe(200)
    expect((await runtime.fetch!(req('/admin/plugins/demo/bridge', debugToken, { method: 'POST' }), env, createExecutionContext())).status).toBe(200)
    expect((await runtime.fetch!(req('/p/demo/secret', debugToken), env, createExecutionContext())).status).toBe(200)

    expect((await runtime.fetch!(req('/admin/tokens', debugToken), env, createExecutionContext())).status).toBe(403)
    expect((await runtime.fetch!(req('/admin/bot/saved', debugToken), env, createExecutionContext())).status).toBe(403)
    expect((await runtime.fetch!(req('/admin/send', debugToken, { method: 'POST', body: JSON.stringify({ scene: 'group', targetId: 'g', message: 'hi' }) }), env, createExecutionContext())).status).toBe(403)
    expect((await runtime.fetch!(req('/admin/manifest/plugins/demo', debugToken, { method: 'DELETE' }), env, createExecutionContext())).status).toBe(403)
    expect((await runtime.fetch!(req('/admin/snapshot', debugToken), env, createExecutionContext())).status).toBe(403)
    expect((await runtime.fetch!(req('/admin/build-manifest', debugToken), env, createExecutionContext())).status).toBe(401)
  })

  it('plugins:read 允许 dryRun 预检安装，拒绝真实安装与插件管理路由', async () => {
    const sha = '1111111111111111111111111111111111111111'
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input) === `https://raw.githubusercontent.com/me/demo/${sha}/manifest.json`) {
        return Response.json({
          name: 'demo2',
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
        })
      }
      return new Response('Not Found', { status: 404 })
    }
    const { env, db } = makeEnvWithD1()
    const runtime = createRuntime({ plugins: [makeTestPlugin()], fetchImpl })
    const { token: readToken } = await createApiToken(db, { name: 'read', scopes: ['plugins:read'], expiresAt: null })

    const previewRes = await runtime.fetch!(
      req('/admin/manifest/plugins', readToken, { method: 'POST', body: JSON.stringify({ source: `git:me/demo@${sha}`, dryRun: true }) }),
      env,
      createExecutionContext(),
    )
    expect(previewRes.status).toBe(200)
    expect(await previewRes.json()).toMatchObject({ ok: true, dryRun: true, plugin: { name: 'demo2' } })

    const installDenied = await runtime.fetch!(
      req('/admin/manifest/plugins', readToken, { method: 'POST', body: JSON.stringify({ source: `git:me/demo@${sha}` }) }),
      env,
      createExecutionContext(),
    )
    expect(installDenied.status).toBe(403)
    expect(await installDenied.json()).toMatchObject({ code: 'insufficient_scope', requiredScopes: ['plugins:write'] })

    const routeDenied = await runtime.fetch!(req('/p/demo/secret', readToken), env, createExecutionContext())
    expect(routeDenied.status).toBe(403)
    expect(await routeDenied.json()).toMatchObject({ code: 'insufficient_scope', requiredScopes: ['debug', 'plugins:write'] })
  })

  it('settings:write 可改 safeMode 但禁止改 admins 与 PUT /snapshot；显式 qq:send 放行 /admin/send', async () => {
    const qq = createQQFetch()
    const { env, db } = makeEnvWithD1()
    const runtime = createRuntime({ plugins: [makeTestPlugin()], fetchImpl: qq.fetchImpl })
    const { token: settingsToken } = await createApiToken(db, { name: 'settings', scopes: ['settings:write'], expiresAt: null })
    const { token: qqSendToken } = await createApiToken(db, { name: 'qq-send', scopes: ['qq:send'], expiresAt: null })

    expect((await runtime.fetch!(req('/admin/snapshot', settingsToken, { method: 'PATCH', body: JSON.stringify({ safeMode: true }) }), env, createExecutionContext())).status).toBe(200)
    expect((await runtime.fetch!(req('/admin/snapshot', settingsToken, { method: 'PATCH', body: JSON.stringify({ admins: ['hacker'] }) }), env, createExecutionContext())).status).toBe(403)
    expect((await runtime.fetch!(req('/admin/snapshot', settingsToken, { method: 'PUT', body: JSON.stringify({ revision: 1, plugins: {} }) }), env, createExecutionContext())).status).toBe(403)

    const sendOk = await runtime.fetch!(
      req('/admin/send', qqSendToken, { method: 'POST', body: JSON.stringify({ scene: 'group', targetId: 'g1', message: 'hello' }) }),
      env,
      createExecutionContext(),
    )
    expect(sendOk.status).toBe(200)
    expect(qq.sent).toHaveLength(1)
  })

  it('路由级与体级 403 越权请求均不更新 last_used_at', async () => {
    const { env, db } = makeEnvWithD1()
    const runtime = createRuntime({ plugins: [makeTestPlugin()] })

    const { token: debugToken, record: debugRec } = await createApiToken(db, { name: 'dbg', scopes: ['debug'], expiresAt: null })
    const { token: readToken, record: readRec } = await createApiToken(db, { name: 'rd', scopes: ['plugins:read'], expiresAt: null })
    const { token: settingsToken, record: setRec } = await createApiToken(db, { name: 'st', scopes: ['settings:write'], expiresAt: null })

    const ctx1 = createExecutionContext()
    expect((await runtime.fetch!(req('/admin/tokens', debugToken), env, ctx1)).status).toBe(403)
    await ctx1.flush()
    expect(db.apiTokens.get(debugRec.id)?.last_used_at).toBeNull()

    const ctx2 = createExecutionContext()
    expect(
      (await runtime.fetch!(req('/admin/manifest/plugins', readToken, { method: 'POST', body: JSON.stringify({ source: 'git:me/demo@1111111' }) }), env, ctx2)).status,
    ).toBe(403)
    await ctx2.flush()
    expect(db.apiTokens.get(readRec.id)?.last_used_at).toBeNull()

    const ctx3 = createExecutionContext()
    expect(
      (await runtime.fetch!(req('/admin/snapshot', settingsToken, { method: 'PATCH', body: JSON.stringify({ admins: ['evil'] }) }), env, ctx3)).status,
    ).toBe(403)
    await ctx3.flush()
    expect(db.apiTokens.get(setRec.id)?.last_used_at).toBeNull()
  })
})
