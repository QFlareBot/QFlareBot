import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CliCommandError,
  detectLocalGitSourceWithWarnings,
  parseGitHubRemote,
  QFlareBotClient,
  RemoteApiError,
  type InstallRecord,
} from './client.js'
import { readCredentials, resolveCredentialsPath, upsertCredentialProfile } from './credentials.js'
import { extractSubcommand, hasJsonFlag, runRemoteCommand } from './remote.js'

interface RecordedReq {
  method: string
  url: string
  headers: Record<string, string>
  rawBody: string | undefined
  body: unknown
}

function mockFetch(
  handler: (req: RecordedReq) => { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>,
) {
  const calls: RecordedReq[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const headers: Record<string, string> = {}
    if (init?.headers && typeof init.headers === 'object') {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v
      }
    }
    const rawBody = typeof init?.body === 'string' ? init.body : undefined
    const body = rawBody ? (JSON.parse(rawBody) as unknown) : undefined
    const rec: RecordedReq = { method, url, headers, rawBody, body }
    calls.push(rec)
    const out = await handler(rec)
    return new Response(JSON.stringify(out.body), {
      status: out.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return { calls, fetchImpl }
}

function makeBuildRecord(overrides: Partial<InstallRecord> = {}): InstallRecord {
  return {
    id: 'i-1',
    action: 'build',
    name: null,
    source: null,
    manifestHash: 'h',
    buildUuid: 'b-1',
    cfStatus: 'success',
    status: 'ok',
    commitHash: 'abcdef123456',
    error: null,
    ts: Date.now(),
    ...overrides,
  }
}

function makeIO(client: QFlareBotClient, extra: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: {
      client,
      ...extra,
      log: (line: string) => out.push(line),
      error: (line: string) => err.push(line),
    },
  }
}

describe('Git 远端解析与命令行标志扫描', () => {
  it('parseGitHubRemote 支持 SSH、HTTPS、www.github.com 并拒绝非 GitHub 远端', () => {
    expect(parseGitHubRemote('git@github.com:QFlareBot/qflarebot-plugin-foo.git')).toEqual({
      owner: 'QFlareBot',
      repo: 'qflarebot-plugin-foo',
    })
    expect(parseGitHubRemote('https://github.com/me/my-plugin.git')).toEqual({ owner: 'me', repo: 'my-plugin' })
    expect(parseGitHubRemote('https://www.github.com/me/my-plugin')).toEqual({ owner: 'me', repo: 'my-plugin' })
    expect(parseGitHubRemote('https://gitlab.com/me/my-plugin.git')).toBeNull()
  })

  it('extractSubcommand 支持全局选项前置（含 --profile），hasJsonFlag 忽略 -- 之后及字符串选项值中的 --json', () => {
    expect(extractSubcommand(['--url', 'https://bot.test', '--profile', 'prod', '--json', 'status'])).toEqual({
      command: 'status',
      rest: ['--url', 'https://bot.test', '--profile', 'prod', '--json'],
    })
    expect(hasJsonFlag(['status', '--json'])).toBe(true)
    expect(hasJsonFlag(['--json', 'status'])).toBe(true)
    expect(hasJsonFlag(['--profile', '--json', 'status'])).toBe(false)
    expect(hasJsonFlag(['status', '--plugin', '--json'])).toBe(false)
    expect(hasJsonFlag(['status', '--plugin', 'hello', '--json'])).toBe(true)
    expect(hasJsonFlag(['debug', '--', '--json'])).toBe(false)
    expect(hasJsonFlag(['settings', '--deny-reply', '--json'])).toBe(false)
  })
})

describe('QFlareBotClient 请求、错误与构建轮询', () => {
  it('携带 Bearer 与 Cloudflare Access 头并结构化抛出 RemoteApiError', async () => {
    const { calls, fetchImpl } = mockFetch(() => ({
      status: 403,
      body: { ok: false, error: '权限不足', code: 'insufficient_scope', requiredScopes: ['plugins:write'] },
    }))
    const client = new QFlareBotClient({
      baseUrl: 'https://bot.example.com/',
      token: 'qfb_test_token_123456',
      cfAccessClientId: 'id-1',
      cfAccessClientSecret: 'sec-1',
      fetchImpl,
    })

    await expect(client.installPlugin('me/foo')).rejects.toMatchObject({
      name: 'RemoteApiError',
      status: 403,
      code: 'insufficient_scope',
      requiredScopes: ['plugins:write'],
    })
    expect(calls[0]!.url).toBe('https://bot.example.com/admin/manifest/plugins')
    expect(calls[0]!.headers['authorization']).toBe('Bearer qfb_test_token_123456')
    expect(calls[0]!.headers['cf-access-client-id']).toBe('id-1')
    expect(calls[0]!.headers['cf-access-client-secret']).toBe('sec-1')
  })

  it('waitForBuild 识别 /healthz?plugins=1 的 HTTP 503 插件加载失败，并在探测网络故障时附带 healthWarning', async () => {
    const client503 = new QFlareBotClient({
      baseUrl: 'https://bot.test',
      token: 'qfb_tok',
      fetchImpl: mockFetch((req) => {
        if (req.url.endsWith('/admin/builds')) {
          return { body: { ok: true, builds: [makeBuildRecord({ buildUuid: 'b-503' })] } }
        }
        return {
          status: 503,
          body: {
            ok: false,
            runtime: '0.9.1',
            projection: 'p1',
            plugins: 2,
            pluginErrors: [{ name: 'bad', message: 'ReferenceError: window is not defined' }],
          },
        }
      }).fetchImpl,
    })
    const res503 = await client503.waitForBuild('b-503', { pollIntervalMs: 1, timeoutMs: 2000 })
    expect(res503.ok).toBe(false)
    expect(res503.pluginErrors).toEqual([{ name: 'bad', error: 'ReferenceError: window is not defined' }])

    const clientNetErr = new QFlareBotClient({
      baseUrl: 'https://bot.test',
      token: 'qfb_tok',
      fetchImpl: mockFetch((req) => {
        if (req.url.endsWith('/admin/builds')) {
          return { body: { ok: true, builds: [makeBuildRecord({ buildUuid: 'b-net' })] } }
        }
        return { status: 502, body: { ok: false, error: 'Bad Gateway' } }
      }).fetchImpl,
    })
    const resNet = await clientNetErr.waitForBuild('b-net', { pollIntervalMs: 1, timeoutMs: 2000 })
    expect(resNet.ok).toBe(true)
    expect(resNet.healthWarning).toContain('/healthz?plugins=1')

    const { io, out, err } = makeIO(clientNetErr)
    expect(await runRemoteCommand('builds', ['wait', 'b-net'], io)).toBe(0)
    expect(out.join('\n')).toContain('健康状态未知')
    expect(out.join('\n')).not.toContain('已通过健康检查')
    expect(err.join('\n')).toContain('探测失败')
  })

  it('waitForBuild 容忍 2 次偶发 5xx、401 立即中止、连续 3 次 syncError 快速失败并回查 buildError', async () => {
    let poll = 0
    const clientRetry = new QFlareBotClient({
      baseUrl: 'https://bot.test',
      token: 'qfb_tok',
      fetchImpl: mockFetch((req) => {
        if (req.url.endsWith('/admin/builds')) {
          poll++
          if (poll <= 2) return { status: 502, body: { ok: false, error: 'Bad Gateway' } }
          return { body: { ok: true, builds: [makeBuildRecord({ buildUuid: 'b-retry', commitHash: 'deadbeef' })] } }
        }
        return { body: { ok: true, runtime: '0.9.1', projection: 'p1', plugins: 1, pluginErrors: [] } }
      }).fetchImpl,
    })
    const okRes = await clientRetry.waitForBuild('b-retry', { pollIntervalMs: 1, timeoutMs: 2000 })
    expect(okRes.ok).toBe(true)
    expect(poll).toBe(3)

    let authCalls = 0
    const client401 = new QFlareBotClient({
      baseUrl: 'https://bot.test',
      token: 'qfb_bad',
      fetchImpl: mockFetch(() => {
        authCalls++
        return { status: 401, body: { ok: false, error: '未授权' } }
      }).fetchImpl,
    })
    await expect(client401.waitForBuild('b-401', { pollIntervalMs: 1, timeoutMs: 2000 })).rejects.toMatchObject({ status: 401 })
    expect(authCalls).toBe(1)

    const clientSync = new QFlareBotClient({
      baseUrl: 'https://bot.test',
      token: 'qfb_tok',
      fetchImpl: mockFetch(() => ({ body: { ok: true, builds: [], syncError: '未配置 CF_BUILDS_TOKEN' } })).fetchImpl,
    })
    const syncRes = await clientSync.waitForBuild('b-stuck', { pollIntervalMs: 1, timeoutMs: 5000 })
    expect(syncRes).toMatchObject({ ok: false, status: 'failed', error: expect.stringContaining('未配置 CF_BUILDS_TOKEN') })

    const clientFail = new QFlareBotClient({
      baseUrl: 'https://bot.test',
      token: 'qfb_tok',
      fetchImpl: mockFetch((req) => {
        if (req.url.endsWith('/admin/builds')) {
          return {
            body: {
              ok: true,
              builds: [makeBuildRecord({ buildUuid: 'b-fail', status: 'failed', cfStatus: 'failure', commitHash: null })],
            },
          }
        }
        return {
          body: {
            ok: true,
            hash: 'h',
            liveHash: null,
            inSync: false,
            building: false,
            plugins: [{ name: 'broken', version: '1.0.0', source: 'git:a/b@1', state: 'not_deployed', buildError: 'esbuild syntax error', live: null }],
            removing: [],
          },
        }
      }).fetchImpl,
    })
    const failRes = await clientFail.waitForBuild('b-fail', { pollIntervalMs: 1, timeoutMs: 2000 })
    expect(failRes.ok).toBe(false)
    expect(failRes.pluginErrors).toEqual([{ name: 'broken', error: 'esbuild syntax error' }])
  })
})

describe('插件生命周期 CLI 命令（install / update / uninstall / builds）', () => {
  it('install --wait 端到端安装、轮询构建并通过 /healthz?plugins=1；触发构建失败返回退出码 1', async () => {
    let buildPoll = 0
    const { calls, fetchImpl } = mockFetch((req) => {
      if (req.method === 'POST' && req.url.endsWith('/admin/manifest/plugins')) {
        return {
          body: {
            ok: true,
            plugin: { name: 'hello', version: '1.0.0', source: 'git:me/hello@1111111111111111111111111111111111111111' },
            build: { buildUuid: 'b-install' },
          },
        }
      }
      if (req.method === 'GET' && req.url.endsWith('/admin/builds')) {
        buildPoll++
        return {
          body: {
            ok: true,
            builds: [
              makeBuildRecord({
                buildUuid: 'b-install',
                status: buildPoll < 2 ? 'building' : 'ok',
                cfStatus: buildPoll < 2 ? 'running' : 'success',
              }),
            ],
          },
        }
      }
      if (req.method === 'GET' && req.url.endsWith('/healthz?plugins=1')) {
        return { body: { ok: true, runtime: '0.9.1', projection: 'p1', plugins: 3, pluginErrors: [] } }
      }
      return { status: 404, body: { ok: false, error: 'Not Found' } }
    })

    const client = new QFlareBotClient({ baseUrl: 'https://bot.test', token: 'qfb_tok', fetchImpl })
    // 加速轮询间隔以便单元测试瞬时完成
    const origWait = client.waitForBuild.bind(client)
    client.waitForBuild = (uuid, opts) => origWait(uuid, { ...opts, pollIntervalMs: 1 })
    const { out, io } = makeIO(client)

    const code = await runRemoteCommand('install', ['me/hello', '--wait'], io)
    expect(code).toBe(0)
    expect(calls[0]!.body).toEqual({ source: 'me/hello' })
    expect(calls.some((c) => c.url.endsWith('/healthz?plugins=1'))).toBe(true)
    expect(out.join('\n')).toContain('已安装 hello@1.0.0')
    expect(out.join('\n')).toContain('构建成功并已通过健康检查')

    // 触发构建即失败时，--wait --json 返回退出码 1
    const failClient = new QFlareBotClient({
      baseUrl: 'https://bot.test',
      token: 'qfb_tok',
      fetchImpl: mockFetch(() => ({
        body: {
          ok: true,
          plugin: { name: 'hello', version: '1.0.0', source: 'git:me/hello@1111111' },
          build: { error: 'Builds API 403' },
        },
      })).fetchImpl,
    })
    const { io: failIo } = makeIO(failClient)
    expect(await runRemoteCommand('install', ['me/hello', '--wait', '--json'], failIo)).toBe(1)
  })

  it('按子命令隔离选项：拒绝 update/uninstall --dry-run 且不发送任何请求', async () => {
    const { calls, fetchImpl } = mockFetch(() => ({ body: { ok: true } }))
    const { io } = makeIO(new QFlareBotClient({ baseUrl: 'https://bot.test', token: 'qfb_tok', fetchImpl }))

    await expect(runRemoteCommand('update', ['hello', '--dry-run'], io)).rejects.toThrow(/--dry-run/)
    await expect(runRemoteCommand('uninstall', ['hello', '--dry-run'], io)).rejects.toThrow(/--dry-run/)
    expect(calls).toHaveLength(0)
  })

  it('update 打印服务端 warnings；uninstall --purge --no-build 发送正确查询串；builds wait 输出 JSON', async () => {
    const { calls, fetchImpl } = mockFetch((req) => {
      if (req.url.endsWith('/admin/manifest/plugins/hello/update')) {
        return {
          body: {
            ok: true,
            latestSource: 'git:me/hello@2222222',
            warnings: ['新版本申请了额外权限'],
            build: { skipped: true, reason: '暂不构建' },
          },
        }
      }
      if (req.url.endsWith('/admin/manifest/plugins/hello?purge=true&build=false') && req.method === 'DELETE') {
        return {
          body: {
            ok: true,
            removed: { name: 'hello', version: '1.0.0', source: 'git:me/hello@1111111' },
            build: { skipped: true, reason: '暂不构建' },
          },
        }
      }
      if (req.url.endsWith('/admin/builds')) {
        return { body: { ok: true, builds: [makeBuildRecord({ buildUuid: 'b-wait', commitHash: 'deadbeef' })] } }
      }
      if (req.url.endsWith('/healthz?plugins=1')) {
        return { body: { ok: true, runtime: '0.9.1', projection: 'p1', plugins: 1, pluginErrors: [] } }
      }
      return { status: 404, body: { ok: false, error: `unexpected ${req.url}` } }
    })

    const client = new QFlareBotClient({ baseUrl: 'https://bot.test', token: 'qfb_tok', fetchImpl })
    const { out, io } = makeIO(client)

    expect(await runRemoteCommand('update', ['hello'], io)).toBe(0)
    expect(out.join('\n')).toContain('新版本申请了额外权限')

    expect(await runRemoteCommand('uninstall', ['hello', '--purge', '--no-build'], io)).toBe(0)
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/admin/manifest/plugins/hello?purge=true&build=false'))).toBe(true)
    expect(out.join('\n')).toContain('已卸载 hello（同时清理数据）')

    const { out: waitOut, io: waitIo } = makeIO(client)
    expect(await runRemoteCommand('builds', ['wait', 'b-wait', '--timeout', '5', '--json'], waitIo)).toBe(0)
    expect(JSON.parse(waitOut.join('\n'))).toMatchObject({ ok: true, status: 'ok', commitHash: 'deadbeef' })
  })

  it('detectLocalGitSourceWithWarnings 兼容 symlink 子目录与脏工作区/未推送提醒，且 install . 失败时保留告警', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'qfb-cli-git-'))
    try {
      const repoDir = path.join(tmp, 'real-repo')
      const subDir = path.join(repoDir, 'plugins', 'demo')
      const linkRepo = path.join(tmp, 'link-repo')
      mkdirSync(subDir, { recursive: true })
      const git = (...args: string[]) =>
        execFileSync('git', args, {
          cwd: repoDir,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Tester',
            GIT_AUTHOR_EMAIL: 't@example.com',
            GIT_COMMITTER_NAME: 'Tester',
            GIT_COMMITTER_EMAIL: 't@example.com',
          },
        })
      git('init', '-b', 'main')
      git('remote', 'add', 'origin', 'https://github.com/me/my-monorepo.git')
      writeFileSync(path.join(subDir, 'manifest.json'), '{}')
      git('add', '.')
      git('commit', '-m', 'init')
      const sha = git('rev-parse', 'HEAD').toString('utf8').trim()
      writeFileSync(path.join(subDir, 'dirty.txt'), 'uncommitted')
      symlinkSync(repoDir, linkRepo)

      const linkedSub = path.join(linkRepo, 'plugins', 'demo')
      const detected = detectLocalGitSourceWithWarnings(linkedSub)
      expect(detected.source).toBe(`git:me/my-monorepo@${sha}#plugins/demo`)
      expect(detected.warnings.some((w) => w.includes('未提交改动'))).toBe(true)
      expect(detected.warnings.some((w) => w.includes('尚未出现在任何远端跟踪分支'))).toBe(true)

      const client = new QFlareBotClient({
        baseUrl: 'https://bot.test',
        token: 'qfb_tok',
        fetchImpl: mockFetch(() => ({ status: 400, body: { ok: false, error: 'GitHub 找不到该 commit' } })).fetchImpl,
      })

      const { err, io } = makeIO(client, { cwd: linkedSub })
      await expect(runRemoteCommand('install', ['.'], io)).rejects.toBeInstanceOf(CliCommandError)
      expect(err.some((l) => l.includes('尚未出现在任何远端跟踪分支'))).toBe(true)

      const { io: jsonIo } = makeIO(client, { cwd: linkedSub })
      await expect(runRemoteCommand('install', ['.', '--json'], jsonIo)).rejects.toMatchObject({
        name: 'CliCommandError',
        localWarnings: expect.arrayContaining([expect.stringContaining('未提交改动')]),
        cause: expect.objectContaining({ name: 'RemoteApiError', status: 400 }),
      })
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('调试与运维 CLI 命令（debug / cron / tool / route / plugin / storage / settings / logs / healthz）', () => {
  it('debug 按序号穿插普通回复，并保留交错分片的到达顺序', async () => {
    const { fetchImpl } = mockFetch(() => ({
      body: {
        ok: true, session: { event: 'qq.c2c.message', scene: 'c2c' }, durationMs: 1,
        matched: [], denied: [], errors: [],
        outbox: [{ target: { scene: 'c2c', id: 'U' }, message: '接着', options: { msgSeq: 2 } }],
        streams: [
          { msgSeq: 1, index: 0, content: 'A1', final: false },
          { msgSeq: 3, index: 0, content: 'B1', final: false },
          { msgSeq: 3, index: 1, content: 'B2', final: true },
          { msgSeq: 1, index: 1, content: 'A2', final: true },
        ],
      },
    }))
    const { out, io } = makeIO(new QFlareBotClient({ baseUrl: 'https://bot.test', token: 'test', fetchImpl }))
    expect(await runRemoteCommand('debug', ['/chat', '--scene', 'c2c'], io)).toBe(0)
    expect(out.join('\n')).toMatch(/A1.*接着.*B1.*B2.*A2/s)
  })

  it('单聊只有流式分片时显示回复，兼容没有 msgSeq 的旧响应', async () => {
    const { fetchImpl } = mockFetch(() => ({
      body: {
        ok: true, session: { event: 'qq.c2c.message', scene: 'c2c' }, durationMs: 1,
        matched: [], denied: [], errors: [], outbox: [],
        streams: [{ index: 0, content: '早上', final: false }, { index: 1, content: '好！', final: true }],
      },
    }))
    const { out, io } = makeIO(new QFlareBotClient({ baseUrl: 'https://bot.test', token: 'test', fetchImpl }))
    expect(await runRemoteCommand('debug', ['/chat', '--scene', 'c2c'], io)).toBe(0)
    expect(out.join('\n')).toContain('流式回复：早上好！')
    expect(out.join('\n')).not.toContain('回复：无')
  })

  it('debug 正确构造载荷、支持环境变量默认 ID、数字 --interaction 并在 errors 非空时返回退出码 1', async () => {
    let returnErr = false
    const { calls, fetchImpl } = mockFetch(() => ({
      body: {
        ok: true,
        durationMs: 7,
        session: { event: 'qq.group.message', scene: 'group', targetId: 'g1', userId: 'u1' },
        matched: [{ plugin: 'hello', kind: 'command', name: 'hi' }],
        denied: [],
        errors: returnErr ? [{ plugin: 'hello', stage: 'command:boom', message: 'boom' }] : [],
        outbox: [{ target: { scene: 'group', id: 'g1' }, message: '你好！' }],
        acks: [],
        recalls: [],
        streams: [],
        apiCalls: [{ method: 'group.info' }],
        logs: [{ ts: 1, level: 'info', scope: 'plugin:hello', message: 'handled' }],
      },
    }))

    const client = new QFlareBotClient({ baseUrl: 'https://bot.test', token: 'qfb_tok', fetchImpl })
    const { out, io } = makeIO(client, { env: { QFLAREBOT_DEBUG_TARGET: 'env-grp', QFLAREBOT_DEBUG_USER: 'env-usr' } })

    const code1 = await runRemoteCommand(
      'debug',
      ['/hi', '--scene', 'group', '--target', 'g1', '--user', 'u1', '--role', 'admin', '--admin', '--no-at', '--quote', '前文', '--mention', 'u2'],
      io,
    )
    expect(code1).toBe(0)
    expect(calls[0]!.body).toEqual({
      scene: 'group',
      targetId: 'g1',
      userId: 'u1',
      memberRole: 'admin',
      asBotAdmin: true,
      atMe: false,
      content: '/hi',
      quote: { content: '前文' },
      mentions: [{ id: 'u2' }],
    })
    expect(out.join('\n')).toContain('你好！')
    expect(out.join('\n')).toContain('ctx.api 干跑拦截')

    returnErr = true
    const code2 = await runRemoteCommand('debug', ['--interaction', '13', '--button', 'b1', '--json'], io)
    expect(code2).toBe(1)
    expect(calls[1]!.body).toMatchObject({ targetId: 'env-grp', userId: 'env-usr', interactionType: 13, buttonId: 'b1' })
  })

  it('cron 支持 --at 与 --force，并在 prepare 失败时向 stderr 打印错误且返回退出码 1', async () => {
    let failPrepare = false
    const { calls, fetchImpl } = mockFetch(() => ({
      body: failPrepare
        ? {
            ok: false,
            plugin: 'hello',
            scheduledAt: 1,
            durationMs: 2,
            jobs: [],
            errors: [{ job: '', stage: 'prepare', message: 'onBoot failed' }],
            outbox: [],
            apiCalls: [],
            logs: [],
          }
        : {
            ok: true,
            plugin: 'hello',
            scheduledAt: 1700000000000,
            durationMs: 4,
            jobs: [{ name: 'daily', ok: true, durationMs: 4 }],
            errors: [],
            outbox: [],
            apiCalls: [],
            logs: [],
          },
    }))
    const { err, io } = makeIO(new QFlareBotClient({ baseUrl: 'https://bot.test', token: 'qfb_tok', fetchImpl }))

    expect(await runRemoteCommand('cron', ['hello', 'daily', '--at', '2026-12-12T08:00:00Z', '--force'], io)).toBe(0)
    expect(calls[0]!.body).toEqual({ plugin: 'hello', job: 'daily', scheduledAt: '2026-12-12T08:00:00Z', force: true })

    failPrepare = true
    expect(await runRemoteCommand('cron', ['hello'], io)).toBe(1)
    expect(err.join('\n')).toContain('onBoot failed')
  })

  it('tool call 与 plugin config --merge（保留 writeOnly 密钥占位符）构造正确请求体', async () => {
    const { calls, fetchImpl } = mockFetch((req) => {
      if (req.url.endsWith('/admin/tools/hello.sum/call')) {
        return {
          body: {
            ok: true,
            tool: { id: 'hello.sum', owner: 'hello', revision: 'r1' },
            durationMs: 3,
            result: { status: 'success', output: { total: 3 } },
            outbox: [],
            apiCalls: [],
            logs: [],
          },
        }
      }
      if (req.url.endsWith('/admin/status')) {
        return {
          body: {
            ok: true,
            runtime: '0.9.1',
            snapshot: { revision: 1, safeMode: false },
            bot: null,
            plugins: [
              {
                name: 'hello',
                version: '1.0.0',
                enabled: true,
                priority: 0,
                groups: null,
                config: { apiKey: '__qflare_secret__:set', greeting: 'old' },
                error: null,
              },
            ],
          },
        }
      }
      if (req.url.endsWith('/admin/plugins/hello') && req.method === 'PATCH') {
        return { body: { ok: true, plugin: 'hello', revision: 3 } }
      }
      return { status: 404, body: { ok: false, error: 'Not Found' } }
    })
    const { io } = makeIO(new QFlareBotClient({ baseUrl: 'https://bot.test', token: 'qfb_tok', fetchImpl }))

    expect(await runRemoteCommand('tool', ['call', 'hello.sum', '--input', '{"a":1,"b":2}', '--admin', '--json'], io)).toBe(0)
    expect(calls[0]!.body).toEqual({ input: { a: 1, b: 2 }, actor: { isBotAdmin: true } })

    expect(await runRemoteCommand('plugin', ['config', 'hello', '{"greeting":"new"}', '--merge', '--priority', '5'], io)).toBe(0)
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
      config: { apiKey: '__qflare_secret__:set', greeting: 'new' },
      priority: 5,
    })
  })

  it('route 合并已有 query 与重复键（无双 ?）并把 JSON 字符串 --body 序列化为合法 JSON', async () => {
    const { calls, fetchImpl } = mockFetch(() => ({ body: { ok: true } }))
    const { out, io } = makeIO(new QFlareBotClient({ baseUrl: 'https://bot.test', token: 'qfb_tok', fetchImpl }))

    expect(
      await runRemoteCommand(
        'route',
        ['GET', 'hello', '/api/items?page=1', '--query', 'limit=10', '--query', 'tag=a', '--query', 'tag=b'],
        io,
      ),
    ).toBe(0)
    expect(calls[0]!.url).toBe('https://bot.test/p/hello/api/items?page=1&limit=10&tag=a&tag=b')
    expect(out[0]).toContain('HTTP 200')

    expect(await runRemoteCommand('route', ['POST', 'hello', '/api/echo', '--body', '"hello"', '--json'], io)).toBe(0)
    expect(calls[1]!.rawBody).toBe('"hello"')
  })

  it('healthz、storage purge --all、settings 与 logs 遵循真实后端响应结构并正确格式化文本输出', async () => {
    let orphanBatch = 0
    const { calls, fetchImpl } = mockFetch((req) => {
      if (req.url.endsWith('/healthz?plugins=1')) {
        return {
          status: 503,
          body: { ok: false, runtime: '0.9.1', projection: 'p1', plugins: 1, pluginErrors: [{ name: 'x', message: 'boom' }] },
        }
      }
      if (req.url.endsWith('/admin/storage/orphans/hello') && req.method === 'DELETE') {
        orphanBatch++
        return { body: { ok: true, plugin: 'hello', done: orphanBatch >= 2, kvRemaining: orphanBatch >= 2 ? 0 : 10 } }
      }
      if (req.url.endsWith('/admin/snapshot') && req.method === 'PATCH') {
        return { body: { ok: true, snapshot: { revision: 9, safeMode: true } } }
      }
      if (req.url.includes('/admin/logs')) {
        return { body: { ok: true, available: false, reason: 'no-token', message: '未配置 CF_LOGS_TOKEN', events: [] } }
      }
      return { status: 404, body: { ok: false, error: `unexpected ${req.url}` } }
    })

    const { out, err, io } = makeIO(new QFlareBotClient({ baseUrl: 'https://bot.test', token: 'qfb_tok', fetchImpl }))

    expect(await runRemoteCommand('healthz', ['--plugins'], io)).toBe(1)
    expect(out.join('\n')).toContain('健康检查：异常')
    expect(err.join('\n')).toContain('x：boom')

    expect(await runRemoteCommand('storage', ['purge', 'hello', '--all'], io)).toBe(0)
    expect(orphanBatch).toBe(2)
    expect(out.join('\n')).toContain('完成：是')

    expect(await runRemoteCommand('settings', ['--safe-mode', 'true'], io)).toBe(0)
    expect(calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/admin/snapshot'))?.body).toEqual({ safeMode: true })
    expect(out.join('\n')).toContain('revision 9')

    expect(await runRemoteCommand('logs', [], io)).toBe(1)
    expect(err.join('\n')).toContain('Workers Logs 不可用：未配置 CF_LOGS_TOKEN')
  })

  function makeStatusMock(managedOverride?: () => { status?: number; body: unknown }) {
    return mockFetch((req) => {
      if (req.url.endsWith('/admin/status')) {
        return {
          body: {
            ok: true,
            runtime: '0.9.1',
            projection: 'p1',
            snapshot: { revision: 4, safeMode: false },
            bot: { appId: '100', name: 'Bot' },
            stats: { dispatched: 12 },
            services: [],
            plugins: [
              {
                name: 'hello',
                version: '1.2.0',
                enabled: true,
                priority: 10,
                groups: null,
                config: { secret: '__qflare_secret__:set' },
                defaultConfig: { greeting: 'hi' },
                configSchema: { type: 'object', properties: { greeting: { type: 'string' } } },
                commands: [{ name: 'hi', description: 'greet' }],
                events: ['qq.group.message'],
                buttons: ['ok'],
                cron: [{ name: 'daily', schedule: '0 0 * * *' }],
                routes: [{ method: 'GET', path: '/ping' }],
                ui: { entry: 'index.html' },
                installed: true,
                removing: false,
                origin: { from: 'd1', source: 'git:me/hello@abc' },
                error: null,
              },
              {
                name: 'plain',
                version: '0.1.0',
                enabled: false,
                priority: 0,
                groups: null,
                config: {},
                installed: false,
                removing: false,
                origin: null,
                error: 'boot failed',
              },
              {
                name: 'old-plugin',
                version: '0.1.0',
                enabled: true,
                priority: 0,
                groups: null,
                config: {},
                installed: true,
                removing: true,
                origin: { from: 'd1', source: 'git:me/old@000' },
                error: null,
              },
            ],
          },
        }
      }
      if (req.url.endsWith('/admin/manifest/plugins')) {
        if (managedOverride) return managedOverride()
        return {
          body: {
            ok: true,
            hash: 'h2',
            liveHash: 'h1',
            inSync: false,
            building: true,
            plugins: [
              {
                name: 'hello',
                version: '1.2.0',
                source: 'git:me/hello@abc',
                state: 'deployed',
                buildError: null,
                live: { version: '1.2.0', source: 'git:me/hello@abc', from: 'd1' },
                manifest: { name: 'hello', description: 'big manifest', commands: [{ name: 'hi' }], permissions: ['kv'] },
                lastRecord: { id: 'r1', status: 'ok', ts: 1_700_000_000_000 },
                addedAt: 1_700_000_000_000,
                updatedAt: 1_700_000_100_000,
              },
              {
                name: 'pending-plugin',
                version: '0.2.0',
                source: 'git:me/pending@222',
                state: 'not_deployed',
                buildError: 'build queued',
                live: null,
                manifest: { name: 'pending-plugin', commands: [] },
                lastRecord: { id: 'r2', status: 'building', ts: 1_700_000_200_000 },
              },
            ],
            removing: [
              { name: 'old-plugin', version: '0.1.0', source: 'git:me/old@000' },
              { name: 'gone-plugin', version: '0.0.9', source: 'git:me/gone@999' },
            ],
          },
        }
      }
      return { status: 404, body: { ok: false, error: 'Not Found' } }
    })
  }

  it('status --compact 与 --plugin JSON 裁剪/过滤：同时裁剪 status.plugins 与 managed.plugins 冗余字段并支持正交组合', async () => {
    const { fetchImpl } = makeStatusMock()
    const client = new QFlareBotClient({ baseUrl: 'https://bot.test', token: 'qfb_tok', fetchImpl })

    // 1. --compact --json：裁剪 status.plugins 大字段、省略 origin:null/removing:false，并裁剪 managed.plugins 的 manifest/lastRecord
    const rCompact = makeIO(client)
    expect(await runRemoteCommand('status', ['--compact', '--json'], rCompact.io)).toBe(0)
    const compactPayload = JSON.parse(rCompact.out.join('\n'))
    expect(compactPayload.status.plugins).toEqual([
      {
        name: 'hello',
        version: '1.2.0',
        enabled: true,
        priority: 10,
        error: null,
        installed: true,
        origin: { from: 'd1', source: 'git:me/hello@abc' },
      },
      {
        name: 'plain',
        version: '0.1.0',
        enabled: false,
        priority: 0,
        error: 'boot failed',
        installed: false,
      },
      {
        name: 'old-plugin',
        version: '0.1.0',
        enabled: true,
        priority: 0,
        error: null,
        installed: true,
        removing: true,
        origin: { from: 'd1', source: 'git:me/old@000' },
      },
    ])
    for (const key of ['configSchema', 'commands', 'events', 'buttons', 'cron', 'routes', 'config', 'defaultConfig', 'ui']) {
      expect(compactPayload.status.plugins[0]).not.toHaveProperty(key)
    }
    expect(compactPayload.managed.plugins[0]).toEqual({
      name: 'hello',
      version: '1.2.0',
      source: 'git:me/hello@abc',
      state: 'deployed',
      buildError: null,
      live: { version: '1.2.0', source: 'git:me/hello@abc', from: 'd1' },
    })
    for (const key of ['manifest', 'lastRecord', 'addedAt', 'updatedAt']) {
      expect(compactPayload.managed.plugins[0]).not.toHaveProperty(key)
    }

    // 2. --plugin hello --json 保留完整字段（含 managed.plugins.manifest）；叠加 --compact 时双向裁剪
    const rFull = makeIO(client)
    expect(await runRemoteCommand('status', ['--plugin', 'hello', '--json'], rFull.io)).toBe(0)
    const fullPayload = JSON.parse(rFull.out.join('\n'))
    expect(fullPayload.status.plugins).toHaveLength(1)
    expect(fullPayload.status.plugins[0]).toMatchObject({ name: 'hello', configSchema: { type: 'object' }, buttons: ['ok'] })
    expect(fullPayload.managed.plugins[0]).toHaveProperty('manifest')
    expect(fullPayload.managed.removing).toEqual([])

    const rCombo = makeIO(client)
    expect(await runRemoteCommand('status', ['--plugin', 'hello', '--compact', '--json'], rCombo.io)).toBe(0)
    const comboPayload = JSON.parse(rCombo.out.join('\n'))
    expect(comboPayload.status.plugins).toHaveLength(1)
    expect(comboPayload.status.plugins[0]).not.toHaveProperty('configSchema')
    expect(comboPayload.managed.plugins[0]).not.toHaveProperty('manifest')

    // 3. 仅在 managed.plugins 或 managed.removing 中存在的插件允许正常返回
    const rPending = makeIO(client)
    expect(await runRemoteCommand('status', ['--plugin', 'pending-plugin', '--json'], rPending.io)).toBe(0)
    expect(JSON.parse(rPending.out.join('\n'))).toMatchObject({
      status: { plugins: [] },
      managed: { plugins: [{ name: 'pending-plugin', state: 'not_deployed' }], removing: [] },
    })
  })

  it('status --plugin 在 managedPlugins 返回 403 / 503 / 500 时分别给权限提示、降级或向上抛错', async () => {
    const client403 = new QFlareBotClient({
      baseUrl: 'https://bot.test',
      token: 'qfb_tok',
      fetchImpl: makeStatusMock(() => ({ status: 403, body: { ok: false, error: '无 plugins:read' } })).fetchImpl,
    })
    const rHit = makeIO(client403)
    expect(await runRemoteCommand('status', ['--plugin', 'hello', '--json'], rHit.io)).toBe(0)
    expect(JSON.parse(rHit.out.join('\n'))).not.toHaveProperty('managed')
    await expect(runRemoteCommand('status', ['--plugin', 'pending-plugin'], makeIO(client403).io)).rejects.toThrow(
      /当前令牌无权读取 D1 清单/,
    )

    const client503 = new QFlareBotClient({
      baseUrl: 'https://bot.test',
      token: 'qfb_tok',
      fetchImpl: makeStatusMock(() => ({ status: 503, body: { ok: false, error: '未绑定 D1' } })).fetchImpl,
    })
    const err503 = await runRemoteCommand('status', ['--plugin', 'missing'], makeIO(client503).io).catch((e: unknown) => e)
    expect(err503).toBeInstanceOf(Error)
    expect((err503 as Error).message).toBe('插件不存在：missing')

    const client500 = new QFlareBotClient({
      baseUrl: 'https://bot.test',
      token: 'qfb_tok',
      fetchImpl: makeStatusMock(() => ({ status: 500, body: { ok: false, error: 'D1 内部故障' } })).fetchImpl,
    })
    await expect(runRemoteCommand('status', ['--plugin', 'hello'], makeIO(client500).io)).rejects.toMatchObject({
      name: 'RemoteApiError',
      status: 500,
    })
  })

  it('status --plugin 文本模式区分已加载/待卸载/未上线/已不在运行列表，且空串与位置参数 fail-fast 不发请求', async () => {
    const { calls, fetchImpl } = makeStatusMock()
    const client = new QFlareBotClient({ baseUrl: 'https://bot.test', token: 'qfb_tok', fetchImpl })

    // 位置参数与空 --plugin 立即失败且 0 网络请求
    await expect(runRemoteCommand('status', ['hello'], makeIO(client).io)).rejects.toThrow(/不接受位置参数/)
    await expect(runRemoteCommand('status', ['--plugin', '   '], makeIO(client).io)).rejects.toThrow(/--plugin 不能为空/)
    expect(calls).toHaveLength(0)

    // 1. 同时在 status.plugins(removing: true) 与 managed.removing：输出 [待卸载] 与 [待移除]
    const rRemoving = makeIO(client)
    expect(await runRemoteCommand('status', ['--plugin', 'old-plugin'], rRemoving.io)).toBe(0)
    const removingText = rRemoving.out.join('\n')
    expect(removingText).toContain('old-plugin@0.1.0 [启用]')
    expect(removingText).toContain('[待卸载]')
    expect(removingText).toContain('D1 清单：old-plugin@0.1.0 [待移除]')
    expect(removingText).not.toContain('hello')
    expect(removingText).not.toContain('运行时：')

    // 2. 仅在 managed.removing：输出 [已不在运行列表] 而非 [未上线]
    const rGone = makeIO(client)
    expect(await runRemoteCommand('status', ['--plugin', 'gone-plugin'], rGone.io)).toBe(0)
    expect(rGone.out.join('\n')).toContain('插件：gone-plugin [已不在运行列表]')
    expect(rGone.out.join('\n')).toContain('D1 清单：gone-plugin@0.0.9 [待移除]')

    // 3. 仅在 managed.plugins：输出 [未上线]
    const rPending = makeIO(client)
    expect(await runRemoteCommand('status', ['--plugin', 'pending-plugin'], rPending.io)).toBe(0)
    expect(rPending.out.join('\n')).toContain('插件：pending-plugin [未上线]')
    expect(rPending.out.join('\n')).toContain('D1 清单：pending-plugin@0.2.0 [not_deployed]')
  })
})

describe('本地凭证持久化与认证命令（login / logout / profile）', () => {
  const tempDirs: string[] = []

  function makeCredEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qfb-cli-auth-'))
    tempDirs.push(dir)
    return { QFLAREBOT_CONFIG_DIR: dir, ...extra }
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('login 默认先调用 whoami 校验再落盘（0600），文本与 --json 输出均不泄露明文令牌与 CF Secret', async () => {
    const env = makeCredEnv()
    const secretToken = 'qfb_super_secret_token_9876543210'
    const cfSecret = 'cf_access_super_secret_value'
    const { calls, fetchImpl } = mockFetch(() => ({
      body: {
        ok: true,
        kind: 'api_token',
        token: {
          id: 't-1',
          name: 'Dev Agent',
          prefix: 'qfb_super_se',
          scopes: ['debug', 'plugins:read'],
          expiresAt: null,
          lastUsedAt: null,
        },
      },
    }))

    const outJson: string[] = []
    const code = await runRemoteCommand(
      'login',
      [
        '--url',
        'https://bot.example.com/',
        '--token',
        secretToken,
        '--cf-access-id',
        'cf-id-1',
        '--cf-access-secret',
        cfSecret,
        '--json',
      ],
      { env, fetchImpl, log: (l) => outJson.push(l) },
    )
    expect(code).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://bot.example.com/admin/tokens/self')
    expect(calls[0]!.headers['authorization']).toBe(`Bearer ${secretToken}`)
    expect(calls[0]!.headers['cf-access-client-secret']).toBe(cfSecret)

    const rawJsonOut = outJson.join('\n')
    expect(rawJsonOut).not.toContain(secretToken)
    expect(rawJsonOut).not.toContain(cfSecret)
    expect(JSON.parse(rawJsonOut)).toMatchObject({
      ok: true,
      profile: 'default',
      url: 'https://bot.example.com',
      tokenPrefix: 'qfb_super_se…',
      hasCfAccess: true,
      verified: true,
      identity: { kind: 'api_token', name: 'Dev Agent' },
    })

    const saved = readCredentials(env)
    expect(saved?.active).toBe('default')
    expect(saved?.profiles['default']).toMatchObject({
      url: 'https://bot.example.com',
      token: secretToken,
      cfAccessClientId: 'cf-id-1',
      cfAccessClientSecret: cfSecret,
    })
    if (process.platform !== 'win32') {
      expect(statSync(resolveCredentialsPath(env)).mode & 0o777).toBe(0o600)
    }

    // 文本输出同样绝不含明文
    const outText: string[] = []
    expect(
      await runRemoteCommand(
        'login',
        ['--url', 'https://bot.example.com', '--token', secretToken, '--cf-access-id', 'cf-id-1', '--cf-access-secret', cfSecret],
        { env, fetchImpl, log: (l) => outText.push(l) },
      ),
    ).toBe(0)
    expect(outText.join('\n')).not.toContain(secretToken)
    expect(outText.join('\n')).not.toContain(cfSecret)
    expect(outText.join('\n')).toContain('qfb_super_se…')
  })

  it('login 校验 401 时不写入凭证文件；--no-verify 跳过网络直接落盘且支持从环境变量回退读取', async () => {
    const env = makeCredEnv()
    const { fetchImpl: failFetch } = mockFetch(() => ({ status: 401, body: { ok: false, error: '无效令牌' } }))

    await expect(
      runRemoteCommand('login', ['--url', 'https://bot.test', '--token', 'qfb_bad_token_123456'], {
        env,
        fetchImpl: failFetch,
      }),
    ).rejects.toMatchObject({ name: 'RemoteApiError', status: 401 })
    expect(existsSync(resolveCredentialsPath(env))).toBe(false)

    // --no-verify + 环境变量回退
    const { calls, fetchImpl: shouldNotCall } = mockFetch(() => ({ body: { ok: true } }))
    const out: string[] = []
    const code = await runRemoteCommand('login', ['--no-verify', '--json'], {
      env: { ...env, QFLAREBOT_URL: 'https://env-bot.test', QFLAREBOT_TOKEN: 'qfb_env_token_12345678', QFLAREBOT_PROFILE: 'ci' },
      fetchImpl: shouldNotCall,
      log: (l) => out.push(l),
    })
    expect(code).toBe(0)
    expect(calls).toHaveLength(0)
    expect(JSON.parse(out.join('\n'))).toMatchObject({
      ok: true,
      profile: 'ci',
      url: 'https://env-bot.test',
      verified: false,
    })
    expect(readCredentials(env)?.profiles['ci']?.token).toBe('qfb_env_token_12345678')
  })

  it('logout 支持切换 active、删最后一个自动删文件、--all 清空及未登录/不存在提示', async () => {
    const env = makeCredEnv()
    const out: string[] = []

    // 未登录时无 --profile 返回 0；显式指定不存在的 --profile 报错
    expect(await runRemoteCommand('logout', [], { env, log: (l) => out.push(l) })).toBe(0)
    expect(out.at(-1)).toContain('尚未登录')
    await expect(runRemoteCommand('logout', ['--profile', 'nope'], { env })).rejects.toThrow(/未找到/)

    upsertCredentialProfile('dev', { url: 'https://dev.test', token: 'qfb_dev_token_12345678', updatedAt: 1 }, env)
    upsertCredentialProfile('prod', { url: 'https://prod.test', token: 'qfb_prod_token_1234567', updatedAt: 2 }, env)

    // 删除当前激活 prod -> 切换到 dev
    const outSwitch: string[] = []
    expect(await runRemoteCommand('logout', ['--json'], { env, log: (l) => outSwitch.push(l) })).toBe(0)
    expect(JSON.parse(outSwitch.join('\n'))).toMatchObject({ ok: true, removed: 'prod', active: 'dev', fileDeleted: false })

    // 删除最后一个 dev -> 清理整个凭证文件
    const outLast: string[] = []
    expect(await runRemoteCommand('logout', [], { env, log: (l) => outLast.push(l) })).toBe(0)
    expect(existsSync(resolveCredentialsPath(env))).toBe(false)
    expect(outLast.join('\n')).toContain('删除凭证文件')

    // --all 一次性清空多 profile
    upsertCredentialProfile('a', { url: 'https://a.test', token: 'qfb_a_token_1234567890', updatedAt: 1 }, env)
    upsertCredentialProfile('b', { url: 'https://b.test', token: 'qfb_b_token_1234567890', updatedAt: 2 }, env)
    const outAll: string[] = []
    expect(await runRemoteCommand('logout', ['--all', '--json'], { env, log: (l) => outAll.push(l) })).toBe(0)
    expect(JSON.parse(outAll.join('\n'))).toMatchObject({ ok: true, all: true, cleared: true })
    expect(existsSync(resolveCredentialsPath(env))).toBe(false)
  })

  it('profile list / use / path 正常工作且绝不回显明文令牌', async () => {
    const env = makeCredEnv()
    const secretA = 'qfb_profile_alpha_secret_123456'
    const secretB = 'qfb_profile_beta_secret_6543210'
    upsertCredentialProfile('alpha', { url: 'https://alpha.test', token: secretA, updatedAt: 1_700_000_000_000 }, env)
    upsertCredentialProfile(
      'beta',
      { url: 'https://beta.test', token: secretB, cfAccessClientId: 'id', cfAccessClientSecret: 'cf-sec', updatedAt: 1_700_000_001_000 },
      env,
    )

    const listOut: string[] = []
    expect(await runRemoteCommand('profile', ['list', '--json'], { env, log: (l) => listOut.push(l) })).toBe(0)
    const listText = listOut.join('\n')
    expect(listText).not.toContain(secretA)
    expect(listText).not.toContain(secretB)
    expect(listText).not.toContain('cf-sec')
    expect(JSON.parse(listText)).toMatchObject({
      ok: true,
      active: 'beta',
      profiles: [
        { name: 'alpha', active: false, url: 'https://alpha.test', tokenPrefix: 'qfb_profile_…', hasCfAccess: false },
        { name: 'beta', active: true, url: 'https://beta.test', tokenPrefix: 'qfb_profile_…', hasCfAccess: true },
      ],
    })

    const useOut: string[] = []
    expect(await runRemoteCommand('profile', ['use', 'alpha'], { env, log: (l) => useOut.push(l) })).toBe(0)
    expect(readCredentials(env)?.active).toBe('alpha')
    expect(useOut.join('\n')).toContain('alpha')
    await expect(runRemoteCommand('profile', ['use', 'missing'], { env })).rejects.toThrow(/不存在/)

    const pathOut: string[] = []
    expect(await runRemoteCommand('profile', ['path'], { env, log: (l) => pathOut.push(l) })).toBe(0)
    expect(pathOut[0]).toBe(resolveCredentialsPath(env))
  })

  it('远程命令免参自动读取 active 凭据、支持 --profile / QFLAREBOT_PROFILE 切换并在不存在时报错', async () => {
    const env = makeCredEnv()
    upsertCredentialProfile('prod', { url: 'https://prod.test', token: 'qfb_prod_token_12345678', updatedAt: 1 }, env)
    upsertCredentialProfile('staging', { url: 'https://staging.test', token: 'qfb_stage_token_1234567', updatedAt: 2 }, env)

    const { calls, fetchImpl } = mockFetch((req) => {
      if (req.url.endsWith('/admin/status')) {
        return { body: { ok: true, runtime: '0.9.1', snapshot: { revision: 1, safeMode: false }, bot: null, plugins: [] } }
      }
      return { status: 403, body: { ok: false, error: 'no scope' } }
    })

    // 1. 免参走 active (staging)
    expect(await runRemoteCommand('status', ['--json'], { env, fetchImpl, log: () => {} })).toBe(0)
    expect(calls[0]!.url).toBe('https://staging.test/admin/status')
    expect(calls[0]!.headers['authorization']).toBe('Bearer qfb_stage_token_1234567')

    // 2. --profile prod 显式切换
    expect(await runRemoteCommand('status', ['--profile', 'prod', '--json'], { env, fetchImpl, log: () => {} })).toBe(0)
    expect(calls.find((c) => c.url === 'https://prod.test/admin/status')?.headers['authorization']).toBe(
      'Bearer qfb_prod_token_12345678',
    )

    // 3. QFLAREBOT_PROFILE 环境变量切换
    const beforeLen = calls.length
    expect(
      await runRemoteCommand('status', ['--json'], {
        env: { ...env, QFLAREBOT_PROFILE: 'prod' },
        fetchImpl,
        log: () => {},
      }),
    ).toBe(0)
    expect(calls[beforeLen]!.url).toBe('https://prod.test/admin/status')

    // 4. 指定不存在的 --profile 直接抛错，不静默降级到 active
    await expect(runRemoteCommand('status', ['--profile', 'nonexistent'], { env, fetchImpl })).rejects.toThrow(/nonexistent/)
  })

  it('防跨主机串用令牌：--url 或 QFLAREBOT_URL 指向不同主机时绝不复用已保存 token 与 CF Access 密钥', async () => {
    const env = makeCredEnv()
    upsertCredentialProfile(
      'default',
      {
        url: 'https://bot-a.test',
        token: 'qfb_host_a_secret_token_1234',
        cfAccessClientId: 'cf-a-id',
        cfAccessClientSecret: 'cf-a-secret',
        updatedAt: 1,
      },
      env,
    )

    const { calls, fetchImpl } = mockFetch((req) => {
      if (req.url.endsWith('/healthz')) {
        return { body: { ok: true, runtime: '0.9.1', projection: null, plugins: 0 } }
      }
      if (req.url.endsWith('/admin/status')) {
        return { body: { ok: true, runtime: '0.9.1', snapshot: { revision: 1, safeMode: false }, bot: null, plugins: [] } }
      }
      return { status: 403, body: { ok: false, error: 'no scope' } }
    })

    // 指向不同主机 bot-b 且未传新 token：直接拒发，不产生任何网络请求
    await expect(runRemoteCommand('status', ['--url', 'https://bot-b.test'], { env, fetchImpl })).rejects.toThrow(/跨主机/)
    await expect(
      runRemoteCommand('status', [], { env: { ...env, QFLAREBOT_URL: 'https://bot-b.test' }, fetchImpl }),
    ).rejects.toThrow(/跨主机/)
    expect(calls).toHaveLength(0)

    // 免令牌命令 healthz 指向不同主机 bot-b：不得把 bot-a 的 CF Access 密钥带过去
    expect(await runRemoteCommand('healthz', ['--url', 'https://bot-b.test', '--json'], { env, fetchImpl, log: () => {} })).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://bot-b.test/healthz')
    expect(calls[0]!.headers['authorization']).toBeUndefined()
    expect(calls[0]!.headers['cf-access-client-id']).toBeUndefined()
    expect(calls[0]!.headers['cf-access-client-secret']).toBeUndefined()

    // 同主机仅尾部斜杠不同时允许正常复用已保存凭据
    expect(await runRemoteCommand('status', ['--url', 'https://bot-a.test/', '--json'], { env, fetchImpl, log: () => {} })).toBe(0)
    const statusCall = calls.find((c) => c.url === 'https://bot-a.test/admin/status')
    expect(statusCall?.headers['authorization']).toBe('Bearer qfb_host_a_secret_token_1234')
    expect(statusCall?.headers['cf-access-client-id']).toBe('cf-a-id')
    expect(statusCall?.headers['cf-access-client-secret']).toBe('cf-a-secret')
  })

  it('login 校验 URL 安全边界（拒绝 user:pass@/?/# 且不回显密码）、半边 CF Access 报错，重登录清除旧 CF Access', async () => {
    const env = makeCredEnv()
    const { calls, fetchImpl } = mockFetch(() => ({ body: { ok: true, kind: 'admin' } }))

    const embeddedPass = 'SuperSecretPass999'
    const authUrlErr = await runRemoteCommand(
      'login',
      ['--url', `https://admin:${embeddedPass}@bot.test`, '--token', 'qfb_tok_1234567890'],
      { env, fetchImpl },
    ).catch((e: unknown) => e)
    expect(authUrlErr).toBeInstanceOf(Error)
    expect((authUrlErr as Error).message).toMatch(/用户名或密码/)
    expect((authUrlErr as Error).message).not.toContain(embeddedPass)

    await expect(
      runRemoteCommand('login', ['--url', 'https://bot.test/?a=1', '--token', 'qfb_tok_1234567890'], { env, fetchImpl }),
    ).rejects.toThrow(/查询参数/)

    await expect(
      runRemoteCommand('login', ['--url', 'https://bot.test/#frag', '--token', 'qfb_tok_1234567890'], { env, fetchImpl }),
    ).rejects.toThrow(/锚点/)

    await expect(
      runRemoteCommand(
        'login',
        ['--url', 'https://bot.test', '--token', 'qfb_tok_1234567890', '--cf-access-id', 'only-id', '--no-verify'],
        { env, fetchImpl },
      ),
    ).rejects.toThrow(/同时提供/)

    await expect(
      runRemoteCommand('login', ['--url', 'https://bot.test', '--token', 'qfb_tok_1234567890', '--no-verify'], {
        env: { ...env, CF_ACCESS_CLIENT_SECRET: 'only-sec' },
        fetchImpl,
      }),
    ).rejects.toThrow(/同时提供/)
    expect(calls).toHaveLength(0)

    // 先带 CF Access 登录，再不带 CF Access 重登录同一 profile：旧 CF Access 必须被清除
    expect(
      await runRemoteCommand(
        'login',
        [
          '--url',
          'https://bot.test',
          '--token',
          'qfb_old_token_1234567890',
          '--cf-access-id',
          'old-id',
          '--cf-access-secret',
          'old-sec',
          '--no-verify',
        ],
        { env, log: () => {} },
      ),
    ).toBe(0)
    expect(readCredentials(env)?.profiles['default']?.cfAccessClientId).toBe('old-id')

    expect(
      await runRemoteCommand('login', ['--url', 'https://bot.test', '--token', 'qfb_new_token_1234567890', '--no-verify'], {
        env,
        log: () => {},
      }),
    ).toBe(0)
    const updated = readCredentials(env)?.profiles['default']
    expect(updated?.token).toBe('qfb_new_token_1234567890')
    expect(updated?.cfAccessClientId).toBeUndefined()
    expect(updated?.cfAccessClientSecret).toBeUndefined()
  })

  it('远程命令 CF Access 成对原子解析：半边 --cf-access-id 或环境变量直接报错，绝不与磁盘旧 secret 混拼', async () => {
    const env = makeCredEnv()
    upsertCredentialProfile(
      'default',
      {
        url: 'https://bot.test',
        token: 'qfb_saved_token_12345678',
        cfAccessClientId: 'saved-id',
        cfAccessClientSecret: 'saved-sec',
        updatedAt: 1,
      },
      env,
    )
    const { calls, fetchImpl } = mockFetch(() => ({ body: { ok: true } }))

    await expect(
      runRemoteCommand('status', ['--cf-access-id', 'new-id-only'], { env, fetchImpl }),
    ).rejects.toThrow(/同时提供/)

    await expect(
      runRemoteCommand('status', [], { env: { ...env, CF_ACCESS_CLIENT_ID: 'env-id-only' }, fetchImpl }),
    ).rejects.toThrow(/同时提供/)

    expect(calls).toHaveLength(0)
  })

  it('logout 遵守 QFLAREBOT_PROFILE 不误删 active，且 logout --all 在有 QFLAREBOT_PROFILE 时正常工作', async () => {
    const env = makeCredEnv()
    upsertCredentialProfile('prod', { url: 'https://prod.test', token: 'qfb_prod_token_12345678', updatedAt: 1 }, env)
    upsertCredentialProfile('staging', { url: 'https://staging.test', token: 'qfb_stage_token_1234567', updatedAt: 2 }, env)
    // 当前 active 为 staging；环境变量 QFLAREBOT_PROFILE 指向 prod
    const envWithProfile: NodeJS.ProcessEnv = { ...env, QFLAREBOT_PROFILE: 'prod' }

    const out: string[] = []
    expect(await runRemoteCommand('logout', ['--json'], { env: envWithProfile, log: (l) => out.push(l) })).toBe(0)
    expect(JSON.parse(out.join('\n'))).toMatchObject({ ok: true, removed: 'prod', active: 'staging', fileDeleted: false })
    expect(readCredentials(env)?.profiles['staging']).toBeDefined()
    expect(readCredentials(env)?.profiles['prod']).toBeUndefined()

    // QFLAREBOT_PROFILE 仍存在时执行 logout --all 不得报与 --profile 冲突
    const outAll: string[] = []
    expect(await runRemoteCommand('logout', ['--all', '--json'], { env: envWithProfile, log: (l) => outAll.push(l) })).toBe(0)
    expect(JSON.parse(outAll.join('\n'))).toMatchObject({ ok: true, all: true, cleared: true })
    expect(existsSync(resolveCredentialsPath(env))).toBe(false)
  })

  it('认证命令严格隔离无关选项：拒绝 profile --url、logout --url 与 login --cwd', async () => {
    const env = makeCredEnv()
    await expect(runRemoteCommand('profile', ['list', '--url', 'https://bot.test'], { env })).rejects.toThrow(/--url/)
    await expect(runRemoteCommand('logout', ['--url', 'https://bot.test'], { env })).rejects.toThrow(/--url/)
    await expect(runRemoteCommand('login', ['--cwd', '/tmp'], { env })).rejects.toThrow(/--cwd/)
  })

  it('healthz 支持 --profile <valid|missing>，且显式 --url/--token 可绕过损坏的本地 credentials.json', async () => {
    const env = makeCredEnv()
    upsertCredentialProfile(
      'prod',
      {
        url: 'https://prod.test',
        token: 'qfb_prod_token_12345678',
        cfAccessClientId: 'prod-cf-id',
        cfAccessClientSecret: 'prod-cf-sec',
        updatedAt: 1,
      },
      env,
    )
    const { calls, fetchImpl } = mockFetch((req) => {
      if (req.url.endsWith('/healthz')) {
        return { body: { ok: true, runtime: '0.9.1', projection: null, plugins: 0 } }
      }
      if (req.url.endsWith('/admin/status')) {
        return { body: { ok: true, runtime: '0.9.1', snapshot: { revision: 1, safeMode: false }, bot: null, plugins: [] } }
      }
      return { status: 403, body: { ok: false, error: 'no scope' } }
    })

    expect(await runRemoteCommand('healthz', ['--profile', 'prod', '--json'], { env, fetchImpl, log: () => {} })).toBe(0)
    expect(calls[0]!.url).toBe('https://prod.test/healthz')
    expect(calls[0]!.headers['cf-access-client-id']).toBe('prod-cf-id')
    expect(calls[0]!.headers['cf-access-client-secret']).toBe('prod-cf-sec')

    await expect(runRemoteCommand('healthz', ['--profile', 'missing'], { env, fetchImpl })).rejects.toThrow(/missing/)

    // 破坏 credentials.json：显式 --url --token 与 healthz --url 均可绕过；未给全或显式 --profile 则严格报错
    const credPath = resolveCredentialsPath(env)
    writeFileSync(credPath, '{ broken json', 'utf8')

    expect(
      await runRemoteCommand('status', ['--url', 'https://direct.test', '--token', 'qfb_direct_12345678', '--json'], {
        env,
        fetchImpl,
        log: () => {},
      }),
    ).toBe(0)
    expect(await runRemoteCommand('healthz', ['--url', 'https://direct.test', '--json'], { env, fetchImpl, log: () => {} })).toBe(0)

    await expect(runRemoteCommand('status', [], { env, fetchImpl })).rejects.toThrow(credPath)
    await expect(
      runRemoteCommand('status', ['--profile', 'prod', '--url', 'https://direct.test', '--token', 'qfb_direct_12345678'], {
        env,
        fetchImpl,
      }),
    ).rejects.toThrow(credPath)
  })
})
