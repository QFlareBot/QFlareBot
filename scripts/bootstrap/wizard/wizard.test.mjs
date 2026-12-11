import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseCookies, readBody } from './http.mjs'
import { mask } from './log.mjs'
import { createProvision, progressView, recordOutput, recordStep, resultView } from './provision.mjs'
import { createRoutes } from './routes.mjs'
import { createWizardServer } from './server.mjs'
import { createState, resumeStep, resumeView } from './state.mjs'
import { waitForTunnel } from './tunnel.mjs'
import { loadUi } from './ui.mjs'

describe('刷新后接着走', () => {
  it('按服务端状态依次落在 token → options → deploy → connect → builds → done', () => {
    const s = createState({})
    expect(resumeStep(s)).toBe('token')
    s.token = 't'
    expect(resumeStep(s)).toBe('options')
    s.provision = createProvision()
    expect(resumeStep(s)).toBe('deploy')
    Object.assign(s.provision, { done: true, ok: false })
    expect(resumeStep(s)).toBe('deploy') // 失败了停在部署页，可以重试
    Object.assign(s.provision, { ok: true })
    expect(resumeStep(s)).toBe('connect')
    s.builds = {}
    expect(resumeStep(s)).toBe('builds')
    s.completion = { triggerConfigured: true }
    expect(resumeStep(s)).toBe('done')
  })

  it('没验证过 token 时不透露账户；token 本身永远不回给页面', () => {
    const s = createState({ BOOT_ACCOUNT_ID: 'acc' })
    expect(resumeView(s)).toMatchObject({ accountId: null, accountName: null })
    Object.assign(s, { token: 'secret-token', accountId: 'acc', accounts: [{ id: 'acc', name: 'Me' }] })
    const view = resumeView(s)
    expect(view).toMatchObject({ step: 'options', accountId: 'acc', accountName: 'Me' })
    expect(JSON.stringify(view)).not.toContain('secret-token')
  })
})

describe('部署进度', () => {
  it('run 开一行，ok / warn / fail 收掉同名那一行并记下用时', () => {
    const p = createProvision()
    recordStep(p, '准备 KV', 'run', undefined, 1000)
    recordStep(p, '准备 KV', 'ok', undefined, 1500)
    recordStep(p, '准备 R2', 'run', undefined, 1500)
    recordStep(p, '准备 R2', 'warn', '未激活', 1800)
    expect(p.steps).toEqual([
      { name: '准备 KV', state: 'ok', detail: null, startedAt: 1000, endedAt: 1500 },
      { name: '准备 R2', state: 'warn', detail: '未激活', startedAt: 1500, endedAt: 1800 },
    ])
  })

  it('日志只留最近 400 行', () => {
    const p = createProvision()
    for (let i = 0; i < 450; i++) recordOutput(p, `line ${i}`)
    expect(p.log).toHaveLength(400)
    expect(p.log[0]).toBe('line 50')
  })

  it('给页面的结果不带 BUILD_TOKEN 的值和资源 id，后台链接拼好', () => {
    const view = resultView({
      accountId: 'acc',
      workerName: 'qqbot',
      panelUrl: 'https://qqbot.x.workers.dev/',
      manifestUrl: 'https://qqbot.x.workers.dev/admin/build-manifest',
      buildToken: 'manifest-secret',
      buildsTokenUrl: 'u1',
      buildsConnectUrl: 'u2',
      resources: { kv: { name: 'qqbot', id: 'kv-id-123', created: true }, d1: null, r2: { name: 'r2', created: false } },
      warnings: [],
    })
    expect(JSON.stringify(view)).not.toMatch(/manifest-secret|kv-id-123/)
    expect(view.resources).toEqual({ kv: { name: 'qqbot', created: true }, d1: null, r2: { name: 'r2', created: false } })
    expect(view.domainsUrl).toContain('/workers/services/view/qqbot/production/settings/triggers')
    expect(view.buildsUrl).toContain('/production/builds')
    // 旧结果没有重跑相关字段：一律按否
    expect(view).toMatchObject({ redeployed: false, adminTokenKept: false, buildsTokenExisting: false })
  })

  it('还没开始部署时是一份空进度', () => {
    expect(progressView(null, 5)).toEqual({ started: false, steps: [], log: [], done: false, ok: false, now: 5 })
  })
})

