import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseCookies, readBody } from './http.mjs'
import { createProvision, recordOutput, recordStep, resultView } from './provision.mjs'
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
    expect(view).toMatchObject({ redeployed: false, adminTokenKept: false, buildsTokenExisting: false })
  })
})

describe('页面文件与认领', () => {
  const cleanups = []
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()()
  })

  async function start(opts = {}) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wizard-ui-'))
    await mkdir(path.join(dir, 'assets'))
    await writeFile(path.join(dir, 'index.html'), '<!doctype html><title>wizard</title>')
    await writeFile(path.join(dir, 'assets', 'index-abc.js'), 'console.log(1)')
    const ui = await loadUi(dir)
    const session = { id: 'sid123', cookie: null, onClaim() {} }
    const state = opts.state ?? createState({})
    const routes = opts.routes ?? {
      'GET /api/init': (_req, res) => res.end('{"ok":true}'),
      'POST /api/action': async (req, res) => {
        const body = await readBody(req)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, body }))
      },
    }
    const server = createWizardServer({ session, state, routes, getUi: () => ui, port: 0, getTunnelOrigin: opts.getTunnelOrigin })
    cleanups.push(async () => {
      server.close()
      await rm(dir, { recursive: true, force: true })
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
    expect((await fetch(`${base}/?sid=sid123`)).status).toBe(403)
    expect(await (await fetch(`${base}/api/init`)).json()).toMatchObject({ gate: 'locked' })
    expect(await (await fetch(`${base}/api/init`, { headers: { cookie: 'wizard_session=forged' } })).json()).toMatchObject({ gate: 'locked' })
  })

  it('HEAD 和预取（Sec-Purpose / Purpose）不会提前消耗 sid，真实 GET 仍能认领', async () => {
    const { base, session } = await start()
    for (const init of [{ method: 'HEAD' }, { headers: { 'sec-purpose': 'prefetch;prerender' } }, { headers: { purpose: 'prefetch' } }]) {
      expect((await fetch(`${base}/?sid=sid123`, init)).status).toBe(403)
      expect(session.cookie).toBeNull()
    }
    expect((await fetch(`${base}/?sid=sid123`)).status).toBe(200)
    expect(session.cookie).toBeTruthy()
  })

  it('HTTPS 反代（x-forwarded-proto）或 HTTPS 隧道下 Cookie 自动加 Secure', async () => {
    const s1 = await start()
    const c1 = await fetch(`${s1.base}/?sid=sid123`, { headers: { 'x-forwarded-proto': 'https' } })
    expect(c1.headers.get('set-cookie')).toContain('SameSite=Strict; Secure')

    const s2 = await start({ getTunnelOrigin: () => 'https://demo.trycloudflare.com' })
    const c2 = await fetch(`${s2.base}/?sid=sid123`)
    expect(c2.headers.get('set-cookie')).toContain('SameSite=Strict; Secure')
  })

  it('POST /api/* 校验 Origin 与 application/json，拦截跨端口本地表单 CSRF', async () => {
    const { base } = await start({ getTunnelOrigin: () => 'https://demo.trycloudflare.com' })
    const cookie = (await fetch(`${base}/?sid=sid123`)).headers.get('set-cookie').split(';')[0]

    const okTunnel = await fetch(`${base}/api/action`, {
      method: 'POST',
      headers: { cookie, origin: 'https://demo.trycloudflare.com', 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ hello: '世界' }),
    })
    expect(okTunnel.status).toBe(200)
    expect(await okTunnel.json()).toEqual({ ok: true, body: { hello: '世界' } })

    for (const origin of ['http://127.0.0.1:9999', 'https://evil.example', 'null']) {
      const res = await fetch(`${base}/api/action`, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: '{}' })
      expect(res.status).toBe(403)
    }
    for (const ct of ['application/x-www-form-urlencoded', 'text/plain', '']) {
      const headers = { cookie, origin: 'https://demo.trycloudflare.com', ...(ct ? { 'content-type': ct } : {}) }
      expect((await fetch(`${base}/api/action`, { method: 'POST', headers, body: 'a=1' })).status).toBe(415)
    }
  })

  it('畸形 URL 返回 400 且服务不崩溃；未认证的 403/404 扫描不刷新 lastActivity', async () => {
    const { base, port, state } = await start()
    state.lastActivity = 1000

    const rawResp = await new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => sock.write('GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'))
      let out = ''
      sock.on('data', (c) => (out += c.toString('utf8')))
      sock.on('end', () => resolve(out))
      sock.on('error', reject)
    })
    expect(rawResp).toMatch(/^HTTP\/1\.1 400 /)
    expect((await fetch(`${base}/nope.js`)).status).toBe(404)
    expect((await fetch(`${base}/api/init`)).status).toBe(403)
    expect((await fetch(`${base}/`, { headers: { cookie: 'bad=%E0%A4%A' } })).status).toBe(403)
    expect(state.lastActivity).toBe(1000)

    const claim = await fetch(`${base}/?sid=sid123`)
    expect(claim.status).toBe(200)
    expect(state.lastActivity).toBeGreaterThan(1000)
    const cookie = claim.headers.get('set-cookie').split(';')[0]
    state.lastActivity = 2000
    expect((await fetch(`${base}/api/init`, { headers: { cookie } })).status).toBe(200)
    expect(state.lastActivity).toBeGreaterThan(2000)
  })
})

