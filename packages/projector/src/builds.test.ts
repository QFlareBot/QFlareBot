import { describe, expect, it, vi } from 'vitest'
import {
  BUILDS_PAGE_SIZE,
  BUILD_COMMAND,
  BUILD_PATH_EXCLUDES,
  CloudflareBuildsApi,
  DEPLOY_COMMAND,
  mergePathExcludes,
  productionBranchOf,
  type BuildRecord,
} from './builds.js'
import { CloudflareApiError } from './cloudflare.js'

type Call = { url: string; init: RequestInit }

function fakeApi(responder: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = []
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} }
    calls.push(call)
    return responder(call)
  })
  const api = new CloudflareBuildsApi({
    accountId: 'acc123',
    apiToken: 'tok',
    fetchImpl: fetchImpl as unknown as typeof fetch,
  })
  return { api, calls }
}

const ok = (result: unknown) => new Response(JSON.stringify({ success: true, errors: [], result }))

describe('CloudflareBuildsApi.triggerBuild', () => {
  it('POST 到 trigger 的 builds 接口，默认只带 branch', async () => {
    const { api, calls } = fakeApi(() => ok({ build_uuid: 'b-1' }))
    const result = await api.triggerBuild('trig-1', { branch: 'main' })
    expect(result).toEqual({ buildUuid: 'b-1' })

    const call = calls[0]!
    expect(call.url).toBe('https://api.cloudflare.com/client/v4/accounts/acc123/builds/triggers/trig-1/builds')
    expect(call.init.method).toBe('POST')
    expect((call.init.headers as Record<string, string>).authorization).toBe('Bearer tok')
    expect(JSON.parse(call.init.body as string)).toEqual({ branch: 'main' })
  })

  it('commitHash 映射为 commit_hash 字段', async () => {
    const { api, calls } = fakeApi(() => ok({ build_uuid: 'b-2' }))
    await api.triggerBuild('t', { branch: 'main', commitHash: 'abcdef1234567890' })
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ branch: 'main', commit_hash: 'abcdef1234567890' })
  })

  it('响应缺 build_uuid 时抛 CloudflareApiError', async () => {
    const { api } = fakeApi(() => ok({ unexpected: true }))
    const err = (await api.triggerBuild('t', { branch: 'main' }).catch((e: unknown) => e)) as CloudflareApiError
    expect(err).toBeInstanceOf(CloudflareApiError)
    expect(err.message).toContain('build_uuid')
  })
})

