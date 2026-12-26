import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { api, ApiError } from '../api/client.js'
import type { InstallPreview } from '../api/types.js'
import type { CatalogPlugin } from '../lib/catalog.js'
import { useBuildState } from './useBuildState.js'
import { useCatalogInstall } from './useCatalogInstall.js'

const pushRoute = vi.fn()
const refreshStatus = vi.fn()
const pushToast = vi.fn()

vi.mock('vue', async (original) => ({ ...(await original<typeof import('vue')>()), onMounted: vi.fn() }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: pushRoute }) }))
vi.mock('./useStatus.js', () => ({ useStatus: () => ({ refresh: refreshStatus }) }))
vi.mock('./useToast.js', () => ({ useToast: () => ({ push: pushToast }) }))

function pinnedSource(name: string): string {
  return `git:me/${name}@${'a'.repeat(40)}`
}

function catalog(name: string, fields: Partial<CatalogPlugin> = {}): CatalogPlugin {
  return { name, repo: `me/${name}`, installUrl: `https://github.com/me/${name}`, ...fields }
}

function preview(name: string, missing?: string[], services: string[] = []): InstallPreview {
  return {
    ok: true, dryRun: true, plugin: { name, version: '1.0.0', source: pinnedSource(name) },
    manifest: { name, version: '1.0.0', permissions: [], services, depends: [], durableObjects: [], commands: [] },
    dependencies: {},
    warnings: [], durableObjects: null, ...(missing ? { missingDependencies: missing } : {}),
  }
}

function setup(previews: Record<string, InstallPreview | Error>, opts?: Parameters<typeof useCatalogInstall>[0]) {
  const preflight = vi.spyOn(api, 'previewInstall').mockImplementation(async (rawUrl) => {
    const result = previews[rawUrl]!
    if (result instanceof Error) throw result
    return result
  })
  const write = vi.spyOn(api, 'installPlugin').mockResolvedValue({} as Awaited<ReturnType<typeof api.installPlugin>>)
  const build = vi.spyOn(api, 'triggerBuild').mockResolvedValue({} as Awaited<ReturnType<typeof api.triggerBuild>>)
  return { install: useCatalogInstall(opts), preflight, write, build }
}

afterEach(() => {
  pushRoute.mockReset()
  refreshStatus.mockReset()
  pushToast.mockReset()
  vi.restoreAllMocks()
})