describe('routes', () => {
  const accounts = [{ id: 'acc-a', name: 'Account A' }, { id: 'acc-b', name: 'Account B' }]
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function startRoute(routes, key, body) {
    const req = Object.assign(new EventEmitter(), { destroy: vi.fn() })
    const res = { status: 0, body: '', writeHead(s) { this.status = s }, end(b) { this.body = b } }
    const done = Promise.resolve(routes[key](req, res)).then(() => ({ status: res.status, body: res.body ? JSON.parse(res.body) : null }))
    return {
      done,
      send() {
        if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
        req.emit('end')
      },
    }
  }
  const callRoute = (routes, key, body) => { const r = startRoute(routes, key, body); r.send(); return r.done }

  function stubCfAccounts(onAccountCall) {
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.endsWith('/user/tokens/verify')) return Response.json({ success: true, result: { id: 'tok-id', status: 'active' } })
      if (url.includes('/accounts?')) return Response.json({ success: true, result: accounts })
      if (onAccountCall) await onAccountCall(url)
      return Response.json({ success: true, result: [] })
    }))
  }

  it('POST /api/complete 并发防重入：在途时第二次返回 409，失败后解锁允许重试', async () => {
    let releaseVerify
    let verifyCalls = 0
    const builds = {
      verifyBuildsToken: vi.fn(() => new Promise((resolve, reject) => { verifyCalls++; releaseVerify = { resolve, reject } })),
      setupTrigger: vi.fn(async () => {}),
    }
    const state = Object.assign(createState({}), {
      token: 'tok',
      accountId: 'acc',
      provision: {
        ok: true,
        done: true,
        result: { accountId: 'acc', workerName: 'qqbot', panelUrl: 'https://qqbot.x.workers.dev/', manifestUrl: 'https://qqbot.x.workers.dev/admin/build-manifest', buildToken: null, buildTokenReused: true, resources: {}, warnings: [] },
      },
      builds: { configured: true },
    })
    const routes = createRoutes({ env: {}, state, repoRoot: '/nonexistent', builds, scheduleExit: vi.fn() })

    const first = callRoute(routes, 'POST /api/complete', { buildsToken: 'bt-1' })
    await vi.waitFor(() => expect(verifyCalls).toBe(1))
    expect((await callRoute(routes, 'POST /api/complete', { buildsToken: 'bt-1' })).status).toBe(409)
    expect(verifyCalls).toBe(1)

    const failed = expect(first).rejects.toThrow('token invalid')
    releaseVerify.reject(new Error('token invalid'))
    await failed
    expect((await callRoute(routes, 'POST /api/complete', {})).status).toBe(200)
  })

  it('POST /api/verify 多账户可切换，重贴不带 accountId 重新提示选账户，并尊重不可变 defaultAccountId', async () => {
    stubCfAccounts()
    const state = createState({})
    const routes = createRoutes({ env: {}, state, repoRoot: '/nonexistent', builds: {}, scheduleExit: vi.fn() })

    expect(await callRoute(routes, 'POST /api/verify', { token: 'multi-tok' })).toMatchObject({ status: 400, body: { accounts } })
    expect(await callRoute(routes, 'POST /api/verify', { token: 'multi-tok', accountId: 'acc-a' })).toEqual({ status: 200, body: { ok: true, accountId: 'acc-a', accountName: 'Account A' } })
    expect(await callRoute(routes, 'POST /api/verify', { token: 'multi-tok', accountId: 'acc-b' })).toEqual({ status: 200, body: { ok: true, accountId: 'acc-b', accountName: 'Account B' } })
    expect(await callRoute(routes, 'POST /api/verify', { token: 'multi-tok' })).toMatchObject({ status: 400, body: { accounts } })
    expect(state.token).toBeNull()
    expect(state.accountId).toBeNull()

    const env = { BOOT_ACCOUNT_ID: 'acc-a' }
    const defaultRoutes = createRoutes({ env, state: createState(env), repoRoot: '/nonexistent', builds: {}, scheduleExit: vi.fn() })
    expect(await callRoute(defaultRoutes, 'POST /api/verify', { token: 'multi-tok' })).toMatchObject({ status: 200, body: { accountId: 'acc-a' } })
    expect(await callRoute(defaultRoutes, 'POST /api/verify', { token: 'multi-tok', accountId: 'acc-b' })).toMatchObject({ status: 200, body: { accountId: 'acc-b' } })
    expect(await callRoute(defaultRoutes, 'POST /api/verify', { token: 'multi-tok' })).toMatchObject({ status: 200, body: { accountId: 'acc-a' } })
  })

  it('POST /api/verify 并发乱序返回时，旧请求被 409 丢弃且不覆盖最新账户', async () => {
    let paused = false
    let markEntered
    let releaseAccA
    const accAEntered = new Promise((r) => { markEntered = r })
    stubCfAccounts(async (url) => {
      if (!paused && url.includes('/accounts/acc-a/')) {
        paused = true
        markEntered()
        await new Promise((r) => { releaseAccA = r })
      }
    })

    const state = createState({})
    const routes = createRoutes({ env: {}, state, repoRoot: '/nonexistent', builds: {}, scheduleExit: vi.fn() })
    try {
      const reqA = callRoute(routes, 'POST /api/verify', { token: 'multi-tok', accountId: 'acc-a' })
      await accAEntered
      expect((await callRoute(routes, 'POST /api/verify', { token: 'multi-tok', accountId: 'acc-b' })).status).toBe(200)
      expect(state.accountId).toBe('acc-b')

      releaseAccA()
      expect((await reqA).status).toBe(409)
      expect(state).toMatchObject({ accountId: 'acc-b', token: 'multi-tok' })
    } finally {
      releaseAccA?.()
    }
  })

  it('POST /api/provision 并发进入 readBody 时仅启动一次部署，且清空 workerName 恢复不可变默认值', async () => {
    let cfCalls = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      cfCalls++
      return Response.json({ success: false, errors: [{ code: 1000, message: 'mock stop' }] }, { status: 400 })
    }))
    const env = { BOOT_WORKER_NAME: 'custom-default' }
    const state = Object.assign(createState(env), { token: 'tok-1', accountId: 'acc-a' })
    const routes = createRoutes({ env, state, repoRoot: '/nonexistent', builds: {}, scheduleExit: vi.fn() })

    try {
      const p1 = startRoute(routes, 'POST /api/provision', { workerName: 'mybot', adminToken: 'secret-123456' })
      const p2 = startRoute(routes, 'POST /api/provision', { workerName: 'mybot', adminToken: 'secret-123456' })
      const vLate = startRoute(routes, 'POST /api/verify', { token: 'other-tok' })
      p1.send(); p2.send(); vLate.send()
      const [r1, r2, rv] = await Promise.all([p1.done, p2.done, vLate.done])

      expect([r1.status, r2.status].sort()).toEqual([200, 409])
      expect(rv.status).toBe(409)
      expect(state).toMatchObject({ token: 'tok-1', workerName: 'mybot' })
      await vi.waitFor(() => expect(state.provision?.done).toBe(true))
      expect(cfCalls).toBe(1)

      expect((await callRoute(routes, 'GET /api/init')).body.defaults.workerName).toBe('custom-default')
      expect((await callRoute(routes, 'POST /api/provision', { workerName: '', adminToken: 'secret-123456' })).status).toBe(200)
      expect(state.workerName).toBe('custom-default')
      await vi.waitFor(() => expect(state.provision?.done).toBe(true))
    } finally {
      if (state.provision && !state.provision.done) await vi.waitFor(() => expect(state.provision?.done).toBe(true)).catch(() => {})
    }
  })
})