describe('页面文件与认领', () => {
  let dir
  let server
  afterEach(async () => {
    server?.close()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  async function start(opts = {}) {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wizard-ui-'))
    await mkdir(path.join(dir, 'assets'))
    await writeFile(path.join(dir, 'index.html'), '<!doctype html><title>wizard</title>')
    await writeFile(path.join(dir, 'assets', 'index-abc.js'), 'console.log(1)')
    const ui = await loadUi(dir)
    const session = { id: 'sid123', cookie: null, onClaim() {} }
    const state = opts.state ?? createState({})
    const routes = opts.routes ?? {
      'GET /api/init': (req, res) => res.end('{"ok":true}'),
      'POST /api/action': async (req, res) => {
        const body = await readBody(req)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, body }))
      },
    }
    server = createWizardServer({
      session,
      state,
      routes,
      getUi: () => ui,
      port: 0,
      getTunnelOrigin: opts.getTunnelOrigin,
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address()
    return { base: `http://127.0.0.1:${port}`, port, session, state }
  }

  it('只按构建产物的清单回文件：带哈希的资源长缓存，其余路径 404', async () => {
    const { base } = await start()
    const js = await fetch(`${base}/assets/index-abc.js`)
    expect(js.status).toBe(200)
    expect(js.headers.get('content-type')).toContain('text/javascript')
    expect(js.headers.get('cache-control')).toContain('immutable')
    expect((await fetch(`${base}/assets/../../etc/passwd`)).status).toBe(404)
    expect((await fetch(`${base}/nope.js`)).status).toBe(404)
  })

  it('带 sid 的第一个浏览器拿到 Cookie；之后别人打开是锁定页，接口回 403 + gate', async () => {
    const { base, session } = await start()
    // 认领之前：没有 sid 只能看到页面壳子，接口告诉页面缺凭证
    expect((await fetch(`${base}/`)).status).toBe(403)
    expect(await (await fetch(`${base}/api/init`)).json()).toMatchObject({ gate: 'unclaimed' })

    const claim = await fetch(`${base}/?sid=sid123`)
    expect(claim.status).toBe(200)
    expect(claim.headers.get('referrer-policy')).toBe('no-referrer')
    const setCookie = claim.headers.get('set-cookie')
    expect(setCookie).toContain('SameSite=Strict')
    expect(setCookie).not.toContain('Secure')
    const cookie = setCookie.split(';')[0]
    expect(cookie).toBe(`wizard_session=${session.cookie}`)

    expect((await fetch(`${base}/api/init`, { headers: { cookie } })).status).toBe(200)
    // 别的浏览器，哪怕带着同一个 sid
    expect((await fetch(`${base}/?sid=sid123`)).status).toBe(403)
    expect(await (await fetch(`${base}/api/init`)).json()).toMatchObject({ gate: 'locked' })
    expect(await (await fetch(`${base}/api/init`, { headers: { cookie: 'wizard_session=forged' } })).json()).toMatchObject({ gate: 'locked' })
  })

  it('HEAD 和预取（Sec-Purpose / Purpose）不会提前消耗 sid，真实 GET 仍能认领', async () => {
    const { base, session } = await start()
    expect((await fetch(`${base}/?sid=sid123`, { method: 'HEAD' })).status).toBe(403)
    expect(session.cookie).toBeNull()

    expect((await fetch(`${base}/?sid=sid123`, { headers: { 'sec-purpose': 'prefetch;prerender' } })).status).toBe(403)
    expect(session.cookie).toBeNull()

    expect((await fetch(`${base}/?sid=sid123`, { headers: { purpose: 'prefetch' } })).status).toBe(403)
    expect(session.cookie).toBeNull()

    const claim = await fetch(`${base}/?sid=sid123`)
    expect(claim.status).toBe(200)
    expect(session.cookie).toBeTruthy()
  })

  it('HTTPS 反代（x-forwarded-proto）或 HTTPS 隧道下 Cookie 自动加 Secure', async () => {
    const s1 = await start()
    const c1 = await fetch(`${s1.base}/?sid=sid123`, { headers: { 'x-forwarded-proto': 'https' } })
    expect(c1.headers.get('set-cookie')).toContain('SameSite=Strict; Secure')
    server.close()

    const s2 = await start({ getTunnelOrigin: () => 'https://demo.trycloudflare.com' })
    const c2 = await fetch(`${s2.base}/?sid=sid123`)
    expect(c2.headers.get('set-cookie')).toContain('SameSite=Strict; Secure')
  })

  it('POST /api/* 校验 Origin 与 application/json，拦截跨端口本地表单 CSRF', async () => {
    const { base } = await start({ getTunnelOrigin: () => 'https://demo.trycloudflare.com' })
    const claim = await fetch(`${base}/?sid=sid123`)
    const cookie = claim.headers.get('set-cookie').split(';')[0]

    // 隧道 origin + JSON 放行
    const okTunnel = await fetch(`${base}/api/action`, {
      method: 'POST',
      headers: { cookie, origin: 'https://demo.trycloudflare.com', 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ hello: '世界' }),
    })
    expect(okTunnel.status).toBe(200)
    expect(await okTunnel.json()).toEqual({ ok: true, body: { hello: '世界' } })

    // 跨端口 localhost、跨站、Origin: null 全拒绝
    for (const badOrigin of ['http://127.0.0.1:9999', 'https://evil.example', 'null']) {
      const res = await fetch(`${base}/api/action`, {
        method: 'POST',
        headers: { cookie, origin: badOrigin, 'content-type': 'application/json' },
        body: '{}',
      })
      expect(res.status).toBe(403)
    }

    // 非 application/json（HTML form / text/plain）回 415
    for (const badType of ['application/x-www-form-urlencoded', 'text/plain', '']) {
      const headers = { cookie, origin: 'https://demo.trycloudflare.com' }
      if (badType) headers['content-type'] = badType
      const res = await fetch(`${base}/api/action`, { method: 'POST', headers, body: 'a=1' })
      expect(res.status).toBe(415)
    }
  })

  it('畸形 URL 返回 400 且服务不崩溃；未认证的 403/404 扫描不刷新 lastActivity', async () => {
    const { base, port, state } = await start()
    state.lastActivity = 1000

    // 原始 socket 发送畸形 request-target（new URL 会抛 ERR_INVALID_URL）
    const rawResp = await new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write('GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
      })
      let out = ''
      sock.on('data', (c) => (out += c.toString('utf8')))
      sock.on('end', () => resolve(out))
      sock.on('error', reject)
    })
    expect(rawResp).toMatch(/^HTTP\/1\.1 400 /)
    expect(state.lastActivity).toBe(1000)

    // 未认证 403 / 404 不刷新 lastActivity
    expect((await fetch(`${base}/nope.js`)).status).toBe(404)
    expect((await fetch(`${base}/api/init`)).status).toBe(403)
    expect((await fetch(`${base}/`, { headers: { cookie: 'bad=%E0%A4%A' } })).status).toBe(403)
    expect(state.lastActivity).toBe(1000)

    // 有效认领和已认证请求才刷新 lastActivity
    const claim = await fetch(`${base}/?sid=sid123`)
    expect(claim.status).toBe(200)
    expect(state.lastActivity).toBeGreaterThan(1000)
    const cookie = claim.headers.get('set-cookie').split(';')[0]
    state.lastActivity = 2000
    expect((await fetch(`${base}/api/init`, { headers: { cookie } })).status).toBe(200)
    expect(state.lastActivity).toBeGreaterThan(2000)
  })

  it('POST /api/complete 并发防重入：在途时第二次返回 409，失败后解锁允许重试', async () => {
    let releaseVerify
    let verifyCalls = 0
    const builds = {
      verifyBuildsToken: vi.fn(
        () =>
          new Promise((resolve, reject) => {
            verifyCalls++
            releaseVerify = { resolve, reject }
          }),
      ),
      setupTrigger: vi.fn(async () => {}),
    }
    const state = createState({})
    state.token = 'tok'
    state.accountId = 'acc'
    state.provision = {
      ok: true,
      done: true,
      result: {
        accountId: 'acc',
        workerName: 'qqbot',
        panelUrl: 'https://qqbot.x.workers.dev/',
        manifestUrl: 'https://qqbot.x.workers.dev/admin/build-manifest',
        buildToken: null,
        buildTokenReused: true,
        resources: {},
        warnings: [],
      },
    }
    state.builds = { configured: true }
    const routes = createRoutes({ env: {}, state, repoRoot: '/nonexistent', builds, scheduleExit: vi.fn() })
    const { base } = await start({ state, routes })
    const claim = await fetch(`${base}/?sid=sid123`)
    const cookie = claim.headers.get('set-cookie').split(';')[0]
    const postComplete = (body) =>
      fetch(`${base}/api/complete`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    const first = postComplete({ buildsToken: 'bt-1' })
    // 等到第一个请求进入 verifyBuildsToken
    await vi.waitFor(() => expect(verifyCalls).toBe(1))
    const second = await postComplete({ buildsToken: 'bt-1' })
    expect(second.status).toBe(409)
    expect(verifyCalls).toBe(1)

    // 第一个失败后释放锁，允许重新提交（本次不带 buildsToken 直接走收尾）
    releaseVerify.reject(new Error('token invalid'))
    expect((await first).status).toBe(500)
    const retry = await postComplete({})
    expect(retry.status).toBe(200)
  })

  it('POST /api/verify 多账户 Token 选完账户后仍可切换，重贴不带 accountId 不再锁死旧账户', async () => {
    const realFetch = globalThis.fetch
    const accounts = [
      { id: 'acc-a', name: 'Account A' },
      { id: 'acc-b', name: 'Account B' },
    ]
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (!url.startsWith('https://api.cloudflare.com/')) return realFetch(input, init)
      if (url.endsWith('/user/tokens/verify')) return Response.json({ success: true, result: { id: 'tok-id', status: 'active' } })
      if (url.includes('/accounts?')) return Response.json({ success: true, result: accounts })
      return Response.json({ success: true, result: [] })
    })

    try {
      const state = createState({})
      const routes = createRoutes({ env: {}, state, repoRoot: '/nonexistent', builds: {}, scheduleExit: vi.fn() })
      const { base } = await start({ state, routes })
      const claim = await fetch(`${base}/?sid=sid123`)
      const cookie = claim.headers.get('set-cookie').split(';')[0]
      const postVerify = (body) =>
        fetch(`${base}/api/verify`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })

      // 首次不带 accountId：返回多账户列表
      const r1 = await postVerify({ token: 'multi-tok' })
      expect(r1.status).toBe(400)
      expect((await r1.json()).accounts).toEqual(accounts)

      // 选 Account A 后验证通过
      const r2 = await postVerify({ token: 'multi-tok', accountId: 'acc-a' })
      expect(r2.status).toBe(200)
      expect(await r2.json()).toEqual({ ok: true, accountId: 'acc-a', accountName: 'Account A' })

      // 可直接切换为 Account B
      const r3 = await postVerify({ token: 'multi-tok', accountId: 'acc-b' })
      expect(r3.status).toBe(200)
      expect(await r3.json()).toEqual({ ok: true, accountId: 'acc-b', accountName: 'Account B' })

      // 清空重贴或「换一个 Token」不带 accountId：重新返回多账户列表，不被旧 state.accountId 锁死
      const r4 = await postVerify({ token: 'multi-tok' })
      expect(r4.status).toBe(400)
      expect((await r4.json()).accounts).toEqual(accounts)
      expect(state.token).toBeNull()
      expect(state.accountId).toBeNull()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('POST /api/verify 保留 workflow 预填的 BOOT_ACCOUNT_ID 默认值，但允许显式覆盖', async () => {
    const realFetch = globalThis.fetch
    const accounts = [
      { id: 'acc-a', name: 'Account A' },
      { id: 'acc-b', name: 'Account B' },
    ]
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (!url.startsWith('https://api.cloudflare.com/')) return realFetch(input, init)
      if (url.endsWith('/user/tokens/verify')) return Response.json({ success: true, result: { id: 'tok-id', status: 'active' } })
      if (url.includes('/accounts?')) return Response.json({ success: true, result: accounts })
      return Response.json({ success: true, result: [] })
    })

    try {
      const env = { BOOT_ACCOUNT_ID: 'acc-a' }
      const state = createState(env)
      const routes = createRoutes({ env, state, repoRoot: '/nonexistent', builds: {}, scheduleExit: vi.fn() })
      const { base } = await start({ state, routes })
      const claim = await fetch(`${base}/?sid=sid123`)
      const cookie = claim.headers.get('set-cookie').split(';')[0]
      const postVerify = (body) =>
        fetch(`${base}/api/verify`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })

      const r1 = await postVerify({ token: 'multi-tok' })
      expect(r1.status).toBe(200)
      expect(await r1.json()).toEqual({ ok: true, accountId: 'acc-a', accountName: 'Account A' })

      const r2 = await postVerify({ token: 'multi-tok', accountId: 'acc-b' })
      expect(r2.status).toBe(200)
      expect(await r2.json()).toEqual({ ok: true, accountId: 'acc-b', accountName: 'Account B' })

      // 不带 accountId 重验时回退到不可变 defaultAccountId（acc-a），而非上次覆盖的 acc-b
      const r3 = await postVerify({ token: 'multi-tok' })
      expect(r3.status).toBe(200)
      expect(await r3.json()).toEqual({ ok: true, accountId: 'acc-a', accountName: 'Account A' })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('POST /api/verify 并发乱序返回时，旧请求被 409 丢弃且不覆盖最新账户', async () => {
    const realFetch = globalThis.fetch
    const accounts = [
      { id: 'acc-a', name: 'Account A' },
      { id: 'acc-b', name: 'Account B' },
    ]
    let releaseAccA
    const accAEntered = new Promise((r) => {
      releaseAccA = r
    })
    let resolveAccA
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (!url.startsWith('https://api.cloudflare.com/')) return realFetch(input, init)
      if (url.endsWith('/user/tokens/verify')) return Response.json({ success: true, result: { id: 'tok-id', status: 'active' } })
      if (url.includes('/accounts?')) return Response.json({ success: true, result: accounts })
      if (url.includes('/accounts/acc-a/workers/scripts')) {
        releaseAccA()
        await new Promise((r) => {
          resolveAccA = r
        })
      }
      return Response.json({ success: true, result: [] })
    })

    try {
      const state = createState({})
      const routes = createRoutes({ env: {}, state, repoRoot: '/nonexistent', builds: {}, scheduleExit: vi.fn() })
      const { base } = await start({ state, routes })
      const claim = await fetch(`${base}/?sid=sid123`)
      const cookie = claim.headers.get('set-cookie').split(';')[0]
      const postVerify = (body) =>
        fetch(`${base}/api/verify`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })

      const reqA = postVerify({ token: 'multi-tok', accountId: 'acc-a' })
      await accAEntered
      const resB = await postVerify({ token: 'multi-tok', accountId: 'acc-b' })
      expect(resB.status).toBe(200)
      expect(state.accountId).toBe('acc-b')

      // 放行慢请求 A：应被 409 拒绝，state 仍保持 acc-b
      resolveAccA()
      const resA = await reqA
      expect(resA.status).toBe(409)
      expect(state.accountId).toBe('acc-b')
      expect(state.token).toBe('multi-tok')
    } finally {
      resolveAccA?.()
      fetchSpy.mockRestore()
    }
  })

  it('POST /api/provision 并发进入 readBody 时仅启动一次部署，且清空 workerName 恢复不可变默认值', async () => {
    const realFetch = globalThis.fetch
    let cfCalls = 0
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (!url.startsWith('https://api.cloudflare.com/')) return realFetch(input, init)
      cfCalls++
      return Response.json({ success: false, errors: [{ code: 1000, message: 'mock stop' }] }, { status: 400 })
    })
    const env = { BOOT_WORKER_NAME: 'custom-default' }
    const state = createState(env)

    try {
      state.token = 'tok-1'
      state.accountId = 'acc-a'
      const routes = createRoutes({ env, state, repoRoot: '/nonexistent', builds: {}, scheduleExit: vi.fn() })
      const { base } = await start({ state, routes })
      const claim = await fetch(`${base}/?sid=sid123`)
      const cookie = claim.headers.get('set-cookie').split(';')[0]

      // 用自定义 workerName 并发连发两次 provision：只能有一次 200，另一次必 409；
      // 同时验证在途 verify 的 readBody 结束后不会清空已开始部署的 state.token
      const makeReq = (route, body) => {
        const req = new EventEmitter()
        req.destroy = vi.fn()
        const res = {
          status: 0,
          body: '',
          writeHead(s) {
            this.status = s
          },
          end(b) {
            this.body = b
          },
        }
        const done = routes[route](req, res)
        return { req, res, done, body: JSON.stringify(body) }
      }
      const p1 = makeReq('POST /api/provision', { workerName: 'mybot', adminToken: 'secret-123456' })
      const p2 = makeReq('POST /api/provision', { workerName: 'mybot', adminToken: 'secret-123456' })
      const vLate = makeReq('POST /api/verify', { token: 'other-tok' })
      // 三个请求都停在 readBody 之后再依次结束
      p1.req.emit('data', Buffer.from(p1.body))
      p1.req.emit('end')
      p2.req.emit('data', Buffer.from(p2.body))
      p2.req.emit('end')
      vLate.req.emit('data', Buffer.from(vLate.body))
      vLate.req.emit('end')
      await Promise.all([p1.done, p2.done, vLate.done])

      expect([p1.res.status, p2.res.status].sort()).toEqual([200, 409])
      expect(vLate.res.status).toBe(409)
      expect(state.token).toBe('tok-1')
      expect(state.workerName).toBe('mybot')
      await vi.waitFor(() => expect(state.provision?.done).toBe(true))
      expect(cfCalls).toBe(1)

      // 失败后 /api/init 仍报不可变默认值 custom-default；清空 workerName 提交应恢复部署 custom-default 而非 mybot
      const initRes = await (await fetch(`${base}/api/init`, { headers: { cookie } })).json()
      expect(initRes.defaults.workerName).toBe('custom-default')

      const retryRes = await fetch(`${base}/api/provision`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ workerName: '', adminToken: 'secret-123456' }),
      })
      expect(retryRes.status).toBe(200)
      expect(state.workerName).toBe('custom-default')
      await vi.waitFor(() => expect(state.provision?.done).toBe(true))
    } finally {
      if (state.provision && !state.provision.done) {
        await vi.waitFor(() => expect(state.provision?.done).toBe(true)).catch(() => {})
      }
      fetchSpy.mockRestore()
    }
  })
})