describe('插件市场批量预检', () => {
  it('只推荐缺失的必需服务，选择后追加预检，沿用原提交和 DO 提示，确认才一起构建', async () => {
    const agent = preview('agent', ['llm'])
    agent.manifest.depends = ['llm', 'memory']
    const llm = preview('llm', ['engine'], ['llm'])
    llm.durableObjects = { required: false, message: '模型将使用 DO' }
    const refreshManaged = vi.fn().mockResolvedValue(true)
    const { install, preflight, write, build } = setup({
      'https://github.com/me/agent': agent,
      'https://github.com/me/llm': llm,
      'https://github.com/me/ai': preview('ai', [], ['engine']),
    }, {
      catalog: () => [
        catalog('llm'), catalog('other', { services: ['llm'] }), catalog('ai', { services: ['engine'] }),
        catalog('memory'), catalog('outdated', { services: ['llm'], status: 'error' }), catalog('installed', { services: ['llm'] }),
      ],
      isInstalled: (name) => name === 'installed',
      refreshManaged,
    })
    const offered = () => install.suggestions.value.map((s) => s.plugin.name)
    await install.startPreview([catalog('agent')])
    expect(offered()).toEqual(['llm', 'other'])
    await install.addProvider('llm')
    expect(offered()).toEqual(['ai'])
    await install.addProvider('ai')
    expect(offered()).toEqual([])
    expect(preflight).toHaveBeenCalledTimes(3)
    expect(install.rows.value![1]!.preview?.durableObjects).toEqual(llm.durableObjects)
    expect(write).not.toHaveBeenCalled()
    await Promise.all([install.confirm(), install.confirm()])
    expect(refreshManaged).toHaveBeenCalledTimes(1)
    expect(write.mock.calls.map(([source]) => source)).toEqual(['ai', 'llm', 'agent'].map(pinnedSource))
    expect(build).toHaveBeenCalledTimes(1)
  })

  it('推荐项只按预检服务解锁依赖，插件名不能补回索引中过期的服务', async () => {
    const { install, write } = setup({
      'https://github.com/me/agent': preview('agent', ['llm', 'engine']),
      'https://github.com/me/engine': preview('engine', [], ['llm']),
      'https://github.com/me/other': preview('other', [], ['engine']),
    }, { catalog: () => [catalog('engine', { services: ['llm', 'engine'] }), catalog('other', { services: ['engine'] })] })
    await install.startPreview([catalog('agent')])
    await install.addProvider('engine')
    expect(install.blocked.value.get('agent')).toEqual(['engine'])
    expect(install.suggestions.value.map((s) => s.plugin.name)).toEqual(['other'])
    await install.addProvider('other')
    await install.stage()
    expect(write.mock.calls.map(([source]) => source)).toEqual(['engine', 'other', 'agent'].map(pinnedSource))
  })

  it('手选提供者自己也缺依赖时，仍可追加能直接使用的备选', async () => {
    const { install, write } = setup({
      'https://github.com/me/agent': preview('agent', ['llm']),
      'https://github.com/me/first': preview('first', ['engine'], ['llm']),
      'https://github.com/me/second': preview('second', [], ['llm']),
    }, { catalog: () => [catalog('first', { services: ['llm'] }), catalog('second', { services: ['llm'] })] })
    await install.startPreview([catalog('agent'), catalog('first')])
    expect(install.suggestions.value.map((s) => s.plugin.name)).toEqual(['second'])
    await install.addProvider('second')
    await install.stage()
    expect(write.mock.calls.map(([source]) => source)).toEqual(['second', 'agent'].map(pinnedSource))
  })

  it.each([
    preview('agent', [], ['render']),
    preview('kit', [], ['unrelated']),
    { ...preview('kit', [], ['render']), previous: { source: pinnedSource('kit'), version: '1' } },
    new Error('读取失败'),
  ])('目录失效、重名或已暂存的推荐不写入，移除后可重选 %#', async (provider) => {
    const { install, write } = setup({
      'https://github.com/me/agent': preview('agent', ['render']),
      'https://github.com/me/kit': provider,
    }, { catalog: () => [catalog('kit', { services: ['render'] })] })
    await install.startPreview([catalog('agent')])
    await install.addProvider('kit')
    const row = install.rows.value!.find((r) => r.plugin.name === 'kit')!
    expect(row.error).toBeTruthy()
    expect(install.suggestions.value).toEqual([])
    await install.stage()
    expect(write).not.toHaveBeenCalled()
    install.removeProvider(row)
    expect(install.suggestions.value).toHaveLength(1)
  })

  it('追加预检时禁止重复添加和提交，取消后忽略迟到的回包', async () => {
    const { install, preflight, write } = setup({
      'https://github.com/me/agent': preview('agent', ['llm']),
      'https://github.com/me/solo': preview('solo'),
      'https://github.com/me/llm': preview('llm', [], ['llm']),
    }, { catalog: () => [catalog('llm')] })
    await install.startPreview([catalog('agent'), catalog('solo')])
    const adding = install.addProvider('llm')
    const duplicate = install.addProvider('llm')
    const stage = install.stage()
    install.cancel()
    await Promise.all([adding, duplicate, stage])
    expect(preflight).toHaveBeenCalledTimes(3)
    expect(write).not.toHaveBeenCalled()
    expect(install.rows.value).toBeNull()
  })

  it.each(['llm', 'agent'])('确认前重新拉清单，失败可重试，其他页面已暂存同名不同来源的 %s 则不覆盖', async (name) => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ ok: true, plugins: [] }))
      .mockRejectedValueOnce(new Error('离线'))
      .mockResolvedValueOnce(Response.json({ ok: true, plugins: [{ name, source: pinnedSource('other') }] }))
    const scope = effectScope()
    const state = scope.run(() => useBuildState())!
    await state.refreshManaged()
    const { install, write } = setup({
      'https://github.com/me/agent': preview('agent', ['llm']),
      'https://github.com/me/llm': preview('llm', [], ['llm']),
    }, {
      catalog: () => [catalog('llm')],
      isInstalled: (name) => !!state.managed.value?.plugins.some((p) => p.name === name),
      async refreshManaged() {
        await state.refreshManaged()
        return !!state.managed.value
      },
    })
    await install.startPreview([catalog('agent')])
    await install.addProvider('llm')
    expect(fetch).toHaveBeenCalledTimes(1)
    await Promise.all([install.stage(), install.confirm()])
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(install.rows.value).toHaveLength(2)
    expect(install.installing.value).toBe(false)
    expect(write).not.toHaveBeenCalled()
    await Promise.all([install.confirm(), install.stage()])
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(state.managed.value?.plugins[0]?.source).toBe(pinnedSource('other'))
    expect(write).not.toHaveBeenCalled()
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining('重新预检'), 'warning')
    scope.stop()
  })

  it('纯手选按预检的真实名称检查跨页暂存，预检已告知的升级仍允许写入', async () => {
    const installed = new Set(['upgrade'])
    const { install, write } = setup({
      'https://github.com/me/old': preview('renamed'),
      'https://github.com/me/upgrade': { ...preview('upgrade'), previous: { version: '0.9', source: pinnedSource('upgrade') } },
    }, {
      isInstalled: (name) => installed.has(name),
      async refreshManaged() {
        installed.add('renamed')
        return true
      },
    })
    await install.startPreview([catalog('old'), catalog('upgrade')])
    await install.stage()
    expect(write).not.toHaveBeenCalled()
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining('重新预检'), 'warning')
    await install.startPreview([catalog('upgrade')])
    await install.stage()
    expect(write.mock.calls).toEqual([[pinnedSource('upgrade'), { build: false }]])
  })

  it.each([false, true])('移除中间推荐时仅保留仍有消费者的间接依赖，共用服务 %s', async (shared) => {
    const { install, write } = setup({
      'https://github.com/me/agent': preview('agent', ['llm']),
      'https://github.com/me/llm': preview('llm', ['engine'], ['llm']),
      'https://github.com/me/ai': preview('ai', [], ['engine']),
      'https://github.com/me/chat': preview('chat', ['engine']),
    }, { catalog: () => [catalog('llm'), catalog('ai', { services: ['engine'] })] })
    await install.startPreview(shared ? [catalog('agent'), catalog('chat')] : [catalog('agent')])
    await install.addProvider('llm')
    await install.addProvider('ai')
    install.removeProvider(install.rows.value!.find((r) => r.plugin.name === 'llm')!)
    expect(install.rows.value!.map((r) => r.plugin.name)).toEqual(shared ? ['ai', 'chat', 'agent'] : ['agent'])
    await install.stage()
    expect(write.mock.calls.map(([source]) => source)).toEqual(shared ? ['ai', 'chat'].map(pinnedSource) : [])
  })

  it('直接把原始 GitHub 链接交给后端预检，再把服务端钉死的 commit source 按依赖顺序写入并只构建一次', async () => {
    const agent = preview('agent', ['llm'])
    agent.manifest.depends = ['llm', 'optional-memory', 'core.tools']
    agent.durableObjects = { required: false, message: 'AgentSession 随 Worker 部署' }
    agent.warnings = ['可选服务 optional-memory 缺失']
    // 旧目录混合必需/可选服务，提供者条目甚至没有 services。
    const { install, preflight, write, build } = setup({
      'https://github.com/me/agent': agent,
      'https://github.com/me/llm': preview('llm', []),
    })
    await install.startPreview([catalog('agent', { depends: ['optional-memory', 'core.tools', 'llm'] }), catalog('llm')])
    expect(preflight.mock.calls).toEqual([
      ['https://github.com/me/agent', { batchPreview: true }],
      ['https://github.com/me/llm', { batchPreview: true }],
    ])
    expect(install.rows.value!.map((r) => r.plugin.name)).toEqual(['llm', 'agent'])
    expect(install.rows.value![1]!.preview).toMatchObject({ durableObjects: agent.durableObjects, warnings: agent.warnings })
    expect(install.installableRows.value.map((r) => r.plugin.name)).toEqual(['llm', 'agent'])
    expect(write).not.toHaveBeenCalled()
    await install.confirm()
    expect(write.mock.calls).toEqual([
      [pinnedSource('llm'), { build: false }],
      [pinnedSource('agent'), { build: false }],
    ])
    expect(build).toHaveBeenCalledTimes(1)
    expect(pushRoute).toHaveBeenCalledWith('/plugins')
  })

  it('纯手选兼容旧接口清单不可读，暂存后只刷新，不触发构建或跳转', async () => {
    const onMutated = vi.fn()
    const refreshManaged = vi.fn().mockResolvedValue(false)
    const { install, write, build } = setup(
      {
        'https://github.com/me/agent': preview('agent', ['llm']),
        'https://github.com/me/llm': preview('llm', []),
      },
      { onMutated, refreshManaged, isInstalled: () => false },
    )
    await install.startPreview([catalog('agent'), catalog('llm')])
    await install.stage()
    expect(refreshManaged).toHaveBeenCalledTimes(1)
    expect(write.mock.calls).toEqual([
      [pinnedSource('llm'), { build: false }],
      [pinnedSource('agent'), { build: false }],
    ])
    expect(build).not.toHaveBeenCalled()
    expect(pushRoute).not.toHaveBeenCalled()
    expect(install.rows.value).toBeNull()
    expect(onMutated).toHaveBeenCalledWith(['llm', 'agent'])
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining('已暂存 llm、agent 到待构建清单'), 'success')
  })

  it('只有已就绪的真实服务提供者能解锁消费者，缺失、失败、相互依赖的插件保持阻塞', async () => {
    const { install, write, build } = setup({
      'https://github.com/me/one': preview('one', ['two']),
      'https://github.com/me/two': preview('two', ['one']),
      'https://github.com/me/consumer': preview('consumer', ['render']),
      'https://github.com/me/renderer': new Error('清单校验失败'),
      'https://github.com/me/solo': preview('solo', ['absent']),
    })
    await install.startPreview([catalog('one'), catalog('two'), catalog('consumer'), catalog('renderer', { services: ['render'] }), catalog('solo')])
    expect(install.installableRows.value).toEqual([])
    expect(install.blocked.value.get('consumer')).toEqual(['render'])
    expect(install.blocked.value.get('solo')).toEqual(['absent'])
    expect(install.rows.value![3]!.error).toBe('清单校验失败')
    await install.confirm()
    expect(write).not.toHaveBeenCalled()
    expect(build).not.toHaveBeenCalled()
  })

  it('声明了 Durable Object 的提供者直接按依赖顺序解锁消费者，仅展示提醒、不阻断也不再传确认标记', async () => {
    const provider = preview('renderer', [], ['render'])
    provider.durableObjects = { required: false, message: 'RenderWorker 随主模块求值' }
    const { install, write, build } = setup({
      'https://github.com/me/consumer': preview('consumer', ['render']),
      'https://github.com/me/renderer': provider,
    })
    await install.startPreview([catalog('consumer'), catalog('renderer')])
    expect(install.installableRows.value.map((r) => r.plugin.name)).toEqual(['renderer', 'consumer'])
    expect(install.rows.value![0]!.preview?.durableObjects).toEqual(provider.durableObjects)
    await install.confirm()
    expect(write.mock.calls).toEqual([
      [pinnedSource('renderer'), { build: false }],
      [pinnedSource('consumer'), { build: false }],
    ])
    expect(build).toHaveBeenCalledTimes(1)
  })

  it('预检接口报错时直接记为该行错误，不延后重试', async () => {
    const { install, write, build } = setup({
      'https://github.com/me/broken': new ApiError(409, '与已装插件冲突'),
      'https://github.com/me/ok': preview('ok', []),
    })
    await install.startPreview([catalog('broken'), catalog('ok')])
    expect(install.installableRows.value.map((r) => r.plugin.name)).toEqual(['ok'])
    const broken = install.rows.value!.find((r) => r.plugin.name === 'broken')!
    expect(broken.error).toBe('与已装插件冲突')
    await install.confirm()
    expect(write.mock.calls).toEqual([[pinnedSource('ok'), { build: false }]])
    expect(build).toHaveBeenCalledTimes(1)
  })
})