describe('HTTP 工具（parseCookies / readBody）', () => {
  it('parseCookies 遇到坏 % 编码不抛异常，仍能解析旁边的合法 Cookie', () => {
    expect(parseCookies({ headers: { cookie: 'bad=%E0%A4%A; wizard_session=ok123' } })).toEqual({
      bad: '%E0%A4%A',
      wizard_session: 'ok123',
    })
  })

  it('readBody 拼接 Buffer 不破坏跨 chunk 的多字节 UTF-8 字符', async () => {
    const req = Object.assign(new EventEmitter(), { destroy: vi.fn() })
    const promise = readBody(req)
    const raw = Buffer.from(JSON.stringify({ msg: '中文🚀测试' }), 'utf8')
    const splitAt = raw.indexOf(0xe4) + 1
    req.emit('data', raw.subarray(0, splitAt))
    req.emit('data', raw.subarray(splitAt))
    req.emit('end')
    await expect(promise).resolves.toEqual({ msg: '中文🚀测试' })
  })

  it('readBody 超限时立刻调用 req.destroy() 并以 413 拒绝', async () => {
    const req = Object.assign(new EventEmitter(), { destroy: vi.fn() })
    const promise = readBody(req, 16)
    req.emit('data', Buffer.alloc(10, 'a'))
    req.emit('data', Buffer.alloc(10, 'b'))
    await expect(promise).rejects.toMatchObject({ httpStatus: 413 })
    expect(req.destroy).toHaveBeenCalledTimes(1)
  })
})

describe('Quick Tunnel 进程管理（waitForTunnel）', () => {
  function fakeChild() {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, pid: 12345 })
    child.kill = vi.fn((sig) => { child.signalCode = sig; child.emit('exit', null, sig); return true })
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
    const child = Object.assign(fakeChild(), { pid: undefined })
    const p = waitForTunnel(child, { tmpDir, timeoutMs: 5000, killGraceMs: 50 })
    child.emit('error', new Error('spawn ENOENT'))
    await expect(p).rejects.toThrow(/spawn ENOENT/)
    expect(existsSync(tmpDir)).toBe(false)
  })

  it('超时会杀掉子进程并清理临时目录', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tunnel-timeout-'))
    const child = fakeChild()
    const p = waitForTunnel(child, { tmpDir, timeoutMs: 40, killGraceMs: 50 })
    await expect(p).rejects.toThrow(/超时/)
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(existsSync(tmpDir)).toBe(false)
  })
})