describe('HTTP 工具（parseCookies / readBody）与本地打码', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('parseCookies 遇到坏 % 编码不抛异常，仍能解析旁边的合法 Cookie', () => {
    const cookies = parseCookies({ headers: { cookie: 'bad=%E0%A4%A; wizard_session=ok123' } })
    expect(cookies.bad).toBe('%E0%A4%A')
    expect(cookies.wizard_session).toBe('ok123')
  })

  it('readBody 拼接 Buffer 不破坏跨 chunk 的多字节 UTF-8 字符', async () => {
    const req = new EventEmitter()
    req.destroy = vi.fn()
    const promise = readBody(req)
    const raw = Buffer.from(JSON.stringify({ msg: '中文🚀测试' }), 'utf8')
    // 故意在多字节字符内部切开
    const splitAt = raw.indexOf(0xe4) + 1
    req.emit('data', raw.subarray(0, splitAt))
    req.emit('data', raw.subarray(splitAt))
    req.emit('end')
    await expect(promise).resolves.toEqual({ msg: '中文🚀测试' })
  })

  it('readBody 超限时立刻调用 req.destroy() 并以 413 拒绝', async () => {
    const req = new EventEmitter()
    req.destroy = vi.fn()
    const promise = readBody(req, 16)
    req.emit('data', Buffer.alloc(10, 'a'))
    req.emit('data', Buffer.alloc(10, 'b'))
    await expect(promise).rejects.toMatchObject({ message: '请求体过大', httpStatus: 413 })
    expect(req.destroy).toHaveBeenCalledTimes(1)
  })

  it('wizard mask 在非 GitHub Actions 环境下静默，Actions 环境下按行打码', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.stubEnv('GITHUB_ACTIONS', '')
    mask('secret-local')
    expect(spy).not.toHaveBeenCalled()

    vi.stubEnv('GITHUB_ACTIONS', 'true')
    mask('s1\ns2')
    expect(spy.mock.calls).toEqual([['::add-mask::s1'], ['::add-mask::s2']])
  })
})