describe('CloudflareBuildsApi.listBuilds', () => {
  it('兼容数组与 { items } 两种返回', async () => {
    const records: BuildRecord[] = [
      { build_uuid: 'b1', status: 'success', branch: 'main', build_trigger_metadata: { commit_hash: 'a'.repeat(40) } },
      { build_uuid: 'b2', status: 'failed' },
    ]
    const { api, calls } = fakeApi(({ url }) => {
      // 必须带 per_page：默认页很小，账本里等回填的构建一翻页就会被当成「不存在」而误判为失败
      expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/acc123/builds/workers/bot-tag/builds?per_page=${BUILDS_PAGE_SIZE}`)
      return ok({ items: records })
    })
    expect(await api.listBuilds('bot-tag')).toEqual(records)
    expect(calls[0]!.init.method).toBe('GET')
  })

  it('失败信封抛 CloudflareApiError', async () => {
    const { api } = fakeApi(
      () => new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: 'Invalid token' }], result: null }), { status: 400 }),
    )
    await expect(api.listBuilds('t')).rejects.toBeInstanceOf(CloudflareApiError)
  })
})

describe('CloudflareBuildsApi.listScripts', () => {
  it('返回 id/tag 对，兼容数组与 { items } 两种返回', async () => {
    const { api, calls } = fakeApi(({ url }) => {
      expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acc123/workers/scripts')
      return ok({ items: [{ id: 'qqbot', tag: 'bot-tag' }, { other: true }] })
    })
    expect(await api.listScripts()).toEqual([{ id: 'qqbot', tag: 'bot-tag' }])
    expect(calls[0]!.init.method).toBe('GET')
  })

  it('缺 id/tag 的条目被过滤掉', async () => {
    const { api } = fakeApi(() => ok([{ id: 'a', tag: 't1' }, { id: 'b' }, { tag: 't3' }]))
    expect(await api.listScripts()).toEqual([{ id: 'a', tag: 't1' }])
  })
})

describe('CloudflareBuildsApi.getTriggerUuid', () => {
  it('返回第一个 trigger 的 trigger_uuid', async () => {
    const { api, calls } = fakeApi(({ url }) => {
      expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acc123/builds/workers/bot-tag/triggers')
      return ok({ items: [{ trigger_uuid: 'trig-9' }] })
    })
    expect(await api.getTriggerUuid('bot-tag')).toBe('trig-9')
    expect(calls[0]!.init.method).toBe('GET')
  })

  it('仓库未连接（空列表）时返回 null 而不是抛错', async () => {
    const { api } = fakeApi(() => ok([]))
    expect(await api.getTriggerUuid('bot-tag')).toBeNull()
  })

  it('回退到 uuid / id 字段', async () => {
    const { api } = fakeApi(() => ok([{ uuid: 'u-1' }]))
    expect(await api.getTriggerUuid('t')).toBe('u-1')
    const { api: api2 } = fakeApi(() => ok({ items: [{ id: 'i-1' }] }))
    expect(await api2.getTriggerUuid('t')).toBe('i-1')
  })

  it('开了非生产分支构建时跳过排在前面的预览 trigger', async () => {
    const { api } = fakeApi(() =>
      ok([
        { trigger_uuid: 'preview', branch_includes: ['*'], branch_excludes: ['main'] },
        { trigger_uuid: 'prod', branch_includes: ['main'], branch_excludes: [] },
      ]),
    )
    expect(await api.getTriggerUuid('t')).toBe('prod')
  })

  it('只有预览 trigger 时返回 null', async () => {
    const { api } = fakeApi(() => ok([{ trigger_uuid: 'preview', branch_includes: ['*'] }]))
    expect(await api.getTriggerUuid('t')).toBeNull()
  })
})

describe('CloudflareBuildsApi.listTriggers / productionBranchOf', () => {
  it('收录 uuid、分支规则与排除路径，跳过缺 uuid 的条目和非字符串项', async () => {
    const { api } = fakeApi(() =>
      ok({
        items: [
          { trigger_uuid: 'a', branch_includes: ['master', 3], path_excludes: ['notes/*', null] },
          { branch_includes: ['x'] },
          { id: 'b' },
        ],
      }),
    )
    expect(await api.listTriggers('t')).toEqual([
      { uuid: 'a', branchIncludes: ['master'], pathExcludes: ['notes/*'] },
      { uuid: 'b', branchIncludes: [], pathExcludes: [] },
    ])
  })

  it('生产分支取第一个不带通配的名字；取不到返回 null 而不是猜 main', () => {
    expect(productionBranchOf({ uuid: 'u', branchIncludes: ['release'] })).toBe('release')
    expect(productionBranchOf({ uuid: 'u', branchIncludes: ['*', 'dev'] })).toBe('dev')
    expect(productionBranchOf({ uuid: 'u', branchIncludes: ['*'] })).toBeNull()
    expect(productionBranchOf({ uuid: 'u', branchIncludes: [] })).toBeNull()
  })
})

describe('trigger 配置写入', () => {
  it('updateTrigger 走 PATCH，只带传入的字段', async () => {
    const { api, calls } = fakeApi(({ url }) => {
      expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acc123/builds/triggers/trig-1')
      return ok({})
    })
    await api.updateTrigger('trig-1', { build_command: BUILD_COMMAND, deploy_command: DEPLOY_COMMAND })
    expect(calls[0]!.init.method).toBe('PATCH')
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      build_command: BUILD_COMMAND,
      deploy_command: DEPLOY_COMMAND,
    })
  })

  it('putTriggerEnv 把清单地址与令牌写进构建环境变量，令牌标记为 secret', async () => {
    const { api, calls } = fakeApi(({ url }) => {
      expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acc123/builds/triggers/trig-1/environment_variables')
      return ok({})
    })
    await api.putTriggerEnv('trig-1', {
      MANIFEST_URL: { value: 'https://bot.example.com/admin/build-manifest', is_secret: false },
      MANIFEST_TOKEN: { value: 'tok', is_secret: true },
    })
    expect(calls[0]!.init.method).toBe('PATCH')
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      MANIFEST_URL: { value: 'https://bot.example.com/admin/build-manifest', is_secret: false },
      MANIFEST_TOKEN: { value: 'tok', is_secret: true },
    })
  })

  it('trigger uuid 做 URL 编码', async () => {
    const { api } = fakeApi(({ url }) => {
      expect(url).toContain('/builds/triggers/a%2Fb')
      return ok({})
    })
    await api.updateTrigger('a/b', { build_command: 'x' })
  })
})

describe('构建命令常量', () => {
  // 引导脚本跑在 pnpm build 之前，import 不到构建产物，只能各存一份。
  // 这条断言是那份副本的唯一约束——少了它，改了命令之后无 UI 引导会继续教用户抄旧的。
  it('scripts/bootstrap/lib/builds.mjs 里的副本与本包定义一致', async () => {
    const { readFile } = await import('node:fs/promises')
    const url = new URL('../../../scripts/bootstrap/lib/builds.mjs', import.meta.url)
    const source = await readFile(url, 'utf8')
    expect(source).toContain(`export const BUILD_COMMAND = '${BUILD_COMMAND}'`)
    expect(source).toContain(`export const DEPLOY_COMMAND = '${DEPLOY_COMMAND}'`)
    expect(source).toContain(`export const BUILD_PATH_EXCLUDES = [${BUILD_PATH_EXCLUDES.map((p) => `'${p}'`).join(', ')}]`)
  })
})

describe('mergePathExcludes', () => {
  it('保留已有的排除路径，补上缺的，不重复', () => {
    expect(mergePathExcludes([])).toEqual(BUILD_PATH_EXCLUDES)
    expect(mergePathExcludes(['notes/*', 'docs/*'])).toEqual(['notes/*', ...BUILD_PATH_EXCLUDES])
  })

  it('不排除 Worker 构建要用到的目录', () => {
    for (const p of BUILD_PATH_EXCLUDES) expect(p).not.toMatch(/^(packages|plugins|apps)\//)
  })
})

describe('CloudflareBuildsApi 超时与中止信号', () => {
  it('默认附加 AbortSignal 超时，超时后中止挂起的请求', async () => {
    const { api, calls } = fakeApi(() => ok([]))
    await api.listScripts()
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal)

    const slowApi = new CloudflareBuildsApi({
      accountId: 'acc123',
      apiToken: 'tok',
      timeoutMs: 25,
      fetchImpl: ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')))
        })) as unknown as typeof fetch,
    })
    await expect(slowApi.listScripts()).rejects.toThrow()
  })

  it('调用方显式传入 signal 时原样透传，不被默认超时替换', async () => {
    const { api, calls } = fakeApi(() => ok([]))
    const controller = new AbortController()
    await api.listScripts({ signal: controller.signal })
    expect(calls[0]!.init.signal).toBe(controller.signal)
  })

  it('不将 fetchImpl 绑定到实例 this、规范化自定义 baseUrl、处理非 JSON 响应', async () => {
    let seenThis: unknown = Symbol('unset')
    const urls: string[] = []
    const fetchImpl = async function (this: unknown, input: string | URL | Request) {
      seenThis = this
      urls.push(String(input))
      return ok([])
    }
    const api = new CloudflareBuildsApi({
      accountId: 'acc123',
      apiToken: 'tok',
      baseUrl: 'https://mock.local/v4///',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    await api.listScripts()
    expect(seenThis).toBeUndefined()
    expect(urls[0]).toBe('https://mock.local/v4/accounts/acc123/workers/scripts')

    const { api: badApi } = fakeApi(() => new Response('<html>502</html>', { status: 502 }))
    const err = (await badApi.listScripts().catch((e: unknown) => e)) as CloudflareApiError
    expect(err).toBeInstanceOf(CloudflareApiError)
    expect(err.status).toBe(502)
    expect(err.errors).toEqual([])
  })
})

describe('@qqbot/projector/runtime 纯 Web 标准子路径入口', () => {
  it('导出运行时所需全部构建 API、常量与 DO 命名函数，并与主入口共享同一类身份', async () => {
    const [idx, rt] = await Promise.all([import('./index.js'), import('./runtime.js')])
    expect(rt.CloudflareBuildsApi).toBe(CloudflareBuildsApi)
    expect(rt.CloudflareApiError).toBe(CloudflareApiError)
    expect(idx.CloudflareBuildsApi).toBe(rt.CloudflareBuildsApi)
    expect(idx.CloudflareApiError).toBe(rt.CloudflareApiError)
    expect(rt.BUILD_COMMAND).toBe(BUILD_COMMAND)
    expect(rt.DEPLOY_COMMAND).toBe(DEPLOY_COMMAND)
    expect(rt.BUILD_PATH_EXCLUDES).toBe(BUILD_PATH_EXCLUDES)
    expect(rt.mergePathExcludes).toBe(mergePathExcludes)
    expect(rt.productionBranchOf).toBe(productionBranchOf)
    expect(rt.doExportName('my-plugin', 'Room')).toBe('P_my_plugin_Room')
  })

  it('runtime 入口及其传递依赖源码不含 node:* / cloudflare:* 导入与 process 引用', async () => {
    const { readFile } = await import('node:fs/promises')
    const visited = new Set<string>()
    const queue = ['runtime.ts']
    while (queue.length) {
      const file = queue.pop()!
      if (visited.has(file)) continue
      visited.add(file)
      const source = await readFile(new URL(`./${file}`, import.meta.url), 'utf8')
      expect(source, `${file} 不应依赖 node:*`).not.toMatch(/\bnode:/)
      expect(source, `${file} 不应依赖 cloudflare:*`).not.toMatch(/\bcloudflare:/)
      expect(source, `${file} 不应引用 process`).not.toMatch(/\bprocess\b/)
      for (const m of source.matchAll(/from\s+['"]\.\/([^'"]+)\.js['"]/g)) {
        queue.push(`${m[1]}.ts`)
      }
    }
    expect(visited).toEqual(new Set(['runtime.ts', 'builds.ts', 'cfFetch.ts', 'doName.ts']))
  })
})