describe('Quick Tunnel 进程管理（waitForTunnel）', () => {
  function fakeChild() {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.signalCode = null
    child.pid = 12345
    child.kill = vi.fn((sig) => {
      child.signalCode = sig
      child.emit('exit', null, sig)
      return true
    })
    return child
  }

  it('跨 chunk 拆断的 trycloudflare.com 地址仍能完整匹配，stop() 杀子进程并清理临时目录', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tunnel-test-'))
    const child = fakeChild()
    const p = waitForTunnel(child, { tmpDir, timeoutMs: 5000, killGraceMs: 50 })
    child.stderr.write('2026 INF |  https://alpha-bravo-')
    child.stdout.write('unrelated stdout noise\n')
    child.stderr.write('charlie.trycloudflare.com  |\n')
    const tunnel = await p
    expect(tunnel.url).toBe('https://alpha-bravo-charlie.trycloudflare.com')
    expect(existsSync(tmpDir)).toBe(true)

    await tunnel.stop()
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(existsSync(tmpDir)).toBe(false)
  })

  it('child error 事件被安全捕获并清理临时目录', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tunnel-err-'))
    const child = fakeChild()
    child.pid = undefined
    const p = waitForTunnel(child, { tmpDir, timeoutMs: 5000, killGraceMs: 50 })
    child.emit('error', new Error('spawn ENOENT'))
    await expect(p).rejects.toThrow(/启动 cloudflared 失败：spawn ENOENT/)
    expect(existsSync(tmpDir)).toBe(false)
  })

  it('超时会杀掉子进程并清理临时目录', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tunnel-timeout-'))
    const child = fakeChild()
    const p = waitForTunnel(child, { tmpDir, timeoutMs: 40, killGraceMs: 50 })
    await expect(p).rejects.toThrow(/等待 trycloudflare 地址超时/)
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(existsSync(tmpDir)).toBe(false)
  })
})
